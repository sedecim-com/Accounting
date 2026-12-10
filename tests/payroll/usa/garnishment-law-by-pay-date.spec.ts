import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-327 part 2 (#123) · THE GARNISHMENT CAPS ARE THE LAW OF THE PAY DATE
//
// The engine read the federal minimum wage (7.25), the ordinary creditor share
// (25 %), the multiple (30 ×) and the four support shares (50/55/60/65 %) from
// constants. Now it reads them from legal_parameters on the pay date and refuses
// by key without a row. Here legalParameterAt answers from a table in memory.
//
// Hand figures (FMW 7.25 × 30 = 217.50 a week; CCPA §303(a), Fact Sheet #30):
//   weekly 1,000.00 → min(250.00, 782.50) = 250.00
//   weekly 250.00   → min(62.50, 32.50)   = 32.50
//   weekly 217.50   → min(54.375, 0)      = 0
//   semimonthly 600.00 → 600 − 471.25 (Fact Sheet #30 table) = 128.75
//   biweekly 1,000.00  → 25 % = 250.00 (at or above 580.00)
//   FMW 10.00: weekly 250.00 → 250 − 300 < 0 → 0
// ============================================================

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

const TABLE: Record<string, string> = {};
vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>();
  return {
    ...actual,
    legalParameterAt: vi.fn(async (jurisdiction: string, key: string, onDate: string) => {
      const value = TABLE[key];
      if (value === undefined) {
        throw new actual.LegalParameterUnavailableError(jurisdiction, key, onDate, 'never_loaded', `no ${key}`);
      }
      return { jurisdiction, key, value, unit: 'x', effectiveFrom: '1970-07-01', sourceUrl: 'https://www.dol.gov/', sourceNote: null };
    }),
  };
});

import {
  calculateGarnishments,
  garnishmentLaw,
  ccpaShares,
  worstCaseShareOfDisposable,
  GARNISHMENT_LAW_KEYS,
  type GarnishmentLaw,
} from '../../../src/services/payroll/usa/garnishments/garnishment-engine.js';
import { legalParameterAt } from '../../../src/services/jurisdiction/legal-parameters.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;
const mockLaw = legalParameterAt as unknown as Mock;
/** What each read asked: jurisdiction, key, date. */
const reads = (): string[][] => (mockLaw.mock.calls as string[][]).map((c) => c.slice(0, 3));

const FEDERAL: Record<string, string> = {
  'minimum_wage.federal_hourly': '7.2500',
  'ccpa.weekly_minimum_wage_multiple': '30.0000',
  'ccpa.creditor_share': '0.2500',
  'ccpa.support_share.supporting_other_family': '0.5000',
  'ccpa.support_share.not_supporting_other_family': '0.6000',
  'ccpa.support_share.supporting_other_family_arrears': '0.5500',
  'ccpa.support_share.not_supporting_other_family_arrears': '0.6500',
};

function load(rows: Record<string, string>): void {
  for (const k of Object.keys(TABLE)) delete TABLE[k];
  Object.assign(TABLE, rows);
}

function creditorOrder(amount: string): void {
  mockQuery.mockResolvedValueOnce({
    rows: [{
      id: 'cr1', type: 'creditor', amount_type: 'fixed', amount_value: amount, priority: 5,
      supports_second_family: null, arrears_over_12_weeks: null, exempt_amount: null,
    }],
  });
}

const input = (disposable: number, freq: 'weekly' | 'biweekly' | 'semimonthly' | 'monthly', pay_date = '2026-07-31') => ({
  employee_id: 'e1', disposable_earnings: disposable, gross_wages: disposable, pay_frequency: freq, pay_date,
});

beforeEach(() => {
  mockQuery.mockReset();
  mockLaw.mockClear();
  load(FEDERAL);
});

