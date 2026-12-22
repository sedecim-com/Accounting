import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), currentTenant: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import type pg from 'pg';
import { query, currentTenant } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import {
  buildIncomeStatementPresentation,
  readIncomeStatementClassification,
  isIncomeStatementLevel,
  INCOME_STATEMENT_LAYOUT,
  type IncomeStatementLevelRow,
} from '../../../src/services/reporting/income-statement-levels.js';
import { buildIncomeStatementSection } from '../../../src/services/reporting/report-service.js';

/**
 * MNE-001-870 (#1067) · the NIF B-3 levels of the income statement, as data.
 *
 * The case of the task: sales 10,000.00, cost of sales 6,000.00, operating
 * expenses 1,500.00, financial expenses 200.00 (6300, marked `financing`) and
 * income tax 600.00. By function: gross profit 4,000.00, operating profit
 * 2,500.00, financing result −200.00, before tax 2,300.00, net 1,700.00, the
 * net of today's two blocks (10,000.00 − 8,300.00).
 */

const row = (
  code: string,
  account_type: 'revenue' | 'expense',
  fs_category: string | null,
  debit: string,
  credit: string,
  income_statement_category: string | null = null
): IncomeStatementLevelRow => ({
  id: code, code, name: `Cuenta ${code}`, account_type, fs_category, income_statement_category,
  debit_total: debit, credit_total: credit,
});

const CASE = [
  row('4100', 'revenue', 'revenue', '0', '10000.0000'),
  row('5100', 'expense', 'cogs', '6000.0000', '0'),
  row('6100', 'expense', 'operating_expenses', '1500.0000', '0'),
  row('6300', 'expense', 'other_expenses', '200.0000', '0', 'financing'),
  row('6410', 'expense', 'tax', '600.0000', '0'),
];

/** Today's net: revenue minus expenses, the two blocks the statement printed before. */
const todaysNet = (rows: IncomeStatementLevelRow[]): string =>
  (Number(buildIncomeStatementSection(rows, 'revenue').total) - Number(buildIncomeStatementSection(rows, 'expense').total)).toFixed(4);

describe('by function (the default): the five levels of the case', () => {
  const p = buildIncomeStatementPresentation(CASE, 'by_function');

  it('gross 4,000.00, operating 2,500.00, financing −200.00, before tax 2,300.00, net 1,700.00', () => {
    expect(p.levels).toEqual({
      gross_profit: '4000.0000',
      operating_profit: '2500.0000',
      financing_result: '-200.0000',
      profit_before_tax: '2300.0000',
      net_income: '1700.0000',
    });
    expect(p.levels.net_income).toBe(todaysNet(CASE));
  });

  it('each account in the section its category gives it, cost of sales apart', () => {
    expect(p.sections.map((s) => [s.key, s.total, s.accounts.map((a) => a.code)])).toEqual([
      ['revenue', '10000.0000', ['4100']],
      ['cost_of_sales', '6000.0000', ['5100']],
      ['operating_expenses', '1500.0000', ['6100']],
      ['financing', '-200.0000', ['6300']],
      ['income_tax', '600.0000', ['6410']],
    ]);
  });
});

describe('by nature: the same net, no cost-of-sales line and no gross profit', () => {
  const p = buildIncomeStatementPresentation(CASE, 'by_nature');

  it('cost of sales is one more cost among the costs and expenses', () => {
    expect(p.sections.map((s) => s.key)).toEqual(['revenue', 'costs_and_expenses', 'financing', 'income_tax']);
    expect(p.sections[1]).toMatchObject({ total: '7500.0000' });
    expect(p.sections[1].accounts.map((a) => [a.code, a.amount])).toEqual([['5100', '6000.0000'], ['6100', '1500.0000']]);
  });

  it('operating 2,500.00 and net 1,700.00, as by function', () => {
    expect(p.levels).toEqual({
      gross_profit: null,
      operating_profit: '2500.0000',
      financing_result: '-200.0000',
      profit_before_tax: '2300.0000',
      net_income: '1700.0000',
    });
  });

  it('the layout names no cost of sales and no gross profit', () => {
    expect(INCOME_STATEMENT_LAYOUT.by_nature).not.toContain('cost_of_sales');
    expect(INCOME_STATEMENT_LAYOUT.by_nature).not.toContain('gross_profit');
    expect(INCOME_STATEMENT_LAYOUT.by_function.indexOf('gross_profit')).toBe(INCOME_STATEMENT_LAYOUT.by_function.indexOf('cost_of_sales') + 1);
    expect(INCOME_STATEMENT_LAYOUT.by_function.filter(isIncomeStatementLevel)).toEqual(['gross_profit', 'operating_profit', 'profit_before_tax']);
  });
});

