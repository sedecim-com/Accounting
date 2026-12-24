import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { issueInvoice } from '../../src/services/ar/invoice-service.js';
import {
  recordCustomerPayment, recordVendorPayment, reverseVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { getPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';

// ============================================================
// MNE-001-1164 (#1295) · WITH bank_amount, THE VAT OF A PPD THAT BECOMES
// CREDITABLE (OR DUE) IS CONVERTED AT THE BANK'S RATE BY DEFAULT.
//
// The owner's answer to decision MNE-001-1152 (#1066, comment 7558447163):
// option (C), the bank's rate by default. A dollar payment or collection that
// went through a peso account with --bank-amount (fx_payment_through_other_currency_account
// = bank_amount) converts the VAT the PPD releases at the rate the bank
// converted at, bank amount ÷ foreign amount (CFF art. 20, third and fourth
// paragraphs, as the corpus now carries them in mexico-cfdi.md); the other
// answer of the panel key fx_bank_amount_vat_rate is the published rate of
// the day, what the system did before. The collection twin of MNE-001-1150
// follows the same key for the VAT it causes.
//
// Hand figures of the decision: a PPD of USD 116.00 (16.00 of VAT) born at
// 18.00, paid with 2,140.00 on a day the DOF published 18.30. The bank's rate
// is 2,140.00 / 116.00 = 18.4482758621, so the VAT is 16.00 × that = 295.17
// by default and 16.00 × 18.30 = 292.80 with the other answer; the realized
// difference takes up the rest so the entry foots: 2,140.00 − 2,088.00 −
// 295.17 + 288.00 = 44.83 against 47.20. Every party is synthetic.
// ============================================================

const KEY = 'fx_bank_amount_vat_rate';
const BANK_KEY = 'fx_payment_through_other_currency_account';
const INVOICE_DAY = '2026-06-01';
const DAY = '2026-06-15';
const BANK_RATE = '18.4482758621';

let f: Fixture;
let vendorId: string;
let customerId: string;
let operativaId: string;
let dollarAccountId: string;
let reviewerEmail: string;
let codes: Map<string, string> | undefined;

apartarCatalogos('exchange_rates');

function codeOf(accountId: string): string {
  codes ??= new Map(Object.entries(f.cuentas).map(([code, id]) => [id, code]));
  const code = codes.get(accountId);
  if (!code) throw new Error(`no code for ${accountId}`);
  return code;
}

/** A PPD bill of USD 100.00 + 16.00 at 18.00, approved. */
async function approvedBill(): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bills (
       id, entity_id, bill_number, vendor_id, vendor_invoice_number,
       subtotal, tax_amount, total_amount, amount_due, amount_paid,
       currency_code, exchange_rate, bill_date, due_date, status, created_by, terms, cfdi_uuid
     ) VALUES ($1,$2,$3,$4,$5,100.00,16.00,116.00,116.00,0,'USD',18.00,$6,'2026-06-30','draft',$7,'PPD',$8)`,
    [id, f.entityId, `BILL-1164-${id.slice(0, 8)}`, vendorId, `CFDI-${id.slice(0, 8)}`, INVOICE_DAY, f.userId, uuidv4()]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Licencia de software',1,100.00,100.00,16.00,116.00)`,
    [uuidv4(), id, f.cuentas['6100']]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return id;
}

/** A PPD invoice of USD 100.00 + 16.00, issued on INVOICE_DAY at the published 18.00. */
async function issuedInvoice(): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
       total_amount, amount_due, currency_code, exchange_rate, invoice_date, due_date, status, terms, created_by)
     VALUES ($1,$2,$3,$4,100.00,16.00,116.00,116.00,'USD','1.0000000000',$5,$5,'draft','PPD',$6)`,
    [id, f.entityId, `INV-1164-${id.slice(0, 8)}`, customerId, INVOICE_DAY, f.userId]
  );
  await query(
    `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price,
       revenue_account_id, tax_amount, line_amount, total_amount, tipo_factor, tax_rate)
     VALUES ($1,$2,1,'Servicio exportado',1,100.00,$3,16.00,100.00,116.00, 'tasa', 16)`,
    [uuidv4(), id, f.cuentas['4100']]
  );
  await issueInvoice(id, f.userId, { entityId: f.entityId });
  return id;
}

/** The whole bill paid on DAY, at the published 18.30, from `bank`. */
const pay = (billId: string, bank: string, bankAmount?: string) =>
  recordVendorPayment(
    {
      entityId: f.entityId, paymentAmount: '116.00', paymentDate: DAY, paymentMethod: 'spei',
      bankAccountId: bank, bankAmount, applications: [{ documentId: billId, amountApplied: '116.00' }],
    },
    f.userId
  );

/** The whole invoice collected on DAY, at the published 18.30, into `bank`. */
const collect = (invoiceId: string, bank: string, bankAmount?: string) =>
  recordCustomerPayment(
    {
      entityId: f.entityId, paymentAmount: '116.00', paymentDate: DAY, paymentMethod: 'spei',
      bankAccountId: bank, bankAmount, applications: [{ documentId: invoiceId, amountApplied: '116.00' }],
    },
    f.userId
  );

/** Every line of an entry: `code DR|CR amount` and, when it keeps one, `currency foreign @ rate`. */
async function linesOf(entryId: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' ||
            CASE WHEN COALESCE(l.debit_amount, 0) > 0 THEN 'DR ' || l.debit_amount::numeric(19,2)
                 ELSE 'CR ' || l.credit_amount::numeric(19,2) END ||
            COALESCE(' ' || l.currency_code || ' ' || COALESCE(l.foreign_debit, l.foreign_credit)::numeric(19,2)
                     || ' @ ' || trim(trailing '.' from trim(trailing '0' from l.exchange_rate::text)), '') AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1
      ORDER BY a.code COLLATE "C", l.debit_amount NULLS LAST`,
    [entryId]
  );
  return rows.map((r) => r.line);
}

