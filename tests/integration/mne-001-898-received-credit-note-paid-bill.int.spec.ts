import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { getVendorById } from '../../src/services/ap/vendor-service.js';
import { unapplyReceivedCreditNote } from '../../src/services/ap/vendor-credit-unapply.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { applyVendorPayment, recordVendorPayment, reverseVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { completePaymentTrace } from '../../src/services/payments/payment-trace-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { getAgedPayables } from '../../src/services/reporting/report-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-898 (#1074, part 2) · A RECEIVED CREDIT NOTE ON A BILL ALREADY PAID
//
// The bills are the fixture PPD rewritten to 1,160.00 (1,000.00 + 160.00) of
// 20 August 2026, posted from the inbox and paid on the 31st, so their 160.00
// of VAT is in 1130. A note of 116.00 (100.00 + 16.00) of 10 September lowers
// no payable. Hand figures:
//
//   the note              DR 1150 116.00 / CR 1130 16.00 · CR 6100 100.00
//   applied to a bill B   DR 2110 116.00 · DR 1130 16.00 / CR 1150 116.00 · CR 1135 16.00
//
// so September credits 16.00 less, and October, when the balance extinguishes
// 116.00 of B, 16.00 more (LIVA arts. 7o., third paragraph, and 1o.-B).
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
let vendorId: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;
const upload = (xml: string) => svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
const post = (pre: Row) => svc.processToAccounting(pre, f.userId);

/** A bill of 1,160.00 of 20 August under a fresh UUID, posted from the inbox. */
async function bill(): Promise<Bill> {
  const uuid = uuidv4().toUpperCase();
  const up = await upload(BILL.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`));
  const posted = (await post(up.preRegistration)).bill as { id: string; bill_number: string };
  return { id: posted.id, uuid, number: posted.bill_number };
}
const pay = (b: Bill, amount: string, paymentMethod = 'spei', extra: Row = {}) => recordVendorPayment(
  { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: '2026-08-31', paymentMethod,
    applications: [{ documentId: b.id, amountApplied: amount, discountAmount: '0' }], ...extra } as never,
  f.userId
);
const paidBill = async (): Promise<Bill> => {
  const b = await bill();
  await pay(b, '1160.00');
  return b;
};

/** The golden note from the bills' vendor, `subtotal` + `vat` = `total`, on the bill, dated 2026-09-10. */
async function note(b: Bill, [total, subtotal, vat] = ['116.00', '100.00', '16.00']) {
  const uuid = uuidv4().toUpperCase();
  const up = await upload(NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid).replace(RELATED, `<cfdi:CfdiRelacionado UUID="${b.uuid}"/>`)
    .replaceAll('2320.00', total).replaceAll('2000.00', subtotal).replaceAll('"320.00"', `"${vat}"`)
    .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', '2026-09-10'));
  return { uuid, pre: up.preRegistration as Row };
}
const posted = async (b: Bill, amounts?: string[]) => {
  const n = await note(b, amounts as [string, string, string]);
  await post(n.pre);
  return n;
};

const LINES = `(SELECT array_agg(a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2)
                                 ORDER BY a.code COLLATE "C") FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
                 WHERE l.journal_entry_id = je.id)`;
const entriesOf = async (noteUuid: string) => (await rows<{ lines: string[] }>(
  `SELECT ${LINES} AS lines FROM journal_entries je
    WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_type = 'vendor_credit_note' AND je.reference = $2`, [f.entityId, noteUuid]
)).map((r) => r.lines);
const linesOf = async (entryId: string) =>
  (await rows<{ lines: string[] }>(`SELECT ${LINES} AS lines FROM journal_entries je WHERE je.id = $1 AND je.entity_id = $2`, [entryId, f.entityId]))[0].lines;
const balanceOf = async (b: Bill) =>
  (await rows(`SELECT status, amount_due::numeric(19,2)::text AS due FROM bills WHERE id = $1 AND entity_id = $2`, [b.id, f.entityId]))[0];
const creditOf = async (noteUuid: string) => (await rows<{ id: string; number: string; amount: string; status: string; day: string }>(
  `SELECT id, payment_number AS number, payment_amount::numeric(19,2)::text AS amount, status, payment_date::text AS day
     FROM vendor_payments WHERE entity_id = $1 AND credit_note_uuid = $2`, [f.entityId, noteUuid]
));
/** What 1150 holds over the whole ledger, debit positive. */
const onAccount = async () => (await rows<{ s: string }>(
  `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS s
     FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
    WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = '1150'`, [f.entityId]
))[0].s;
const credited = async (month: number) => {
  const at = { tenantId: f.tenantId, entityId: f.entityId };
  const diot = await construirDiot({ ...at, anio: 2026, mes: month });
  const paper = await buildIvaWorkpaper({ ...at, year: 2026, month });
  return {
    vat: [diot.totales.ivaAcreditablePagado, paper.figures.creditable.tasa16.iva, paper.ledger.iva_acreditable].map((v) => Number(v)),
    codes: [...diot.hallazgos, ...paper.findings].map((h) => h.codigo),
  };
};
const heldFor = async (n: { pre: Row }): Promise<string> => {
  await expect(post(n.pre)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
  return (await rows<{ error_message: string }>(`SELECT error_message FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [n.pre.id, f.entityId]))[0].error_message;
};
const undo = (b: Bill, uuid: string, date: string) =>
  unapplyReceivedCreditNote(f.entityId, { note: uuid, billId: b.id, reason: 'the vendor cancelled it', date }, f.userId);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-898 received credit note on a paid bill');
  const [{ email }] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'lineas_factura_desde', 'conceptos_cfdi', email);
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

