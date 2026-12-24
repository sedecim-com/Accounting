import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// THE PTU, THE SUNDAY PREMIUM AND SOCIAL WELFARE (LISR art. 93 · MNE-001-937, #1466)
//
// Hand figures with the UMA of February 2026: 117.31 a day, 42 794.64 a year
// as INEGI publishes it (LDVUMA art. 4: 117.31 × 30.4 × 12), 42 818.15 as
// 117.31 × 365.
//   · PTU, fr. XIV: 15 × 117.31 = 1 759.65 a calendar year, a room of its own.
//   · Sunday premium, fr. XIV: 117.31 for each Sunday worked; one line is one
//     Sunday, and never more lines than the Sundays of the period.
//   · Social welfare, the paragraph after the fractions: exempt up to
//     max(1 annual UMA, 7 annual UMA − the year's salary income) a year;
//     7 × 42 794.64 = 299 562.48.
// ============================================================

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import {
  PTU_EXEMPT_CAP_KEY,
  SUNDAY_PREMIUM_EXEMPT_CAP_KEY,
  isrPartsOf,
} from '../../../src/services/payroll/mx/isr-exemption.js';
import {
  SOCIAL_WELFARE_ANNUAL_UMA_POLICY,
  SOCIAL_WELFARE_EXEMPT_CAP_KEY,
  SOCIAL_WELFARE_INCOME_LIMIT_KEY,
  SOCIAL_WELFARE_YEAR_INCOME_POLICY,
} from '../../../src/services/payroll/mx/social-welfare-exemption.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';

const mockQuery = query as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;

interface Law {
  annualUma?: string;
  yearIncome?: string;
  /** What other paychecks of the year exempted of the same type (fr. XIV rooms). */
  used?: string;
  /** Sunday-premium lines in other runs of the same period. */
  sundaysPaid?: string;
  /** Other paychecks of the year: income other than social welfare, and the social welfare exempted. */
  year?: { income: string; used: string };
}

const CAPS: Record<string, string> = {
  [PTU_EXEMPT_CAP_KEY]: '15.0000',
  [SUNDAY_PREMIUM_EXEMPT_CAP_KEY]: '1.0000',
  [SOCIAL_WELFARE_INCOME_LIMIT_KEY]: '7.0000',
  [SOCIAL_WELFARE_EXEMPT_CAP_KEY]: '1.0000',
};

function law({ annualUma = 'smaller_of_both', yearIncome = 'greater_of_annual_salary_and_year_to_date', used = '0', sundaysPaid = '0', year }: Law = {}): void {
  mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
    key,
    value: key === SOCIAL_WELFARE_ANNUAL_UMA_POLICY ? annualUma : key === SOCIAL_WELFARE_YEAR_INCOME_POLICY ? yearIncome : null,
  }));
  mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
    if (/FROM legal_parameters/.test(sql)) {
      const key = String(params[1]);
      const value = CAPS[key];
      if (value === undefined) return { rows: [] };
      return {
        rows: [{
          jurisdiction: 'MX', key, value, unit: 'UMA', effectiveFrom: '2016-01-28',
          sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf', sourceNote: null,
        }],
      };
    }
    if (/FROM tax_parameters/.test(sql)) return { rows: [{ params: { uma_daily: '117.31', uma_annual: '42794.64' } }] };
    if (/AS sundays/.test(sql)) return { rows: [{ sundays: sundaysPaid }] };
    if (/AS income/.test(sql)) return { rows: [year ?? { income: '0', used: '0' }] };
    if (/AS used/.test(sql)) return { rows: [{ used }] };
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  });
}

/** A week from Monday 13 to Sunday 19 July 2026: one Sunday. */
const WEEK = {
  tenantId: 't-1', employeeId: 'e-1', payRunId: 'r-1', payDate: '2026-07-19', entityId: 'n-1',
  periodStart: '2026-07-13', periodDays: 7,
};
/** 1 to 15 July 2026: Sundays 5 and 12. */
const QUINCENA = { ...WEEK, payDate: '2026-07-15', periodStart: '2026-07-01', periodDays: 15 };

