import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { issueInvoice } from '../../src/services/ar/invoice-service.js';
import { recordCustomerPayment, reverseCustomerPayment } from '../../src/services/payments/payment-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { registerReceiptCommand } from '../../src/cli/receipt-command.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1150 (#1066) · A FOREIGN-CURRENCY RECEIPT DEPOSITED INTO A BANK
// ACCOUNT KEPT IN PESOS: the receipt twin of MNE-001-955 part 1.
//
// The bank converted the dollars at its own rate, so the receipt does not know
// what came into the account. The same panel key, fx_payment_through_other_currency_account,
// decides: `refuse` (the default, what the system did before) or `bank_amount`
// (the person declares what the bank credited, and the gap against the
// invoice's own rate is realized FX, NIF B-15). Hand figures from the plan;
// every party is synthetic.
// ============================================================

const KEY = 'fx_payment_through_other_currency_account';
const INVOICE_DAY = '2026-06-01';
const DAY = '2026-06-15';

let f: Fixture;
let usdCustomerId: string;
let mxnCustomerId: string;
let operativaId: string;
let euroAccountId: string;
let reviewerEmail: string;

apartarCatalogos('exchange_rates');

/** An invoice of 1,000 (+ `iva`) in `currency`, issued on INVOICE_DAY at the published 18.00. */
async function issuedInvoice(subtotal: string, iva: string, currency = 'USD'): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `INV-1150-${id.slice(0, 8)}`;
  const total = (Number(subtotal) + Number(iva)).toFixed(2);
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
       total_amount, amount_due, currency_code, exchange_rate, invoice_date, due_date, status, terms, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,'1.0000000000',$9,$9,'draft','PPD',$10)`,
    [id, f.entityId, number, currency === 'USD' ? usdCustomerId : mxnCustomerId, subtotal, iva, total, currency,
     INVOICE_DAY, f.userId]
  );
  await query(
    `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price,
       revenue_account_id, tax_amount, line_amount, total_amount, tipo_factor, tax_rate)
     VALUES ($1,$2,1,'Servicio exportado',1,$3,$4,$5,$3,$6, 'tasa', CASE WHEN $5::numeric > 0 THEN 16 ELSE 0 END)`,
    [uuidv4(), id, subtotal, f.cuentas['4100'], iva, total]
  );
  await issueInvoice(id, f.userId, { entityId: f.entityId });
  return { id, number };
}

/** The whole invoice collected into `bank`, at the published 18.30 of DAY. */
const collect = (invoiceId: string, amount: string, bank: string | null, bankAmount?: string) =>
  recordCustomerPayment(
    {
      entityId: f.entityId, paymentAmount: amount, paymentDate: DAY, paymentMethod: 'spei',
      bankAccountId: bank, bankLeftUnnamed: bank === null, bankAmount,
      applications: [{ documentId: invoiceId, amountApplied: amount }],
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

async function owed(invoiceId: string): Promise<string> {
  return (await query<{ due: string }>('SELECT amount_due::numeric(19,2)::text AS due FROM invoices WHERE id = $1', [invoiceId])).rows[0].due;
}
async function receipts(): Promise<number> {
  return (await query<{ n: number }>('SELECT count(*)::int AS n FROM customer_payments WHERE entity_id = $1', [f.entityId])).rows[0].n;
}

/** A refusal that wrote nothing: no receipt row, and the invoice still owes what it owed. */
async function refusedWithNothingWritten(invoiceId: string, attempt: () => Promise<unknown>): Promise<AppError> {
  const [before, due] = [await receipts(), await owed(invoiceId)];
  const e = await attempt().catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AppError);
  expect(await receipts()).toBe(before);
  expect(await owed(invoiceId)).toBe(due);
  return e as AppError;
}

let answered = false;
async function answer(value: string): Promise<void> {
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  if (answered) await reopenPolicy(scope, KEY, 'it@example.test');
  await resolvePolicy(scope, KEY, value, reviewerEmail, 'MNE-001-1150');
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
    registerReceiptCommand(p, {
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
  f = await crearInquilino('MNE-001-1150 receipt into a peso account', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  reviewerEmail = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  usdCustomerId = uuidv4();
  mxnCustomerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-1150-USD','Importadora del Norte Inc','XEXX010101000','rfc','USD',$3),
            ($4,$2,'C-1150','Abarrotes del Centro SA','ACE010101AB1','rfc','MXN',$3)`,
    [usdCustomerId, f.entityId, f.userId, mxnCustomerId]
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
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: INVOICE_DAY, tasa: '18.0000', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DAY, tasa: '18.3000', fuente: 'dof', creadoPor: f.userId });
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the default, refuse: the receipt is refused as before, now naming the key and the flag', () => {
  it('USD 1,000.00 into «Operativa BBVA» is refused; nothing is written and the invoice still owes 1,000.00', async () => {
    const inv = await issuedInvoice('1000.00', '0.00');
    const e = await refusedWithNothingWritten(inv.id, () => collect(inv.id, '1000.00', operativaId));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(e.message).toContain('USD');
    expect(e.message).toContain('MXN');
    expect(e.message).toContain(`mnemosine pending define ${KEY} bank_amount`);
    expect(e.message).toContain('--bank-amount');
    expect(await owed(inv.id)).toBe('1000.00');
  }, 60_000);

  it('a bank amount declared under refuse is refused the same way', async () => {
    const inv = await issuedInvoice('1000.00', '0.00');
    const e = await refusedWithNothingWritten(inv.id, () => collect(inv.id, '1000.00', operativaId, '18400.00'));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
  }, 60_000);
});

