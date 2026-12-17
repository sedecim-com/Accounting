import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// #1515 · A NONRESIDENT ALIEN WORKER IS WITHHELD AS A RESIDENT (first half)
//
// Sources (the IRS texts as published on irs.gov):
//  · Pub 15-T (2027), «Substitute Submissions of Form W-4»: «Field required for
//    nonresident alien status. You must provide a field for nonresident aliens to
//    enter nonresident alien status.» «Withholding Adjustment for Nonresident
//    Alien Employees»: add the amount of Table 1 or Table 2 to the wages and
//    «Enter the amount figured in Step 1, earlier, as the total taxable wages on
//    line 1a of the withholding worksheet».
//  · Pub 15 (2026), section 9, «Nonresident alien employee's Form W-4. When
//    completing Forms W-4, nonresident aliens are required to: • Not claim
//    exemption from income tax withholding (even if they meet both of the
//    conditions to claim exemption from withholding listed in the Form W-4
//    instructions); • Request withholding as if they're single, regardless of
//    their actual filing status; […] If you maintain an electronic Form W-4
//    system, you should provide a field for nonresident aliens to enter
//    nonresident alien status».
//
// What this half does: the W-4 records `nonresident_alien`, with the two rules
// above, and the FIT of a worker so marked is refused by key naming the
// adjustment, instead of withholding by Worksheet 1A as a resident. The Table 1
// and Table 2 amounts are not loaded (no text of their 2027 edition is in the
// repository), so no figure is withheld for that worker yet.
// Hand figure of the unchanged worker (2026 tables, single, biweekly 2,000.00):
// 52,000 − 8,600 = 43,400; 1,240.00 + 12 % × 23,500 = 4,060.00 ÷ 26 = 156.15.
// ============================================================

vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>(
    '../../../src/services/payroll/tax-engine/tax-tables.js'
  );
  return { ...actual, getBrackets: vi.fn() };
});

import { UsFederalFitCalculator, fitExemptionInEffect } from '../../../src/services/payroll/usa/federal/fit-calculator.js';
import { parseW4 } from '../../../src/services/payroll/usa/federal/w4.js';
import { getBrackets } from '../../../src/services/payroll/tax-engine/tax-tables.js';
import { AppError } from '../../../src/utils/errors.js';
import { t } from '../../../src/i18n/index.js';
import type { TaxInput } from '../../../src/services/payroll/tax-engine/tax-engine.interface.js';

const mockBrackets = getBrackets as unknown as Mock;

/** Pub 15-T (2026), section 1, STANDARD schedule, Single or Married filing separately, columns A-D. */
const SINGLE: Array<[number, number | null, number, number]> = [
  [0, 7500, 0, 0], [7500, 19900, 0, 0.1], [19900, 57900, 1240, 0.12], [57900, 113200, 5800, 0.22],
  [113200, 209275, 17966, 0.24], [209275, 263725, 41024, 0.32], [263725, 648100, 58448, 0.35], [648100, null, 192979.25, 0.37],
];

beforeEach(() => {
  mockBrackets.mockReset();
  mockBrackets.mockImplementation(async (_j: string, taxType: string, _year: number, fs: string) =>
    (taxType === 'fit' && fs === 'single' ? SINGLE : []).map(([low, high, base, rate], i) => ({
      bracket_order: i + 1, bracket_low: low, bracket_high: high, rate, base_tax: base, data: {},
    }))
  );
});

const fit = (input: Partial<TaxInput> & { w4_data?: Record<string, unknown> }) =>
  new UsFederalFitCalculator().calculate({
    taxable_wages: 2000, pay_frequency: 'biweekly', tax_year: 2026, pay_date: '2026-07-17',
    fit_w4: { line1gMarriedJointly: 12900, line1gOther: 8600, allowance: 4300 },
    ...input,
  } as TaxInput);

const refusal = (thunk: () => unknown): AppError => {
  let err: unknown;
  try { thunk(); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).statusCode).toBe(422);
  return err as AppError;
};

const asyncRefusal = async (p: Promise<unknown>): Promise<AppError> => {
  const err = await p.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).statusCode).toBe(422);
  return err as AppError;
};

