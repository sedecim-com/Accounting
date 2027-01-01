import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { registerBillCommand } from '../../src/cli/bill-command.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { satCheckSettled, satAnswersValid } from './helpers/sat-check.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { approveBill, createBill, voidBill } from '../../src/services/ap/bill-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-1011 (#1442, from #1079) · THE CFDI OF A VOIDED INBOX BILL.
//
// What MNE-001-947 measured: an inbox bill voided with `bill void` left its
// CFDI `completed`, bound to the void bill, and no door offered it again, so
// a bill voided by mistake could only be captured again by hand. Now the void
// leaves the CFDI waiting for a person (draft, needs_review) with the void
// bill named in its reason and in an audit row; a person processes it again
// from the inbox, by its id and with a reason, once; a CFDI the SAT cancelled
// is not offered again; and no door books it twice.
//
// Hand figures: the fixture PPD bill of 9,280.00 (8,000.00 + 1,280.00 VAT
// parked in 1135), dated 2026-08-20. Posted: DR 6100 8,000.00 · DR 1135
// 1,280.00 / CR 2110 9,280.00. Voided: 2110 and 1135 at 0.00. Processed
// again: 2110 credit 9,280.00 and 1135 1,280.00 once more, one live bill. Every party
// is synthetic.
// ============================================================

type Row = Record<string, unknown>;
const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const VENDOR_RFC = 'SIN060101AB1';
const svc = new PreRegistrationService();
const VOID_REASON = 'Voided by mistake: wrong month';
const AGAIN = 'The vendor did not cancel it; book it again';
let f: Fixture;
let email: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;

/** The fixture PPD bill of 9,280.00 under a fresh UUID, posted from the inbox. */
async function inboxBill(): Promise<{ billId: string; billNumber: string; uuid: string; preId: string; xmlId: string }> {
  const uuid = uuidv4().toUpperCase();
  const xml = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml')
    .replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`);
  const up = await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  const bill = (await svc.processToAccounting(up.preRegistration, f.userId)).bill as { id: string; bill_number: string };
  return { billId: bill.id, billNumber: bill.bill_number, uuid, preId: String(up.preRegistration.id), xmlId: String(up.xmlDocument.id) };
}

/** The inbox bill, voided with `bill void`. */
async function voidedInboxBill(): Promise<Awaited<ReturnType<typeof inboxBill>>> {
  const b = await inboxBill();
  await voidBill(b.billId, f.userId, { entityId: f.entityId, reason: VOID_REASON });
  return b;
}

const net = async (code: string) => (await rows<{ net: string }>(
  `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS net
     FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
    WHERE je.entity_id = $1 AND l.account_id = $2`,
  [f.entityId, f.cuentas[code]]
))[0].net;
const entries = async () => Number((await rows<{ n: string }>(
  `SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId]))[0].n);
/** The bills of the entity that carry the UUID: how many, and how many are live. */
const billsOf = async (uuid: string) => (await rows<{ all: number; live: number }>(
  `SELECT count(*)::int AS all, (count(*) FILTER (WHERE status NOT IN ('void', 'cancelled')))::int AS live
     FROM bills WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`,
  [f.entityId, uuid]
))[0];
const pre = async (id: string) => (await rows<{ status: string; valid: string; bill: string | null; error: string | null; doc: string }>(
  `SELECT p.status, p.validation_status AS valid, p.bill_id AS bill, p.error_message AS error, x.processing_status AS doc
     FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id
    WHERE p.id = $1 AND p.entity_id = $2`,
  [id, f.entityId]
))[0];
const preRow = async (id: string) => (await rows(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]))[0];
const audits = async (preId: string) => rows<{ reason: string; was: string; now: string; voided: string; bill: string | null }>(
  `SELECT reason, old_values->>'status' AS was, new_values->>'status' AS now,
          new_values->>'voided_bill' AS voided, new_values->>'bill' AS bill
     FROM audit_log WHERE entity_type = 'pre_registrations' AND entity_id = $1 AND legal_entity_id = $2
    ORDER BY "timestamp", (new_values->>'status') COLLATE "C"`,
  [preId, f.entityId]
);
const refusedBy = (key: string): Row => ({ messageKey: expect.objectContaining({ key }) as unknown });

