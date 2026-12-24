import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { registerBillCommand } from '../../src/cli/bill-command.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { runApChecks, type ApDuplicateBill } from '../../src/services/ap/ap-checks.js';
import { approveBill, createBill, voidBill } from '../../src/services/ap/bill-service.js';
import type { DuplicateVendorInvoice } from '../../src/services/ap/vendor-invoice-guard.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-953 (#1079) · ONE VENDOR INVOICE, ONE BILL.
//
// Hand figures, the issue's case: BILL-1 of vendor V, folio F-881,
// 10,000.00 + 1,600.00 = 11,600.00, approved. On develop a second
// `bill create` of V with F-881 entered: two payables of 11,600.00 and two
// expenses of 10,000.00. Under `duplicate_vendor_bill = refuse` (the default)
// it is refused naming BILL-1, and nothing is written; under `warn` it enters
// with a notice, and `ap check` lists both under `duplicate-bill`. The inbox
// case uses the fixture CFDI of Servicios Integrales SA, Serie B Folio 2001,
// 8,000.00 + 1,280.00 = 9,280.00. Every party is synthetic.
// ============================================================

type Row = Record<string, unknown>;
const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const svc = new PreRegistrationService();
let f: Fixture;
let ctx: { tenantId: string; entityId: string };
let email: string;
let vendorV: string;
let vendorW: string;
let inboxVendor: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;
const refusedBy = (key: string): Row => ({ messageKey: expect.objectContaining({ key }) as unknown });
/** The firm's answer to the key, as `pending define` writes it: a resolved answer is reopened first. */
let answered = false;
const answer = async (value: 'refuse' | 'warn') => {
  if (answered) await reopenPolicy(ctx, 'duplicate_vendor_bill', 'it@example.test');
  await resolvePolicy(ctx, 'duplicate_vendor_bill', value, email);
  answered = true;
};

