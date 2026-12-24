import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment, reverseVendorPayment } from '../../src/services/payments/payment-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { registerPaymentCommands } from '../../src/cli/payment-command.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-955 (#1066), part 1 of 3 · A FOREIGN-CURRENCY PAYMENT THROUGH A
// BANK ACCOUNT KEPT IN PESOS.
//
// The bank converted the dollars at its own rate, so the payment does not know
// what left the account. The panel key fx_payment_through_other_currency_account
// decides: `refuse` (the default, what the system did before) or `bank_amount`
// (the person declares what the bank moved, and the gap against the bill's own
// rate is realized FX, NIF B-15). Hand figures from the plan; every party is
// synthetic.
// ============================================================

const KEY = 'fx_payment_through_other_currency_account';
const DAY = '2026-07-15';

let f: Fixture;
let usdVendorId: string;
let mxnVendorId: string;
let operativaId: string;
let euroAccountId: string;
let reviewerEmail: string;

apartarCatalogos('exchange_rates');

/** A bill of `subtotal` + `iva` in `currency` at `rate`, approved on 2026-07-01. */
async function approvedBill(subtotal: string, iva: string, currency = 'USD', rate = '18.00'): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `BILL-${id.slice(0, 8)}`;
  const total = (Number(subtotal) + Number(iva)).toFixed(2);
  await query(
    `INSERT INTO bills (
       id, entity_id, bill_number, vendor_id, vendor_invoice_number,
       subtotal, tax_amount, total_amount, amount_due, amount_paid,
       currency_code, exchange_rate, bill_date, due_date, status, created_by, terms, cfdi_uuid
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,0,$9,$10,'2026-07-01','2026-07-31','draft',$11,'PPD',$12)`,
    [id, f.entityId, number, currency === 'USD' ? usdVendorId : mxnVendorId, `CFDI-${id.slice(0, 8)}`,
     subtotal, iva, total, currency, currency === 'USD' ? rate : '1', f.userId, uuidv4()]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Licencia de software',1,$4,$4,$5,$6)`,
    [uuidv4(), id, f.cuentas['6100'], subtotal, iva, total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, number };
}

/** The whole bill paid from `bank`, at a published rate of 18.30 given by the caller. */
const pay = (billId: string, amount: string, bank: string | null, bankAmount?: string) =>
  recordVendorPayment(
    {
      entityId: f.entityId, paymentAmount: amount, paymentDate: DAY, paymentMethod: 'spei',
      bankAccountId: bank, bankLeftUnnamed: bank === null, exchangeRate: '18.30', bankAmount,
      applications: [{ documentId: billId, amountApplied: amount }],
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

async function owed(billId: string): Promise<string> {
  return (await query<{ due: string }>('SELECT amount_due::numeric(19,2)::text AS due FROM bills WHERE id = $1', [billId])).rows[0].due;
}
async function payments(): Promise<number> {
  return (await query<{ n: number }>('SELECT count(*)::int AS n FROM vendor_payments WHERE entity_id = $1', [f.entityId])).rows[0].n;
}

/** A refusal that wrote nothing: no payment row, and the bill still owes what it owed. */
async function refusedWithNothingWritten(billId: string, attempt: () => Promise<unknown>): Promise<AppError> {
  const [before, due] = [await payments(), await owed(billId)];
  const e = await attempt().catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AppError);
  expect(await payments()).toBe(before);
  expect(await owed(billId)).toBe(due);
  return e as AppError;
}

let answered = false;
async function answer(value: string): Promise<void> {
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  if (answered) await reopenPolicy(scope, KEY, 'it@example.test');
  await resolvePolicy(scope, KEY, value, reviewerEmail, 'MNE-001-955');
  answered = true;
}

async function cli(argv: string[]): Promise<{ exitCode?: number; err: string }> {
  let exitCode: number | undefined;
  const err: string[] = [];
  const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const same = (s: string) => s;
    const p = new Command('mnemosine');
    registerPaymentCommands(p, {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same },
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
    });
    try {
      await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId, '-y']);
    } catch (e) {
      err.push(`${(e as Error).message}\n`);
      exitCode = exitCodeFor(e);
    }
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { exitCode, err: err.join('') };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-955 payment through a peso account');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  reviewerEmail = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  usdVendorId = uuidv4();
  mxnVendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-955-USD','Software en Dólares SA','SDO010101AB1','rfc','USD',$3),
            ($4,$2,'V-955','Papelería del Centro SA','PCE010101AB1','rfc','MXN',$3)`,
    [usdVendorId, f.entityId, f.userId, mxnVendorId]
  );
  // «Operativa BBVA» is kept in pesos and posts to 1111; «Cuenta en euros» has a GL account of its own.
  expect(f.roles['banco']).toBe(f.cuentas['1111']);
  operativaId = uuidv4();
  euroAccountId = uuidv4();
  const euroGl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, '11199', 'Banco en euros', 'asset', 'current_assets', $2, 'debit', $3)`,
    [euroGl, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
     VALUES ($1,$2,'Operativa BBVA','BBVA México',$3,'MXN',true),
            ($4,$2,'Cuenta en euros','BBVA México',$5,'EUR',true)`,
    [operativaId, f.entityId, f.cuentas['1111'], euroAccountId, euroGl]
  );
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DAY, tasa: '18.3000', fuente: 'dof', creadoPor: f.userId });
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the default, refuse: the payment is refused as before, naming the key and the flag', () => {
  it('USD 1,000.00 from «Operativa BBVA» is refused; nothing is written and the bill still owes 1,000.00', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const e = await refusedWithNothingWritten(bill.id, () => pay(bill.id, '1000.00', operativaId));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(e.message).toContain('USD');
    expect(e.message).toContain('MXN');
    expect(e.message).toContain(`mnemosine pending define ${KEY} bank_amount`);
    expect(e.message).toContain('--bank-amount');
    expect(await owed(bill.id)).toBe('1000.00');
  }, 60_000);

  it('a bank amount declared under refuse is refused the same way', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const e = await refusedWithNothingWritten(bill.id, () => pay(bill.id, '1000.00', operativaId, '18400.00'));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
  }, 60_000);
});

describe('bank_amount: the bank took 18,400.00 for a bill of USD 1,000.00 at 18.00', () => {
  beforeAll(() => answer('bank_amount'));

  it('the hand case through `payment create --bank-amount`: cxp 18,000.00 in dollars, 1111 18,400.00 in pesos, 400.00 of realized loss', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const r = await cli([
      'payment', 'create', bill.number, '--amount', '1000.00', '--method', 'spei', '--date', DAY,
      '--bank', 'Operativa BBVA', '--bank-amount', '18400.00',
    ]);
    expect(r.err).not.toMatch(/error/i);
    expect(r.exitCode ?? 0).toBe(0);
    expect(await owed(bill.id)).toBe('0.00');
    const entry = (await query<{ id: string; description: string }>(
      `SELECT je.id, je.description FROM vendor_payments vp JOIN journal_entries je ON je.id = vp.journal_entry_id
        JOIN payment_applications pa ON pa.payment_id = vp.id WHERE pa.bill_id = $1`, [bill.id]
    )).rows[0];
    expect(await linesOf(entry.id)).toEqual([
      '1111 CR 18400.00',
      '2110 DR 18000.00 USD 1000.00 @ 18',
      '6320 DR 400.00',
    ]);
    expect(entry.description).toContain('realized FX loss 400.0000 MXN');
    // The payment keeps the published rate of its day: the bank's rate lives in the entry.
    const row = (await query<{ rate: string; currency: string; amount: string }>(
      `SELECT exchange_rate::numeric(19,4)::text AS rate, currency_code AS currency, payment_amount::numeric(19,2)::text AS amount
         FROM vendor_payments vp JOIN payment_applications pa ON pa.payment_id = vp.id WHERE pa.bill_id = $1`, [bill.id]
    )).rows[0];
    expect(row).toEqual({ rate: '18.3000', currency: 'USD', amount: '1000.00' });
  }, 90_000);

  it('the bank took 17,900.00: 100.00 of realized gain', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const r = await pay(bill.id, '1000.00', operativaId, '17900.00');
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '1111 CR 17900.00',
      '2110 DR 18000.00 USD 1000.00 @ 18',
      '4320 CR 100.00',
    ]);
    expect(r.diferenciaCambiaria).toMatchObject({ tipo: 'utilidad', montoFuncional: '100.0000' });
  }, 60_000);

  // MNE-001-1164: by default (fx_bank_amount_vat_rate = bank_rate) the VAT takes the bank's rate, 2,140.00 / 116.00;
  // the published 18.30 (292.80, a loss of 47.20) is the other answer, pinned in mne-001-1164-fx-bank-amount-vat-rate.
  it('a PPD bill of USD 116.00 at 18.00 paid with 2,140.00: the VAT is creditable at the bank\'s rate, 295.17, and the loss is 44.83', async () => {
    const bill = await approvedBill('100.00', '16.00');
    const r = await pay(bill.id, '116.00', operativaId, '2140.00');
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '1111 CR 2140.00',
      '1130 DR 295.17 USD 16.00 @ 18.4482758621',
      '1135 CR 288.00 USD 16.00 @ 18',
      '2110 DR 2088.00 USD 116.00 @ 18',
      '6320 DR 44.83',
    ]);
  }, 60_000);

  it('payment reverse mirrors it: 1111 gets back 18,400.00, the bill owes 1,000.00 again, and no 1111 line keeps a currency', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const r = await pay(bill.id, '1000.00', operativaId, '18400.00');
    const reversed = await reverseVendorPayment(f.entityId, r.paymentId, { reason: 'Devuelto por el banco', date: DAY }, f.userId);
    expect(reversed.reversals).toHaveLength(1);
    expect(await owed(bill.id)).toBe('1000.00');
    const mirror = (await query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1 AND reverses_entry_id = $2`, [f.entityId, r.journalEntry!.id]
    )).rows[0].id;
    expect(await linesOf(mirror)).toEqual([
      '1111 DR 18400.00',
      '2110 CR 18000.00 USD 1000.00 @ 18',
      '6320 CR 400.00',
    ]);
    const foreignOnBank = await query(
      `SELECT 1 FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1 AND l.account_id = $2 AND l.currency_code IS NOT NULL`, [f.entityId, f.cuentas['1111']]
    );
    expect(foreignOnBank.rows).toEqual([]);
  }, 90_000);

  it('with no bank amount declared it is refused, naming the flag', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const e = await refusedWithNothingWritten(bill.id, () => pay(bill.id, '1000.00', operativaId));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(e.message).toContain('--bank-amount');
  }, 60_000);

  it('an account kept in a third currency (EUR) is refused: the bank amount is taken only in the books\' currency', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const e = await refusedWithNothingWritten(bill.id, () => pay(bill.id, '1000.00', euroAccountId, '17000.00'));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(e.message).toContain('EUR');
    expect(e.message).toContain('MXN');
  }, 60_000);

  it('a bank amount where it means nothing is refused: a peso bill, or a dollar bill with no account named', async () => {
    const mxnBill = await approvedBill('500.00', '80.00', 'MXN');
    const e1 = await refusedWithNothingWritten(mxnBill.id, () => pay(mxnBill.id, '580.00', operativaId, '580.00'));
    expect(e1.code).toBe('FX_BANK_AMOUNT_NOT_APPLICABLE');
    const usd = await approvedBill('1000.00', '0.00');
    const e2 = await refusedWithNothingWritten(usd.id, () => pay(usd.id, '1000.00', null, '18400.00'));
    expect(e2.code).toBe('FX_BANK_AMOUNT_NOT_APPLICABLE');
  }, 60_000);

  it('a bank amount that is not positive, or finer than the cent, is refused', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const zero = await refusedWithNothingWritten(bill.id, () => pay(bill.id, '1000.00', operativaId, '0'));
    expect(zero.message).toContain('0');
    const fraction = await refusedWithNothingWritten(bill.id, () => pay(bill.id, '1000.00', operativaId, '18400.005'));
    expect(fraction.message).toContain('18400.005');
  }, 60_000);
});