/** The payment row keeps the published rate of its day under either answer: the bank's rate lives in the entry. */
async function storedRate(table: 'vendor_payments' | 'customer_payments', paymentId: string): Promise<string> {
  return (await query<{ rate: string }>(
    `SELECT exchange_rate::numeric(19,4)::text AS rate FROM ${table} WHERE id = $1 AND entity_id = $2`,
    [paymentId, f.entityId]
  )).rows[0].rate;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1164 VAT at the bank rate');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  reviewerEmail = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  vendorId = uuidv4();
  customerId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1164-USD','Software en Dólares SA','SDO010101AB1','rfc','USD',$3)`,
    [vendorId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-1164-USD','Importadora del Norte Inc','XEXX010101000','rfc','USD',$3)`,
    [customerId, f.entityId, f.userId]
  );
  // «Operativa BBVA» is kept in pesos and posts to 1111; «Cuenta en dólares» is kept in USD on its own account.
  expect(f.roles['banco']).toBe(f.cuentas['1111']);
  operativaId = uuidv4();
  dollarAccountId = uuidv4();
  const dollarGl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by, currency_code)
     VALUES ($1, '11198', 'Banco en dólares', 'asset', 'current_assets', $2, 'debit', $3, 'USD')`,
    [dollarGl, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
     VALUES ($1,$2,'Operativa BBVA','BBVA México',$3,'MXN',true),
            ($4,$2,'Cuenta en dólares','BBVA México',$5,'USD',true)`,
    [operativaId, f.entityId, f.cuentas['1111'], dollarAccountId, dollarGl]
  );
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: INVOICE_DAY, tasa: '18.0000', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DAY, tasa: '18.3000', fuente: 'dof', creadoPor: f.userId });
  // The firm books a payment through a peso account at what the bank moved.
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, BANK_KEY, 'bank_amount', reviewerEmail, 'MNE-001-1164');
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the default, nobody answered: the VAT is converted at the bank\'s rate, 2,140.00 / 116.00', () => {
  it('the key is in the panel, unanswered, and reads bank_rate', async () => {
    const p = await getPolicy({ tenantId: f.tenantId, entityId: f.entityId }, KEY);
    expect(p).toMatchObject({ value: 'bank_rate', defined: false });
  }, 30_000);

  it('a PPD bill of USD 116.00 at 18.00 paid with 2,140.00: 1130 takes 295.17 at the bank\'s rate, and the loss is 44.83', async () => {
    const r = await pay(await approvedBill(), operativaId, '2140.00');
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '1111 CR 2140.00',
      `1130 DR 295.17 USD 16.00 @ ${BANK_RATE}`,
      '1135 CR 288.00 USD 16.00 @ 18',
      '2110 DR 2088.00 USD 116.00 @ 18',
      '6320 DR 44.83',
    ]);
    expect(r.diferenciaCambiaria).toMatchObject({ tipo: 'perdida', montoFuncional: '44.8300' });
    expect(await storedRate('vendor_payments', r.paymentId)).toBe('18.3000');
  }, 90_000);

  it('payment reverse mirrors it at the same figures: 1130 gives back 295.17', async () => {
    const r = await pay(await approvedBill(), operativaId, '2140.00');
    await reverseVendorPayment(f.entityId, r.paymentId, { reason: 'Devuelto por el banco', date: DAY }, f.userId);
    const mirror = (await query<{ id: string }>(
      'SELECT id FROM journal_entries WHERE entity_id = $1 AND reverses_entry_id = $2', [f.entityId, r.journalEntry!.id]
    )).rows[0].id;
    expect(await linesOf(mirror)).toEqual([
      '1111 DR 2140.00',
      `1130 CR 295.17 USD 16.00 @ ${BANK_RATE}`,
      '1135 DR 288.00 USD 16.00 @ 18',
      '2110 CR 2088.00 USD 116.00 @ 18',
      '6320 CR 44.83',
    ]);
  }, 90_000);

  it('the collection twin (MNE-001-1150): a PPD invoice of USD 116.00 at 18.00 credited as 2,140.00 causes 295.17 of VAT, and the gain is 44.83', async () => {
    const r = await collect(await issuedInvoice(), operativaId, '2140.00');
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '1111 DR 2140.00',
      `${codeOf(f.roles['cxc'])} CR 2088.00 USD 116.00 @ 18`,
      `${codeOf(f.roles['iva_trasladado'])} CR 295.17 USD 16.00 @ ${BANK_RATE}`,
      `${codeOf(f.roles['iva_trasladado_no_cobrado'])} DR 288.00 USD 16.00 @ 18`,
      '4320 CR 44.83',
    ].sort());
    expect(await storedRate('customer_payments', r.paymentId)).toBe('18.3000');
  }, 90_000);

  it('with no bank amount there is no bank rate: a payment from the dollar account keeps the VAT at the published 18.30', async () => {
    const r = await pay(await approvedBill(), dollarAccountId);
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '11198 CR 2122.80 USD 116.00 @ 18.3',
      '1130 DR 292.80 USD 16.00 @ 18.3',
      '1135 CR 288.00 USD 16.00 @ 18',
      '2110 DR 2088.00 USD 116.00 @ 18',
      '6320 DR 30.00',
    ]);
  }, 90_000);
});