async function vendor(number: string, name: string, rfc: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, $3, $4, $5, 'rfc', 'MXN', $6, $7)`,
    [id, f.entityId, number, name, rfc, f.userId, f.cuentas['6100']]
  );
  return id;
}

/** A draft of 10,000.00 + 1,600.00 = 11,600.00 dated 2026-08-15, through the service `bill create` and REST call. */
const draft = (vendorId: string, invoiceNumber: string | null, onDuplicateVendorInvoice?: (d: DuplicateVendorInvoice) => void, date = '2026-08-15') =>
  createBill({
    entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: date, due_date: date,
    currency_code: 'MXN', vendor_invoice_number: invoiceNumber,
    lines: [{ account_id: f.cuentas['6100'], unit_price: '10000.00', tax_amount: '1600.00' }],
  }, { onDuplicateVendorInvoice });

const billsOf = async (vendorId: string) => (await rows<{ bill_number: string; status: string }>(
  `SELECT bill_number, status FROM bills WHERE entity_id = $1 AND vendor_id = $2 ORDER BY bill_number COLLATE "C"`,
  [f.entityId, vendorId]
));
const payable = async () => (await rows<{ net: string }>(
  `SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::numeric(19,2)::text AS net
     FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
    WHERE je.entity_id = $1 AND l.account_id = $2`,
  [f.entityId, f.roles.cxp]
))[0].net;

/** The real leaf `bill create`: what it printed on each stream, its exit code and its refusals. */
async function cli(...argv: string[]): Promise<{ out: string; err: string; exitCode?: number; errors: string[] }> {
  const program = new Command('mnemosine').exitOverride();
  const seen = { out: '', err: '', exitCode: undefined as number | undefined, errors: [] as string[] };
  const id = (text: string) => text;
  registerBillCommand(program, {
    palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    confirm: () => Promise.resolve(true),
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { seen.err += String(chunk); return true; });
  try {
    await program.parseAsync(['node', 'mnemosine', 'bill', ...argv, '--entity', f.entityId, '--tenant', f.tenantId]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}

const duplicates = async (entityId = f.entityId) => {
  const [probe] = (await runApChecks(entityId, { checks: ['duplicate-bill'] })).results;
  return probe;
};

let bill1: { id: string; number: string };

beforeAll(async () => {
  f = await crearInquilino('MNE-001-953 duplicate vendor bill');
  ctx = { tenantId: f.tenantId, entityId: f.entityId };
  email = (await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]))[0].email;
  await seedPolicies(ctx);
  await resolvePolicy(ctx, 'lineas_factura_desde', 'conceptos_cfdi', email);
  vendorV = await vendor('V-953', 'Papelera Sintetica SA', 'PSI010101AB1');
  vendorW = await vendor('W-953', 'Tornillos Sinteticos SA', 'TSI010101AB1');
  inboxVendor = await vendor('S-953', 'Servicios Integrales SA', 'SIN060101AB1');
  const created = await draft(vendorV, 'F-881');
  await approveBill(created.id, f.userId, { entityId: f.entityId });
  bill1 = { id: created.id, number: created.bill_number };
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('refuse, the default: the second capture of one vendor folio is refused naming the first', () => {
  it('the issue case: a second F-881 of V is refused, names BILL-1, and the books keep one payable of 11,600.00', async () => {
    expect(await payable()).toBe('11600.00');
    await expect(draft(vendorV, 'F-881')).rejects.toMatchObject({
      statusCode: 409,
      ...refusedBy('bill.duplicate_vendor_invoice.refused'),
      messageKey: expect.objectContaining({ params: expect.objectContaining({ bills: bill1.number, vendor: 'Papelera Sintetica SA' }) }) as unknown,
    });
    expect(await billsOf(vendorV)).toEqual([{ bill_number: bill1.number, status: 'approved' }]);
    expect(await payable()).toBe('11600.00');
  });

  it('the same folio is read through its separators and case: «f 881» and «F881» are refused too, «F-0881» is another folio', async () => {
    await expect(draft(vendorV, ' f 881 ')).rejects.toMatchObject(refusedBy('bill.duplicate_vendor_invoice.refused'));
    await expect(draft(vendorV, 'F881')).rejects.toMatchObject(refusedBy('bill.duplicate_vendor_invoice.refused'));
    const other = await draft(vendorV, 'F-0881');
    await voidBill(other.id, f.userId, { entityId: f.entityId, reason: 'test: another folio' });
  });

  it('another vendor may carry the same folio, and a bill with no folio is never compared', async () => {
    const w = await draft(vendorW, 'F-881');
    const none1 = await draft(vendorV, null);
    const none2 = await draft(vendorV, '  ');
    for (const b of [w, none1, none2]) await voidBill(b.id, f.userId, { entityId: f.entityId, reason: 'test: cleanup' });
  });

  it('the leaf `bill create` refuses with the message naming BILL-1, and writes nothing', async () => {
    const before = await billsOf(vendorV);
    const r = await cli('create', 'V-953', '--vendor-invoice-number', 'F-881', '--bill-date', '2026-08-15',
      '--due-date', '2026-08-15', '--line', 'account=6100;price=10000.00;tax-amount=1600.00');
    expect(r.exitCode).not.toBe(0);
    expect(r.errors.join('\n')).toContain(bill1.number);
    expect(r.errors.join('\n')).toContain('duplicate_vendor_bill');
    expect(await billsOf(vendorV)).toEqual(before);
  });

  it('a voided bill no longer holds its folio: F-777 voided, F-777 enters again', async () => {
    const first = await draft(vendorV, 'F-777');
    await voidBill(first.id, f.userId, { entityId: f.entityId, reason: 'test: captured wrong' });
    const again = await draft(vendorV, 'F-777');
    expect(again.status).toBe('draft');
    await voidBill(again.id, f.userId, { entityId: f.entityId, reason: 'test: cleanup' });
  });
});

describe('warn: it enters with a notice, approval says it again, and ap check names the pair', () => {
  let bill2: { id: string; number: string };

  it('under warn the second F-881 enters and the notice names BILL-1; the leaf prints it', async () => {
    await answer('warn');
    let seen: DuplicateVendorInvoice | null = null;
    const created = await draft(vendorV, 'F-881', (d) => { seen = d; });
    bill2 = { id: created.id, number: created.bill_number };
    expect(seen).toEqual({ invoiceNumber: 'F-881', vendor: 'Papelera Sintetica SA', bills: [bill1.number] });

    const r = await cli('create', 'V-953', '--vendor-invoice-number', 'F 881', '--bill-date', '2026-08-15',
      '--due-date', '2026-08-15', '--line', 'account=6100;price=10000.00;tax-amount=1600.00');
    expect(r.errors).toEqual([]);
    expect(r.err).toContain(`${bill1.number}, ${bill2.number}`);
    const [third] = await rows<{ id: string }>(
      `SELECT id FROM bills WHERE entity_id = $1 AND vendor_id = $2 AND status = 'draft' AND id <> $3`, [f.entityId, vendorV, bill2.id]);
    await voidBill(third.id, f.userId, { entityId: f.entityId, reason: 'test: cleanup' });
  });

  it('approval under warn posts BILL-2 and carries the notice: two payables of 11,600.00', async () => {
    const approved = await approveBill(bill2.id, f.userId, { entityId: f.entityId });
    expect(approved.duplicateInvoice).toEqual({ invoiceNumber: 'F-881', vendor: 'Papelera Sintetica SA', bills: [bill1.number] });
    expect(approved.entry).not.toBeNull();
    expect(await payable()).toBe('23200.00');
  });

  it('ap check lists BILL-1 and BILL-2 under duplicate-bill, by folio, each with its id and the other, and writes nothing', async () => {
    const before = await rows(`SELECT count(*)::int AS n FROM audit_log WHERE legal_entity_id = $1`, [f.entityId]);
    const probe = await duplicates();
    expect(probe).toMatchObject({ name: 'duplicate-bill', level: 'warning', detailKey: 'ap.check.duplicate_bill.found' });
    const byInvoice = (probe.bills as ApDuplicateBill[]).filter((b) => b.match === 'vendor_invoice');
    expect(byInvoice).toEqual([
      { bill_id: bill1.id, bill_number: bill1.number, vendor: 'Papelera Sintetica SA', match: 'vendor_invoice', key: 'F881', total: '11600.00', currency: 'MXN', others: bill2.number },
      { bill_id: bill2.id, bill_number: bill2.number, vendor: 'Papelera Sintetica SA', match: 'vendor_invoice', key: 'F881', total: '11600.00', currency: 'MXN', others: bill1.number },
    ]);
    expect(await rows(`SELECT count(*)::int AS n FROM audit_log WHERE legal_entity_id = $1`, [f.entityId])).toEqual(before);
  });
});

describe('approval reads the key again: a draft that entered under warn is refused under refuse', () => {
  it('BILL-3 of F-881 entered under warn; back to refuse, its approval and its dry run are refused naming the other two', async () => {
    const bill3 = await draft(vendorV, 'F-881');
    await answer('refuse');
    for (const dryRun of [true, false]) {
      await expect(approveBill(bill3.id, f.userId, { entityId: f.entityId, dryRun })).rejects.toMatchObject(
        refusedBy('bill.duplicate_vendor_invoice.refused')
      );
    }
    expect((await rows<{ status: string }>(`SELECT status FROM bills WHERE id = $1`, [bill3.id]))[0].status).toBe('draft');
    expect(await payable()).toBe('23200.00');
    await voidBill(bill3.id, f.userId, { entityId: f.entityId, reason: 'test: the repeat' });
  });
});

describe('the inbox door: its UUID guard plus the folio guard against a bill captured by hand', () => {
  /** The fixture CFDI of Servicios Integrales SA, Serie B Folio 2001, under a fresh UUID. */
  async function upload(number = '2001'): Promise<Record<string, unknown>> {
    const uuid = uuidv4().toUpperCase();
    const xml = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml')
      .replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${number}"`);
    return (await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId)).preRegistration as Record<string, unknown>;
  }

  it('a CFDI whose Serie+Folio a hand bill of its issuer already carries waits, names that bill, and posts nothing', async () => {
    await answer('refuse');
    const byHand = await draft(inboxVendor, 'B-2001');
    const pre = await upload();
    await expect(svc.processToAccounting(pre, f.userId)).rejects.toMatchObject(refusedBy('bill.duplicate_vendor_invoice.refused'));
    expect((await billsOf(inboxVendor)).map((b) => b.bill_number)).toEqual([byHand.bill_number]);

    // The hand bill was the mistake: void it, and the same CFDI posts.
    await voidBill(byHand.id, f.userId, { entityId: f.entityId, reason: 'test: the CFDI is the document' });
    const posted = (await svc.processToAccounting(pre, f.userId)).bill as { vendor_invoice_number: string; status: string };
    expect(posted).toMatchObject({ vendor_invoice_number: 'B2001', status: 'posted' });
  });

  it('a later hand capture of that CFDI folio is refused by `bill create`, whatever the separators', async () => {
    await expect(draft(inboxVendor, 'B-2001')).rejects.toMatchObject(refusedBy('bill.duplicate_vendor_invoice.refused'));
  });

  it('two CFDIs of one issuer with one Serie+Folio and two UUIDs are the UUID guard\'s: the second posts, and ap check names both', async () => {
    const pre = await upload();
    const second = (await svc.processToAccounting(pre, f.userId)).bill as { bill_number: string };
    const named = ((await duplicates()).bills as ApDuplicateBill[]).filter((b) => b.vendor === 'Servicios Integrales SA');
    expect(named.map((b) => [b.match, b.key, b.total])).toEqual([['vendor_invoice', 'B2001', '9280.00'], ['vendor_invoice', 'B2001', '9280.00']]);
    expect(named.map((b) => b.bill_number)).toContain(second.bill_number);
  });
});