describe('a note of 116.00 on a bill of 1,160.00 paid in full', () => {
  let a: Bill;
  let b: Bill;
  let n: { uuid: string; pre: Row };
  let credit: { id: string; number: string };

  it('leaves 116.00 in the entity\'s favour, takes 16.00 out of 1130 and leaves the bill paid', async () => {
    a = await paidBill();
    n = await posted(a);
    expect(await entriesOf(n.uuid)).toEqual([['1130 0.00/16.00', '1150 116.00/0.00', '6100 0.00/100.00']]);
    expect(await balanceOf(a)).toEqual({ status: 'paid', due: '0.00' });
    const found = await creditOf(n.uuid);
    expect(found).toEqual([{ id: expect.any(String), number: expect.stringMatching(/^VCR-2026-\d{5}$/), amount: '116.00', status: 'completed', day: '2026-09-10' }]);
    credit = found[0];
    expect(await apReconcile(f.entityId)).toMatchObject({ cuadra: true, partidas: [] });
  }, 120_000);

  it('run again, it is refused and writes nothing', async () => {
    await expect(post(n.pre)).rejects.toMatchObject({ messageKey: { key: 'inbox.process.completed' } });
    expect(await entriesOf(n.uuid)).toHaveLength(1);
    expect(await creditOf(n.uuid)).toHaveLength(1);
  }, 60_000);

  it('the payables aging shows it beside the bills, never off their total; the vendor was paid 1,160.00 and no more', async () => {
    const aging = await getAgedPayables(f.entityId, { asOfDate: '2026-12-01', scale: 2 });
    expect(aging).toMatchObject({ rows: [], total_book_amount_due: '0.00', total_vendor_credits: '116.00' });
    expect(aging.vendor_credits).toMatchObject([{ credit_number: credit.number, credit_note_uuid: n.uuid, bill_number: a.number, amount_left: '116.0000' }]);
    const dayBefore = await getAgedPayables(f.entityId, { asOfDate: '2026-09-09', reconstruct: true, scale: 2 });
    expect(dayBefore.vendor_credits).toEqual([]);
    const { activity } = await getVendorById(vendorId, { tenantId: f.tenantId, entityId: f.entityId } as never, { includeActivity: true }) as { activity: Row };
    expect([activity.payment_count, Number(activity.paid)]).toEqual(['1', 1160]);
  }, 60_000);

  it('September credits 16.00 less in the DIOT, the IVA paper and 1130', async () => {
    const september = await credited(9);
    expect(september.vat).toEqual([-16, -16, -16]);
    expect(september.codes).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    expect(september.codes).not.toContain('DIOT-CREDIT-NOTE-ON-PAID-BILL');
  }, 120_000);

  it('it is no payment: it cannot be reversed as one, nor given a cheque', async () => {
    await expect(reverseVendorPayment(f.entityId, credit.id, { reason: 'x' }, f.userId))
      .rejects.toMatchObject({ messageKey: { key: 'payment.reverse.vendor_credit', params: { note: n.uuid, bill: a.number } } });
    await expect(completePaymentTrace(f.entityId, 'vendor', credit.id, { checkNumber: '12' }, 'x', f.userId))
      .rejects.toMatchObject({ messageKey: { key: 'payment.trace.vendor_credit' } });
  }, 60_000);

  it('applied to another bill of the vendor in October, it settles 116.00 of it and credits its 16.00 of VAT that month', async () => {
    b = await bill();
    const act = await applyVendorPayment(f.entityId, credit.id, [{ documentId: b.id, amountApplied: '116.00' }], f.userId, { date: '2026-10-05' });
    expect(await linesOf(act.journalEntry!.id)).toEqual(['1130 16.00/0.00', '1135 0.00/16.00', '1150 0.00/116.00', '2110 116.00/0.00']);
    expect(await balanceOf(b)).toEqual({ status: 'partially_paid', due: '1044.00' });
    expect(await onAccount()).toBe('0.00');
    const october = await credited(10);
    expect(october.vat).toEqual([16, 16, 16]);
    expect(october.codes).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    expect((await getAgedPayables(f.entityId, { asOfDate: '2026-12-01' })).vendor_credits).toEqual([]);
    const september = await getAgedPayables(f.entityId, { asOfDate: '2026-09-30', reconstruct: true });
    expect(september.vendor_credits).toMatchObject([{ credit_number: credit.number, amount_left: '116.0000' }]);
    expect(await apReconcile(f.entityId)).toMatchObject({ cuadra: true });
  }, 120_000);

  it('its note is undone only once the balance is off that bill, and not before that day', async () => {
    await expect(undo(a, n.uuid, '2026-10-20')).rejects.toMatchObject({
      messageKey: { key: 'vendor_credit.unapply.credit_applied', params: { credit: credit.number, bills: b.number } },
    });
    await unapplyVendorPayment(f.entityId, credit.id, { billId: b.id, reason: 'wrong bill', date: '2026-10-15' }, f.userId);
    expect(await onAccount()).toBe('116.00');
    await expect(undo(a, n.uuid, '2026-10-14')).rejects.toMatchObject({ messageKey: { key: 'vendor_credit.unapply.before_credit_undo' } });
    const undone = await undo(a, n.uuid, '2026-10-20');
    expect(undone).toMatchObject({ amount: '0.00', dueBefore: '0.00', dueAfter: '0.00', status: 'paid', credit: { number: credit.number, amount: '116.00' } });
    expect(await linesOf(undone.mirror.id)).toEqual(['1130 16.00/0.00', '1150 0.00/116.00', '6100 100.00/0.00']);
    expect(await creditOf(n.uuid)).toMatchObject([{ status: 'reversed' }]);
    expect(await balanceOf(a)).toEqual({ status: 'paid', due: '0.00' });
    expect(await onAccount()).toBe('0.00');
    await expect(undo(a, n.uuid, '2026-10-20')).rejects.toMatchObject({ messageKey: { key: 'vendor_credit.unapply.no_standing_note' } });
  }, 120_000);

  it('when the paid bill\'s own payment is taken off it, the credit stands and settles that same bill', async () => {
    const c = await bill();
    const paid = await pay(c, '1160.00');
    const again = await posted(c);
    const [left] = await creditOf(again.uuid);
    await unapplyVendorPayment(f.entityId, paid.paymentId, { billId: c.id, reason: 'wrong bill', date: '2026-10-21' }, f.userId);
    expect(await balanceOf(c)).toEqual({ status: 'approved', due: '1160.00' });
    const own = await applyVendorPayment(f.entityId, left.id, [{ documentId: c.id, amountApplied: '116.00' }], f.userId, { date: '2026-10-22' });
    expect(await linesOf(own.journalEntry!.id)).toEqual(['1130 16.00/0.00', '1135 0.00/16.00', '1150 0.00/116.00', '2110 116.00/0.00']);
    await applyVendorPayment(f.entityId, paid.paymentId, [{ documentId: c.id, amountApplied: '1044.00' }], f.userId, { date: '2026-10-22' });
    expect(await balanceOf(c)).toEqual({ status: 'paid', due: '0.00' });
    const [vat] = await rows<{ parked: string }>(
      `SELECT SUM(pa.iva_reclass_amount) FILTER (WHERE pa.unapplied_at IS NULL)::numeric(19,2)::text AS parked FROM payment_applications pa WHERE pa.bill_id = $1`, [c.id]
    );
    expect(vat.parked).toBe('160.00');
  }, 120_000);
});

