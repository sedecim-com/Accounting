import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { anotherFirmRecords } from './helpers/another-firms-rates.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { issueInvoice } from '../../src/services/ar/invoice-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { applyCustomerPayment, recordCustomerPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { conciliarCheque, recordCustomerCheckCashing } from '../../src/services/banking/treasury-posting.js';
import { AppError } from '../../src/utils/errors.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';

/**
 * Decision review #1501, item «A foreign-currency cheque credits or causes its
 * VAT on the payment day, not on the cashing day».
 *
 * LIVA art. 1o.-B, second paragraph: with a cheque, the value and its VAT are
 * paid on the day it is cashed; art. 5o. fr. III credits the VAT in the month
 * it is paid. Hand figures: a vendor cheque of USD 1,160.00 (VAT USD 160.00)
 * on a bill booked at 20.00, signed on 2027-02-28 at 20.00 and cashed on
 * 2027-03-03 at 20.50. February's ledger credits none of it; on 3 March
 * 3,280.00 reaches 1130, 3,200.00 leaves 1135 and the 80.00 between them is
 * realised FX. The customer side is the mirror: 3,280.00 caused in 2120 in
 * March, 80.00 of FX loss. Every party and figure is synthetic.
 */

const BOOKED = '2027-02-28';
const CASHED = '2027-03-03';

let f: Fixture;
let usdBank: string;
let vendorId: string;
let customerId: string;

apartarCatalogos('exchange_rates');

beforeAll(async () => {
  f = await crearInquilino('Decision review 1501 foreign cheque');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  // The fixture opens 2026; the acceptance's days are in 2027.
  const year = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, 2027, '2027-01-01', '2027-12-31', true, 'open')`,
    [year, f.entityId]
  );
  for (let m = 1; m <= 12; m++) {
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, make_date(2027, $4, 1), (make_date(2027, $4, 1) + interval '1 month - 1 day')::date, 'open')`,
      [uuidv4(), year, f.entityId, m, `Periodo ${m}/2027`]
    );
  }
  const gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, currency_code, normal_balance, created_by)
     VALUES ($1, '1112-1501', 'Bank USD 1501', 'asset', 'current_assets', $2, 'USD', 'debit', $3)`,
    [gl, f.entityId, f.userId]
  );
  usdBank = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, 'Dollars 1501', 'Bank', $3, 'USD', 'checking')`,
    [usdBank, f.entityId, gl]
  );
  vendorId = uuidv4();
  customerId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1501', 'Proveedor 1501', 'CCC030303CC3', 'rfc', 'USD', $3)`,
    [vendorId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1501', 'Cliente 1501', 'ACE010101AB1', 'rfc', 'USD', $3)`,
    [customerId, f.entityId, f.userId]
  );
  // Another firm of the installation recorded its own rate for the same days (MNE-001-656).
  await anotherFirmRecords([BOOKED, CASHED]);
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: BOOKED, tasa: '20.0000', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: CASHED, tasa: '20.5000', fuente: 'dof', creadoPor: f.userId });
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

/** A PPD bill of USD 1,000.00 + 160.00 booked at 20.00: its VAT sits in 1135 as 3,200.00. */
async function bill(): Promise<string> {
  const id = uuidv4();
  const tag = id.slice(0, 8);
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text), $1, $2, $3, $4, $5, 1000, 160, 1160, 1160, 0, 'USD', 20, '2027-02-10', '2027-02-10', 'draft', $6, 'PPD')`,
    [id, f.entityId, `BILL-${tag}`, vendorId, `CFDI-${tag}`, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount,
       total_amount, tax_rate, tipo_factor, valor_actos)
     VALUES ($1, $2, 1, $3, 'Servicio a credito', 1, 1000, 1000, 160, 1160, 16, 'tasa', 1000)`,
    [uuidv4(), id, f.cuentas['6100']]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return id;
}

