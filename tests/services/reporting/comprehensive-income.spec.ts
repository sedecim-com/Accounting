import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), currentTenant: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import { query, currentTenant } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import {
  assembleComprehensiveIncome,
  getComprehensiveIncome,
  hasOtherComprehensiveIncome,
  readComprehensiveIncomePresentation,
} from '../../../src/services/reporting/comprehensive-income.js';
import { assembleEquityStatement, type AccountMovement } from '../../../src/services/reporting/equity-statement.js';

/**
 * MNE-001-870 (#1067), part 2 · the ORI and the comprehensive income.
 *
 * By hand: net profit 1,700.00; a revaluation of 900.00 (3600) and a
 * conversion loss of 250.00 (3610) in ORI: ORI 650.00, comprehensive income
 * 2,350.00. With no ORI: 0.00 and 1,700.00.
 */

const move = (code: string, component: string, movement: string, amount: string): AccountMovement => ({
  account: { id: code, code, name: `Account ${code}` }, component, movement, amount,
});

const RESULT = move('4100', 'result_of_the_year', 'comprehensive_income', '1700.0000');
const ORI = [move('3600', 'ori', 'comprehensive_income', '900.0000'), move('3610', 'ori', 'comprehensive_income', '-250.0000')];

describe('assembleComprehensiveIncome', () => {
  it('lists each ORI account with its sign, and adds the ORI to the net', () => {
    const c = assembleComprehensiveIncome([RESULT, ...ORI], '1700.0000', 'single_statement');
    expect(c.other_comprehensive_income).toMatchObject({ key: 'other_comprehensive_income', total: '650.0000' });
    expect(c.other_comprehensive_income.accounts).toEqual([
      { id: '3600', code: '3600', name: 'Account 3600', amount: '900.0000' },
      { id: '3610', code: '3610', name: 'Account 3610', amount: '-250.0000' },
    ]);
    expect(c.total).toBe('2350.0000');
    expect(hasOtherComprehensiveIncome(c)).toBe(true);
  });

  it('with no ORI: 0.00, and the comprehensive income is the net', () => {
    const c = assembleComprehensiveIncome([RESULT], '1700.0000', 'two_statements');
    expect(c).toMatchObject({ presentation: 'two_statements', total: '1700.0000' });
    expect(c.other_comprehensive_income).toMatchObject({ total: '0.0000', accounts: [] });
    expect(hasOtherComprehensiveIncome(c)).toBe(false);
    expect(hasOtherComprehensiveIncome(null)).toBe(false);
  });

  it('a transfer out of ORI is not ORI of the period, and an account that came back to zero is not listed', () => {
    const c = assembleComprehensiveIncome(
      [...ORI, move('3600', 'ori', 'transfers', '-400.0000'), move('3620', 'ori', 'comprehensive_income', '0.0000')],
      '-100.0000',
      'single_statement'
    );
    expect(c.other_comprehensive_income.accounts.map((a) => a.code)).toEqual(['3600', '3610']);
    expect(c.total).toBe('550.0000');
  });

  it('from the same movements, the statement of changes in equity gives the same ORI and the same total', () => {
    const movements = [RESULT, ...ORI, move('3600', 'ori', 'transfers', '-400.0000'), move('3200', 'accumulated_results', 'transfers', '400.0000')];
    const equity = assembleEquityStatement({ opening: [], movements, balanceSheetEquity: '2350' });
    const row = equity.rows.find((r) => r.line === 'comprehensive_income')!;
    const c = assembleComprehensiveIncome(movements, '1700.0000', 'single_statement');
    expect(c.other_comprehensive_income.total).toBe(row.ori);
    expect(c.total).toBe(row.total);
    expect(equity.ties).toBe(true);
  });
});

describe('the reader of comprehensive_income_presentation', () => {
  const entity = (accounting_standard: string | null, incorporation_country = 'MX') =>
    vi.mocked(query).mockResolvedValueOnce({ rows: [{ tenant_id: 't-1', incorporation_country, accounting_standard }] } as never);
  const answer = (value: string) =>
    vi.mocked(getPolicy).mockResolvedValueOnce({ value } as Awaited<ReturnType<typeof getPolicy>>);

  beforeEach(() => {
    vi.mocked(query).mockReset();
    vi.mocked(getPolicy).mockReset();
    vi.mocked(currentTenant).mockReset();
  });

  it('asks the panel for the entity, with the session\'s tenant or else the entity\'s', async () => {
    entity('mx_nif');
    answer('two_statements');
    expect(await readComprehensiveIncomePresentation('e-1')).toBe('two_statements');
    expect(getPolicy).toHaveBeenLastCalledWith({ tenantId: 't-1', entityId: 'e-1' }, 'comprehensive_income_presentation');

    vi.mocked(currentTenant).mockReturnValue('t-session');
    entity('mx_nif');
    answer('single_statement');
    expect(await readComprehensiveIncomePresentation('e-1')).toBe('single_statement');
    expect(getPolicy).toHaveBeenLastCalledWith({ tenantId: 't-session', entityId: 'e-1' }, 'comprehensive_income_presentation');
  });

  it('US GAAP and IFRS books, and an entity that does not exist, get nothing and ask no panel', async () => {
    const statement = { entity_id: 'e-1', start_date: '2026-01-01', end_date: '2026-12-31', net_income: '1700.0000' };
    entity('us_gaap', 'US');
    expect(await getComprehensiveIncome(statement)).toBeNull();
    entity('ifrs');
    expect(await getComprehensiveIncome(statement)).toBeNull();
    vi.mocked(query).mockResolvedValueOnce({ rows: [] } as never);
    expect(await getComprehensiveIncome(statement)).toBeNull();
    expect(getPolicy).not.toHaveBeenCalled();
    // One read of the entity each time: the ledger is not asked either.
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('a value this reader does not know is refused, never read as the default', async () => {
    entity('mx_nif');
    answer('three_statements');
    await expect(readComprehensiveIncomePresentation('e-1')).rejects.toMatchObject({ code: 'POLICY_VALUE_UNKNOWN' });
  });
});