beforeEach(() => {
  mockQuery.mockReset();
  mockPolicy.mockReset();
});

describe('isrPartsOf: the PTU (LISR art. 93 fr. XIV)', () => {
  it('ACCEPTANCE: a PTU of 10 000.00 exempts 15 UMA of the payment date, 1 759.65, and taxes 8 240.35', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'ptu', amount: 10000 }], { ...WEEK, payDate: '2026-05-29' });
    expect(p.exempt.toFixed(2)).toBe('1759.65');
    expect(p.taxable.toFixed(2)).toBe('8240.35');
  });

  it('the cap is per calendar year and its own: what earlier PTU of the year exempted comes off it', async () => {
    law({ used: '1000.00' });
    const [p] = await isrPartsOf([{ earning_type: 'ptu', amount: 3000 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('759.65');
    const [sql, params] = mockQuery.mock.calls.find(([s]) => /AS used/.test(String(s))) as [string, unknown[]];
    expect(String(sql)).toMatch(/pe\.earning_type = \$6/);
    expect(params[5]).toBe('ptu');
  });
});

describe('isrPartsOf: the Sunday premium (LISR art. 93 fr. XIV)', () => {
  it('ACCEPTANCE: a Sunday premium of 78.76 with a UMA of 117.31 is exempt whole', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'sunday_premium', amount: 78.76 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('78.76');
    expect(p.taxable.toFixed(2)).toBe('0.00');
  });

  it('each line is one Sunday with one UMA, and a week with one Sunday exempts one line only', async () => {
    law();
    const parts = await isrPartsOf(
      [{ earning_type: 'sunday_premium', amount: 150 }, { earning_type: 'sunday_premium', amount: 150 }],
      WEEK
    );
    expect(parts.map((p) => p.exempt.toFixed(2))).toEqual(['117.31', '0.00']);
    expect(parts.map((p) => p.taxable.toFixed(2))).toEqual(['32.69', '150.00']);
  });

  it('a quincena with two Sundays exempts two lines; a third is taxed whole', async () => {
    law();
    const parts = await isrPartsOf(
      [50, 150, 150].map((amount) => ({ earning_type: 'sunday_premium', amount })),
      QUINCENA
    );
    expect(parts.map((p) => p.exempt.toFixed(2))).toEqual(['50.00', '117.31', '0.00']);
  });

  it('the Sunday lines of other runs of the same period use up its Sundays', async () => {
    law({ sundaysPaid: '1' });
    const [p] = await isrPartsOf([{ earning_type: 'sunday_premium', amount: 78.76 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('0.00');
    const [sql, params] = mockQuery.mock.calls.find(([s]) => /AS sundays/.test(String(s))) as [string, unknown[]];
    expect(String(sql)).toMatch(/pr\.pay_period_id = \(SELECT pay_period_id FROM pay_runs WHERE id = \$3 AND tenant_id = \$1\)/);
    expect(params).toEqual(['t-1', 'e-1', 'r-1']);
  });

  it('without the period start it fails closed instead of guessing the Sundays', async () => {
    law();
    const { periodStart: _unused, ...noStart } = WEEK;
    await expect(isrPartsOf([{ earning_type: 'sunday_premium', amount: 78.76 }], noStart)).rejects.toThrow(/period start/);
  });
});

describe('isrPartsOf: social welfare and its cap (LISR art. 93, the paragraph after the fractions)', () => {
  it('ACCEPTANCE: under 7 annual UMA with the exemption, the whole social welfare is exempt', async () => {
    law({ year: { income: '100000.00', used: '0' } });
    const [, p] = await isrPartsOf(
      [{ earning_type: 'salary', amount: 10000 }, { earning_type: 'social_welfare', amount: 5000 }],
      WEEK
    );
    expect(p.exempt.toFixed(2)).toBe('5000.00');
  });

  it('above it, the year keeps max(1 annual UMA, 7 annual UMA − income): 299 562.48 − 250 000.00 = 49 562.48, less 40 000.00 used', async () => {
    law({ year: { income: '240000.00', used: '40000.00' } });
    const [, p] = await isrPartsOf(
      [{ earning_type: 'salary', amount: 10000 }, { earning_type: 'social_welfare', amount: 12000 }],
      WEEK
    );
    expect(p.exempt.toFixed(2)).toBe('9562.48');
    expect(p.taxable.toFixed(2)).toBe('2437.52');
  });

  it('never below 1 annual UMA a year: 42 794.64 less 40 000.00 used leaves 2 794.64', async () => {
    law({ year: { income: '290000.00', used: '40000.00' } });
    const parts = await isrPartsOf(
      [{ earning_type: 'salary', amount: 10000 }, { earning_type: 'social_welfare', amount: 2000 }, { earning_type: 'social_welfare', amount: 3000 }],
      WEEK
    );
    expect(parts.slice(1).map((p) => p.exempt.toFixed(2))).toEqual(['2000.00', '794.64']);
    const [sql, params] = mockQuery.mock.calls.find(([s]) => /AS income/.test(String(s))) as [string, unknown[]];
    expect(String(sql)).toMatch(/pp\.pay_date >= make_date\(\$3, 1, 1\)/);
    expect(params).toEqual(['t-1', 'e-1', 2026, '2026-07-19', 'r-1', '006']);
  });

  it('social_welfare_annual_uma=daily_times_365 raises the year by 117.31 × 365: 42 818.15 leaves 2 818.15', async () => {
    law({ annualUma: 'daily_times_365', year: { income: '290000.00', used: '40000.00' } });
    const [, p] = await isrPartsOf(
      [{ earning_type: 'salary', amount: 10000 }, { earning_type: 'social_welfare', amount: 5000 }],
      WEEK
    );
    expect(p.exempt.toFixed(2)).toBe('2818.15');
  });

  it('by default the year income is the greater of the contractual salary and the year to date: 600 000.00 leaves 1 annual UMA', async () => {
    law({ year: { income: '50000.00', used: '0' } });
    const ctx = { ...WEEK, annualSalary: '600000.00' };
    const [, p] = await isrPartsOf(
      [{ earning_type: 'salary', amount: 10000 }, { earning_type: 'social_welfare', amount: 50000 }],
      ctx
    );
    expect(p.exempt.toFixed(2)).toBe('42794.64');
    expect(p.taxable.toFixed(2)).toBe('7205.36');
  });

  it('social_welfare_year_income=year_to_date reads only the year to date and this paycheck: all 50 000.00 exempt', async () => {
    law({ yearIncome: 'year_to_date', year: { income: '50000.00', used: '0' } });
    const [, p] = await isrPartsOf(
      [{ earning_type: 'salary', amount: 10000 }, { earning_type: 'social_welfare', amount: 50000 }],
      { ...WEEK, annualSalary: '600000.00' }
    );
    expect(p.exempt.toFixed(2)).toBe('50000.00');
  });

  it('an answer the reader does not know fails closed', async () => {
    law({ annualUma: 'something_else', year: { income: '0', used: '0' } });
    await expect(
      isrPartsOf([{ earning_type: 'social_welfare', amount: 100 }], WEEK)
    ).rejects.toMatchObject({ code: 'SOCIAL_WELFARE_POLICY_UNKNOWN', statusCode: 422 });
  });

  it('outside Mexico the three keep the all-or-nothing flag', async () => {
    law();
    const parts = await isrPartsOf(
      ['ptu', 'sunday_premium', 'social_welfare'].map((earning_type) => ({ earning_type, amount: 100 })),
      null
    );
    expect(parts.map((p) => p.taxable.toFixed(2))).toEqual(['100.00', '100.00', '100.00']);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
