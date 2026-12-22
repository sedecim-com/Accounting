import { describe, it, expect, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import {
  sealYearWithoutAttestations, acceptSealOverUnsealedMonths, closeOverEarlierOpenPeriods, crearInquilino, type Fixture,
} from './helpers/tenant-fixture.js';
import { closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { softClosePeriod, hardClosePeriod } from '../../src/services/accounting/period-close.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { registerTieOutCommand } from '../../src/cli/tie-out-command.js';
import { palette } from '../../src/cli/palette.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-874 (#1067) · THE STATEMENTS TIED TO EACH OTHER, on real books.
//
// The acceptance's case, by hand: capital stock 50,000.00 and accumulated
// results 8,000.00 in January; in July sales of 5,000.00 and rent of 3,300.00.
// Profit 1,700.00 in the income statement, the balance sheet and the first
// line of the cash flow; cash 50,000 + 8,000 + 5,000 − 3,300 = 59,700.00;
// closing equity 58,000 + 1,700 = 59,700.00 in the changes in equity and the
// balance sheet; debits and credits 50,000 + 8,000 + 5,000 + 3,300 = 66,300.00.
// ============================================================

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

type Rows = Array<Record<string, string>>;

async function post(f: Fixture, date: string, description: string, debit: string, credit: string, amount: string) {
  return createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, description,
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description },
      { account_id: credit, debit_amount: null, credit_amount: amount, description },
    ],
    f.userId, { autoPost: true }
  );
}

async function acceptanceBooks(name: string): Promise<{ f: Fixture; salesEntryId: string }> {
  const f = await crearInquilino(name);
  enterTenant(f.tenantId);
  await post(f, '2026-01-10', 'Capital stock', f.cuentas['1111'], f.cuentas['3100'], '50000.0000');
  await post(f, '2026-01-10', 'Accumulated results', f.cuentas['1111'], f.cuentas['3200'], '8000.0000');
  const sales = await post(f, '2026-07-15', 'Sales', f.cuentas['1111'], f.cuentas['4100'], '5000.0000');
  await post(f, '2026-07-15', 'Office rent', f.cuentas['6120'], f.cuentas['1111'], '3300.0000');
  return { f, salesEntryId: sales.id };
}

async function closeYear(f: Fixture): Promise<void> {
  await acceptSealOverUnsealedMonths(f);
  await closeOverEarlierOpenPeriods(f);
  await sealYearWithoutAttestations(f);
  await softClosePeriod(f.periodos[12], f.entityId, f.userId);
  await hardClosePeriod(f.periodos[12], f.entityId, f.userId, 'year-end close');
}

/** Runs `sql` with the triggers of the posted lines off, and leaves each one in the mode it had: the sealed ones are ENABLE ALWAYS. */
async function pastTheTriggers(sql: string, params: unknown[]): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ name: string; always: boolean }>(
      `SELECT quote_ident(tgname) AS name, tgenabled = 'A' AS always
         FROM pg_trigger WHERE tgrelid = 'journal_entry_lines'::regclass AND NOT tgisinternal AND tgenabled <> 'D'`
    );
    await client.query('ALTER TABLE journal_entry_lines DISABLE TRIGGER USER');
    await client.query(sql, params);
    for (const t of rows) await client.query(`ALTER TABLE journal_entry_lines ENABLE ${t.always ? 'ALWAYS ' : ''}TRIGGER ${t.name}`);
  });
}

/**
 * Runs `fn` while a posted entry carries a debit with no other side, which the
 * ledger's triggers refuse. The line goes away afterwards: the database is
 * shared, and other specs check its whole ledger and its seals.
 */
async function withStrayDebit<T>(f: Fixture, entryId: string, accountId: string, amount: string, fn: () => Promise<T>): Promise<T> {
  await pastTheTriggers(
    `INSERT INTO journal_entry_lines (journal_entry_id, account_id, tenant_id, line_number, debit_amount, credit_amount, description)
     VALUES ($1, $2, $3, 99, $4, NULL, 'stray')`,
    [entryId, accountId, f.tenantId, amount]
  );
  try {
    return await fn();
  } finally {
    await pastTheTriggers('DELETE FROM journal_entry_lines WHERE journal_entry_id = $1 AND tenant_id = $2 AND line_number = 99', [entryId, f.tenantId]);
  }
}