describe('a bill paid in part, and what a note cannot give back', () => {
  it('500.00 paid and a note of 800.40: 660.00 settles the bill and 140.40 stays in the entity\'s favour; 1135 empties first', async () => {
    const b = await bill();
    await pay(b, '500.00');
    const n = await posted(b, ['800.40', '690.00', '110.40']);
    expect(await entriesOf(n.uuid)).toEqual([['1130 0.00/19.37', '1135 0.00/91.03', '1150 140.40/0.00', '2110 660.00/0.00', '6100 0.00/690.00']]);
    expect(await balanceOf(b)).toEqual({ status: 'paid', due: '0.00' });
    expect(await creditOf(n.uuid)).toMatchObject([{ amount: '140.40', status: 'completed' }]);
    expect(await apReconcile(f.entityId)).toMatchObject({ cuadra: true });
    const undone = await undo(b, n.uuid, '2026-10-20');
    expect(undone).toMatchObject({ amount: '660.00', dueAfter: '660.00', status: 'partially_paid', credit: { amount: '140.40' } });
  }, 120_000);

  it('two notes give back at most what was paid: the second waits with the figures', async () => {
    const b = await paidBill();
    await posted(b, ['928.00', '800.00', '128.00']);
    expect(await heldFor(await note(b, ['348.00', '300.00', '48.00'])))
      .toMatch(/is for 348\.00\. Bill .* owes 0\.00, and 1160\.00 was paid of it, of which earlier notes gave back 928\.00/);
    const last = await posted(b, ['232.00', '200.00', '32.00']);
    expect(await entriesOf(last.uuid)).toEqual([['1130 0.00/32.00', '1150 232.00/0.00', '6100 0.00/200.00']]);
  }, 120_000);

  it('a bill settled by a note and never paid has nothing to give back: it waits', async () => {
    const b = await bill();
    await posted(b, ['1160.00', '1000.00', '160.00']);
    expect(await heldFor(await note(b))).toMatch(new RegExp(`Bill ${b.number} is "paid"`));
  }, 120_000);

  it('a cheque the bank has not cashed credited no VAT yet: the note waits naming the payment', async () => {
    const b = await bill();
    const uncleared = await pay(b, '1160.00', 'check', { checkNumber: '1001' });
    expect(await heldFor(await note(b))).toContain(`mnemosine bank check reconcile ${uncleared.paymentNumber}`);
    expect(await balanceOf(b)).toEqual({ status: 'paid', due: '0.00' });
  }, 120_000);
});