/** The real leaf `bill inbox run`, answering yes to its question. */
async function inboxRun(...argv: string[]): Promise<{ out: string; exitCode?: number; errors: string[] }> {
  const program = new Command('mnemosine').exitOverride();
  const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
  const id = (text: string) => text;
  registerBillCommand(program, {
    palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    confirm: () => Promise.resolve(true),
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync([
      'node', 'mnemosine', 'bill', 'inbox', 'run', ...argv, '--yes', '--entity', f.entityId, '--tenant', f.tenantId, '--user', email,
    ]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1011 voided bill CFDI', { runningYearOpen: true });
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  email = (await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]))[0].email;
  await seedPolicies(ctx);
  await resolvePolicy(ctx, 'lineas_factura_desde', 'conceptos_cfdi', email);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-1011', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [uuidv4(), f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100']]
  );
}, 180_000);

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('voiding an inbox bill: its CFDI stops reading as completed', () => {
  it('the dry run leaves it completed; the void leaves it waiting for a person, the void bill named, with its audit row', async () => {
    const b = await inboxBill();
    expect(await pre(b.preId)).toMatchObject({ status: 'completed', bill: b.billId, doc: 'completed' });

    await voidBill(b.billId, f.userId, { entityId: f.entityId, reason: VOID_REASON, dryRun: true });
    expect(await pre(b.preId)).toMatchObject({ status: 'completed', bill: b.billId, doc: 'completed' });
    expect(await audits(b.preId)).toEqual([]);

    await voidBill(b.billId, f.userId, { entityId: f.entityId, reason: VOID_REASON });
    const after = await pre(b.preId);
    expect(after).toMatchObject({ status: 'draft', valid: 'needs_review', bill: b.billId, doc: 'pending' });
    expect(after.error).toContain(`Its bill ${b.billNumber} was voided (${VOID_REASON})`);
    expect(after.error).toContain(`mnemosine bill inbox run ${b.preId} --reason`);
    expect(await audits(b.preId)).toEqual([
      { reason: VOID_REASON, was: 'completed', now: 'draft', voided: b.billNumber, bill: null },
    ]);
    expect([await net('2110'), await net('1135')]).toEqual(['0.0000', '0.0000']);
  }, 90_000);

  it('no door takes it without a reason: the same XML, the retry, processToAccounting (REST, batch, agent) and `bill inbox run`', async () => {
    const b = await voidedInboxBill();
    const before = await entries();
    const xml = (await rows<{ xml: string }>(`SELECT xml_content AS xml FROM xml_documents WHERE id = $1`, [b.xmlId]))[0].xml;

    await expect(svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId)).rejects.toThrow(/CFDI already exists/);
    expect(await svc.reprocessXmlDocument(f.entityId, b.xmlId, f.userId)).toBeNull();
    await expect(svc.processToAccounting(await preRow(b.preId), f.userId)).rejects.toMatchObject(refusedBy('inbox.process.voided_bill'));
    const run = await inboxRun(b.preId);
    expect(run.exitCode).not.toBe(0);
    expect(run.out).toContain(`Its bill ${b.billNumber} was voided`);

    expect(await entries()).toBe(before);
    expect(await billsOf(b.uuid)).toEqual({ all: 1, live: 0 });
    expect(await pre(b.preId)).toMatchObject({ status: 'draft', valid: 'needs_review', bill: b.billId });
  }, 90_000);
});