describe('the W-4 records nonresident alien status (Pub 15-T: «You must provide a field»)', () => {
  it('a W-4 with nonresident_alien: true is captured as furnished', () => {
    const form = { form_year: 2027, filing_status: 'single', nonresident_alien: true, extra_withholding: 10 };
    expect(parseW4(form)).toEqual(form);
    expect(parseW4({ nonresident_alien: true })).toEqual({ nonresident_alien: true });
    expect(parseW4({ filing_status: 'married_jointly', nonresident_alien: false })).toEqual({ filing_status: 'married_jointly', nonresident_alien: false });
  });

  it('it is true or false, nothing else', () => {
    const err = refusal(() => parseW4({ nonresident_alien: 'NRA' }));
    expect(err.messageKey).toMatchObject({ key: 'error.FIT_W4_FIELD_INVALID', params: { field: 'nonresident_alien' } });
  });

  it('a nonresident alien may not claim exemption (Pub 15 section 9)', () => {
    const err = refusal(() => parseW4({ form_year: 2027, nonresident_alien: true, exempt: true }));
    expect(err.code).toBe('FIT_W4_NRA_EXEMPT');
    expect(err.messageKey).toMatchObject({ key: 'error.FIT_W4_NRA_EXEMPT' });
  });

  it.each(['married_jointly', 'head_of_household', 'married_separately'])(
    'a nonresident alien withholds as single, so %s is refused (Pub 15 section 9)',
    (status) => {
      const err = refusal(() => parseW4({ filing_status: status, nonresident_alien: true }));
      expect(err.code).toBe('FIT_W4_NRA_FILING_STATUS');
      expect(err.messageKey).toMatchObject({ key: 'error.FIT_W4_NRA_FILING_STATUS', params: { status } });
    }
  );

  it('the error that lists the fields names it, in English and in Spanish', () => {
    expect(t('error.FIT_W4_UNKNOWN_FIELD', { fields: 'x' }, 'en')).toMatch(/nonresident_alien/);
    expect(t('error.FIT_W4_UNKNOWN_FIELD', { fields: 'x' }, 'es')).toMatch(/nonresident_alien/);
    expect(t('error.FIT_W4_FIELD_INVALID', { field: 'x', value: '1' }, 'en')).toMatch(/nonresident_alien/);
    expect(t('error.FIT_W4_FIELD_INVALID', { field: 'x', value: '1' }, 'es')).toMatch(/nonresident_alien/);
  });
});

describe('the FIT of a nonresident alien is refused until the adjustment exists, never withheld as a resident', () => {
  it('a worker so marked is refused by key naming the adjustment, and no table is read', async () => {
    const err = await asyncRefusal(fit({ w4_data: { filing_status: 'single', nonresident_alien: true } }));
    expect(err.code).toBe('FIT_NRA_ADJUSTMENT_NOT_APPLIED');
    expect(err.messageKey).toMatchObject({ key: 'error.FIT_NRA_ADJUSTMENT_NOT_APPLIED', params: { payDate: '2026-07-17' } });
    expect(err.message).toMatch(/Withholding Adjustment for Nonresident Alien Employees/);
    expect(t('error.FIT_NRA_ADJUSTMENT_NOT_APPLIED', { payDate: '2026-07-17' }, 'es')).toMatch(/extranjeros no residentes/);
    expect(mockBrackets).not.toHaveBeenCalled();
  });

  it('a form of 2019 or earlier marked so is refused too', async () => {
    const err = await asyncRefusal(fit({ w4_data: { form_year: 2019, filing_status: 'single', allowances: 1, nonresident_alien: true } }));
    expect(err.code).toBe('FIT_NRA_ADJUSTMENT_NOT_APPLIED');
  });

  it('an exemption on employees.is_exempt_fit does not let a nonresident alien withhold nothing', async () => {
    const input = { fit_exempt: true, w4_data: { form_year: 2026, nonresident_alien: true } };
    expect((await asyncRefusal(fit(input))).code).toBe('FIT_W4_NRA_EXEMPT');
    expect(() => fitExemptionInEffect(input as TaxInput)).toThrow(AppError);
  });

  it('a worker without the flag, or with it false, withholds as before: 156.15', async () => {
    expect((await fit({ w4_data: { filing_status: 'single' } })).tax_amount).toBe(156.15);
    expect((await fit({ w4_data: { filing_status: 'single', nonresident_alien: false } })).tax_amount).toBe(156.15);
  });

  it('a nonresident alien paid nothing withholds nothing, as anyone', async () => {
    expect((await fit({ taxable_wages: 0, w4_data: { nonresident_alien: true } })).tax_amount).toBe(0);
  });
});
