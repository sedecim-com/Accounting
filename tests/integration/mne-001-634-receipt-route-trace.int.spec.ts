import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { t, type TranslationKey } from '../../src/i18n/index.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';

// ============================================================
// MNE-001-634 (#612) · POST /v1/invoices/:id/payments TAKES THE PAYER'S TRACE.
//
// `receipt record` captures the cheque number and the customer's bank, account
// and foreign bank (#611); the route dropped them as unknown keys, so a client
// that sent them got a 201 and a receipt the vouchers file then named. Here
// the route takes the four fields, stores them through recordCustomerPayment,
// refuses them by the service's own keys, and refuses a field it does not
// know instead of dropping it. One case per field; every party is synthetic.
//
// MNE-001-1187 (#1394) · The body also declared `amount`, `reference` and
// `notes`, which nothing read: a receipt sent with `reference` answered 201 and
// was stored without it. Each is refused by key, naming the field that is read.
// ============================================================

const DAY = '2026-07-15';
const PAYER_ACCOUNT = '002180009876543210';

let f: Fixture;
let server: Servidor;
let customerId: string;

/** An issued invoice of 200.00 + 16 % IVA to «Cliente Puntual SA»: it owes 232.00. */
async function issuedInvoice(): Promise<{ id: string; total: string }> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: DAY, due_date: DAY, currency_code: 'MXN',
    cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: '200.00', tax_rate: '16.0000' }],
    created_by: f.userId,
  });
  const issued = await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return { id: issued.invoice.id, total: new Decimal('200.00').times('1.16').toFixed(2) };
}

const collect = (invoiceId: string, method: string, extra: Record<string, unknown>) =>
  pedir(server, 'POST', `/v1/invoices/${invoiceId}/payments`, {
    payment_date: DAY, payment_amount: '232.00', payment_method: method, ...extra,
  }, { 'Idempotency-Key': uuidv4(), 'Accept-Language': 'en' });

async function traceOf(paymentNumber: string) {
  return (await query<Record<string, string | null>>(
    `SELECT payment_method, check_number, banco_origen_sat, cuenta_origen, banco_origen_extranjero
       FROM customer_payments WHERE entity_id = $1 AND payment_number = $2`, [f.entityId, paymentNumber]
  )).rows[0];
}

async function receipts(): Promise<number> {
  return (await query<{ n: number }>('SELECT count(*)::int AS n FROM customer_payments WHERE entity_id = $1', [f.entityId])).rows[0].n;
}
async function owed(invoiceId: string): Promise<string> {
  return (await query<{ due: string }>(
    'SELECT amount_due::numeric(19,2)::text AS due FROM invoices WHERE id = $1 AND entity_id = $2', [invoiceId, f.entityId]
  )).rows[0].due;
}

/** A 201 whose receipt stored exactly `stored`. */
async function accepted(method: string, extra: Record<string, unknown>, stored: Record<string, string | null>): Promise<void> {
  const inv = await issuedInvoice();
  const r = await collect(inv.id, method, extra);
  expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(201);
  const number = (r.body as { data: { payment_number: string } }).data.payment_number;
  expect(await traceOf(number)).toEqual({
    payment_method: method, check_number: null, banco_origen_sat: null, cuenta_origen: null, banco_origen_extranjero: null,
    ...stored,
  });
  expect(await owed(inv.id)).toBe('0.00');
}

/** A 422 with `message`, and nothing written: no receipt, and the invoice still owes 232.00. */
async function refused(extra: Record<string, unknown>, message: string, method = 'spei'): Promise<void> {
  const inv = await issuedInvoice();
  const before = await receipts();
  const r = await collect(inv.id, method, extra);
  expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(422);
  const error = (r.body as { errors: Array<{ code: string; message: string }> }).errors[0];
  expect(error.code).toBe('VALIDATION_ERROR');
  expect(error.message).toBe(message);
  expect(await receipts()).toBe(before);
  expect(await owed(inv.id)).toBe(inv.total);
}