/** A PPD invoice of USD 1,000.00 + 160.00, issued on `day` at the published 20.00. */
async function invoice(day = BOOKED): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
       currency_code, exchange_rate, invoice_date, due_date, status, terms, created_by)
     VALUES ($1, $2, $3, $4, 1000, 160, 1160, 1160, 'USD', 1, $5, $5, 'draft', 'PPD', $6)`,
    [id, f.entityId, `INV-1501-${id.slice(0, 8)}`, customerId, day, f.userId]
  );
  await query(
    `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price, revenue_account_id,
       tax_amount, line_amount, total_amount, tax_rate)
     VALUES ($1, $2, 1, 'Servicio exportado', 1, 1000, $3, 160, 1000, 1160, 16)`,
    [uuidv4(), id, f.cuentas['4100']]
  );
  await issueInvoice(id, f.userId, { entityId: f.entityId });
  return id;
}

/** A line of the USD statement. */
async function bankLine(date: string, amount: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
     VALUES ($1, $2, $3::date, $4, $5, 'synthetic cheque', false)`,
    [id, usdBank, date, amount, amount.startsWith('-') ? 'debit' : 'credit']
  );
  return id;
}

/** USD 1,160.00 paid to the vendor on BOOKED at 20.00. */
async function pay(billId: string, method = 'check'): Promise<string> {
  const r = await recordVendorPayment({
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1160.00', paymentDate: BOOKED, paymentMethod: method,
    bankAccountId: usdBank, exchangeRate: '20.00', ...(method === 'check' ? { checkNumber: uuidv4().slice(0, 6) } : {}),
    applications: [{ documentId: billId, amountApplied: '1160.00' }],
  }, f.userId);
  return r.paymentId;
}

/** USD 1,160.00 collected from the customer on BOOKED at 20.00. */
async function collect(invoiceId: string): Promise<string> {
  const r = await recordCustomerPayment({
    entityId: f.entityId, counterpartyId: customerId, paymentAmount: '1160.00', paymentDate: BOOKED, paymentMethod: 'check',
    bankAccountId: usdBank, exchangeRate: '20.00', applications: [{ documentId: invoiceId, amountApplied: '1160.00' }],
  }, f.userId);
  return r.paymentId;
}

const ROLES = ['iva_acreditable', 'iva_pendiente_acreditar', 'iva_trasladado', 'iva_trasladado_no_cobrado', 'utilidad_cambiaria', 'perdida_cambiaria'];