describe('the probe also reads one UUID twice, and one vendor, date and amount twice', () => {
  it('names two live bills of one UUID, and two of W with other folios on one day for one amount; a sibling entity sees none of it', async () => {
    const uuid = uuidv4().toUpperCase();
    const a = await draft(vendorW, 'W-1', undefined, '2026-09-01');
    const b = await draft(vendorW, 'W-2', undefined, '2026-09-01');
    const c = await draft(vendorW, 'W-3', undefined, '2026-09-02');
    const d = await draft(vendorW, 'W-4', undefined, '2026-09-03');
    // Two bills with one UUID cannot come through a door; the census of what is already in the books can find them.
    await query(`UPDATE bills SET cfdi_uuid = CASE WHEN id = $2 THEN $4 ELSE lower($4) END
                  WHERE entity_id = $1 AND id IN ($2, $3) AND status = 'draft'`, [f.entityId, c.id, d.id, uuid]);
    const named = ((await duplicates()).bills as ApDuplicateBill[]).filter((x) => x.vendor === 'Tornillos Sinteticos SA');
    expect(named.map((x) => [x.bill_number, x.match, x.key, x.others])).toEqual([
      [a.bill_number, 'date_amount', '2026-09-01', b.bill_number],
      [b.bill_number, 'date_amount', '2026-09-01', a.bill_number],
      [c.bill_number, 'uuid', uuid.toLowerCase(), d.bill_number],
      [d.bill_number, 'uuid', uuid.toLowerCase(), c.bill_number],
    ]);

    const sibling = await crearEntidadHermana(f, 'MNE-001-953 sibling');
    expect(await duplicates(sibling.entityId)).toMatchObject({ level: 'clean', count: 0, bills: [], detailKey: 'ap.check.duplicate_bill.none' });
  });
});
