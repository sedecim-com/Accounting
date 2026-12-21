import { describe, it as vitestIt, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, bankAccountIn, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { applyVendorPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { ValidationError } from '../../src/utils/errors.js';

/**
 * Decision review #1506, first item · A foreign-currency vendor advance is not
 * applied as if its dollars were pesos.
 *
 * NIF B-15 (src/ai/docs/nif-registro.md:116, :120-121) and IFRIC 22
 * (src/ai/docs/niif-interpretaciones.md:194): the advance leaves at the rate it
 * was paid at, the payable at its bill's, and the gap is realised. Hand figures:
 * USD 1,500.00 paid at 18.50 on a USD 1,000.00 bill leaves USD 500.00 =
 * 9,250.00 on the advance; applied to a USD 500.00 bill posted at 19.00 it
 * would post DR cxp 9,500.00 · CR anticipo 9,250.00 · CR realised FX 250.00.
 * On develop before this change the application posted DR cxp 500.00 · CR
 * anticipo 500.00: the dollars, unconverted. Until the conversion is built,
 * the application is refused, naming the payment and its currency. Every party
 * is synthetic.
 */

let mx: Fixture; // books in pesos
let usd: Fixture; // books in dollars: the advance is in the functional currency
const PAID = '2026-08-15';
const APPLIED = '2026-08-20';

beforeAll(async () => {
  mx = await crearInquilino('Decision review 1506');
  await seedPolicies({ tenantId: mx.tenantId });
  usd = await crearInquilino('Decision review 1506 USD books', { moneda: 'USD' });
  await seedPolicies({ tenantId: usd.tenantId });
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

function inTenant(fx: () => Fixture) {
  return (name: string, fn: () => Promise<void>, timeout?: number) =>
    vitestIt(name, async () => { enterTenant(fx().tenantId); await fn(); }, timeout);
}

async function usdVendor(fx: Fixture): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Proveedor 1506','CCC030303CC3','rfc','USD',$4)`,
    [id, fx.entityId, `V-${id.slice(0, 8)}`, fx.userId]
  );
  return id;
}

/** An approved USD bill of `total` with no VAT, posted at `rate` (null: the books are in dollars). */
async function usdBill(fx: Fixture, vendorId: string, total: string, rate: string | null, day: string): Promise<string> {
  const id = uuidv4();
  const tag = id.slice(0, 8);
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,0,$6,$6,0,'USD',COALESCE($7::numeric, 1.0),$8,$8,'draft',$9)`,
    [id, fx.entityId, `BILL-${tag}`, vendorId, `INV-${tag}`, total, rate, day, fx.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,$4,$4,0,$4)`,
    [uuidv4(), id, fx.cuentas['6100'], total]
  );
  await approveBill(id, fx.userId, { entityId: fx.entityId });
  return id;
}

/** The lines of an entry on one role's account: `DR|CR amount` and, when kept, `currency foreign @ rate`. */
async function linesOn(fx: Fixture, entryId: string, role: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT CASE WHEN COALESCE(l.debit_amount, 0) > 0 THEN 'DR ' || l.debit_amount::numeric(19,2)
                 ELSE 'CR ' || l.credit_amount::numeric(19,2) END ||
            COALESCE(' ' || l.currency_code || ' ' || COALESCE(l.foreign_debit, l.foreign_credit)::numeric(19,2)
                     || ' @ ' || l.exchange_rate::numeric(19,2), '') AS line
       FROM journal_entry_lines l WHERE l.journal_entry_id = $1 AND l.account_id = $2
      ORDER BY l.line_number`,
    [entryId, fx.roles[role]]
  );
  return rows.map((r) => r.line);
}

/** Every line of an entry, by account code, for the message of a failed expectation. */
async function entryLines(entryId: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || CASE WHEN COALESCE(l.debit_amount, 0) > 0 THEN 'DR ' || l.debit_amount::numeric(19,2)
                                  ELSE 'CR ' || l.credit_amount::numeric(19,2) END AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
    [entryId]
  );
  return rows.map((r) => r.line);
}

/** What the application wrote: the bill's balance, its live rows and the payment's application entries. */
async function written(fx: Fixture, paymentId: string, billId: string) {
  const due = (await query<{ due: string }>(
    'SELECT amount_due::numeric(19,2)::text AS due FROM bills WHERE id = $1', [billId]
  )).rows[0].due;
  const rows = (await query<{ n: number }>(
    'SELECT count(*)::int AS n FROM payment_applications WHERE bill_id = $1', [billId]
  )).rows[0].n;
  const entries = (await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM journal_entries
      WHERE entity_id = $1 AND source_id = $2 AND source_type = 'vendor_application'`, [fx.entityId, paymentId]
  )).rows[0].n;
  return { due, rows, entries };
}