/** What one role's account moved (debit − credit) in entries dated within [from, to] whose source is `sourceId`. */
async function moved(role: string, sourceId: string, from: string, to: string): Promise<string> {
  const { rows } = await query<{ net: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS net
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_id = $2 AND l.account_id = $3
        AND je.entry_date BETWEEN $4::date AND $5::date`,
    [f.entityId, sourceId, f.roles[role], from, to]
  );
  return rows[0].net;
}

/** The IVA and FX lines of the entries of `sourceType` from `sourceId`: `day role DR|CR amount [USD foreign @ rate]`. */
async function lines(sourceId: string, sourceType: string): Promise<string[]> {
  const { rows } = await query<{ account_id: string; line: string }>(
    `SELECT l.account_id, to_char(je.entry_date, 'YYYY-MM-DD') || ' ' ||
            CASE WHEN COALESCE(l.debit_amount, 0) > 0 THEN 'DR ' || l.debit_amount::numeric(19,2)
                 ELSE 'CR ' || l.credit_amount::numeric(19,2) END ||
            COALESCE(' ' || l.currency_code || ' ' || COALESCE(l.foreign_debit, l.foreign_credit)::numeric(19,2)
                     || ' @ ' || l.exchange_rate::numeric(19,2), '') AS line
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_id = $2 AND je.source_type = $3
        AND l.account_id = ANY($4::uuid[])
      ORDER BY je.entry_date, l.line_number`,
    [f.entityId, sourceId, sourceType, ROLES.map((r) => f.roles[r])]
  );
  return rows.map((r) => `${ROLES.find((role) => f.roles[role] === r.account_id)} ${r.line}`);
}

async function stored(table: 'payment_applications' | 'payment_allocations', paymentId: string): Promise<string[]> {
  const { rows } = await query<{ v: string }>(
    `SELECT iva_reclass_amount::text AS v FROM ${table} WHERE payment_id = $1 AND unapplied_at IS NULL ORDER BY created_at`,
    [paymentId]
  );
  return rows.map((r) => r.v);
}

describe('a vendor cheque in dollars credits its VAT on the day the bank cashes it', () => {
  it('signed on 28 Feb at 20.00 and cashed on 3 Mar at 20.50: February credits nothing; 3,280.00 reaches 1130 on 3 March and 80.00 goes to FX result', async () => {
    const billId = await bill();
    const paymentId = await pay(billId);

    expect(await moved('iva_acreditable', paymentId, '2027-02-01', '2027-02-28'), 'February credits none of it').toBe('0.00');
    expect(await lines(paymentId, 'vendor_payment')).toEqual([]);
    expect(await stored('payment_applications', paymentId)).toEqual(['0.0000']);

    const r = await conciliarCheque(f.entityId, paymentId, { transactionId: await bankLine(CASHED, '-1160.00'), userId: f.userId });
    expect(r.reclasificado).toBe('3200.0000');
    expect(await lines(paymentId, 'bank_check_clearing')).toEqual([
      `iva_acreditable ${CASHED} DR 3280.00 USD 160.00 @ 20.50`,
      `iva_pendiente_acreditar ${CASHED} CR 3200.00 USD 160.00 @ 20.00`,
      `utilidad_cambiaria ${CASHED} CR 80.00`,
    ]);
    expect(await moved('iva_acreditable', paymentId, '2027-03-01', '2027-03-31')).toBe('3280.00');
    expect(await moved('iva_pendiente_acreditar', billId, '2027-01-01', '2027-12-31')
      .then(async (parked) => (Number(parked) + Number(await moved('iva_pendiente_acreditar', paymentId, '2027-01-01', '2027-12-31'))).toFixed(2)),
    '1135 holds nothing of the bill').toBe('0.00');
    // The application stores what left 1135, as a payment day's release stores it.
    expect(await stored('payment_applications', paymentId)).toEqual(['3200.0000']);
  }, 120_000);

  it('with no rate published for the cashing day, the cashing is refused by name and writes nothing', async () => {
    const paymentId = await pay(await bill());
    const tx = await bankLine('2027-03-04', '-1160.00');
    const e = await conciliarCheque(f.entityId, paymentId, { transactionId: tx, userId: f.userId }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).code).toBe('FX_RATE_MISSING');
    expect((e as AppError).message).toContain('2027-03-04');
    const { rows } = await query<{ tx: string | null }>('SELECT check_cleared_tx_id AS tx FROM vendor_payments WHERE id = $1', [paymentId]);
    expect(rows[0].tx).toBeNull();
    expect(await lines(paymentId, 'bank_check_clearing')).toEqual([]);
  }, 120_000);

  it('a cheque in dollars whose own entry credited its VAT on the payment day, as before #1501, records its cashing and moves nothing', async () => {
    const paymentId = await pay(await bill(), 'spei');
    await query(`UPDATE vendor_payments SET payment_method = 'check' WHERE id = $1`, [paymentId]);
    const r = await conciliarCheque(f.entityId, paymentId, { transactionId: await bankLine(CASHED, '-1160.00'), userId: f.userId });
    expect({ moved: r.reclasificado, entry: r.entryId }).toEqual({ moved: '0.0000', entry: null });
    expect(await lines(paymentId, 'bank_check_clearing')).toEqual([]);
  }, 120_000);
});

describe('a customer cheque in dollars causes its VAT on the day the bank cashes it', () => {
  it('received on 28 Feb at 20.00 and cashed on 3 Mar at 20.50: February causes nothing; 3,280.00 is caused in 2120 on 3 March and 80.00 goes to FX result', async () => {
    const receiptId = await collect(await invoice());

    expect(await moved('iva_trasladado', receiptId, '2027-02-01', '2027-02-28'), 'February causes none of it').toBe('0.00');
    expect(await lines(receiptId, 'customer_payment')).toEqual([]);
    expect(await stored('payment_allocations', receiptId)).toEqual(['0.0000']);
    // Held and not cashed, the IVA paper names it instead of counting it in no month in silence.
    const february = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2027, month: 2 });
    const named = february.findings.filter((h) => h.documentId === receiptId).map((h) => h.codigo);
    expect(named).toEqual(['IVA-WP-CHEQUE-CASHING-UNRECORDED']);
    expect(february.findings.find((h) => h.documentId === receiptId)?.mensaje).toContain('su IVA (3200.0000)');

    const r = await recordCustomerCheckCashing(f.entityId, receiptId, { transactionId: await bankLine(CASHED, '1160.00'), userId: f.userId });
    expect({ released: r.released, note: r.note }).toEqual({ released: '3200.0000', note: null });
    expect(await lines(receiptId, 'customer_cheque_cashing')).toEqual([
      `iva_trasladado_no_cobrado ${CASHED} DR 3200.00 USD 160.00 @ 20.00`,
      `iva_trasladado ${CASHED} CR 3280.00 USD 160.00 @ 20.50`,
      `perdida_cambiaria ${CASHED} DR 80.00`,
    ]);
    expect(await moved('iva_trasladado', receiptId, '2027-03-01', '2027-03-31')).toBe('-3280.00');
    expect(await stored('payment_allocations', receiptId)).toEqual(['3200.0000']);
  }, 120_000);

  it('its cash on account applied before the cashing causes nothing then, and the cashing causes both invoices at its own rate', async () => {
    // In 2026: an application cannot be dated in the future. Same rates, other days.
    for (const [day, rate] of [['2026-11-27', '20.0000'], ['2026-12-02', '20.5000']]) {
      await fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: rate, fuente: 'dof', creadoPor: f.userId });
    }
    const [first, second] = [await invoice('2026-11-27'), await invoice('2026-11-27')];
    const receiptId = (await recordCustomerPayment({
      entityId: f.entityId, counterpartyId: customerId, paymentAmount: '2320.00', paymentDate: '2026-11-27', paymentMethod: 'check',
      bankAccountId: usdBank, onAccount: true, applications: [{ documentId: first, amountApplied: '1160.00' }],
    }, f.userId)).paymentId;
    const applied = await applyCustomerPayment(
      f.entityId, receiptId, [{ documentId: second, amountApplied: '1160.00' }], f.userId, { date: '2026-11-30' }
    );
    expect(await lines(receiptId, 'customer_payment')).toEqual([]);
    expect(await lines(receiptId, 'receipt_application'), `application ${applied.journalEntry?.id}`).toEqual([]);
    expect(await stored('payment_allocations', receiptId)).toEqual(['0.0000', '0.0000']);

    await recordCustomerCheckCashing(f.entityId, receiptId, { transactionId: await bankLine('2026-12-02', '2320.00'), userId: f.userId });
    const day = '2026-12-02';
    expect((await lines(receiptId, 'customer_cheque_cashing')).sort()).toEqual([
      `iva_trasladado_no_cobrado ${day} DR 3200.00 USD 160.00 @ 20.00`,
      `iva_trasladado_no_cobrado ${day} DR 3200.00 USD 160.00 @ 20.00`,
      `iva_trasladado ${day} CR 3280.00 USD 160.00 @ 20.50`,
      `iva_trasladado ${day} CR 3280.00 USD 160.00 @ 20.50`,
      `perdida_cambiaria ${day} DR 160.00`,
    ].sort());
  }, 120_000);
});
