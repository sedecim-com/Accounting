import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';

// ============================================================
// MNE-001-898 (#1074, part 1) · A RECEIVED CREDIT NOTE OVER SEVERAL BILLS
//
// The bills are the fixture PPD rewritten to 1,160.00 (1,000.00 + 160.00),
// posted from the inbox, so their VAT is parked in 1135. The note is the
// golden one rewritten to 232.00 (200.00 + 32.00), naming two of them. Under
// the default of `received_credit_note_spread` (hold) it waits naming both;
// under `pro_rata_by_total` each bill takes 116.00, its 16.00 of VAT out of
// 1135, in one entry per bill; under `oldest_first` the oldest bill takes all
// it owes first.
// ============================================================

const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const BILL = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml')
  .replaceAll('8000.00', '1000.00').replaceAll('9280.00', '1160.00').replaceAll('1280.00', '160.00');
const NOTE = cfdi('golden', 'cfdi', 'nota-credito-ppd.xml');
const RELATED = '<cfdi:CfdiRelacionado UUID="22B2B2B2-0002-4B02-8B02-B2B2B2B2B002"/>';
const VENDOR_RFC = 'SIN060101AB1';
const svc = new PreRegistrationService();
type Row = Record<string, unknown>;
interface Bill { id: string; uuid: string; number: string }

let f: Fixture;
let email: string;
let vendorId: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;
const upload = (xml: string) => svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
const post = (pre: Row) => svc.processToAccounting(pre, f.userId);
const policy = (key: string, value: string) => resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, value, email);

/** A bill of 1,160.00 under a fresh UUID, dated `day`, posted from the inbox. */
async function bill(day = '2026-08-20'): Promise<Bill> {
  const uuid = uuidv4().toUpperCase();
  const up = await upload(BILL.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid)
    .replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', day));
  const posted = (await post(up.preRegistration)).bill as { id: string; bill_number: string };
  return { id: posted.id, uuid, number: posted.bill_number };
}

/** The golden note from the bills' vendor, for `total` = `subtotal` + `vat`, naming every bill given, dated 2026-09-10. */
async function note(bills: Bill[], [total, subtotal, vat] = ['232.00', '200.00', '32.00']) {
  const uuid = uuidv4().toUpperCase();
  const related = bills.map((b) => `<cfdi:CfdiRelacionado UUID="${b.uuid}"/>`).join('');
  const up = await upload(NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid).replace(RELATED, related)
    .replaceAll('2320.00', total).replaceAll('2000.00', subtotal).replaceAll('"320.00"', `"${vat}"`)
    .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', '2026-09-10'));
  return { uuid, pre: up.preRegistration as Row };
}

/** The posted entries of the note, each with its bill and its lines as `code debit/credit`. */
const entriesOf = (noteUuid: string) => rows<{ source_id: string; day: string; lines: string[] }>(
  `SELECT je.source_id::text, to_char(je.entry_date, 'YYYY-MM-DD') AS day,
          (SELECT array_agg(a.code || ' ' || COALESCE(l.debit_amount, 0)::text || '/' || COALESCE(l.credit_amount, 0)::text
                            ORDER BY a.code, COALESCE(l.debit_amount, 0), COALESCE(l.credit_amount, 0))
             FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = je.id) AS lines
     FROM journal_entries je
    WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_type = 'vendor_credit_note' AND je.reference = $2
    ORDER BY je.entry_number COLLATE "C"`,
  [f.entityId, noteUuid]
);
const balanceOf = async (b: Bill) =>
  (await rows(`SELECT status, amount_due::text AS due FROM bills WHERE id = $1 AND entity_id = $2`, [b.id, f.entityId]))[0];