describe('the edges', () => {
  it('nobody marked 6300: it stays in operations, the financing result is 0.00 and still printed', () => {
    const unmarked = CASE.map((r) => (r.code === '6300' ? { ...r, income_statement_category: null } : r));
    const p = buildIncomeStatementPresentation(unmarked, 'by_function');
    expect(p.levels).toMatchObject({ operating_profit: '2300.0000', financing_result: '0.0000', net_income: '1700.0000' });
    expect(p.sections.find((s) => s.key === 'financing')).toMatchObject({ total: '0.0000', accounts: [] });
    expect(p.sections.find((s) => s.key === 'other_expenses')?.accounts.map((a) => a.code)).toEqual(['6300']);
  });

  it('a mark of `operating` keeps an account in operations, as no mark does', () => {
    const operating = CASE.map((r) => (r.code === '6300' ? { ...r, income_statement_category: 'operating' } : r));
    expect(buildIncomeStatementPresentation(operating, 'by_function').levels.financing_result).toBe('0.0000');
  });

  it('interest earned marked financing nets against the interest paid', () => {
    // In code order, as the query hands them over.
    const rows = [...CASE, row('4310', 'revenue', 'other_income', '0', '50.0000', 'financing')].sort((a, b) => a.code.localeCompare(b.code));
    const p = buildIncomeStatementPresentation(rows, 'by_function');
    expect(p.levels).toMatchObject({ financing_result: '-150.0000', profit_before_tax: '2350.0000', net_income: '1750.0000' });
    expect(p.sections.find((s) => s.key === 'financing')?.accounts.map((a) => [a.code, a.amount])).toEqual([
      ['4310', '50.0000'],
      ['6300', '-200.0000'],
    ]);
  });

  it('a contra-natural row lowers its section: a sales return of 2,000.00 leaves revenue at 8,000.00', () => {
    const rows = [...CASE, row('4150', 'revenue', 'revenue', '2000.0000', '0')];
    const p = buildIncomeStatementPresentation(rows, 'by_function');
    expect(p.sections[0]).toMatchObject({ key: 'revenue', total: '8000.0000' });
    expect(p.levels.net_income).toBe('-300.0000');
    expect(p.levels.net_income).toBe(todaysNet(rows));
  });

  it('a loss: operating expenses of 9,000.00 give an operating loss and a negative net', () => {
    const rows = CASE.map((r) => (r.code === '6100' ? { ...r, debit_total: '9000.0000' } : r));
    expect(buildIncomeStatementPresentation(rows, 'by_function').levels).toMatchObject({
      operating_profit: '-5000.0000', net_income: '-5800.0000',
    });
  });

  it('an income-statement account with no category, or a balance-sheet one, goes by its type', () => {
    const rows = [row('4900', 'revenue', null, '0', '100.0000'), row('6900', 'expense', 'current_assets', '40.0000', '0')];
    const p = buildIncomeStatementPresentation(rows, 'by_function');
    expect(p.sections.map((s) => [s.key, s.accounts.map((a) => a.code)])).toEqual([
      ['revenue', ['4900']],
      ['operating_expenses', ['6900']],
      ['financing', []],
    ]);
    expect(p.levels.net_income).toBe('60.0000');
  });

  it('other income and other expenses stay inside the operating profit', () => {
    const rows = [...CASE, row('4300', 'revenue', 'other_income', '0', '300.0000'), row('6330', 'expense', 'other_expenses', '100.0000', '0')];
    const p = buildIncomeStatementPresentation(rows, 'by_function');
    expect(p.levels).toMatchObject({ gross_profit: '4000.0000', operating_profit: '2700.0000', net_income: '1900.0000' });
  });

  it('the scale of the amounts follows the caller', () => {
    expect(buildIncomeStatementPresentation(CASE, 'by_function', 2).levels.net_income).toBe('1700.00');
  });
});

describe('readIncomeStatementClassification: the panel key, read for the entity', () => {
  const answer = (value: string) =>
    vi.mocked(getPolicy).mockResolvedValueOnce({ key: 'income_statement_classification', value, defined: true } as Awaited<ReturnType<typeof getPolicy>>);

  beforeEach(() => {
    vi.mocked(getPolicy).mockReset();
    vi.mocked(query).mockReset();
    vi.mocked(currentTenant).mockReset();
  });

  it('the tenant of the session, and the answer of the panel', async () => {
    vi.mocked(currentTenant).mockReturnValue('t-1');
    answer('by_nature');
    expect(await readIncomeStatementClassification('e-1')).toBe('by_nature');
    expect(getPolicy).toHaveBeenCalledWith({ tenantId: 't-1', entityId: 'e-1' }, 'income_statement_classification', undefined);
    expect(query).not.toHaveBeenCalled();
  });

  it('without a session, the tenant of the entity, through the caller\'s client when there is one', async () => {
    vi.mocked(currentTenant).mockReturnValue(undefined);
    vi.mocked(query).mockResolvedValueOnce({ rows: [{ tenant_id: 't-2' }] } as never);
    answer('by_function');
    expect(await readIncomeStatementClassification('e-2')).toBe('by_function');
    expect(vi.mocked(getPolicy).mock.calls[0][0]).toEqual({ tenantId: 't-2', entityId: 'e-2' });

    const client = { query: vi.fn().mockResolvedValue({ rows: [{ tenant_id: 't-3' }] }) } as unknown as pg.PoolClient;
    answer('by_function');
    await readIncomeStatementClassification('e-3', client);
    expect(vi.mocked(getPolicy).mock.calls[1]).toEqual([{ tenantId: 't-3', entityId: 'e-3' }, 'income_statement_classification', client]);
  });

  it('an entity no tenant owns reads the default, and asks no panel', async () => {
    vi.mocked(currentTenant).mockReturnValue(undefined);
    vi.mocked(query).mockResolvedValueOnce({ rows: [] } as never);
    expect(await readIncomeStatementClassification('nobody')).toBe('by_function');
    expect(getPolicy).not.toHaveBeenCalled();
  });

  it('a value this reader does not know is refused, never read as the default', async () => {
    vi.mocked(currentTenant).mockReturnValue('t-1');
    answer('by_mood');
    await expect(readIncomeStatementClassification('e-1')).rejects.toMatchObject({ code: 'POLICY_VALUE_UNKNOWN' });
  });
});
