import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-981 (#1084), part 2 · THE CREDIT REDUCTION RATE BY STATE AND YEAR
//
// Schedule A (Form 940) of each year lists the credit reduction states and
// their rates (https://www.irs.gov/pub/irs-prior/f940sa--2025.pdf, read
// 2026-12-02: «Credit reduction states for 2025. The credit reduction rate for
// California is 0.012 (1.2%). The credit reduction rate for the U.S. Virgin
// Islands is 0.045 (4.5%).»). Migration 363 loads each year's list as rows of
// legal_parameters from 1 January: `futa.credit_reduction.<state>` and
// `futa.credit_reduction.list`.
//  · The form reads the YEAR's list: a state with no row of that year is not on
//    it (0); a year whose list was never loaded is refused by key, no fallback.
//  · The accrual reads the LAST KNOWN rate on the pay date: the row in force,
//    and 0 for a state never listed.
// Synthetic rows below, mocked; hand figures: 7,000 × (0.006 + 0.015) = 147.00.
// ============================================================

vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, findLegalParameterAt: vi.fn() };
});
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import {
  creditReductionRatesOf,
  lastKnownCreditReduction,
  creditReductionRateToAccrue,
  usFutaCreditReductionAccrualOf,
  US_FUTA_CREDIT_REDUCTION_ACCRUAL_KEY,
} from '../../../src/services/payroll/usa/federal/futa-credit-reduction.js';
import { UsFutaCalculator } from '../../../src/services/payroll/usa/federal/futa-calculator.js';
import { findLegalParameterAt } from '../../../src/services/jurisdiction/legal-parameters.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { AppError, ValidationError } from '../../../src/utils/errors.js';

const mockFind = findLegalParameterAt as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;

/** The rows a base holds: key → [effective_from, value][], as migration 363 would load them. */
const LOADED: Record<string, Array<[string, string | null]>> = {
  'futa.credit_reduction.list': [['2024-01-01', '3'], ['2025-01-01', '2'], ['2026-01-01', '1']],
  'futa.credit_reduction.CA': [['2024-01-01', '0.0090'], ['2025-01-01', '0.0120'], ['2026-01-01', '0.0150']],
  'futa.credit_reduction.NY': [['2024-01-01', '0.0090'], ['2025-01-01', '0.0000']],
};

beforeEach(() => {
  mockFind.mockReset();
  mockFind.mockImplementation(async (jurisdiction: string, key: string, onDate: string) => {
    const inForce = (LOADED[key] ?? []).filter(([from]) => from <= onDate).at(-1);
    if (!inForce) return null;
    return { jurisdiction, key, value: inForce[1], unit: 'rate', effectiveFrom: inForce[0], sourceUrl: 'test://981', sourceNote: null };
  });
  mockPolicy.mockReset();
});

