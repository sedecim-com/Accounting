import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { registerVendorCreditCommand } from '../../src/cli/vendor-credit-command.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { voidBill } from '../../src/services/ap/bill-service.js';
import { unapplyReceivedCreditNote } from '../../src/services/ap/vendor-credit-unapply.js';
import { recordVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-1000 (#1079) · A RECEIVED CREDIT NOTE'S APPLICATION IS UNDONE.
//
// Hand figures: the fixture PPD bill of 9,280.00 (8,000.00 + 1,280.00, all
// 1,280.00 parked in 1135) and the golden note of 2,320.00 (2,000.00 +
// 320.00), dated 2026-09-10: DR 2110 2,320.00 / CR the expense 2,000.00 ·
// CR 1135 320.00, so the bill owes 6,960.00 and 1135 holds 960.00. The undo
// is its mirror, dated 2026-09-30: DR the expense 2,000.00 · DR 1135 320.00 /
// CR 2110 2,320.00. Every party is synthetic.
// ============================================================

type Row = Record<string, unknown>;
const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const VENDOR_RFC = 'SIN060101AB1';
const svc = new PreRegistrationService();
const REASON = 'The vendor cancelled the credit note';
const DAY = '2026-09-30';
let f: Fixture;
let email: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;

/** An account of the whole entity over posted entries, debit minus credit. */
const net = async (code: string) => (await rows<{ net: string }>(
  `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS net
     FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
    WHERE je.entity_id = $1 AND l.account_id = $2`,
  [f.entityId, f.cuentas[code]]
))[0].net;
const billRow = async (id: string) => (await rows<{ status: string; due: string }>(
  `SELECT status, amount_due::text AS due FROM bills WHERE id = $1 AND entity_id = $2`, [id, f.entityId]
))[0];
const entries = async () => Number((await rows<{ n: string }>(
  `SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId]))[0].n);
const delta = async () => (await apReconcile(f.entityId)).diferencia;
const refusedBy = (key: string): Row => ({ messageKey: expect.objectContaining({ key }) as unknown });
const flat = (lines: Array<{ account_code: string; debit_amount: string | null; credit_amount: string | null }>) =>
  lines.map((l) => `${l.account_code} ${l.debit_amount ?? '-'} ${l.credit_amount ?? '-'}`).sort();
const undo = (note: string, billId: string, over: { reason?: string; date?: string; entityId?: string } = {}, dryRun = false) =>
  unapplyReceivedCreditNote(
    over.entityId ?? f.entityId,
    { note, billId, reason: over.reason ?? REASON, date: over.date ?? DAY },
    f.userId,
    { dryRun }
  );

/** The fixture PPD bill of 9,280.00 under a fresh UUID, posted from the inbox: status posted, 1,280.00 in 1135. */
async function inboxBill(): Promise<{ id: string; uuid: string }> {
  const uuid = uuidv4().toUpperCase();
  const xml = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml')
    .replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`);
  const up = await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  return { id: ((await svc.processToAccounting(up.preRegistration, f.userId)).bill as { id: string }).id, uuid };
}

/** The golden note of 2,320.00 on that bill, dated 2026-09-10 and posted: the bill owes 6,960.00. Returns its UUID. */
async function noteOn(billUuid: string): Promise<string> {
  const uuid = uuidv4().toUpperCase();
  const note = await svc.processXMLUpload(f.entityId, cfdi('golden', 'cfdi', 'nota-credito-ppd.xml')
    .replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', billUuid)
    .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', '2026-09-10'),
    'manual_upload', f.userId);
  await svc.processToAccounting(note.preRegistration, f.userId);
  return uuid;
}

/** A payment of `amount` on the bill, dated 2026-09-20. */
const pay = async (billId: string, amount: string) => recordVendorPayment(
  { entityId: f.entityId, counterpartyId: (await rows<{ v: string }>(`SELECT vendor_id AS v FROM bills WHERE id = $1`, [billId]))[0].v,
    paymentAmount: amount, paymentDate: '2026-09-20', paymentMethod: 'spei', applications: [{ documentId: billId, amountApplied: amount }] },
  f.userId
);

/** The real leaf `vendor-credit unapply`, answering yes to its question: what it printed, its exit code and its refusals. */
async function cli(...argv: string[]): Promise<{ out: string; exitCode?: number; usage?: string; errors: string[]; asked: string[] }> {
  const program = new Command('mnemosine').exitOverride();
  const seen = { out: '', exitCode: undefined as number | undefined, usage: undefined as string | undefined, errors: [] as string[], asked: [] as string[] };
  const id = (text: string) => text;
  registerVendorCreditCommand(program, {
    palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    confirm: (question: string) => { seen.asked.push(question); return Promise.resolve(true); },
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(['node', 'mnemosine', 'vendor-credit', 'unapply', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
  } catch (e) {
    // Commander's own usage error; the binary maps it to exit 2 (mnemosine.ts, exitOverride).
    seen.usage = (e as { code?: string }).code;
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1000 received credit note unapply', { runningYearOpen: true });
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  email = (await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]))[0].email;
  await seedPolicies(ctx);
  await resolvePolicy(ctx, 'lineas_factura_desde', 'conceptos_cfdi', email);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-1000', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [uuidv4(), f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100']]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the defect and its cure', () => {
  it('the note is undone with its mirror and its audit row: the bill owes 9,280.00 again, 1135 holds 1,280.00, and bill void goes through', async () => {
    const b = await inboxBill();
    const note = await noteOn(b.uuid);
    expect(await billRow(b.id)).toEqual({ status: 'posted', due: '6960.0000' });
    expect(await net('1135')).toBe('960.0000');
    await expect(voidBill(b.id, f.userId, { entityId: f.entityId, reason: REASON }))
      .rejects.toMatchObject(refusedBy('bill.void.credit_note'));

    const r = await undo(note.toLowerCase(), b.id);
    expect(r.dryRun).toBe(false);
    expect(r.mirror.date).toBe(DAY);
    expect(r.amount).toBe('2320.00');
    expect([r.dueBefore, r.dueAfter, r.status]).toEqual(['6960.00', '9280.00', 'posted']);
    expect(flat(r.mirrorLines)).toEqual(['1135 320.0000 -', '2110 - 2320.0000', '6100 2000.0000 -']);
    expect(await billRow(b.id)).toEqual({ status: 'posted', due: '9280.0000' });
    expect([await net('1135'), await net('2110')]).toEqual(['1280.0000', '-9280.0000']);
    expect(await delta()).toBe('0.00');
    const [audit] = await rows<{ reason: string; note: string; mirror: string; due: string }>(
      `SELECT reason, new_values->>'note' AS note, new_values->>'reversal_entry_id' AS mirror, new_values->>'amount_due' AS due
         FROM audit_log WHERE entity_type = 'bills' AND entity_id = $1 AND legal_entity_id = $2
          AND new_values->>'evento' = 'credit_note_unapply'`,
      [b.id, f.entityId]
    );
    expect(audit).toEqual({ reason: REASON, note, mirror: r.mirror.id, due: '9280.00' });

    await voidBill(b.id, f.userId, { entityId: f.entityId, reason: REASON });
    expect(await billRow(b.id)).toEqual({ status: 'void', due: '0.0000' });
    expect([await net('1135'), await net('2110'), await net('6100')]).toEqual(['0.0000', '0.0000', '0.0000']);
  }, 90_000);

  it('its VAT comes back whole: a payment of 9,280.00 after the undo releases all 1,280.00 from 1135', async () => {
    const b = await inboxBill();
    const note = await noteOn(b.uuid);
    await undo(note, b.id);
    const start1130 = await net('1130');
    const start1135 = await net('1135');
    await pay(b.id, '9280.00');
    expect(await billRow(b.id)).toMatchObject({ status: 'paid', due: '0.0000' });
    // Without the fix the reversed note still counted in what 1135 holds for the bill: 320.00 stayed there.
    expect(Number(start1135) - Number(await net('1135'))).toBe(1280);
    expect(Number(await net('1130')) - Number(start1130)).toBe(1280);
    expect(await delta()).toBe('0.00');
  }, 90_000);

  it('a bill paid after the note: the undo leaves it owing 2,320.00, partially paid; then payment unapply and bill void take everything back', async () => {
    const start = [await net('1130'), await net('1135'), await net('2110')].map(Number);
    const b = await inboxBill();
    const note = await noteOn(b.uuid);
    const paid = await pay(b.id, '6960.00');
    expect(await billRow(b.id)).toMatchObject({ status: 'paid', due: '0.0000' });
    const moved = async () => [await net('1130'), await net('1135'), await net('2110')].map((v, i) => Number(v) - start[i]);
    expect(await moved()).toEqual([960, 0, 0]);

    const r = await undo(note, b.id);
    expect([r.dueBefore, r.dueAfter, r.status]).toEqual(['0.00', '2320.00', 'partially_paid']);
    expect(await billRow(b.id)).toEqual({ status: 'partially_paid', due: '2320.0000' });
    expect(await moved()).toEqual([960, 320, -2320]);
    expect(await delta()).toBe('0.00');

    await expect(voidBill(b.id, f.userId, { entityId: f.entityId, reason: REASON }))
      .rejects.toMatchObject(refusedBy('bill.void.settled'));
    await unapplyVendorPayment(f.entityId, paid.paymentId, { billId: b.id, reason: 'Applied to the wrong bill', date: DAY }, f.userId);
    await voidBill(b.id, f.userId, { entityId: f.entityId, reason: REASON });
    expect(await billRow(b.id)).toEqual({ status: 'void', due: '0.0000' });
    expect(await moved()).toEqual([0, 0, 0]);
  }, 90_000);
});

describe('what it refuses, writing nothing', () => {
  it('the dry run shows the mirror and writes nothing; a second undo, an unknown note, a bad date, no reason and a sibling entity are refused', async () => {
    const b = await inboxBill();
    const note = await noteOn(b.uuid);
    const before = await entries();

    const dry = await undo(note, b.id, {}, true);
    expect(dry.dryRun).toBe(true);
    expect(flat(dry.mirrorLines)).toEqual(['1135 320.0000 -', '2110 - 2320.0000', '6100 2000.0000 -']);
    expect(await entries()).toBe(before);
    expect(await billRow(b.id)).toEqual({ status: 'posted', due: '6960.0000' });

    await expect(undo(note, b.id, { reason: '  ' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(undo(uuidv4(), b.id)).rejects.toMatchObject(refusedBy('vendor_credit.unapply.no_standing_note'));
    await expect(undo(note, b.id, { date: '2026-09-09' })).rejects.toMatchObject(refusedBy('vendor_credit.unapply.before_note'));
    await expect(undo(note, b.id, { date: '2999-01-01' })).rejects.toMatchObject(refusedBy('vendor_credit.unapply.future_date'));
    const sibling = await crearEntidadHermana(f);
    await expect(undo(note, b.id, { entityId: sibling.entityId })).rejects.toMatchObject({ statusCode: 404 });
    expect(await entries()).toBe(before);
    expect(await billRow(b.id)).toEqual({ status: 'posted', due: '6960.0000' });

    await undo(note, b.id);
    const after = await entries();
    await expect(undo(note, b.id)).rejects.toMatchObject(refusedBy('vendor_credit.unapply.no_standing_note'));
    expect(await entries()).toBe(after);
    expect(await billRow(b.id)).toEqual({ status: 'posted', due: '9280.0000' });
  }, 90_000);
});

describe('the leaf', () => {
  it('without --reason it is a usage error and writes nothing; with it, it asks, undoes and prints its receipt; --json carries the same', async () => {
    const b = await inboxBill();
    const note = await noteOn(b.uuid);
    const before = await entries();
    const bare = await cli(note, '--bill', b.id, '--yes');
    expect(bare.usage).toBe('commander.missingMandatoryOptionValue');
    expect(await entries()).toBe(before);

    const dry = await cli(note, '--bill', b.id, '--reason', REASON, '--date', DAY, '--dry-run');
    expect(dry.errors).toEqual([]);
    expect(dry.exitCode).toBe(0);
    expect(dry.out).toContain('Would undo');
    expect(await entries()).toBe(before);

    const done = await cli(note, '--bill', b.id, '--reason', REASON, '--date', DAY);
    expect(done.errors).toEqual([]);
    expect(done.exitCode).toBe(0);
    expect(done.asked).toHaveLength(1);
    expect(done.asked[0]).toContain(note);
    expect(done.out).toMatch(/undone .* 6,?960\.00 → 9,?280\.00/);
    expect(await billRow(b.id)).toEqual({ status: 'posted', due: '9280.0000' });

    const other = await inboxBill();
    const second = await noteOn(other.uuid);
    const json = await cli(second, '--bill', other.id, '--reason', REASON, '--date', DAY, '--yes', '--json');
    expect(json.exitCode).toBe(0);
    expect((JSON.parse(json.out) as { rows: unknown[] }).rows).toMatchObject([{ note: second, due_before: '6960.00', due_after: '9280.00', mirror_date: DAY, dry_run: false }]);
  }, 90_000);
});
