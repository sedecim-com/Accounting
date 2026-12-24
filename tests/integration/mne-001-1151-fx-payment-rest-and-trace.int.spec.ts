import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { completePaymentTrace } from '../../src/services/payments/payment-trace-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { registerPaymentCommands } from '../../src/cli/payment-command.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { AppError } from '../../src/utils/errors.js';
import billsRouter from '../../src/api/rest/routes/bills.js';

// ============================================================
// MNE-001-1151 (#1066) · THE BANK AMOUNT REACHES THE OTHER TWO DOORS OF A
// VENDOR PAYMENT.
//
// #1211 taught `payment create --bank-amount` to book a dollar payment through
// a peso account at what the bank took, under fx_payment_through_other_currency_account
// = bank_amount. POST /v1/bills/payments dropped the amount, and
// `payment trace record --bank` refused in words that named no way out. Here
// the route takes `bank_amount` with the CLI's refusals and gives the CLI's
// entry, and the trace refuses by key naming `payment reverse` and
// `payment create --bank-amount`: linking an account writes no figure, so it
// never rewrites the entry. Hand figures from the plan; every party is synthetic.
// ============================================================

const KEY = 'fx_payment_through_other_currency_account';
const DAY = '2026-07-15';
const TO_ACCOUNT = '002180001122334455';

let f: Fixture;
let server: Servidor;
let usdVendorId: string;
let mxnVendorId: string;
let operativaId: string;
let euroAccountId: string;
let reviewerEmail: string;

apartarCatalogos('exchange_rates');

