import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { createInvoice, issueInvoice, type InvoiceLineInput } from '../../src/services/ar/invoice-service.js';
import { setSaleLineVat } from '../../src/services/ar/sale-line-vat.js';
import { recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { monthlyObligations } from '../../src/services/fiscal/monthly-obligations.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { construirDiot } from '../../src/services/sat/diot/diot-service.js';
import { textIn } from '../../src/utils/errors.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1306 (#1534) · A SALE THAT NEVER SAID ITS REGIME IS NOT TAXED AT 0 %
//
// Measured on the parent: with 10,000.00 at 16 %, 10,000.00 exempt and a third
// sale typed with no rate, the paper counted that third at 0 %, credited more
// than half of the common VAT and only warned.
//
// By hand (LIVA art. 5o. fr. V inc. c): 10,000.00 at 16 % and 10,000.00 exempt
// are a proportion of 10,000 / 20,000 = 0.5, and of 1,600.00 of common VAT
// 800.00 are creditable. With 5,000.00 more at 0 %, 15,000 / 25,000 = 0.6 and
// 960.00; with those 5,000.00 exempt, 10,000 / 25,000 = 0.4 and 640.00.
// Synthetic data only.
// ============================================================

let main: Fixture;
const parties = new Map<string, { customer: string; vendor: string }>();

async function entity(name: string): Promise<Fixture> {
  const f = await crearEntidadHermana(main, `MNE-001-1306 ${name}`);
  const customer = uuidv4();
  const vendor = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, $3, 'Cliente Sintético SA', 'MXN', $4)`,
    [customer, f.entityId, `C-${customer.slice(0, 8)}`, f.userId]
  );
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, $3, 'Proveedor Sintético SA', 'PSI010101AA1', 'rfc', 'MXN', $4)`,
    [vendor, f.entityId, `V-${vendor.slice(0, 8)}`, f.userId]
  );
  parties.set(f.entityId, { customer, vendor });
  return f;
}

/** A sale issued and collected on its day. `unstated`: its lines are then left as one written before migration 425 is. */
async function sale(f: Fixture, date: string, price: string, vat: Partial<InvoiceLineInput>, unstated = false) {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: parties.get(f.entityId)!.customer, invoice_date: date, due_date: date,
    currency_code: 'MXN', cfdi_metodo_pago: 'PUE', created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: price, ...vat }],
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  if (unstated) await query('UPDATE invoice_lines SET tipo_factor = NULL, tax_rate = NULL WHERE invoice_id = $1', [draft.id]);
  return draft;
}

/** 10,000.00 of a common expense with 1,600.00 of VAT, paid that day. */
async function commonExpense(f: Fixture, date: string): Promise<void> {
  const id = uuidv4();
  const { vendor } = parties.get(f.entityId)!;
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text), $1,$2,$3,$4,$3,10000,1600,11600,11600,0,'MXN',$5,$5,'draft',$6,'PUE')`,
    [id, f.entityId, `BILL-${id.slice(0, 8)}`, vendor, date, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price,
       line_amount, tax_amount, total_amount, tax_rate, tipo_factor)
     VALUES ($1,$2,1,$3,'Renta',1,10000,10000,1600,11600,'16.00','tasa')`,
    [uuidv4(), id, f.cuentas['6100']]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendor, paymentAmount: '11600', paymentDate: date, paymentMethod: 'spei', applications: [{ documentId: id, amountApplied: '11600' }] },
    f.userId
  );
}

const paper = (f: Fixture, month: number, year = 2026): Promise<IvaWorkpaper> =>
  buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year, month });
const said = (wp: IvaWorkpaper, code: string, lang: 'en' | 'es' = 'es'): string | undefined => {
  const h = wp.findings.find((x) => x.codigo === code);
  return h && textIn(h.mensaje, lang);
};
const STOP = 'IVA-WP-PRORATION-SALE-REGIME-UNSTATED';
const NOTICE = 'IVA-WP-ZERO-RATE-UNVERIFIED';
const declare = (f: Fixture, id: string, regime: string, reason = 'Contrato 1306: renta de casa habitación', line = 1) =>
  setSaleLineVat({ entityId: f.entityId, userId: f.userId }, id, line, regime, reason);
const keyOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  const e = await p.then(() => null, (x: unknown) => x as { messageKey?: { key: string }; message: string });
  return e?.messageKey?.key ?? e?.message;
};