describe('a person processes it again from the inbox, by its id, with a reason, once', () => {
  it('one new live bill and one new entry: 2110 and 1135 hold 9,280.00 and 1,280.00 again, and the audit row names both bills', async () => {
    const b = await voidedInboxBill();
    const before = await entries();

    const run = await inboxRun(b.preId, '--reason', AGAIN);
    expect(run.exitCode, run.errors.join('\n') + run.out).toBe(0);

    expect(await billsOf(b.uuid)).toEqual({ all: 2, live: 1 });
    const [fresh] = await rows<{ id: string; bill_number: string; status: string; due: string }>(
      `SELECT id, bill_number, status, amount_due::text AS due FROM bills
        WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2) AND status <> 'void'`,
      [f.entityId, b.uuid]
    );
    expect(fresh).toMatchObject({ status: 'posted', due: '9280.0000' });
    expect(fresh.id).not.toBe(b.billId);
    expect(await entries()).toBe(before + 1);
    expect([await net('2110'), await net('1135')]).toEqual(['-9280.0000', '1280.0000']);
    expect(await pre(b.preId)).toMatchObject({ status: 'completed', bill: fresh.id, doc: 'completed' });
    expect(run.out).toContain(`bill ${fresh.bill_number}`);
    expect((await apReconcile(f.entityId)).cuadra).toBe(true);
    expect(await audits(b.preId)).toEqual([
      { reason: VOID_REASON, was: 'completed', now: 'draft', voided: b.billNumber, bill: null },
      { reason: AGAIN, was: 'draft', now: 'completed', voided: b.billNumber, bill: fresh.bill_number },
    ]);

    // Once: the same order again skips it, and every other door refuses a completed CFDI.
    const again = await inboxRun(b.preId, '--reason', AGAIN);
    expect(again.exitCode).toBe(0);
    expect(again.out).toContain('skipped');
    await expect(svc.processToAccounting(await preRow(b.preId), f.userId)).rejects.toMatchObject(refusedBy('inbox.process.completed'));
    await expect(svc.reprocessVoidedBill(await preRow(b.preId), f.userId, AGAIN))
      .rejects.toMatchObject(refusedBy('inbox.reprocess.not_voided'));
    expect(await entries()).toBe(before + 1);
    expect(await billsOf(b.uuid)).toEqual({ all: 2, live: 1 });

    // Voiding the new bill opens the same door again, for that bill.
    await voidBill(fresh.id, f.userId, { entityId: f.entityId, reason: VOID_REASON });
    expect(await pre(b.preId)).toMatchObject({ status: 'draft', bill: fresh.id });
    expect([await net('2110'), await net('1135')]).toEqual(['0.0000', '0.0000']);
  }, 120_000);

  it('two reprocesses at once book one bill: the second finds the CFDI already taken', async () => {
    const b = await voidedInboxBill();
    const before = await entries();
    const row = await preRow(b.preId);
    const results = await Promise.allSettled([
      svc.reprocessVoidedBill(row, f.userId, AGAIN),
      svc.reprocessVoidedBill(row, f.userId, AGAIN),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject(refusedBy('inbox.reprocess.not_voided'));
    expect(await billsOf(b.uuid)).toEqual({ all: 2, live: 1 });
    expect(await entries()).toBe(before + 1);
    await voidBill((await pre(b.preId)).bill!, f.userId, { entityId: f.entityId, reason: VOID_REASON });
  }, 120_000);

  it('without a reason the service refuses, and a failed posting leaves it waiting as it was', async () => {
    const b = await voidedInboxBill();
    const before = await entries();
    await expect(svc.reprocessVoidedBill(await preRow(b.preId), f.userId, '  '))
      .rejects.toMatchObject(refusedBy('inbox.reprocess.reason_required'));

    // August is hard-closed meanwhile: under `cfdi_periodo_cerrado = preguntar` the new entry waits for a decision.
    const august = `entity_id = $1 AND start_date <= DATE '2026-08-20' AND end_date >= DATE '2026-08-20'`;
    const [{ status: was }] = await rows<{ status: string }>(`SELECT status FROM fiscal_periods WHERE ${august}`, [f.entityId]);
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE ${august}`, [f.entityId]);
    try {
      await expect(svc.reprocessVoidedBill(await preRow(b.preId), f.userId, AGAIN))
        .rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    } finally {
      await query(`UPDATE fiscal_periods SET status = $2 WHERE ${august}`, [f.entityId, was]);
    }
    expect(await entries()).toBe(before);
    expect(await billsOf(b.uuid)).toEqual({ all: 1, live: 0 });
    expect(await pre(b.preId)).toMatchObject({ status: 'draft', valid: 'needs_review', bill: b.billId });
    expect((await audits(b.preId)).map((a) => a.now)).toEqual(['draft']);
  }, 90_000);

  it('in a batch (--bulk) it is skipped: it is processed again only by its id', async () => {
    const b = await voidedInboxBill();
    const before = await entries();
    const run = await inboxRun('--bulk', '--query', 'status=draft', '--reason', AGAIN);
    expect(run.out).toContain(`its bill ${b.billNumber} was voided`);
    expect(await entries()).toBe(before);
    expect(await pre(b.preId)).toMatchObject({ status: 'draft', bill: b.billId });
  }, 90_000);
});

describe('a CFDI the SAT cancelled is not offered again', () => {
  it('cancelled before the void: the void sets it rejected, and the reprocess refuses it', async () => {
    // MNE-001-1067: the upload's own SAT check writes the status too; marked before it lands, the mark is lost.
    // The SAT is stubbed so that check answers at once (CI runs SAT_STATUS_MODE on) and no test calls it.
    vi.stubGlobal('fetch', satAnswersValid);
    const b = await inboxBill();
    await satCheckSettled(f.entityId, b.xmlId);
    await query(`UPDATE xml_documents SET sat_validation_status = 'cancelled' WHERE id = $1 AND entity_id = $2`, [b.xmlId, f.entityId]);
    await voidBill(b.billId, f.userId, { entityId: f.entityId, reason: VOID_REASON });
    const after = await pre(b.preId);
    expect(after).toMatchObject({ status: 'rejected', bill: b.billId });
    expect(after.error).toContain('the SAT reports the CFDI cancelled');

    const before = await entries();
    await expect(svc.reprocessVoidedBill(await preRow(b.preId), f.userId, AGAIN))
      .rejects.toMatchObject(refusedBy('inbox.reprocess.cancelled_at_sat'));
    expect(await entries()).toBe(before);
    expect(await billsOf(b.uuid)).toEqual({ all: 1, live: 0 });
  }, 90_000);

  it('cancelled after the void: the reprocess refuses it by its UUID and writes nothing', async () => {
    vi.stubGlobal('fetch', satAnswersValid);
    const b = await voidedInboxBill();
    await satCheckSettled(f.entityId, b.xmlId);
    await query(`UPDATE xml_documents SET sat_validation_status = 'cancelled' WHERE id = $1 AND entity_id = $2`, [b.xmlId, f.entityId]);
    const before = await entries();
    const run = await inboxRun(b.preId, '--reason', AGAIN);
    expect(run.exitCode).not.toBe(0);
    expect(run.out).toContain(`The SAT reports CFDI ${b.uuid} cancelled`);
    expect(await entries()).toBe(before);
    expect(await pre(b.preId)).toMatchObject({ status: 'draft', bill: b.billId });
  }, 90_000);
});

describe('a bill captured by hand has no CFDI to free', () => {
  it('its void touches no pre-registration', async () => {
    const vendor = (await rows<{ id: string }>(`SELECT id FROM vendors WHERE entity_id = $1 AND tax_id = $2`, [f.entityId, VENDOR_RFC]))[0].id;
    const draft = await createBill({
      entity_id: f.entityId, vendor_id: vendor, created_by: f.userId, bill_date: '2026-08-15', due_date: '2026-08-15',
      currency_code: 'MXN', vendor_invoice_number: `H-${uuidv4().slice(0, 8)}`,
      lines: [{ account_id: f.cuentas['6100'], unit_price: '1000.00', tax_amount: '160.00' }],
    });
    await approveBill(draft.id, f.userId, { entityId: f.entityId });
    const touched = await rows(`SELECT 1 FROM audit_log WHERE entity_type = 'pre_registrations' AND legal_entity_id = $1`, [f.entityId]);
    await voidBill(draft.id, f.userId, { entityId: f.entityId, reason: VOID_REASON });
    expect(await rows(`SELECT 1 FROM audit_log WHERE entity_type = 'pre_registrations' AND legal_entity_id = $1`, [f.entityId]))
      .toHaveLength(touched.length);
  }, 90_000);
});