describe('creditReductionRatesOf: the year’s official list, for the form', () => {
  it('2025: CA 0.0120; NY is off the 2025 list and TX was never on one', async () => {
    expect(await creditReductionRatesOf(2025, ['TX', 'NY', 'CA'])).toEqual({ CA: '0.0120' });
  });

  it('2024: CA and NY 0.0090', async () => {
    expect(await creditReductionRatesOf(2024, ['CA', 'NY'])).toEqual({ CA: '0.0090', NY: '0.0090' });
  });

  it('2026: a state whose last row is of an earlier year is not on the 2026 list (NY’s 2025 zero, not read as 2026’s)', async () => {
    expect(await creditReductionRatesOf(2026, ['NY', 'CA'])).toEqual({ CA: '0.0150' });
  });

  it('reads the list once and each state once, on 31 December of the year', async () => {
    await creditReductionRatesOf(2025, ['CA', 'CA', 'TX']);
    expect(mockFind.mock.calls.map((c: unknown[]) => c.slice(1))).toEqual([
      ['futa.credit_reduction.list', '2025-12-31'],
      ['futa.credit_reduction.CA', '2025-12-31'],
      ['futa.credit_reduction.TX', '2025-12-31'],
    ]);
  });

  it('2027 has no list loaded: refused by key, naming futa.credit_reduction.list, not read from 2026', async () => {
    const err = await creditReductionRatesOf(2027, ['CA']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey?.key).toBe('error.LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey?.params).toMatchObject({ key: 'futa.credit_reduction.list', jurisdiction: 'US', date: '2027-12-31', gap: 'never_loaded' });
  });

  it('2023 is before any list: refused by key too', async () => {
    const err = await creditReductionRatesOf(2023, []).catch((e: unknown) => e);
    expect((err as AppError).messageKey?.params).toMatchObject({ key: 'futa.credit_reduction.list', gap: 'never_loaded' });
  });

  it('a state row of the year that holds no figure is refused, never read as zero', async () => {
    LOADED['futa.credit_reduction.IL'] = [['2025-01-01', ' ']];
    try {
      const err = await creditReductionRatesOf(2025, ['IL']).catch((e: unknown) => e);
      expect((err as AppError).messageKey?.params).toMatchObject({ key: 'futa.credit_reduction.IL', gap: 'malformed' });
    } finally {
      delete LOADED['futa.credit_reduction.IL'];
    }
  });
});

describe('lastKnownCreditReduction: the rate in force on the pay date, for the accrual', () => {
  it('CA on 2026-07-31 is 0.015; on 2027-03-31, with no 2027 list, still 0.015, the last known', async () => {
    expect(await lastKnownCreditReduction('CA', '2026-07-31')).toBe(0.015);
    expect(await lastKnownCreditReduction('CA', '2027-03-31')).toBe(0.015);
  });

  it('NY on 2026-07-31 is 0 (off the list since 2025); TX, never listed, is 0', async () => {
    expect(await lastKnownCreditReduction('NY', '2026-07-31')).toBe(0);
    expect(await lastKnownCreditReduction('TX', '2026-07-31')).toBe(0);
  });
});

describe('the panel key us_futa_credit_reduction_accrual', () => {
  const ctx = { tenantId: 't1', entityId: 'e1' };

  it('reads its two answers and refuses any other', () => {
    expect(usFutaCreditReductionAccrualOf('each_run_at_last_known_rate')).toBe('each_run_at_last_known_rate');
    expect(usFutaCreditReductionAccrualOf('at_year_end')).toBe('at_year_end');
    expect(() => usFutaCreditReductionAccrualOf('quarterly')).toThrow(ValidationError);
  });

  it('each run: the work state’s last known rate, the policy and each state read once per run', async () => {
    mockPolicy.mockResolvedValue({ value: 'each_run_at_last_known_rate', defined: false });
    const run = { rates: new Map() };
    expect(await creditReductionRateToAccrue(run, ctx, 'CA', '2026-07-31')).toBe(0.015);
    expect(await creditReductionRateToAccrue(run, ctx, 'CA', '2026-07-31')).toBe(0.015);
    expect(await creditReductionRateToAccrue(run, ctx, 'TX', '2026-07-31')).toBe(0);
    expect(mockPolicy.mock.calls).toEqual([[ctx, US_FUTA_CREDIT_REDUCTION_ACCRUAL_KEY]]);
    expect(mockFind).toHaveBeenCalledTimes(2);
  });

  it('at year end: nothing accrued and no rate read; no work state: nothing, no policy read', async () => {
    mockPolicy.mockResolvedValue({ value: 'at_year_end', defined: true });
    expect(await creditReductionRateToAccrue({ rates: new Map() }, ctx, 'CA', '2026-07-31')).toBe(0);
    expect(mockFind).not.toHaveBeenCalled();
    mockPolicy.mockReset();
    expect(await creditReductionRateToAccrue({ rates: new Map() }, ctx, null, '2026-07-31')).toBe(0);
    expect(mockPolicy).not.toHaveBeenCalled();
  });
});

describe('FUTA with the credit reduction of the work state', () => {
  const calc = new UsFutaCalculator();
  const futa = { wageBase: 7000, netRate: 0.006 };
  const base = { pay_frequency: 'monthly' as const, tax_year: 2026, pay_date: '2026-07-31' };

  it('10,000.00 in California, 2026: 7,000 × (0.006 + 0.015) = 147.00', async () => {
    const r = await calc.calculate({ ...base, taxable_wages: 10000, ytd_wages: 0, futa: { ...futa, creditReductionRate: 0.015 } });
    expect(r.tax_amount).toBe(147);
    expect(r.rate_applied).toBe(0.021);
    expect(r.notes).toMatch(/credit reduction 1\.5%/);
  });

  it('without a credit reduction it stays 42.00', async () => {
    const r = await calc.calculate({ ...base, taxable_wages: 10000, ytd_wages: 0, futa });
    expect(r.tax_amount).toBe(42);
    expect(r.rate_applied).toBe(0.006);
  });
});
