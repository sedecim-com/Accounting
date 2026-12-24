import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { anotherFirmRecords } from './helpers/another-firms-rates.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { issueInvoice } from '../../src/services/ar/invoice-service.js';
import { recordCustomerPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { ValidationError } from '../../src/utils/errors.js';
import { t } from '../../src/i18n/index.js';
import billsRouter from '../../src/api/rest/routes/bills.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';

// ============================================================
// MNE-001-1159 (#1066) · A RECEIPT OR A PAYMENT WITH NO DECLARED CURRENCY
// SETTLES DOCUMENTS OF ONE CURRENCY.
//
// A payment is an amount in one currency and each document is settled in its
// own, at its own rate (NIF B-15). With no currency in the call, the check
// compared each document with itself, and the payment took the first
// document's currency: a peso document first settled a dollar one as if its
// dollars were pesos. POST /v1/bills/payments never passes a currency, so the
// gap was reachable by REST. Now the call is refused by key before anything is
// written, naming each document and its currency. Every party is synthetic.
// ============================================================

const DOC_DAY = '2026-07-01';
const DAY = '2026-07-15';

let f: Fixture;
let server: Servidor;
let customerId: string;
let vendorId: string;

apartarCatalogos('exchange_rates');

type Doc = { id: string; number: string; currency: string };

/** An invoice of `subtotal` + `iva` in `currency` for the customer, issued on DOC_DAY (USD at the published 18.00). */
async function issuedInvoice(subtotal: string, iva: string, currency: string): Promise<Doc> {
  const id = uuidv4();
  const number = `INV-1159-${id.slice(0, 8)}`;
  const total = (Number(subtotal) + Number(iva)).toFixed(2);
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
       total_amount, amount_due, currency_code, exchange_rate, invoice_date, due_date, status, terms, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,'1.0000000000',$9,$9,'draft','PPD',$10)`,
    [id, f.entityId, number, customerId, subtotal, iva, total, currency, DOC_DAY, f.userId]
  );
  await query(
    `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price,
       revenue_account_id, tax_amount, line_amount, total_amount, tipo_factor, tax_rate)
     VALUES ($1,$2,1,'Servicio',1,$3,$4,$5,$3,$6, 'tasa', CASE WHEN $5::numeric > 0 THEN 16 ELSE 0 END)`,
    [uuidv4(), id, subtotal, f.cuentas['4100'], iva, total]
  );
  await issueInvoice(id, f.userId, { entityId: f.entityId });
  return { id, number, currency };
}

/** A bill of `subtotal` + `iva` in `currency` from the vendor, approved on DOC_DAY (USD at 18.00). */
async function approvedBill(subtotal: string, iva: string, currency: string): Promise<Doc> {
  const id = uuidv4();
  const number = `BILL-1159-${id.slice(0, 8)}`;
  const total = (Number(subtotal) + Number(iva)).toFixed(2);
  await query(
    `INSERT INTO bills (
       id, entity_id, bill_number, vendor_id, vendor_invoice_number,
       subtotal, tax_amount, total_amount, amount_due, amount_paid,
       currency_code, exchange_rate, bill_date, due_date, status, created_by, terms, cfdi_uuid
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,0,$9,$10,$11,'2026-07-31','draft',$12,'PPD',$13)`,
    [id, f.entityId, number, vendorId, `CFDI-${id.slice(0, 8)}`,
     subtotal, iva, total, currency, currency === 'USD' ? '18.00' : '1', DOC_DAY, f.userId, uuidv4()]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Licencia de software',1,$4,$4,$5,$6)`,
    [uuidv4(), id, f.cuentas['6100'], subtotal, iva, total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, number, currency };
}

/** The list the refusal names: each document with its currency, in the caller's order. */
const named = (docs: Doc[]) => docs.map((d) => `${d.number} (${d.currency})`).join(', ');

/** What a recording leaves in the entity: receipts, payments, entries, and every document's balance. */
async function traces(docs: Doc[]) {
  const count = async (sql: string, params: unknown[]) => (await query(sql, params)).rows.length;
  return {
    receipts: await count('SELECT 1 FROM customer_payments WHERE entity_id = $1', [f.entityId]),
    payments: await count('SELECT 1 FROM vendor_payments WHERE entity_id = $1', [f.entityId]),
    entries: await count('SELECT 1 FROM journal_entries WHERE entity_id = $1', [f.entityId]),
    due: (await query<{ due: string }>(
      `SELECT amount_due::text AS due FROM invoices WHERE id = ANY($1::uuid[])
        UNION ALL SELECT amount_due::text FROM bills WHERE id = ANY($1::uuid[]) ORDER BY 1`,
      [docs.map((d) => d.id)]
    )).rows.map((r) => r.due),
  };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1159 one currency per payment');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  customerId = uuidv4();
  vendorId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-1159','Comercializadora Bimoneda SA','CBI010101AB1','rfc','USD',$3)`,
    [customerId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1159','Servicios Bimoneda SA','SBI010101AB1','rfc','USD',$3)`,
    [vendorId, f.entityId, f.userId]
  );
  // Another firm of the installation recorded its own rate for the same days (MNE-001-656).
  await anotherFirmRecords([DOC_DAY, DAY]);
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DOC_DAY, tasa: '18.0000', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DAY, tasa: '18.3000', fuente: 'dof', creadoPor: f.userId });
  // The language is negotiated as src/index.ts does, so the refusal is read in en and in es.
  server = await levantar([['/v1', Router().use(negotiateLocale)], ['/v1/bills', billsRouter]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await server?.cerrar();
  await closeDatabase();
});