async function check(f: Fixture, argv: string[]): Promise<{ code: number; rows: Rows; err: string }> {
  const program = new Command('mnemosine');
  let code = -1;
  const out: string[] = [];
  const err: string[] = [];
  const into = (sink: string[]) =>
    ((chunk: unknown) => {
      sink.push(String(chunk));
      return true;
    }) as unknown as typeof process.stdout.write;
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(into(out));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(into(err));
  try {
    registerTieOutCommand(program, {
      palette: palette(process.stdout),
      shutdown: (c: number) => {
        code = c;
      },
      reportError: (e: unknown) => {
        err.push(`${(e as Error).message}\n`);
      },
    });
    await program.parseAsync(
      ['node', 'mnemosine', 'tie-out', 'check', '--scope', 'statements', ...argv, '--tenant', f.tenantId, '--entity', f.entityId, '--json'],
      { from: 'node' }
    );
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { code, rows: out.length ? (JSON.parse(out.join('')) as { rows: Rows }).rows : [], err: err.join('') };
}

const figures = (rows: Rows) => rows.map((r) => [r.tie, r.amount, r.against_amount, r.difference, r.status]);
const YEAR = ['--period', 'FY2026'];

describe('MNE-001-874 · the acceptance case', () => {
  it('open year: every tie holds with the figures done by hand, and a month reads the profit of the year to date', async () => {
    const { f } = await acceptanceBooks('MNE-001-874 acceptance case');
    enterTenant(f.tenantId);
    const year = await check(f, YEAR);
    expect(year.err).toContain('5 of 5 ties hold.');
    expect(year.code).toBe(0);
    expect(figures(year.rows)).toEqual([
      ['profit_cash_flow', '1700.0000', '1700.0000', '0.0000', 'ties'],
      ['profit_balance_sheet', '1700.0000', '1700.0000', '0.0000', 'ties'],
      ['cash_change', '59700.0000', '59700.0000', '0.0000', 'ties'],
      ['closing_equity', '59700.0000', '59700.0000', '0.0000', 'ties'],
      ['trial_balance', '66300.0000', '66300.0000', '0.0000', 'ties'],
    ]);

    await post(f, '2026-08-05', 'Sales of August', f.cuentas['1111'], f.cuentas['4100'], '300.0000');
    const august = await check(f, ['--since', '2026-08-01', '--until', '2026-08-31']);
    expect(august.code).toBe(0);
    expect(figures(august.rows).slice(0, 3)).toEqual([
      ['profit_cash_flow', '300.0000', '300.0000', '0.0000', 'ties'],
      ['profit_balance_sheet', '2000.0000', '2000.0000', '0.0000', 'ties'],
      ['cash_change', '300.0000', '300.0000', '0.0000', 'ties'],
    ]);
    expect(august.rows[1]).toMatchObject({ since: '2026-01-01', until: '2026-08-31' });

    // A month with nothing posted: three ties do not apply, and they are not counted.
    const february = await check(f, ['--since', '2026-02-01', '--until', '2026-02-28']);
    expect(february.code).toBe(0);
    expect(february.rows.filter((r) => r.status === 'not_applicable').map((r) => [r.tie, r.amount, r.reason])).toEqual([
      ['profit_cash_flow', '', 'nothing_posted'],
      ['cash_change', '', 'nothing_posted'],
      ['trial_balance', '', 'nothing_posted'],
    ]);
    expect(february.err).toContain('2 of 5 ties hold; 3 do not apply and were not compared.');
  });

  it('closed in two steps: the profit is on the account of the result of the year, and every tie still holds', async () => {
    const { f } = await acceptanceBooks('MNE-001-874 two-step close');
    enterTenant(f.tenantId);
    await closeYear(f);
    const r = await check(f, YEAR);
    expect(r.code).toBe(0);
    expect(figures(r.rows).slice(0, 4)).toEqual([
      ['profit_cash_flow', '1700.0000', '1700.0000', '0.0000', 'ties'],
      ['profit_balance_sheet', '1700.0000', '1700.0000', '0.0000', 'ties'],
      ['cash_change', '59700.0000', '59700.0000', '0.0000', 'ties'],
      ['closing_equity', '59700.0000', '59700.0000', '0.0000', 'ties'],
    ]);
  });

  it('closed straight to accumulated results: the balance sheet no longer shows the profit apart, and the tie says so', async () => {
    const { f } = await acceptanceBooks('MNE-001-874 direct close');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'destino_del_resultado_del_ejercicio', 'directo_a_acumulados', f.userId);
    await closeYear(f);
    const r = await check(f, YEAR);
    expect(r.code).toBe(0);
    expect(r.rows[1]).toMatchObject({ tie: 'profit_balance_sheet', status: 'not_applicable', amount: '', reason: 'result_not_shown_apart' });
    expect(r.rows.filter((x) => x.status === 'ties')).toHaveLength(4);
    expect(r.err).toContain('-1700.0000');
    expect((await check(f, [...YEAR, '--strict'])).code).toBe(4);
  });
});

describe('MNE-001-874 · books that do not tie', () => {
  it('a debit of 100.00 with no other side on the bank: exit 4, and the two ties it breaks are named', async () => {
    const { f, salesEntryId } = await acceptanceBooks('MNE-001-874 stray cash');
    enterTenant(f.tenantId);
    const r = await withStrayDebit(f, salesEntryId, f.cuentas['1111'], '100.0000', () => check(f, YEAR));
    expect(r.code).toBe(4);
    expect(figures(r.rows)).toEqual([
      ['profit_cash_flow', '1700.0000', '1700.0000', '0.0000', 'ties'],
      ['profit_balance_sheet', '1700.0000', '1700.0000', '0.0000', 'ties'],
      ['cash_change', '59700.0000', '59800.0000', '-100.0000', 'differs'],
      ['closing_equity', '59700.0000', '59700.0000', '0.0000', 'ties'],
      ['trial_balance', '66400.0000', '66300.0000', '100.0000', 'differs'],
    ]);
    expect(r.err).toContain('cash_change, trial_balance');
    expect((await check(f, YEAR)).code).toBe(0);
  });
});
