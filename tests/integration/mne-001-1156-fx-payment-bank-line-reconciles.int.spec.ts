import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { crearGrupoDeCotejo } from '../../src/services/banking/match-service.js';
import { registerBankCommand } from '../../src/cli/bank-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1156 (#1066) · BANK RECONCILIATION PAIRS THE PESO STATEMENT LINE
// WITH A FOREIGN-CURRENCY PAYMENT BOOKED AT WHAT THE BANK TOOK.
//
// MNE-001-955 part 1 (#1211) books a USD payment through a peso account at the
// amount the person declares with --bank-amount. The statement of that account
// is in pesos, so naming the payment in a pairing must read pesos, not the
// payment's dollars, and a difference between the two must stay in the
// reconciliation as an item. Hand figures from the plan (bill USD 1,000.00 at
// 18.00, published rate 18.30 on 2026-07-15; one peso account per case with its
// own GL account; July statement, opening 0.00). Every party is synthetic.
// ============================================================

const DAY = '2026-07-15';
let f: Fixture;
let usdVendor: string;
let mxnVendor: string;

apartarCatalogos('exchange_rates');

/** Runs one `bank` leaf in process; what it printed, what it refused, and its exit code. */
async function bank(argv: string[]): Promise<{ out: string; err: string; code: number }> {
  const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((c) => [c, (x: string) => x]));
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine');
    registerBankCommand(program, {
      palette: plain as never,
      shutdown: (c?: number) => { code = c ?? 0; },
      reportError: (e: unknown) => { err.push(String((e as Error).message)); },
    });
    await program.parseAsync(['node', 'mnemosine', 'bank', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { out: out.join(''), err: err.join(''), code };
}

/** The document of a `--json` leaf: the envelope's one row. */
const documentOf = <T>(out: string): T => (JSON.parse(out) as { rows: T[] }).rows[0];

/** A peso bank account with a GL account of its own, so each case reads only its own lines. */
async function mxnAccount(tag: string): Promise<string> {
  const gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, $2, $3, 'asset', 'current_assets', $4, 'debit', $5)`,
    [gl, `1112-${tag}`, `Banco 1156 ${tag}`, f.entityId, f.userId]
  );
  const id = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, $3, 'BBVA México', $4, 'MXN', 'checking')`,
    [id, f.entityId, `Operativa 1156 ${tag}`, gl]
  );
  return id;
}

/** A bill approved on 2026-07-01: USD at 18.00, or pesos. */
async function approvedBill(tag: string, amount: string, currency: 'USD' | 'MXN'): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number,
       subtotal, tax_amount, total_amount, amount_due, amount_paid,
       currency_code, exchange_rate, bill_date, due_date, status, created_by, terms, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$5,$6,0,$6,$6,0,$7,$8,'2026-07-01','2026-07-31','draft',$9,'PPD',$10)`,
    [id, f.entityId, `BILL-1156-${tag}`, currency === 'USD' ? usdVendor : mxnVendor, `CFDI-1156-${tag}`,
     amount, currency, currency === 'USD' ? '18.00' : '1', f.userId, uuidv4()]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Licencia de software',1,$4,$4,0,$4)`,
    [uuidv4(), id, f.cuentas['6100'], amount]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return id;
}

/** The whole bill paid on 2026-07-15 from `account`; `bankAmount` is what the person declared the bank took. */
async function paid(billId: string, amount: string, account: string, bankAmount?: string): Promise<string> {
  const r = await recordVendorPayment(
    {
      entityId: f.entityId, paymentAmount: amount, paymentDate: DAY, paymentMethod: 'spei',
      bankAccountId: account, ...(bankAmount ? { exchangeRate: '18.30', bankAmount } : {}),
      applications: [{ documentId: billId, amountApplied: amount }],
    },
    f.userId
  );
  return r.paymentId;
}

/** The July statement of `account` with one line on 2026-07-15; returns the line's id. */
async function statementLine(account: string, amount: string): Promise<string> {
  const statement = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1, $2, $3, '2026-07-01', '2026-07-31', 0, $4, 'MXN', 'csv', $5, $6)`,
    [statement, f.entityId, account, amount, uuidv4().replace(/-/g, '') + 'e'.repeat(32), f.userId]
  );
  const tx = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type,
       description, is_matched, statement_id)
     VALUES ($1, $2, $3::date, $4, 'debit', 'SPEI ENVIADO SOFTWARE', false, $5)`,
    [tx, account, DAY, amount, statement]
  );
  return tx;
}