const keyed = (key: string, params: Record<string, string> = {}) => t(key as TranslationKey, params, 'en');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-634 receipt route trace');
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, currency_code, created_by)
     VALUES ($1,$2,'C-634','Cliente Puntual SA','CPU010101AB1','MXN',$3)`,
    [customerId, f.entityId, f.userId]
  );
  // The language is negotiated as src/index.ts does, so a refusal reads in the English it is compared with.
  server = await levantar([['/v1', Router().use(negotiateLocale)], ['/v1/invoices', invoicesRouter]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  await server?.cerrar();
  await drainAttestations(2000);
  await closeDatabase();
});

describe('POST /v1/invoices/:id/payments stores the payer trace receipt record captures', () => {
  it('check_number · a cheque keeps its number, the bank it is drawn on and the account', async () => {
    await accepted('check', { check_number: '4501', payer_bank: '072', payer_account: '1234567890' },
      { check_number: '4501', banco_origen_sat: '072', cuenta_origen: '1234567890' });
  }, 60_000);

  it('payer_bank and payer_account · a transfer keeps the bank and the account the customer paid from', async () => {
    await accepted('spei', { payer_bank: '002', payer_account: PAYER_ACCOUNT },
      { banco_origen_sat: '002', cuenta_origen: PAYER_ACCOUNT });
  }, 60_000);

  it('payer_foreign_bank · a transfer from a foreign bank keeps its name and no code', async () => {
    await accepted('spei', { payer_foreign_bank: 'Bank of Nowhere' }, { banco_origen_extranjero: 'Bank of Nowhere' });
  }, 60_000);
});

describe('it refuses them by the keys of receipt record, and writes nothing', () => {
  it('check_number · on a transfer', async () => {
    await refused({ check_number: '4501' },
      keyed('error.VALIDATION_ERROR.payment.cheque_on_other_method', { cheque: '4501', side: 'cliente', method: 'spei' }));
  }, 60_000);

  it('payer_bank · a code off the SAT c_Banco list', async () => {
    await refused({ payer_bank: '003' }, keyed('error.VALIDATION_ERROR.payment.payer_bank_off_list', { bank: '003' }));
  }, 60_000);

  it('payer_account · an account with no bank', async () => {
    await refused({ payer_account: PAYER_ACCOUNT }, keyed('error.VALIDATION_ERROR.payment.payer_account_without_bank'));
  }, 60_000);

  it('payer_foreign_bank · together with a national bank', async () => {
    await refused({ payer_bank: '002', payer_foreign_bank: 'Bank of Nowhere' },
      keyed('error.VALIDATION_ERROR.payment.payer_bank_both', { bank: '002', foreign: 'Bank of Nowhere', code: '999' }));
  }, 60_000);

  it('a field the route does not know is refused naming it, never dropped', async () => {
    await refused({ cheque_number: '4501' }, "Invalid request body: <root>: Unrecognized key(s) in object: 'cheque_number'", 'check');
  }, 60_000);
});

describe('MNE-001-1187 · it refuses the three fields it published and never read, and writes nothing', () => {
  const NOT_READ = 'error.VALIDATION_ERROR.invoice_payment.not_read';
  it.each([
    ['amount', '232.00', 'payment_amount'],
    ['reference', 'SPEI-77', 'reference_number'],
  ])('%s · names the field the route reads', async (field, value, read) => {
    await refused({ [field]: value }, `Invalid request body: ${field}: ${keyed(NOT_READ, { field, read })}`);
  }, 60_000);

  it('notes · says the receipt keeps none', async () => {
    await refused({ notes: 'paid at the counter' }, `Invalid request body: notes: ${keyed(`${NOT_READ}.notes`)}`);
  }, 60_000);

  it('the three together are named at once, also without the field that is read', async () => {
    const inv = await issuedInvoice();
    const r = await pedir(server, 'POST', `/v1/invoices/${inv.id}/payments`,
      { payment_date: DAY, payment_method: 'spei', amount: '232.00', reference: 'SPEI-77', notes: 'x' },
      { 'Idempotency-Key': uuidv4(), 'Accept-Language': 'es' });
    expect(r.status).toBe(422);
    const { message } = (r.body as { errors: Array<{ message: string }> }).errors[0];
    for (const word of ['amount', 'payment_amount', 'reference', 'reference_number', 'notes']) expect(message).toContain(word);
    expect(message).toContain('no lee');
    expect(await owed(inv.id)).toBe(inv.total);
  }, 60_000);

  it('reference_number · is still stored', async () => {
    const inv = await issuedInvoice();
    const r = await collect(inv.id, 'spei', { reference_number: 'SPEI-77' });
    expect(r.status).toBe(201);
    const number = (r.body as { data: { payment_number: string } }).data.payment_number;
    const stored = await query<{ reference_number: string }>(
      'SELECT reference_number FROM customer_payments WHERE entity_id = $1 AND payment_number = $2', [f.entityId, number]);
    expect(stored.rows).toEqual([{ reference_number: 'SPEI-77' }]);
  }, 60_000);
});