beforeAll(async () => {
  main = await crearInquilino('MNE-001-1306');
  await seedPolicies({ tenantId: main.tenantId });
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a month that prorates', () => {
  it('10,000.00 at 16 % and 10,000.00 exempt, both stated: 0.5 and 800.00, with no notice', async () => {
    const f = await entity('stated');
    await sale(f, '2026-05-05', '10000', { vat_regime: '16' });
    await sale(f, '2026-05-06', '10000', { vat_regime: 'exento' });
    await commonExpense(f, '2026-05-08');
    const wp = await paper(f, 5);
    expect(wp.figures.proration).toMatchObject({ factor: '0.500000', paid: '1600.0000', creditable: '800.0000' });
    expect(wp.blockedBy).toEqual([]);
    expect([said(wp, STOP), said(wp, NOTICE)]).toEqual([undefined, undefined]);
  });

  it('one not subject counts among all the acts and not among the taxed; one stated at 0 % among both', async () => {
    const f = await entity('the other two');
    await sale(f, '2026-05-05', '10000', { vat_regime: '16' });
    await sale(f, '2026-05-06', '10000', { vat_regime: 'no_objeto' });
    await commonExpense(f, '2026-05-08');
    const half = await paper(f, 5);
    expect(half.figures.chargedNotSubject).toBe('10000.0000');
    expect(half.figures.proration).toMatchObject({ factor: '0.500000', creditable: '800.0000' });
    await sale(f, '2026-05-07', '5000', { vat_regime: '0' });
    const wp = await paper(f, 5);
    expect(wp.figures.proration).toMatchObject({ factor: '0.600000', creditable: '960.0000' });
    expect(wp.blockedBy).toEqual([]);
  });

  it('a line that never said it stops the paper, which names the invoice, the line and the command; saying it releases it', async () => {
    const f = await entity('unstated');
    await sale(f, '2026-05-05', '10000', { vat_regime: '16' });
    await sale(f, '2026-05-06', '10000', { vat_regime: 'exento' });
    const old = await sale(f, '2026-05-07', '5000', { vat_regime: '0' }, true);
    await commonExpense(f, '2026-05-08');
    const stopped = await paper(f, 5);
    expect(stopped.blockedBy).toEqual([STOP]);
    expect(stopped.settlement).toBeNull();
    const text = said(stopped, STOP)!;
    expect(text).toContain(`${old.invoice_number} (1)`);
    expect(text).toContain('mnemosine invoice line set <factura> --line <n> --vat 0|exento|no_objeto --reason');
    // Counted at 0 %, 960.00; exempt, 640.00.
    expect(text).toContain('960.00');
    expect(text).toContain('640.00');
    expect(said(stopped, STOP, 'en')).toContain(`${old.invoice_number} (1)`);

    const set = await declare(f, old.id, 'exento');
    expect(set).toMatchObject({ invoiceNumber: old.invoice_number, line: 1, before: null, after: 'exento' });
    const wp = await paper(f, 5);
    expect(wp.blockedBy).toEqual([]);
    expect(wp.figures.proration).toMatchObject({ factor: '0.400000', creditable: '640.0000' });
    await declare(f, old.id, '0', 'Era exportación de servicios');
    expect((await paper(f, 5)).figures.proration).toMatchObject({ factor: '0.600000', creditable: '960.0000' });
  });

  it('the DIOT that declares the paper proportion stops with it', async () => {
    const f = await entity('diot');
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'diot_creditable_iva_proportion', 'workpaper_proration', f.userId);
    await sale(f, '2026-05-05', '10000', { vat_regime: '16' });
    await sale(f, '2026-05-06', '10000', { vat_regime: 'exento' });
    const old = await sale(f, '2026-05-07', '5000', { vat_regime: '0' }, true);
    await commonExpense(f, '2026-05-08');
    const codes = async () => (await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 5 })).hallazgos.map((h) => h.codigo);
    expect(await codes()).toContain(STOP);
    await declare(f, old.id, 'no_objeto');
    expect(await codes()).not.toContain(STOP);
  });

  it('a credit note takes its share out: fully credited, the unstated sale stops nothing', async () => {
    const f = await entity('credited');
    await sale(f, '2026-05-05', '10000', { vat_regime: '16' });
    await sale(f, '2026-05-06', '10000', { vat_regime: 'exento' });
    const old = await sale(f, '2026-05-07', '5000', { vat_regime: '0' }, true);
    await commonExpense(f, '2026-05-08');
    const note = await createCreditNote(
      { entity_id: f.entityId, invoice_id: old.id, type: 'devolucion', credit_date: '2026-05-09', subtotal: '5000', reason: 'Cancelada' }, f.userId
    );
    await issueCreditNote(f.entityId, note.id, f.userId);
    const wp = await paper(f, 5);
    expect(wp.blockedBy).toEqual([]);
    expect(wp.figures.proration).toMatchObject({ factor: '0.500000', creditable: '800.0000' });
  });
});