describe('garnishmentLaw: the seven figures of the pay date', () => {
  it('reads every key on the pay date and returns the figures', async () => {
    const law = await garnishmentLaw('2026-07-31');
    expect(law).toEqual({
      federalMinimumHourly: 7.25,
      weeklyMinimumWageMultiple: 30,
      creditor: 0.25,
      support: { supporting: 0.5, notSupporting: 0.6, supportingArrears: 0.55, notSupportingArrears: 0.65 },
    });
    expect(reads()).toEqual(
      Object.values(GARNISHMENT_LAW_KEYS).map((k) => ['US', k, '2026-07-31'])
    );
  });

  it('refuses by key when a figure has no row in force, naming the key and the day', async () => {
    const { 'minimum_wage.federal_hourly': _gone, ...rest } = FEDERAL;
    load(rest);
    await expect(garnishmentLaw('2026-07-31')).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'minimum_wage.federal_hourly', jurisdiction: 'US', date: '2026-07-31', gap: 'never_loaded' } },
    });
  });

  it('the shares alone do not need the minimum wage', async () => {
    const { 'minimum_wage.federal_hourly': _gone, ...rest } = FEDERAL;
    load(rest);
    const shares = await ccpaShares('1990-01-01');
    expect(shares.creditor).toBe(0.25);
    expect(reads().map((c) => c[1])).not.toContain('minimum_wage.federal_hourly');
  });
});

describe('the ordinary creditor cap, at the hand figures', () => {
  it.each([
    [1000, 'weekly', 250],
    [250, 'weekly', 32.5],
    [217.5, 'weekly', 0],
    [600, 'semimonthly', 128.75],
    [1000, 'biweekly', 250],
  ] as const)('disposable %s %s → %s', async (disposable, freq, expected) => {
    creditorOrder('900');
    const r = await calculateGarnishments(input(disposable, freq));
    expect(r.total_withheld).toBe(expected);
    expect(r.per_order[0].cap_applied).toBe('CCPA 25% / 30×FMW');
  });

  it('the floor moves with the minimum wage of the row, not with a constant', async () => {
    load({ ...FEDERAL, 'minimum_wage.federal_hourly': '10.0000' });
    creditorOrder('100');
    const r = await calculateGarnishments(input(250, 'weekly', '2027-01-08'));
    expect(r.total_withheld).toBe(0);
    expect(reads()[0]).toEqual(['US', 'minimum_wage.federal_hourly', '2027-01-08']);
  });

  it('refuses a garnished paycheck with no minimum wage in force', async () => {
    const { 'minimum_wage.federal_hourly': _gone, ...rest } = FEDERAL;
    load(rest);
    creditorOrder('100');
    await expect(calculateGarnishments(input(1000, 'weekly'))).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'minimum_wage.federal_hourly', date: '2026-07-31' } },
    });
  });
});

describe('support orders and the reading itself', () => {
  it('a support order beyond twelve weeks takes the 55 % row', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 'cs1', type: 'child_support', amount_type: 'fixed', amount_value: '900', priority: 1,
        supports_second_family: true, arrears_over_12_weeks: true, exempt_amount: null,
      }],
    });
    const r = await calculateGarnishments(input(1000, 'biweekly'));
    expect(r.total_withheld).toBe(550);
    expect(r.per_order[0].cap_applied).toBe('CCPA 55%');
  });

  it('a worker with no live order reads no law', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const r = await calculateGarnishments(input(1000, 'weekly'));
    expect(r.total_withheld).toBe(0);
    expect(mockLaw).not.toHaveBeenCalled();
  });

  it('a run that already holds the law does not read it again', async () => {
    creditorOrder('900');
    const held: GarnishmentLaw = await garnishmentLaw('2026-07-31');
    mockLaw.mockClear();
    const r = await calculateGarnishments({ ...input(1000, 'weekly'), law: async () => held });
    expect(r.total_withheld).toBe(250);
    expect(mockLaw).not.toHaveBeenCalled();
  });

  it('the writer\'s worst case takes the shares it is given', async () => {
    const orders = [
      { garnishment_type: 'child_support' as const, supports_second_family: false, arrears_over_12_weeks: true },
      { garnishment_type: 'creditor' as const, supports_second_family: null, arrears_over_12_weeks: null },
    ];
    const shares = await ccpaShares('2026-07-31');
    expect(worstCaseShareOfDisposable(orders, shares)).toBe(65 + 25);
    expect(worstCaseShareOfDisposable(orders, { ...shares, creditor: 0.3 })).toBe(65 + 30);
  });
});
