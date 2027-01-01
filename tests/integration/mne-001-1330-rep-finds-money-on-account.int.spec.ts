import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, saldoDe, type Fixture } from './helpers/tenant-fixture.js';
import { repXml } from './helpers/rep-xml.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import {
  applyCustomerPayment, applyVendorPayment, recordCustomerPayment, recordVendorPayment, unapplyCustomerPayment,
} from '../../src/services/payments/payment-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { reprocesarREPsAparcados } from '../../src/services/xml-ingestion/rep-pendientes.js';

// ============================================================
// MNE-001-1330 (#1529) · A REP CREATES NO SECOND PAYMENT WHEN ITS MONEY IS
// ALREADY ON FILE, ON ACCOUNT. The linkage only looked at payments applied to
// the documents of the REP, so a receipt left on account did not show and
// another was born: one deposit of 1,160.00 read 2,320.00 in the bank.
//
// It waits, names every payment that could be it and proposes applying it. It
// links none by itself: two payments of one amount in one week can be two.
//
// Hand figures: 1,000.00 + 160.00 = 1,160.00. Every party is synthetic.
// ============================================================

let f: Fixture;
const service = new PreRegistrationService();

type Side = 'customer' | 'vendor';
interface Case { side: Side; party: string; document: { id: string; cfdiUuid: string } }

const SIDES = {
  customer: { table: 'customer_payments', record: recordCustomerPayment, sign: 1, verb: 'receipt apply' },
  vendor: { table: 'vendor_payments', record: recordVendorPayment, sign: -1, verb: 'payment apply' },
} as const;

/** A new counterparty with one open document of 1,160.00 of 1 July. */
async function open(side: Side): Promise<Case> {
  const [party, id, cfdiUuid, line] = [uuidv4(), uuidv4(), uuidv4(), uuidv4()];
  const tag = id.slice(0, 8);
  if (side === 'customer') {
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
       VALUES ($1,$2,$3,'Cliente 1330','DDD040404DD4','rfc','MXN',$4)`, [party, f.entityId, `C-${tag}`, f.userId]);
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
         amount_paid, currency_code, invoice_date, due_date, status, cfdi_uuid, created_by)
       VALUES ($1,$2,$3,$4,1000.00,160.00,1160.00,1160.00,0,'MXN','2026-07-01','2026-07-01','sent',$5,$6)`,
      [id, f.entityId, `INV-${tag}`, party, cfdiUuid, f.userId]);
    return { side, party, document: { id, cfdiUuid } };
  }
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Proveedor 1330','CCC030303CC3','rfc','MXN',$4)`, [party, f.entityId, `V-${tag}`, f.userId]);
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$5,1000.00,160.00,1160.00,1160.00,0,'MXN','2026-07-01','2026-07-01','draft',$6,$7)`,
    [id, f.entityId, `BILL-${tag}`, party, `F-${tag}`, f.userId, cfdiUuid]);
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,1000.00,1000.00,160.00,1160.00)`, [line, id, f.cuentas['6100']]);
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { side, party, document: { id, cfdiUuid } };
}

/** Money already recorded, of `amount` on `day`, with `applied` of it on a document of its own and the rest on account. */
async function onFile(c: Case, amount: string, day = '2026-07-10', applied?: string) {
  const other = applied ? await documentOf(c, applied) : undefined;
  const { paymentId } = await SIDES[c.side].record({
    entityId: f.entityId, counterpartyId: c.party, paymentAmount: amount, paymentDate: day, paymentMethod: 'spei',
    applications: other && applied ? [{ documentId: other, amountApplied: applied }] : [], onAccount: true,
  }, f.userId);
  const number = (await query<{ n: string }>(
    `SELECT payment_number AS n FROM ${SIDES[c.side].table} WHERE id = $1`, [paymentId])).rows[0].n;
  return { id: paymentId, number };
}
/** Another open document of the same counterparty, for `total` with no VAT. */
async function documentOf(c: Case, total: string): Promise<string> {
  const id = uuidv4();
  if (c.side === 'customer') {
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
         amount_paid, currency_code, invoice_date, due_date, status, created_by)
       VALUES ($1,$2,$3,$4,$5,0,$5,$5,0,'MXN','2026-07-01','2026-07-01','sent',$6)`,
      [id, f.entityId, `INV-${id.slice(0, 8)}`, c.party, total, f.userId]);
    return id;
  }
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,0,$6,$6,0,'MXN','2026-07-01','2026-07-01','draft',$7)`,
    [id, f.entityId, `BILL-${id.slice(0, 8)}`, c.party, `F-${id.slice(0, 8)}`, total, f.userId]);
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,$4,$4,0,$4)`, [uuidv4(), id, f.cuentas['6100'], total]);
  await approveBill(id, f.userId, { entityId: f.entityId });
  return id;
}

/** The REP of 1,160.00 paid on 10 July, through the inbox. */
async function rep(c: Case) {
  const parties = c.side === 'customer' ? { issuerRfc: 'XAXX010101000', receiverRfc: 'DDD040404DD4' } : { issuerRfc: 'CCC030303CC3' };
  const xml = repXml({ cfdiUuid: c.document.cfdiUuid, total: '1160.00', iva: 160 }, uuidv4(),
    { date: new Date('2026-07-10T12:00:00Z'), ...parties });
  const { preRegistration } = await service.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  await service.processToAccounting(preRegistration, f.userId).catch(() => undefined);
  return { id: preRegistration.id as string, ...(await state(preRegistration.id as string)) };
}
const state = async (id: string) => (await query<{ status: string; reason: string | null }>(
  `SELECT CASE WHEN status = 'draft' THEN validation_status ELSE status END AS status, error_message AS reason
     FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];