describe('a month already filed', () => {
  it('its return stays as filed and the month names the difference once the line says it was exempt', async () => {
    const f = await entity('filed');
    await sale(f, '2026-05-05', '10000', { vat_regime: '16' });
    await sale(f, '2026-05-06', '10000', { vat_regime: 'exento' });
    const old = await sale(f, '2026-05-07', '5000', { vat_regime: '0' }, true);
    await commonExpense(f, '2026-05-08');
    // Filed when the paper only warned: 1,600.00 charged less 960.00 credited.
    await recordFiledReturn(entityScope(f.tenantId, f.entityId), {
      obligation: 'iva_monthly', period: '2026-05', filedOn: '2026-06-15', acknowledgementNumber: 'OP-SYN-1306',
      captureLine: 'LC-SYN-1306', amountPayable: '640.00', amountPaid: '640.00', paidOn: '2026-06-15',
    });
    const month = async () => (await monthlyObligations(
      { tenantId: f.tenantId, entityId: f.entityId }, { period: '2026-05', today: '2026-12-22' }
    )).obligations.find((o) => o.obligation === 'iva_monthly')!;
    expect((await month()).findings.map((h) => h.code)).toEqual(['amount_not_compared']);
    await declare(f, old.id, 'exento');
    const after = await month();
    // 1,600.00 less 640.00 is 960.00.
    expect(after).toMatchObject({ declared: '640.00', books: '960.00', difference: '-320.00' });
    expect(after.findings.map((h) => h.code)).toEqual(['amount_differs']);
  });
});

describe('a month that does not prorate', () => {
  it('it stays a notice, says what would change, and the paper settles', async () => {
    const f = await entity('no proration');
    await sale(f, '2026-05-05', '10000', { vat_regime: '16' });
    const old = await sale(f, '2026-05-07', '10000', { vat_regime: '0' }, true);
    await commonExpense(f, '2026-05-08');
    const wp = await paper(f, 5);
    expect(wp.blockedBy).toEqual([]);
    expect(wp.settlement).not.toBeNull();
    expect(wp.figures.proration).toBeNull();
    const text = said(wp, NOTICE)!;
    expect(text).toContain(`${old.invoice_number} (1)`);
    // All of the 1,600.00 today; half of them if that sale were exempt.
    expect(text).toContain('1600.00');
    expect(text).toContain('800.00');
    await declare(f, old.id, '0');
    expect(said(await paper(f, 5), NOTICE)).toBeUndefined();
  });
});

