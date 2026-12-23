import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { setAccountGovernance } from '../../src/services/accounting/account-service.js';
import { parseGovernancePairs } from '../../src/cli/account-command.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { getIncomeStatement } from '../../src/services/reporting/report-service.js';
import { registerReportCommand } from '../../src/cli/report-command.js';
import { palette } from '../../src/cli/palette.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * MNE-001-870 (#1067), part 1 · the income statement in the NIF B-3 levels.
 *
 * By hand, on the seeded chart of a new Mexican entity (6300 «Gastos
 * Financieros» is born marked `financing`, migration 397):
 *   sales 10,000.00 (4100), cost of sales 6,000.00 (5100), operating expenses
 *   1,500.00 (6120), financial expenses 200.00 (6300), income tax 600.00 (6410).
 * Today's two blocks: revenue 10,000.00, expenses 8,300.00, net 1,700.00.
 * By function: gross profit 10,000.00 − 6,000.00 = 4,000.00; operating profit
 * 4,000.00 − 1,500.00 = 2,500.00; financing result −200.00; before income
 * taxes 2,300.00; net 2,300.00 − 600.00 = 1,700.00, the same net.
 * By nature: no cost of sales and no gross profit; costs and expenses
 * 6,000.00 + 1,500.00 = 7,500.00; operating 2,500.00; net 1,700.00.
 * 6300 unmarked: it stays in operations, so operating 2,300.00, financing
 * 0.00, net 1,700.00.
 */

let f: Fixture;

async function entry(date: string, debit: string, credit: string, amount: string): Promise<void> {
  await createJournalEntry(
    f.entityId,
    date,
    JournalEntryType.STANDARD,
    `${debit} / ${credit}`,
    [
      { account_id: f.cuentas[debit], debit_amount: amount, credit_amount: null, description: debit },
      { account_id: f.cuentas[credit], debit_amount: null, credit_amount: amount, description: credit },
    ],
    f.userId,
    { autoPost: true }
  );
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-870 income statement levels');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  await entry('2026-03-10', '1111', '4100', '10000.0000');
  await entry('2026-03-11', '5100', '1111', '6000.0000');
  await entry('2026-03-12', '6120', '1111', '1500.0000');
  await entry('2026-03-13', '6300', '1111', '200.0000');
  await entry('2026-03-31', '6410', '2130', '600.0000');
}, 120_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

type Rows = Array<Record<string, string>>;

async function show(): Promise<{ code: number; rows: Rows; err: string }> {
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
    registerReportCommand(program, {
      palette: palette(process.stdout),
      shutdown: (c: number) => {
        code = c;
      },
      reportError: (e: unknown) => {
        err.push(`${(e as Error).message}\n`);
      },
    });
    await program.parseAsync(
      ['node', 'mnemosine', 'report', 'income-statement', 'show', '--since', '2026-01-01', '--until', '2026-12-31',
       '--tenant', f.tenantId, '--entity', f.entityId, '--json'],
      { from: 'node' }
    );
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { code, rows: out.length ? (JSON.parse(out.join('')) as { rows: Rows }).rows : [], err: err.join('') };
}

const levels = (rows: Rows) =>
  rows.filter((r) => r.line === 'level' || (r.line === 'total' && r.section === '')).map((r) => [r.section, r.amount]);

describe('MNE-001-870 · by function, the default', () => {
  it('the seeded 6300 is born in the financing result', async () => {
    const r = await query<{ income_statement_category: string | null }>(
      'SELECT income_statement_category FROM accounts WHERE entity_id = $1 AND code = $2',
      [f.entityId, '6300']
    );
    expect(r.rows[0].income_statement_category).toBe('financing');
  });

  it('gross 4,000.00, operating 2,500.00, financing −200.00, before tax 2,300.00, net 1,700.00', async () => {
    const r = await show();
    expect(r.code).toBe(0);
    expect(levels(r.rows)).toEqual([
      ['gross_profit', '4000.0000'],
      ['operating_profit', '2500.0000'],
      ['financing', '-200.0000'],
      ['profit_before_tax', '2300.0000'],
      ['', '1700.0000'],
      // Part 2: below the net, the ORI of a period that has none and the comprehensive income.
      ['other_comprehensive_income', '0.0000'],
      ['comprehensive_income', '1700.0000'],
    ]);
    expect(r.rows.find((x) => x.code === '5100')?.section).toBe('cost_of_sales');
    expect(r.rows.find((x) => x.code === '6300')).toMatchObject({ section: 'financing', amount: '-200.0000' });
    expect(r.rows.find((x) => x.code === '6410')).toMatchObject({ section: 'income_tax', amount: '600.0000' });
    // Today's figures, unchanged: the two blocks and their net.
    expect(r.err).toContain('Revenue 10000.0000   Expenses 8300.0000   Net income 1700.0000');
    expect(r.err).toContain('income_statement_classification = by_function');
  });
});

describe('MNE-001-870 · by nature, as the panel says', () => {
  it('the same net, with no cost-of-sales line and no gross profit', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'income_statement_classification', 'by_nature', 'it@test');
    const r = await show();
    expect(r.code).toBe(0);
    expect(r.rows.some((x) => x.section === 'cost_of_sales' || x.section === 'gross_profit')).toBe(false);
    expect(r.rows.find((x) => x.section === 'costs_and_expenses' && x.line === 'total')?.amount).toBe('7500.0000');
    expect(levels(r.rows)).toEqual([
      ['operating_profit', '2500.0000'],
      ['financing', '-200.0000'],
      ['profit_before_tax', '2300.0000'],
      ['', '1700.0000'],
      // Part 2: below the net, the ORI of a period that has none and the comprehensive income.
      ['other_comprehensive_income', '0.0000'],
      ['comprehensive_income', '1700.0000'],
    ]);
    expect(r.err).toContain('income_statement_classification = by_nature');
  });
});

describe('MNE-001-870 · the account says whether it is financing', () => {
  it('cleared, 6300 stays in operations: operating 2,300.00, financing 0.00, the same net', async () => {
    await setAccountGovernance(f.cuentas['6300'], parseGovernancePairs(['income-statement-category=']), f.userId);
    const is = await getIncomeStatement(f.entityId, { startDate: '2026-01-01', endDate: '2026-12-31' });
    expect(is.presentation.levels).toMatchObject({ operating_profit: '2300.0000', financing_result: '0.0000', net_income: '1700.0000' });
    expect(is.net_income).toBe('1700.0000');

    await setAccountGovernance(f.cuentas['6300'], parseGovernancePairs(['income-statement-category=financing']), f.userId);
    const again = await getIncomeStatement(f.entityId, { startDate: '2026-01-01', endDate: '2026-12-31' });
    expect(again.presentation.levels.financing_result).toBe('-200.0000');
  });

  it('a balance-sheet account has no place in the levels, and the database holds the two words', async () => {
    await expect(
      setAccountGovernance(f.cuentas['1111'], parseGovernancePairs(['income-statement-category=financing']), f.userId)
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      query('UPDATE accounts SET income_statement_category = $1 WHERE id = $2', ['investing', f.cuentas['6300']])
    ).rejects.toThrow(/accounts_income_statement_category_domain/);
  });
});