const waiting = async (pre: Row) =>
  (await rows(`SELECT status, validation_status, error_message FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [pre.id, f.entityId]))[0];

beforeAll(async () => {
  f = await crearInquilino('MNE-001-898 received credit note over several bills');
  email = (await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]))[0].email;
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await policy('lineas_factura_desde', 'conceptos_cfdi');
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-898', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100']]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a note of 232.00 over two unpaid bills of 1,160.00', () => {
  let a: Bill;
  let b: Bill;
  let rebate: { uuid: string; pre: Row };

  it('on hold, the default, it waits naming both bills and the key, and nothing moves', async () => {
    [a, b] = [await bill(), await bill()];
    rebate = await note([a, b]);
    await expect(post(rebate.pre)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    const held = await waiting(rebate.pre);
    expect(held).toMatchObject({ validation_status: 'needs_review' });
    expect(held.error_message).toContain(a.number);
    expect(held.error_message).toContain(b.number);
    expect(held.error_message).toMatch(/names 2 bills .*pending define received_credit_note_spread/);
    expect(await entriesOf(rebate.uuid)).toEqual([]);
    expect([await balanceOf(a), await balanceOf(b)]).toEqual([{ status: 'posted', due: '1160.0000' }, { status: 'posted', due: '1160.0000' }]);
  }, 120_000);

  it('pro_rata_by_total: each bill goes down 116.00 and 16.00 of VAT leaves 1135 for each, one entry per bill; ap reconcile ties', async () => {
    await policy('received_credit_note_spread', 'pro_rata_by_total');
    await post(rebate.pre);
    const lines = ['1135 0/16.0000', '2110 116.0000/0', '6100 0/100.0000'];
    const entries = await entriesOf(rebate.uuid);
    expect(entries.map((e) => e.source_id).sort()).toEqual([a.id, b.id].sort());
    expect(entries.map(({ day, lines: of }) => ({ day, lines: of }))).toEqual([{ day: '2026-09-10', lines }, { day: '2026-09-10', lines }]);
    expect([await balanceOf(a), await balanceOf(b)]).toEqual([{ status: 'posted', due: '1044.0000' }, { status: 'posted', due: '1044.0000' }]);
    expect(await waiting(rebate.pre)).toMatchObject({ status: 'completed' });
    expect(await apReconcile(f.entityId)).toMatchObject({ cuadra: true, partidas: [] });
  }, 120_000);

  it('run again, it is refused as processed and writes nothing; left in processing, it finds its entries', async () => {
    const before = await entriesOf(rebate.uuid);
    await expect(post(rebate.pre)).rejects.toMatchObject({ messageKey: { key: 'inbox.process.completed' } });
    await query(`UPDATE pre_registrations SET status = 'processing', updated_at = NOW() - interval '1 hour' WHERE id = $1`, [rebate.pre.id]);
    await post(rebate.pre);
    expect(await entriesOf(rebate.uuid)).toEqual(before);
    expect((await balanceOf(a)).due).toBe('1044.0000');
  }, 60_000);

  it('a payment of the 1,044.00 left releases 144.00 of VAT: 1135 holds what the bill still owes', async () => {
    const paid = await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1044.00', paymentDate: '2026-09-30', paymentMethod: 'spei',
        applications: [{ documentId: a.id, amountApplied: '1044.00', discountAmount: '0' }] },
      f.userId
    );
    const vat = await rows<{ line: string }>(
      `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::text || '/' || COALESCE(l.credit_amount, 0)::text AS line
         FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = $1 AND a.code IN ('1130', '1135') ORDER BY a.code`,
      [paid.journalEntry!.id]
    );
    expect(vat.map((r) => r.line)).toEqual(['1130 144.0000/0', '1135 0/144.0000']);
    expect(await balanceOf(a)).toEqual({ status: 'paid', due: '0.0000' });
  }, 90_000);
});

describe('oldest_first, and a bill of the list that cannot take its share', () => {
  it('a note of 1,276.00: the oldest bill takes its whole 1,160.00 and is settled, the newer one the 116.00 left', async () => {
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'received_credit_note_spread', 'it@example.test');
    await policy('received_credit_note_spread', 'oldest_first');
    const newer = await bill('2026-08-25');
    const older = await bill('2026-08-18');
    const n = await note([newer, older], ['1276.00', '1100.00', '176.00']);
    await post(n.pre);
    expect(await entriesOf(n.uuid)).toEqual([
      { source_id: older.id, day: '2026-09-10', lines: ['1135 0/160.0000', '2110 1160.0000/0', '6100 0/1000.0000'] },
      { source_id: newer.id, day: '2026-09-10', lines: ['1135 0/16.0000', '2110 116.0000/0', '6100 0/100.0000'] },
    ]);
    expect([await balanceOf(older), await balanceOf(newer)]).toEqual([{ status: 'paid', due: '0.0000' }, { status: 'posted', due: '1044.0000' }]);
  }, 120_000);

  it('one bill of the list paid and one not: it waits naming the paid one, and nothing moves on the other', async () => {
    const [paid, open] = [await bill(), await bill()];
    await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1160.00', paymentDate: '2026-08-31', paymentMethod: 'spei',
        applications: [{ documentId: paid.id, amountApplied: '1160.00', discountAmount: '0' }] },
      f.userId
    );
    const n = await note([paid, open]);
    await expect(post(n.pre)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect((await waiting(n.pre)).error_message).toMatch(new RegExp(`Bill ${paid.number} is "paid"`));
    expect(await entriesOf(n.uuid)).toEqual([]);
    expect(await balanceOf(open)).toEqual({ status: 'posted', due: '1160.0000' });
  }, 120_000);
});