describe('a USD advance in books kept in pesos', () => {
  const it = inTenant(() => mx);

  it('USD 1,500 at 18.50 on a USD 1,000 bill leaves USD 500 = 9,250.00 on the advance; applying it to a USD 500 bill at 19.00 is refused by name', async () => {
    const vendor = await usdVendor(mx);
    const first = await usdBill(mx, vendor, '1000.00', '18.00', '2026-08-01');
    const paid = await recordVendorPayment(
      { entityId: mx.entityId, counterpartyId: vendor, paymentAmount: '1500.00', paymentDate: PAID,
        paymentMethod: 'spei', exchangeRate: '18.50', currencyCode: 'USD', onAccount: true,
        bankAccountId: await bankAccountIn(mx),
        applications: [{ documentId: first, amountApplied: '1000.00' }] },
      mx.userId
    );
    expect(await linesOn(mx, paid.journalEntry!.id, 'anticipo_proveedores')).toEqual(['DR 9250.00 USD 500.00 @ 18.50']);

    const second = await usdBill(mx, vendor, '500.00', '19.00', '2026-08-10');
    const before = await written(mx, paid.paymentId, second);
    const outcome = await applyVendorPayment(
      mx.entityId, paid.paymentId, [{ documentId: second, amountApplied: '500.00' }], mx.userId, { date: APPLIED }
    ).then(async (r) => entryLines(r.journalEntry!.id), (e: unknown) => e);

    expect(outcome, `posted instead: ${JSON.stringify(outcome)}`).toBeInstanceOf(ValidationError);
    const err = outcome as ValidationError;
    expect(err.messageKey).toEqual({
      key: 'payment.apply.foreign_currency',
      params: { payment: paid.paymentNumber, currency: 'USD', functional: 'MXN' },
    });
    expect(err.message).toContain(`${paid.paymentNumber} is in USD and this entity keeps its books in MXN`);
    expect(err.localized('es')).toContain(`El pago ${paid.paymentNumber} está en USD y esta entidad lleva sus libros en MXN`);
    expect(await written(mx, paid.paymentId, second)).toEqual(before);
    expect(before).toEqual({ due: '500.00', rows: 0, entries: 0 });
  }, 120_000);
});

describe('a USD advance in books kept in dollars', () => {
  const it = inTenant(() => usd);

  it('is the functional currency: it is applied as before, USD 500 from the advance to the payable', async () => {
    const vendor = await usdVendor(usd);
    const first = await usdBill(usd, vendor, '1000.00', null, '2026-08-01');
    const paid = await recordVendorPayment(
      { entityId: usd.entityId, counterpartyId: vendor, paymentAmount: '1500.00', paymentDate: PAID,
        paymentMethod: 'spei', currencyCode: 'USD', onAccount: true,
        applications: [{ documentId: first, amountApplied: '1000.00' }] },
      usd.userId
    );
    const second = await usdBill(usd, vendor, '500.00', null, '2026-08-10');
    const r = await applyVendorPayment(
      usd.entityId, paid.paymentId, [{ documentId: second, amountApplied: '500.00' }], usd.userId, { date: APPLIED }
    );
    expect(await linesOn(usd, r.journalEntry!.id, 'cxp')).toEqual(['DR 500.00']);
    expect(await linesOn(usd, r.journalEntry!.id, 'anticipo_proveedores')).toEqual(['CR 500.00']);
    expect(await written(usd, paid.paymentId, second)).toEqual({ due: '0.00', rows: 1, entries: 1 });
  }, 120_000);
});