describe('the prior year proportion (art. 5o.-B)', () => {
  it('an unstated sale of the reference year stops the month that uses its proportion', async () => {
    const f = await entity('annual');
    await query(
      `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status) VALUES ($1, $2, 2027, '2027-01-01', '2027-12-31', true, 'open')`,
      [f.fiscalYearId.replace(/^.{8}/, '20271306'), f.entityId]
    );
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status) VALUES ($1, $2, $3, 1, 'Periodo 1/2027', '2027-01-01', '2027-01-31', 'open')`,
      [uuidv4(), f.fiscalYearId.replace(/^.{8}/, '20271306'), f.entityId]
    );
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'iva_creditable_proration', 'annual', f.userId);
    await sale(f, '2026-01-05', '10000', { vat_regime: '16' });
    await sale(f, '2026-05-06', '10000', { vat_regime: 'exento' });
    const old = await sale(f, '2026-05-07', '5000', { vat_regime: '0' }, true);
    await commonExpense(f, '2027-01-08');
    const stopped = await paper(f, 1, 2027);
    expect(stopped.blockedBy).toEqual([`${STOP}@REFERENCE`]);
    expect(said(stopped, `${STOP}@REFERENCE`)).toContain(old.invoice_number);
    await declare(f, old.id, 'exento');
    const wp = await paper(f, 1, 2027);
    expect(wp.blockedBy).toEqual([]);
    expect(wp.figures.proration).toMatchObject({ factor: '0.400000', creditable: '640.0000' });
  });
});

describe('stating the regime of an issued line', () => {
  it('leaves an audit row with the reason and does not touch the entry nor the amounts', async () => {
    const f = await entity('audit');
    const old = await sale(f, '2026-05-07', '5000', { vat_regime: '0' }, true);
    const picture = async () => (await query(
      `SELECT i.status, i.subtotal, i.tax_amount, i.total_amount, i.amount_due, to_jsonb(je) AS entry,
              (SELECT json_agg(l ORDER BY l.line_number) FROM journal_entry_lines l WHERE l.journal_entry_id = je.id) AS lines
         FROM invoices i JOIN journal_entries je ON je.id = i.journal_entry_id WHERE i.id = $1`, [old.id]
    )).rows;
    await drainAttestations(3000);
    const before = await picture();
    await declare(f, old.id, 'exento', '  Renta de casa habitación  ');
    expect(await picture()).toEqual(before);
    const audit = await query<{ user_id: string; reason: string; old_values: unknown; new_values: unknown }>(
      `SELECT a.user_id, a.reason, a.old_values, a.new_values FROM audit_log a JOIN invoice_lines il ON il.id::text = a.entity_id::text
        WHERE a.entity_type = 'invoice_lines' AND a.legal_entity_id = $1 AND il.invoice_id = $2`, [f.entityId, old.id]
    );
    expect(audit.rows).toEqual([{
      user_id: f.userId, reason: 'Renta de casa habitación',
      old_values: { tipo_factor: null, tax_rate: null }, new_values: { tipo_factor: 'exento', tax_rate: null },
    }]);
  });

  it('is what the command of the message does, typed as the message says it', async () => {
    const f = await entity('command');
    const old = await sale(f, '2026-05-07', '5000', { vat_regime: '0' }, true);
    const { rows: [{ email }] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
    const same = (x: string): string => x;
    const errors: string[] = [];
    let out = '';
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string | Uint8Array) => { out += String(c); return true; }) as typeof process.stdout.write;
    try {
      const p = new Command('mnemosine');
      registerInvoiceCommand(p, {
        palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same },
        shutdown: () => undefined, reportError: (e: unknown) => { errors.push((e as Error).message); },
      } as Parameters<typeof registerInvoiceCommand>[1]);
      await p.parseAsync(['node', 'mnemosine', 'invoice', 'line', 'set', old.invoice_number, '--line', '1', '--vat', 'no_objeto',
        '--reason', 'Acto no objeto', '-e', f.entityId, '-t', f.tenantId, '-u', email]);
    } finally {
      process.stdout.write = write;
    }
    expect(errors).toEqual([]);
    expect(out).toContain(`${old.invoice_number} line 1: VAT it had not said → not subject. The entry did not change.`);
    const { rows } = await query('SELECT tipo_factor, tax_rate FROM invoice_lines WHERE invoice_id = $1', [old.id]);
    expect(rows).toEqual([{ tipo_factor: 'no_objeto', tax_rate: null }]);
  });

  it('refuses, by key and writing nothing, what it cannot state', async () => {
    const f = await entity('refusals');
    const zero = await sale(f, '2026-05-07', '5000', { vat_regime: '0' }, true);
    const taxed = await sale(f, '2026-05-07', '5000', { vat_regime: '16' });
    const draft = await createInvoice({
      entity_id: f.entityId, customer_id: parties.get(f.entityId)!.customer, invoice_date: '2026-05-07', due_date: '2026-05-07', currency_code: 'MXN',
      created_by: f.userId, cfdi_metodo_pago: 'PUE', lines: [{ revenue_account_id: f.cuentas['4100'], unit_price: '100', vat_regime: '0' }],
    });
    const K = 'error.VALIDATION_ERROR.invoice.';
    expect(await keyOf(declare(f, zero.id, 'exento', '   '))).toBe(`${K}line_vat_reason`);
    expect(await keyOf(declare(f, zero.id, '16'))).toBe(`${K}line_vat_unknown`);
    expect(await keyOf(declare(f, taxed.id, 'exento'))).toBe(`${K}line_vat_taxed`);
    expect(await keyOf(declare(f, draft.id, 'exento'))).toBe(`${K}line_vat_draft`);
    expect(await keyOf(declare(f, zero.id, 'exento', 'x', 2))).toMatch(/not found/i);
    // Another entity's invoice is not found, whoever asks.
    expect(await keyOf(declare(main, zero.id, 'exento'))).toMatch(/not found/i);
    // A stamped CFDI already said it to the SAT: a stated regime is not changed under it.
    await declare(f, zero.id, 'exento');
    await query(`UPDATE invoices SET cfdi_status = 'stamped', cfdi_uuid = $2 WHERE id = $1`, [zero.id, uuidv4().toUpperCase()]);
    expect(await keyOf(declare(f, zero.id, '0'))).toBe(`${K}line_vat_stamped`);
    const { rows } = await query<{ said: string | null }>(
      `SELECT string_agg(COALESCE(il.tipo_factor, '-'), ' ' ORDER BY i.invoice_number) AS said FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id WHERE i.entity_id = $1`,
      [f.entityId]
    );
    expect(rows[0].said).toBe('exento tasa tasa');
  });
});