describe('bank_amount: the bank credited 18,400.00 for an invoice of USD 1,000.00 at 18.00', () => {
  beforeAll(() => answer('bank_amount'));

  it('the hand case through `receipt record --bank-amount`: 1111 18,400.00 in pesos, cxc 18,000.00 in dollars, 400.00 of realized gain', async () => {
    const inv = await issuedInvoice('1000.00', '0.00');
    const r = await cli([
      'receipt', 'record', inv.number, '--amount', '1000.00', '--method', 'spei', '--date', DAY,
      '--bank', 'Operativa BBVA', '--bank-amount', '18400.00',
    ]);
    expect(r.err).not.toMatch(/error/i);
    expect(r.exitCode ?? 0).toBe(0);
    expect(await owed(inv.id)).toBe('0.00');
    const entry = (await query<{ id: string; description: string }>(
      `SELECT je.id, je.description FROM customer_payments cp JOIN journal_entries je ON je.id = cp.journal_entry_id
        JOIN payment_allocations pa ON pa.payment_id = cp.id WHERE pa.invoice_id = $1`, [inv.id]
    )).rows[0];
    expect(await linesOf(entry.id)).toEqual([
      '1111 DR 18400.00',
      `${codeOf(f.roles['cxc'])} CR 18000.00 USD 1000.00 @ 18`,
      '4320 CR 400.00',
    ].sort());
    expect(entry.description).toContain('realized FX gain 400.0000 MXN');
    // The receipt keeps the published rate of its day: the bank's rate lives in the entry.
    const row = (await query<{ rate: string; currency: string; amount: string }>(
      `SELECT exchange_rate::numeric(19,4)::text AS rate, currency_code AS currency, payment_amount::numeric(19,2)::text AS amount
         FROM customer_payments cp JOIN payment_allocations pa ON pa.payment_id = cp.id WHERE pa.invoice_id = $1`, [inv.id]
    )).rows[0];
    expect(row).toEqual({ rate: '18.3000', currency: 'USD', amount: '1000.00' });
  }, 90_000);

  it('the bank credited 17,900.00: 100.00 of realized loss', async () => {
    const inv = await issuedInvoice('1000.00', '0.00');
    const r = await collect(inv.id, '1000.00', operativaId, '17900.00');
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '1111 DR 17900.00',
      `${codeOf(f.roles['cxc'])} CR 18000.00 USD 1000.00 @ 18`,
      '6320 DR 100.00',
    ].sort());
    expect(r.diferenciaCambiaria).toMatchObject({ tipo: 'perdida', montoFuncional: '100.0000' });
  }, 60_000);

  // MNE-001-1164: the owner's answer to MNE-001-1152 takes the VAT to the bank's rate by default
  // (fx_bank_amount_vat_rate = bank_rate); the published 18.30 is the other answer, pinned in mne-001-1164-fx-bank-amount-vat-rate.
  it('a PPD invoice of USD 116.00 at 18.00 collected with 2,140.00: the VAT is caused at the bank\'s rate, 295.17, and the gain is 44.83', async () => {
    const inv = await issuedInvoice('100.00', '16.00');
    const r = await collect(inv.id, '116.00', operativaId, '2140.00');
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '1111 DR 2140.00',
      `${codeOf(f.roles['cxc'])} CR 2088.00 USD 116.00 @ 18`,
      `${codeOf(f.roles['iva_trasladado'])} CR 295.17 USD 16.00 @ 18.4482758621`,
      `${codeOf(f.roles['iva_trasladado_no_cobrado'])} DR 288.00 USD 16.00 @ 18`,
      '4320 CR 44.83',
    ].sort());
  }, 60_000);

  it('receipt reverse mirrors it: 1111 gives back 18,400.00, the invoice owes 1,000.00 again, and no 1111 line keeps a currency', async () => {
    const inv = await issuedInvoice('1000.00', '0.00');
    const r = await collect(inv.id, '1000.00', operativaId, '18400.00');
    const reversed = await reverseCustomerPayment(f.entityId, r.paymentId, { reason: 'Devuelto por el banco', cause: 'taken_back' }, f.userId);
    expect(reversed.reversals).toHaveLength(1);
    expect(await owed(inv.id)).toBe('1000.00');
    const mirror = (await query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1 AND reverses_entry_id = $2`, [f.entityId, r.journalEntry!.id]
    )).rows[0].id;
    expect(await linesOf(mirror)).toEqual([
      '1111 CR 18400.00',
      `${codeOf(f.roles['cxc'])} DR 18000.00 USD 1000.00 @ 18`,
      '4320 DR 400.00',
    ].sort());
    const foreignOnBank = await query(
      `SELECT 1 FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1 AND l.account_id = $2 AND l.currency_code IS NOT NULL`, [f.entityId, f.cuentas['1111']]
    );
    expect(foreignOnBank.rows).toEqual([]);
  }, 90_000);

  it('with no bank amount declared it is refused, naming the flag', async () => {
    const inv = await issuedInvoice('1000.00', '0.00');
    const e = await refusedWithNothingWritten(inv.id, () => collect(inv.id, '1000.00', operativaId));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(e.message).toContain('--bank-amount');
  }, 60_000);

  it('an account kept in a third currency (EUR) is refused: the bank amount is taken only in the books\' currency', async () => {
    const inv = await issuedInvoice('1000.00', '0.00');
    const e = await refusedWithNothingWritten(inv.id, () => collect(inv.id, '1000.00', euroAccountId, '17000.00'));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(e.message).toContain('EUR');
    expect(e.message).toContain('MXN');
  }, 60_000);

  it('a bank amount where it means nothing is refused: a peso invoice, or a dollar invoice with no account named', async () => {
    const mxn = await issuedInvoice('500.00', '80.00', 'MXN');
    const e1 = await refusedWithNothingWritten(mxn.id, () => collect(mxn.id, '580.00', operativaId, '580.00'));
    expect(e1.code).toBe('FX_BANK_AMOUNT_NOT_APPLICABLE');
    const usd = await issuedInvoice('1000.00', '0.00');
    const e2 = await refusedWithNothingWritten(usd.id, () => collect(usd.id, '1000.00', null, '18400.00'));
    expect(e2.code).toBe('FX_BANK_AMOUNT_NOT_APPLICABLE');
  }, 60_000);

  it('a bank amount that is not positive, or finer than the cent, is refused', async () => {
    const inv = await issuedInvoice('1000.00', '0.00');
    const zero = await refusedWithNothingWritten(inv.id, () => collect(inv.id, '1000.00', operativaId, '0'));
    expect(zero.message).toContain('0');
    const fraction = await refusedWithNothingWritten(inv.id, () => collect(inv.id, '1000.00', operativaId, '18400.005'));
    expect(fraction.message).toContain('18400.005');
  }, 60_000);
});

/** The code of the account a role maps to in this fixture. */
let codes: Map<string, string> | undefined;
function codeOf(accountId: string): string {
  codes ??= new Map(Object.entries(f.cuentas).map(([code, id]) => [id, code]));
  const code = codes.get(accountId);
  if (!code) throw new Error(`no code for ${accountId}`);
  return code;
}