describe('published_rate: the VAT is converted at the published rate of the day, as before the key', () => {
  beforeAll(() => resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, KEY, 'published_rate', reviewerEmail, 'MNE-001-1164'));

  it('the same bill paid with 2,140.00: 1130 takes 292.80 at 18.30, and the loss is 47.20', async () => {
    const r = await pay(await approvedBill(), operativaId, '2140.00');
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '1111 CR 2140.00',
      '1130 DR 292.80 USD 16.00 @ 18.3',
      '1135 CR 288.00 USD 16.00 @ 18',
      '2110 DR 2088.00 USD 116.00 @ 18',
      '6320 DR 47.20',
    ]);
  }, 90_000);

  it('the same invoice credited as 2,140.00: 2120 takes 292.80 at 18.30, and the gain is 47.20', async () => {
    const r = await collect(await issuedInvoice(), operativaId, '2140.00');
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '1111 DR 2140.00',
      `${codeOf(f.roles['cxc'])} CR 2088.00 USD 116.00 @ 18`,
      `${codeOf(f.roles['iva_trasladado'])} CR 292.80 USD 16.00 @ 18.3`,
      `${codeOf(f.roles['iva_trasladado_no_cobrado'])} DR 288.00 USD 16.00 @ 18`,
      '4320 CR 47.20',
    ].sort());
  }, 90_000);
});