describe('a receipt with no declared currency (customer side)', () => {
  const KEY = 'error.VALIDATION_ERROR.payment.invoices_in_several_currencies';
  const receipt = (docs: Doc[], extra: { counterpartyId?: string; currencyCode?: string } = {}, dryRun = false) =>
    recordCustomerPayment(
      {
        entityId: f.entityId, ...extra, paymentAmount: '200.00', paymentDate: DAY, paymentMethod: 'spei',
        applications: docs.map((d) => ({ documentId: d.id, amountApplied: '100.00' })),
      },
      f.userId, { dryRun }
    );
  const refusal = async (...args: Parameters<typeof receipt>): Promise<ValidationError> => {
    const e = await receipt(...args).then(() => null, (err: unknown) => err);
    expect(e, 'the receipt must be refused').toBeInstanceOf(ValidationError);
    return e as ValidationError;
  };

  it('R1 · a USD and a MXN invoice of one customer, in either order, with or without the customer: refused by key, naming each invoice and its currency, and nothing is written', async () => {
    const usd = await issuedInvoice('1000.00', '0.00', 'USD');
    const mxn = await issuedInvoice('1000.00', '160.00', 'MXN');
    const before = await traces([usd, mxn]);
    for (const docs of [[mxn, usd], [usd, mxn]]) {
      for (const extra of [{}, { counterpartyId: customerId }]) {
        for (const dryRun of [false, true]) {
          const e = await refusal(docs, extra, dryRun);
          expect(e.messageKey?.key).toBe(KEY);
          for (const text of [e.message, e.localized('es')]) expect(text).toContain(named(docs));
          expect(e.localized('es')).not.toBe(e.message);
        }
      }
    }
    expect(await traces([usd, mxn])).toEqual(before);
  }, 90_000);

  it('R2 · with the currency declared, an invoice in another keeps today\'s refusal', async () => {
    const usd = await issuedInvoice('1000.00', '0.00', 'USD');
    const mxn = await issuedInvoice('1000.00', '160.00', 'MXN');
    const e = await refusal([usd, mxn], { currencyCode: 'USD' });
    expect(e.messageKey?.key).toBe('error.VALIDATION_ERROR.payment.currency_mismatch');
  }, 60_000);

  it('R3 · two MXN invoices of one customer, no currency declared: recorded in pesos, as today', async () => {
    const a = await issuedInvoice('1000.00', '160.00', 'MXN');
    const b = await issuedInvoice('500.00', '80.00', 'MXN');
    const r = await receipt([a, b]);
    const row = (await query<{ currency_code: string }>(
      'SELECT currency_code FROM customer_payments WHERE id = $1 AND entity_id = $2', [r.paymentId, f.entityId]
    )).rows[0];
    expect(row.currency_code).toBe('MXN');
    expect((await traces([a, b])).due).toEqual(['1060.0000', '480.0000'].sort());
  }, 60_000);
});

describe('a payment over POST /v1/bills/payments, which never passes a currency (vendor side)', () => {
  const KEY = 'error.VALIDATION_ERROR.payment.bills_in_several_currencies';
  const payOverRest = (docs: Doc[], language: 'en' | 'es') =>
    pedir(server, 'POST', '/v1/bills/payments', {
      entity_id: f.entityId, vendor_id: vendorId, payment_amount: '200.00', payment_method: 'spei',
      payment_date: DAY, applications: docs.map((d) => ({ bill_id: d.id, amount_applied: '100.00' })),
    }, { 'Idempotency-Key': uuidv4(), 'Accept-Language': language });

  it('P1 · a USD and a MXN bill of one vendor, in either order: 422 by key in en and es, naming each bill and its currency, and nothing is written', async () => {
    const usd = await approvedBill('1000.00', '0.00', 'USD');
    const mxn = await approvedBill('1000.00', '160.00', 'MXN');
    const before = await traces([usd, mxn]);
    for (const docs of [[mxn, usd], [usd, mxn]]) {
      for (const language of ['en', 'es'] as const) {
        const r = await payOverRest(docs, language);
        expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(422);
        const error = (r.body as { errors: Array<{ code: string; message: string }> }).errors[0];
        expect(error.code).toBe('VALIDATION_ERROR');
        expect(error.message).toBe(t(KEY, { documents: named(docs) }, language));
      }
    }
    expect(await traces([usd, mxn])).toEqual(before);
  }, 90_000);

  it('P2 · two MXN bills of one vendor: recorded in pesos, as today', async () => {
    const a = await approvedBill('1000.00', '160.00', 'MXN');
    const b = await approvedBill('500.00', '80.00', 'MXN');
    const r = await payOverRest([a, b], 'en');
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(201);
    const row = (await query<{ currency_code: string }>(
      `SELECT vp.currency_code FROM vendor_payments vp JOIN payment_applications pa ON pa.payment_id = vp.id
        WHERE pa.bill_id = $1`, [a.id]
    )).rows[0];
    expect(row.currency_code).toBe('MXN');
    expect((await traces([a, b])).due).toEqual(['1060.0000', '480.0000'].sort());
  }, 60_000);
});