/** A bill of `subtotal` + `iva` in `currency` at 18.00, approved on 2026-07-01. */
async function approvedBill(subtotal: string, iva: string, currency = 'USD'): Promise<{ id: string; number: string; vendor: string }> {
  const id = uuidv4();
  const number = `BILL-${id.slice(0, 8)}`;
  const total = (Number(subtotal) + Number(iva)).toFixed(2);
  const vendor = currency === 'USD' ? usdVendorId : mxnVendorId;
  await query(
    `INSERT INTO bills (
       id, entity_id, bill_number, vendor_id, vendor_invoice_number,
       subtotal, tax_amount, total_amount, amount_due, amount_paid,
       currency_code, exchange_rate, bill_date, due_date, status, created_by, terms, cfdi_uuid
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,0,$9,$10,'2026-07-01','2026-07-31','draft',$11,'PPD',$12)`,
    [id, f.entityId, number, vendor, `CFDI-${id.slice(0, 8)}`,
     subtotal, iva, total, currency, currency === 'USD' ? '18.00' : '1', f.userId, uuidv4()]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Licencia de software',1,$4,$4,$5,$6)`,
    [uuidv4(), id, f.cuentas['6100'], subtotal, iva, total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, number, vendor };
}

/** The whole bill paid over REST, as an integrator would: no rate, the day's DOF resolves it. */
const payOverRest = (bill: { id: string; vendor: string }, amount: string, extra: Record<string, unknown> = {}) =>
  pedir(server, 'POST', '/v1/bills/payments', {
    entity_id: f.entityId, vendor_id: bill.vendor, payment_amount: amount, payment_method: 'spei',
    payment_date: DAY, applications: [{ bill_id: bill.id, amount_applied: amount }], ...extra,
  }, { 'Idempotency-Key': uuidv4() });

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

/** The payment that settled `billId`: its id, its entry and what it stored. */
async function paymentOf(billId: string): Promise<{ id: string; entry: string; rate: string; currency: string; amount: string }> {
  return (await query<{ id: string; entry: string; rate: string; currency: string; amount: string }>(
    `SELECT vp.id, vp.journal_entry_id AS entry, vp.exchange_rate::numeric(19,4)::text AS rate,
            vp.currency_code AS currency, vp.payment_amount::numeric(19,2)::text AS amount
       FROM vendor_payments vp JOIN payment_applications pa ON pa.payment_id = vp.id WHERE pa.bill_id = $1`, [billId]
  )).rows[0];
}

async function owed(billId: string): Promise<string> {
  return (await query<{ due: string }>('SELECT amount_due::numeric(19,2)::text AS due FROM bills WHERE id = $1', [billId])).rows[0].due;
}
async function payments(): Promise<number> {
  return (await query<{ n: number }>('SELECT count(*)::int AS n FROM vendor_payments WHERE entity_id = $1', [f.entityId])).rows[0].n;
}

/** A REST refusal that wrote nothing: a 422 with `code`, no payment row, and the bill still owes what it owed. */
async function restRefused(bill: { id: string; vendor: string }, amount: string, extra: Record<string, unknown>): Promise<{ code: string; message: string }> {
  const [before, due] = [await payments(), await owed(bill.id)];
  const r = await payOverRest(bill, amount, extra);
  expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(422);
  expect(await payments()).toBe(before);
  expect(await owed(bill.id)).toBe(due);
  return (r.body as { errors: Array<{ code: string; message: string }> }).errors[0];
}

/** Every entry of the entity and every line, whole: a refused or a bank-only completion touches none. */
async function ledger(): Promise<string> {
  await drainAttestations(2000);
  const r = await query<{ row: unknown }>(
    `SELECT jsonb_build_object('entry', to_jsonb(je), 'lines',
              (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.line_number) FROM journal_entry_lines l WHERE l.journal_entry_id = je.id)) AS row
       FROM journal_entries je WHERE je.entity_id = $1 ORDER BY je.id`, [f.entityId]
  );
  return JSON.stringify(r.rows);
}

async function traceRow(id: string): Promise<{ bank: string | null; toAccount: string | null; audits: number }> {
  const row = (await query<{ bank: string | null; to_account: string | null }>(
    'SELECT bank_account_id AS bank, cuenta_destino AS to_account FROM vendor_payments WHERE id = $1', [id]
  )).rows[0];
  const audits = (await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_log
      WHERE entity_type = 'vendor_payments' AND entity_id = $1 AND new_values->>'evento' = 'complete_trace'`, [id]
  )).rows[0].n;
  return { bank: row.bank, toAccount: row.to_account, audits };
}

let answered = false;
async function answer(value: string): Promise<void> {
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  if (answered) await reopenPolicy(scope, KEY, 'it@example.test');
  await resolvePolicy(scope, KEY, value, reviewerEmail, 'MNE-001-1151');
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

/**
 * USD 1,000.00 paid with no bank account, as it was recorded before MNE-001-1332: it posts to the `banco` role, 1111, in dollars at 18.30.
 * Decision review #1506: such a payment is recorded only while 1111 itself declares dollars (or was
 * recorded before that rule), so 1111 declares them for the payment and drops them before the link.
 */
async function paidWithoutAccount(): Promise<{ id: string; entry: string }> {
  const bill = await approvedBill('1000.00', '0.00');
  const declare = (currency: string | null) =>
    query('UPDATE accounts SET currency_code = $1 WHERE id = $2 AND entity_id = $3', [currency, f.cuentas['1111'], f.entityId]);
  await declare('USD');
  const r = await recordVendorPayment(
    {
      entityId: f.entityId, paymentAmount: '1000.00', paymentDate: DAY, paymentMethod: 'spei', bankAccountId: null, bankLeftUnnamed: true,
      applications: [{ documentId: bill.id, amountApplied: '1000.00' }],
    },
    f.userId
  ).finally(() => declare(null));
  expect(await linesOf(r.journalEntry!.id)).toEqual([
    '1111 CR 18300.00 USD 1000.00 @ 18.3',
    '2110 DR 18000.00 USD 1000.00 @ 18',
    '6320 DR 300.00',
  ]);
  return { id: r.paymentId, entry: r.journalEntry!.id };
}

/** Linking «Operativa BBVA» (MXN) afterwards is refused by key, and writes nothing. */
async function linkRefused(): Promise<void> {
  const p = await paidWithoutAccount();
  const before = await ledger();
  const e = await completePaymentTrace(f.entityId, 'vendor', p.id, { bankAccountId: operativaId }, 'Estado de cuenta de julio', f.userId)
    .catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AppError);
  expect((e as AppError).code).toBe('FX_BANK_CURRENCY_MISMATCH');
  const message = (e as AppError).message;
  expect(message).toContain('USD');
  expect(message).toContain('MXN');
  expect(message).toContain('Operativa BBVA');
  expect(message).toContain('mnemosine payment reverse');
  expect(message).toContain('mnemosine payment create');
  expect(message).toContain('--bank-amount');
  expect(message).toContain(KEY);
  expect(await traceRow(p.id)).toEqual({ bank: null, toAccount: null, audits: 0 });
  expect(await ledger()).toBe(before);
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1151 bank amount over REST and trace');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  reviewerEmail = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  usdVendorId = uuidv4();
  mxnVendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1151-USD','Software en Dólares SA','SDO010101AB1','rfc','USD',$3),
            ($4,$2,'V-1151','Papelería del Centro SA','PCE010101AB1','rfc','MXN',$3)`,
    [usdVendorId, f.entityId, f.userId, mxnVendorId]
  );
  // «Operativa BBVA» is kept in pesos and posts to 1111, the `banco` role; «Cuenta en euros» has a GL account of its own.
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
  server = await levantar([['/v1/bills', billsRouter]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await server?.cerrar();
  await closeDatabase();
});

describe('the default, refuse', () => {
  it('REST: a dollar payment through the peso account is refused by key, naming the key, with or without bank_amount', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    const bare = await restRefused(bill, '1000.00', { bank_account_id: operativaId });
    expect(bare.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(bare.message).toContain(`mnemosine pending define ${KEY} bank_amount`);
    const withAmount = await restRefused(bill, '1000.00', { bank_account_id: operativaId, bank_amount: '18400.00' });
    expect(withAmount.code).toBe('FX_BANK_CURRENCY_MISMATCH');
  }, 60_000);

  it('trace: linking the peso account to a dollar payment made with no account is refused, naming payment reverse and payment create --bank-amount', linkRefused, 60_000);
});

describe('bank_amount: the bank took 18,400.00 for a bill of USD 1,000.00 at 18.00', () => {
  beforeAll(() => answer('bank_amount'));

  it('REST gives the entry `payment create --bank-amount` gives: 1111 CR 18,400.00, 2110 DR 18,000.00 in dollars, 6320 DR 400.00', async () => {
    const viaCli = await approvedBill('1000.00', '0.00');
    const r1 = await cli([
      'payment', 'create', viaCli.number, '--amount', '1000.00', '--method', 'spei', '--date', DAY,
      '--bank', 'Operativa BBVA', '--bank-amount', '18400.00',
    ]);
    expect(r1.err).not.toMatch(/error/i);
    expect(r1.exitCode ?? 0).toBe(0);

    const viaRest = await approvedBill('1000.00', '0.00');
    const r2 = await payOverRest(viaRest, '1000.00', { bank_account_id: operativaId, bank_amount: '18400.00' });
    expect(r2.status, JSON.stringify(r2.body).slice(0, 400)).toBe(201);

    const [cliPayment, restPayment] = [await paymentOf(viaCli.id), await paymentOf(viaRest.id)];
    const expected = [
      '1111 CR 18400.00',
      '2110 DR 18000.00 USD 1000.00 @ 18',
      '6320 DR 400.00',
    ];
    expect(await linesOf(cliPayment.entry)).toEqual(expected);
    expect(await linesOf(restPayment.entry)).toEqual(expected);
    expect(await owed(viaRest.id)).toBe('0.00');
    // The payment keeps the published rate of its day through either door: the bank's rate lives in the entry.
    expect({ rate: restPayment.rate, currency: restPayment.currency, amount: restPayment.amount })
      .toEqual({ rate: '18.3000', currency: 'USD', amount: '1000.00' });
    expect({ rate: cliPayment.rate, currency: cliPayment.currency, amount: cliPayment.amount })
      .toEqual({ rate: '18.3000', currency: 'USD', amount: '1000.00' });
  }, 90_000);

  it('REST refuses by the same keys as the CLI: no amount, a third currency, a peso bill, zero, a fraction of a cent', async () => {
    const usd = await approvedBill('1000.00', '0.00');
    const missing = await restRefused(usd, '1000.00', { bank_account_id: operativaId });
    expect(missing.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(missing.message).toContain('--bank-amount');
    const euro = await restRefused(usd, '1000.00', { bank_account_id: euroAccountId, bank_amount: '17000.00' });
    expect(euro.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(euro.message).toContain('EUR');
    const noAccount = await restRefused(usd, '1000.00', { bank_amount: '18400.00' });
    // Two active accounts and none named: it asks which, before it looks at the amount (MNE-001-1332).
    expect(noAccount.code).toBe('VALIDATION_ERROR');
    expect(noAccount.message).toContain('Cuenta en euros, Operativa BBVA');
    const zero = await restRefused(usd, '1000.00', { bank_account_id: operativaId, bank_amount: '0' });
    expect(zero.code).toBe('VALIDATION_ERROR');
    const fraction = await restRefused(usd, '1000.00', { bank_account_id: operativaId, bank_amount: '18400.005' });
    expect(fraction.code).toBe('VALIDATION_ERROR');
    expect(fraction.message).toContain('18400.005');

    const mxn = await approvedBill('500.00', '80.00', 'MXN');
    const mxnRefusal = await restRefused(mxn, '580.00', { bank_account_id: operativaId, bank_amount: '580.00' });
    expect(mxnRefusal.code).toBe('FX_BANK_AMOUNT_NOT_APPLICABLE');
  }, 90_000);

  it('trace: linking afterwards is still refused under bank_amount: it would not rewrite the entry', linkRefused, 60_000);

  it('trace: a payment made with --bank-amount through «Operativa BBVA» completes its trace; the account it holds is reported unchanged', async () => {
    const bill = await approvedBill('1000.00', '0.00');
    await recordVendorPayment(
      {
        entityId: f.entityId, paymentAmount: '1000.00', paymentDate: DAY, paymentMethod: 'spei',
        bankAccountId: operativaId, bankAmount: '18400.00',
        applications: [{ documentId: bill.id, amountApplied: '1000.00' }],
      },
      f.userId
    );
    const p = await paymentOf(bill.id);
    expect(await linesOf(p.entry)).toEqual(['1111 CR 18400.00', '2110 DR 18000.00 USD 1000.00 @ 18', '6320 DR 400.00']);
    const before = await ledger();
    const done = await completePaymentTrace(
      f.entityId, 'vendor', p.id, { bankAccountId: operativaId, toAccount: TO_ACCOUNT }, 'Comprobante SPEI', f.userId
    );
    expect(done.filled.map((x) => x.flag)).toEqual(['--to-account']);
    expect(done.unchanged.map((x) => x.flag)).toEqual(['--bank']);
    expect(await traceRow(p.id)).toEqual({ bank: operativaId, toAccount: TO_ACCOUNT, audits: 1 });
    expect(await ledger()).toBe(before);
  }, 60_000);
});
