import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { issueInvoice } from '../../src/services/ar/invoice-service.js';
import { recordCustomerPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { registerReceiptCommand } from '../../src/cli/receipt-command.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { AppError } from '../../src/utils/errors.js';
import billsRouter from '../../src/api/rest/routes/bills.js';

/**
 * Decision review #1506, second item · A foreign-currency payment or receipt
 * that names no bank account does not book dollars on a peso account.
 *
 * NIF B-15 (src/ai/docs/nif-registro.md:137-146): only monetary items held in
 * a foreign currency are revalued at the closing rate. CFF art. 20, third
 * paragraph (official text, last reform DOF 09-04-2026): money the bank
 * converted is measured at the rate it was acquired at, which a receipt with
 * no account does not know.
 *
 * Hand figures: USD 1,000.00 collected at 18.00 with no bank account, where
 * the `banco` role is the peso account 1020. On develop before this change it
 * posted DR 1020 18,000.00 with USD 1,000.00 in its FX columns, and the June
 * close at 18.50 booked a 500.00 exchange gain on peso cash. Now it is
 * refused, naming --bank (and bank_account_id over REST), unless the `banco`
 * role account is itself declared in the payment's currency. Every party is
 * synthetic.
 */

const DAY = '2026-06-15';
const CLOSE = '2026-06-30';

let f: Fixture;
let server: Servidor;
let usdCustomerId: string;
let usdVendorId: string;
let functionalCash: string; // 1020, the `banco` role
let dollarAccountId: string; // «Cuenta en dólares», a bank account kept in USD

apartarCatalogos('exchange_rates');

/** An issued USD invoice of `total` with no VAT, at the published 18.00 of DAY. */
async function usdInvoice(total = '1000.00'): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `INV-1506-${id.slice(0, 8)}`;
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
       total_amount, amount_due, currency_code, exchange_rate, invoice_date, due_date, status, terms, created_by)
     VALUES ($1,$2,$3,$4,$5,0,$5,$5,'USD','1.0000000000',$6,$6,'draft','PPD',$7)`,
    [id, f.entityId, number, usdCustomerId, total, DAY, f.userId]
  );
  await query(
    `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price,
       revenue_account_id, tax_amount, line_amount, total_amount, tipo_factor, tax_rate)
     VALUES ($1,$2,1,'Servicio exportado',1,$3,$4,0,$3,$3, 'tasa', 0)`,
    [uuidv4(), id, total, f.cuentas['4100']]
  );
  await issueInvoice(id, f.userId, { entityId: f.entityId });
  return { id, number };
}

/** An approved USD bill of `total` with no VAT, at 18.00. */
async function usdBill(total = '1000.00'): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,0,$6,$6,0,'USD',18,$7,$7,'draft',$8)`,
    [id, f.entityId, `BILL-1506-${id.slice(0, 8)}`, usdVendorId, `V-${id.slice(0, 8)}`, total, DAY, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio en USD',1,$4,$4,0,$4)`,
    [uuidv4(), id, f.cuentas['6100'], total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return id;
}

const collect = (invoiceId: string, bank: string | null = null) =>
  recordCustomerPayment(
    {
      entityId: f.entityId, paymentAmount: '1000.00', paymentDate: DAY, paymentMethod: 'spei', bankAccountId: bank,
      applications: [{ documentId: invoiceId, amountApplied: '1000.00' }],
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

/** What a refusal must leave untouched: payments of both sides, entries, and the lines on 1020. */
async function written(): Promise<{ receipts: number; payments: number; entries: number; onFunctionalCash: number }> {
  const { rows } = await query<{ receipts: number; payments: number; entries: number; on_functional_cash: number }>(
    `SELECT (SELECT count(*)::int FROM customer_payments WHERE entity_id = $1) AS receipts,
            (SELECT count(*)::int FROM vendor_payments WHERE entity_id = $1) AS payments,
            (SELECT count(*)::int FROM journal_entries WHERE entity_id = $1) AS entries,
            (SELECT count(*)::int FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
              WHERE je.entity_id = $1 AND l.account_id = $2) AS on_functional_cash`,
    [f.entityId, functionalCash]
  );
  const r = rows[0];
  return { receipts: r.receipts, payments: r.payments, entries: r.entries, onFunctionalCash: r.on_functional_cash };
}

async function refused(attempt: () => Promise<unknown>): Promise<AppError> {
  const before = await written();
  const e = await attempt().then(
    async (r) => {
      const entry = (r as { journalEntry?: { id: string } | null }).journalEntry;
      return entry ? `posted: ${JSON.stringify(await linesOf(entry.id))}` : r;
    },
    (x: unknown) => x
  );
  expect(e, String(e)).toBeInstanceOf(AppError);
  expect(await written()).toEqual(before);
  return e as AppError;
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

const register = (active: boolean) =>
  query('UPDATE bank_accounts SET is_active = $2 WHERE id = $1 AND entity_id = $3', [dollarAccountId, active, f.entityId]);

const declare = (accountId: string, currency: string | null) =>
  query('UPDATE accounts SET currency_code = $2 WHERE id = $1 AND entity_id = $3', [accountId, currency, f.entityId]);

beforeAll(async () => {
  f = await crearInquilino('Decision review 1506 payment names its bank');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  usdCustomerId = uuidv4();
  usdVendorId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-1506-USD','Importadora del Norte Inc','XEXX010101000','rfc','USD',$3)`,
    [usdCustomerId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1506-USD','Software en Dólares SA','SDO010101AB1','rfc','USD',$3)`,
    [usdVendorId, f.entityId, f.userId]
  );
  // The `banco` role is 1020, a peso account that declares no currency; «Cuenta en dólares» posts to 1030.
  functionalCash = f.cuentas['1020'] ?? uuidv4();
  const dollarGl = uuidv4();
  if (!f.cuentas['1020']) {
    await query(
      `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
       VALUES ($1, '1020', 'Bancos moneda nacional', 'asset', 'current_assets', $2, 'debit', $3)`,
      [functionalCash, f.entityId, f.userId]
    );
  }
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, currency_code, created_by)
     VALUES ($1, '1030', 'Bancos dólares', 'asset', 'current_assets', $2, 'debit', 'USD', $3)`,
    [dollarGl, f.entityId, f.userId]
  );
  await query(
    `UPDATE account_roles SET account_id = $1 WHERE entity_id = $2 AND role = 'banco' AND qualifier IS NULL`,
    [functionalCash, f.entityId]
  );
  await declare(functionalCash, null);
  // Inactive until a test registers it: with one active account a payment takes that one (MNE-001-1332).
  dollarAccountId = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
     VALUES ($1,$2,'Cuenta en dólares','BBVA México',$3,'USD',false)`,
    [dollarAccountId, f.entityId, dollarGl]
  );
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DAY, tasa: '18.0000', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: CLOSE, tasa: '18.5000', fuente: 'dof', creadoPor: f.userId });
  server = await levantar([['/v1/bills', billsRouter]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await server?.cerrar();
  await closeDatabase();
});

describe('a USD 1,000 receipt at 18.00 with no bank account, where the banco role is the peso account 1020', () => {
  it('`receipt record` with no --bank is refused, naming --bank and 1020; nothing is written', async () => {
    const inv = await usdInvoice();
    const before = await written();
    const r = await cli(['receipt', 'record', inv.number, '--amount', '1000.00', '--method', 'spei', '--date', DAY]);
    expect(r.exitCode, r.err).not.toBe(0);
    expect(r.exitCode).toBeDefined();
    expect(r.err).toContain('--bank');
    expect(r.err).toContain('USD');
    expect(r.err).toContain('1020');
    expect(await written()).toEqual(before);
  }, 90_000);

  it('the service refuses by key, in English and Spanish, whether 1020 declares no currency or declares MXN', async () => {
    const inv = await usdInvoice();
    const undeclared = await refused(() => collect(inv.id));
    expect(undeclared.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(undeclared.messageKey).toMatchObject({
      key: 'error.FX_BANK_CURRENCY_MISMATCH.no_bank_account',
      params: { currency: 'USD', account: '1020', declared: 'none' },
    });
    expect(undeclared.message).toContain('--bank');
    expect(undeclared.message).toContain('bank_account_id');
    expect(undeclared.localized('es')).toContain('no nombra cuenta bancaria');

    await declare(functionalCash, 'MXN');
    try {
      const inMxn = await refused(() => collect(inv.id));
      expect(inMxn.messageKey).toMatchObject({ params: { currency: 'USD', account: '1020', declared: 'MXN' } });
      expect(inMxn.message).toContain('MXN');
    } finally {
      await declare(functionalCash, null);
    }
  }, 90_000);

  it('a USD vendor payment with no bank account is refused the same way, over the service and over REST', async () => {
    const bill = await usdBill();
    const e = await refused(() => recordVendorPayment(
      {
        entityId: f.entityId, paymentAmount: '1000.00', paymentDate: DAY, paymentMethod: 'spei', bankAccountId: null,
        applications: [{ documentId: bill, amountApplied: '1000.00' }],
      },
      f.userId
    ));
    expect(e.code).toBe('FX_BANK_CURRENCY_MISMATCH');
    expect(e.message).toContain('--bank');

    const before = await written();
    const rest = await pedir(server, 'POST', '/v1/bills/payments', {
      entity_id: f.entityId, vendor_id: usdVendorId, payment_amount: '1000.00', payment_method: 'spei',
      payment_date: DAY, applications: [{ bill_id: bill, amount_applied: '1000.00' }],
    }, { 'Idempotency-Key': uuidv4() });
    expect(rest.status, JSON.stringify(rest.body).slice(0, 400)).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(rest.body)).toContain('FX_BANK_CURRENCY_MISMATCH');
    expect(JSON.stringify(rest.body)).toContain('bank_account_id');
    expect(await written()).toEqual(before);
  }, 90_000);

  it('the June close at 18.50 finds no dollars on 1020: no 500.00 exchange gain on peso cash', async () => {
    const run = await revalueForeignBalances({ tenantId: f.tenantId, entityId: f.entityId }, f.periodos[6], f.userId, { dryRun: true });
    expect(run.lines.filter((l) => l.accountId === functionalCash)).toEqual([]);
    const foreignOnFunctionalCash = await query(
      `SELECT 1 FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1 AND l.account_id = $2 AND l.currency_code IS NOT NULL`,
      [f.entityId, functionalCash]
    );
    expect(foreignOnFunctionalCash.rows).toEqual([]);
  }, 60_000);
});

describe('what still posts', () => {
  it.each([['naming', ['--bank', 'Cuenta en dólares']], ['having only', []]])('%s a bank account kept in dollars: DR 1030 18,000.00 USD 1,000.00 @ 18', async (_, bank) => {
    const inv = await usdInvoice();
    await register(true);
    const r = await cli(['receipt', 'record', inv.number, '--amount', '1000.00', '--method', 'spei', '--date', DAY, ...bank]).finally(() => register(false));
    expect(r.exitCode ?? 0, r.err).toBe(0);
    const entry = (await query<{ id: string }>(
      `SELECT cp.journal_entry_id AS id FROM customer_payments cp JOIN payment_allocations pa ON pa.payment_id = cp.id
        WHERE pa.invoice_id = $1`, [inv.id]
    )).rows[0].id;
    expect(await linesOf(entry)).toEqual([
      '1030 DR 18000.00 USD 1000.00 @ 18',
      `${codeOf(f.roles['cxc'])} CR 18000.00 USD 1000.00 @ 18`,
    ].sort());
  }, 90_000);

  it('with no account named, when the banco role account is itself declared in USD: it posts there in dollars', async () => {
    await declare(functionalCash, 'USD');
    try {
      const inv = await usdInvoice();
      const r = await collect(inv.id);
      expect(await linesOf(r.journalEntry!.id)).toEqual([
        '1020 DR 18000.00 USD 1000.00 @ 18',
        `${codeOf(f.roles['cxc'])} CR 18000.00 USD 1000.00 @ 18`,
      ].sort());
    } finally {
      await declare(functionalCash, null);
    }
  }, 90_000);
});

/** The code of the account a role maps to in this fixture. */
let codes: Map<string, string> | undefined;
function codeOf(accountId: string): string {
  codes ??= new Map(Object.entries(f.cuentas).map(([code, id]) => [id, code]));
  const code = codes.get(accountId);
  if (!code) throw new Error(`no code for ${accountId}`);
  return code;
}