/** The payments of the counterparty: how many, and how many carry a REP. */
const payments = async (c: Case) => (await query<{ n: number; linked: number }>(
  `SELECT count(*)::int AS n, count(cfdi_uuid)::int AS linked FROM ${SIDES[c.side].table}
    WHERE entity_id = $1 AND ${c.side}_id = $2`, [f.entityId, c.party])).rows[0];
const bank = () => saldoDe(f.cuentas['1111'], f.periodos[7]).then((x) => Number(x.toFixed(2)));

let start: number;
beforeAll(async () => {
  f = await crearInquilino('MNE-001-1330 money on account', { runningYearOpen: true });
}, 180_000);
beforeEach(async () => { start = await bank(); });
afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe.each<Side>(['customer', 'vendor'])('%s side', (side) => {
  /** What the bank moved since the test began, as money in for a customer and out for a vendor. */
  const moved = async () => ((await bank()) - start) * SIDES[side].sign;

  it('1,160.00 on account of the same day: it waits, names the payment and proposes applying it; the bank keeps 1,160.00', async () => {
    const c = await open(side);
    const p = await onFile(c, '1160.00');
    const r = await rep(c);
    expect(r.status).toBe('needs_review');
    expect(r.reason).toContain(p.number);
    expect(r.reason).toContain(SIDES[side].verb);
    expect(await payments(c)).toEqual({ n: 1, linked: 0 });
    expect(await moved()).toBe(1160);
  }, 60_000);

  it('2,000.00 with 1,160.00 not applied: it waits; applied to its document, `rep reconcile` links it and moves no money', async () => {
    const c = await open(side);
    const p = await onFile(c, '2000.00', '2026-07-08', '840.00');
    const r = await rep(c);
    expect(r.status).toBe('needs_review');
    expect(r.reason).toContain(p.number);
    expect(await moved()).toBe(2000);
    await (side === 'customer' ? applyCustomerPayment : applyVendorPayment)(
      f.entityId, p.id, [{ documentId: c.document.id, amountApplied: '1160.00' }], f.userId);
    await reprocesarREPsAparcados(f.entityId, f.userId);
    expect((await state(r.id)).status).toBe('completed');
    expect(await payments(c)).toEqual({ n: 1, linked: 1 });
    expect(await moved()).toBe(2000);
  }, 90_000);

  it('only 500.00 not applied: it creates its own, as before', async () => {
    const c = await open(side);
    await onFile(c, '1500.00', '2026-07-10', '1000.00');
    expect((await rep(c)).status).toBe('completed');
    expect(await payments(c)).toEqual({ n: 2, linked: 1 });
    expect(await moved()).toBe(2660);
  }, 60_000);

  it('two equal ones: both are named', async () => {
    const c = await open(side);
    const [one, two] = [await onFile(c, '1160.00'), await onFile(c, '1160.00', '2026-07-12')];
    const r = await rep(c);
    expect(r.status).toBe('needs_review');
    expect(r.reason).toContain(one.number);
    expect(r.reason).toContain(two.number);
  }, 60_000);

  it('out of the window, or of another counterparty: it creates its own, as before', async () => {
    const c = await open(side);
    await onFile(c, '1160.00', '2026-07-14');
    await onFile(await open(side), '1160.00');
    expect((await rep(c)).status).toBe('completed');
    expect(await payments(c)).toEqual({ n: 2, linked: 1 });
  }, 60_000);
});

it('a credit a vendor credit note left moved no money: it is not the payment of the REP, which creates its own', async () => {
  const c = await open('vendor');
  await query(
    `INSERT INTO vendor_payments (id, entity_id, payment_number, vendor_id, payment_amount, currency_code, payment_method,
       payment_date, status, credit_note_uuid, credit_note_bill_id, created_by)
     VALUES ($1,$2,'VC-1330',$3,1160.00,'MXN','vendor_credit','2026-07-10','completed',$4,$5,$6)`,
    [uuidv4(), f.entityId, c.party, uuidv4(), await documentOf(c, '1160.00'), f.userId]);
  expect((await rep(c)).status).toBe('completed');
  expect(await payments(c)).toEqual({ n: 2, linked: 1 });
}, 60_000);

it('a receipt whose application was undone is on account again: the REP waits instead of linking it to an open invoice', async () => {
  const c = await open('customer');
  const { paymentId } = await recordCustomerPayment({
    entityId: f.entityId, counterpartyId: c.party, paymentAmount: '1160.00', paymentDate: '2026-07-10', paymentMethod: 'spei',
    applications: [{ documentId: c.document.id, amountApplied: '1160.00' }],
  }, f.userId);
  await unapplyCustomerPayment(f.entityId, paymentId, { invoiceId: c.document.id, reason: 'Aplicado por error', date: '2026-07-10' }, f.userId);
  const r = await rep(c);
  expect(r.status).toBe('needs_review');
  expect(await payments(c)).toEqual({ n: 1, linked: 0 });
}, 60_000);