/** The payment's own line on the account's GL account: what the reconciliation's books side holds. */
async function bankLineOf(paymentId: string, account: string): Promise<string> {
  const r = await query<{ id: string }>(
    `SELECT jel.id FROM vendor_payments vp
       JOIN journal_entry_lines jel ON jel.journal_entry_id = vp.journal_entry_id
       JOIN bank_accounts ba ON ba.gl_account_id = jel.account_id
      WHERE vp.id = $1 AND ba.id = $2`,
    [paymentId, account]
  );
  expect(r.rows).toHaveLength(1);
  return r.rows[0].id;
}

type Group = { total_bank: string; total_books: string; residual: string; residual_mode: string; matches: unknown[] };
type Item = { type: string; side: string; amount: string; book_item_id: string; transaction_id: string; notes: string; resolved: boolean };
/** The items still open: `status.items` lists the resolved ones too, flagged. */
const open = (r: Run): Item[] => r.status.items.filter((i) => !i.resolved);
type Run = {
  classification: { raised: number };
  status: {
    bank: { balance: string; adjusted: string };
    books: { balance: string; adjusted: string };
    variance: string; ready_to_close: boolean; resolved_items: number; items: Item[]; blockers: Array<{ code: string }>;
  };
};

const pair = (account: string, tx: string, payment: string, ...extra: string[]) =>
  bank(['match', 'create', '--account', account, '--transaction', tx, '--book-item', `vendor_payment:${payment}`, ...extra, '--json']);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1156 peso line against a USD payment');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId },
    'fx_payment_through_other_currency_account', 'bank_amount', email, 'MNE-001-1156');
  usdVendor = uuidv4();
  mxnVendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1156-USD','Software en Dólares SA','SDO010101AB1','rfc','USD',$3),
            ($4,$2,'V-1156','Papelería del Centro SA','PCE010101AB1','rfc','MXN',$3)`,
    [usdVendor, f.entityId, f.userId, mxnVendor]
  );
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DAY, tasa: '18.3000', fuente: 'dof', creadoPor: f.userId });
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the bank took 18,400.00 for USD 1,000.00: the payment pairs with the peso line of 18,400.00', () => {
  it('pairing the line with the payment reads its 18,400.00 pesos, and the July reconciliation balances with no item', async () => {
    const account = await mxnAccount('a');
    const payment = await paid(await approvedBill('a', '1000.00', 'USD'), '1000.00', account, '18400.00');
    const tx = await statementLine(account, '-18400.00');

    const paired = await pair(account, tx, payment);
    expect(paired.err).toBe('');
    expect(paired.code).toBe(0);
    const group = documentOf<Group>(paired.out);
    expect([group.total_bank, group.total_books, group.residual]).toEqual(['-18400.0000', '-18400.0000', '0.0000']);

    const run = documentOf<Run>((await bank(['reconciliation', 'run', account, '--period', '2026-07', '--json'])).out);
    expect(run.classification.raised).toBe(0);
    expect(run.status.items).toEqual([]);
    expect([run.status.bank.balance, run.status.books.balance, run.status.variance]).toEqual(['-18400.00', '-18400.00', '0.00']);
    expect(run.status.ready_to_close).toBe(true);
  }, 60_000);
});

describe('the person typed 18,040.00 and the bank took 18,400.00: the reconciliation names the 360.00', () => {
  let account: string;
  let payment: string;
  let tx: string;

  beforeAll(async () => {
    account = await mxnAccount('b');
    payment = await paid(await approvedBill('b', '1000.00', 'USD'), '1000.00', account, '18040.00');
    tx = await statementLine(account, '-18400.00');
  }, 60_000);

  it('before anyone pairs them, July holds both full amounts: the engine does not pair 18,040.00 with 18,400.00 by itself', async () => {
    const run = documentOf<Run>((await bank(['reconciliation', 'run', account, '--period', '2026-07', '--json'])).out);
    expect(run.status.items.map((i) => [i.type, i.amount]).sort()).toEqual([
      ['cargo-del-banco', '-18400.00'],
      ['cheque-en-circulacion', '-18040.00'],
    ]);
  }, 60_000);

  it('pairing without a declared residual is refused naming bank −18,400.00, books −18,040.00 and the −360.00 between them', async () => {
    const refused = await pair(account, tx, payment);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('-18400.0000');
    expect(refused.err).toContain('-18040.0000');
    expect(refused.err).toContain('-360.0000');
  }, 60_000);

  it('kept, the −360.00 is a books-side item on the payment\'s bank line, and the books reach the bank', async () => {
    const kept = await pair(account, tx, payment, '--residual', 'keep');
    expect(kept.code).toBe(0);
    expect(documentOf<Group>(kept.out).residual).toBe('-360.0000');

    // The two full items of the first pass are resolved by the pairing; only the residual is raised.
    const run = documentOf<Run>((await bank(['reconciliation', 'run', account, '--period', '2026-07', '--resume', '--json'])).out);
    expect(run.classification.raised).toBe(1);
    expect(run.status.resolved_items).toBe(2);
    expect(open(run)).toHaveLength(1);
    const [item] = open(run);
    expect([item.type, item.side, item.amount]).toEqual(['cargo-del-banco', 'libros', '-360.00']);
    expect(item.book_item_id).toBe(await bankLineOf(payment, account));
    expect(item.notes).toContain('18040.00 MXN the bank took for 1000.00 USD');
    // Books −18,040.00 + (−360.00) = −18,400.00 = bank.
    expect([run.status.bank.adjusted, run.status.books.balance, run.status.books.adjusted, run.status.variance])
      .toEqual(['-18400.00', '-18040.00', '-18400.00', '0.00']);
    // Open, and undated: a person has to take it.
    expect(run.status.ready_to_close).toBe(false);
    expect(run.status.blockers.map((b) => b.code)).toEqual(['partida-sin-fechar']);

    const again = documentOf<Run>((await bank(['reconciliation', 'run', account, '--period', '2026-07', '--resume', '--json'])).out);
    expect(again.classification.raised).toBe(0);
    expect(open(again).map((i) => i.amount)).toEqual(['-360.00']);
  }, 60_000);
});

describe('a payment that moved nothing on this account cannot be paired with its line', () => {
  it('a USD payment through another peso account is refused by key against this account, and nothing is written', async () => {
    const account = await mxnAccount('c');
    const other = await mxnAccount('c2');
    const payment = await paid(await approvedBill('c', '1000.00', 'USD'), '1000.00', other, '18400.00');
    const tx = await statementLine(account, '-18400.00');

    const e = await crearGrupoDeCotejo(
      entityScope(f.tenantId, f.entityId),
      { cuentaId: account, banco: [tx], libros: [{ tipo: 'vendor_payment', id: payment }] },
      { userId: f.userId }
    ).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).messageKey?.key).toBe('error.VALIDATION_ERROR.bank_match.payment_not_on_account');
    expect((e as AppError).message).toContain('USD');
    expect((e as AppError).message).toContain('Operativa 1156 c');
    const groups = await query('SELECT 1 FROM reconciliation_match_groups WHERE bank_account_id = $1', [account]);
    expect(groups.rows).toHaveLength(0);
  }, 60_000);
});

describe('a peso payment paired by payment', () => {
  it('its own bank line is explained by the pairing, not raised as an outstanding cheque', async () => {
    const account = await mxnAccount('d');
    const payment = await paid(await approvedBill('d', '5000.00', 'MXN'), '5000.00', account);
    const tx = await statementLine(account, '-5000.00');
    expect((await pair(account, tx, payment)).code).toBe(0);

    const run = documentOf<Run>((await bank(['reconciliation', 'run', account, '--period', '2026-07', '--json'])).out);
    expect(run.classification.raised).toBe(0);
    expect(run.status.items).toEqual([]);
    expect([run.status.bank.balance, run.status.books.balance, run.status.variance]).toEqual(['-5000.00', '-5000.00', '0.00']);
  }, 60_000);
});
