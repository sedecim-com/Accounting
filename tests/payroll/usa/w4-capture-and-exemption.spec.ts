import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-976 · THE W-4 VALIDATED WHEN CAPTURED, ITS EFFECTIVE DATE, AND THE
// EXEMPTION CLAIM (#91, part 2 of 2)
//
// Sources (irs.gov, read 2026-12-02):
//  · Pub 15-T (2026), https://www.irs.gov/pub/irs-pdf/p15t.pdf, «Exemption from
//    withholding»: «Employees who check the box for exemption from federal income
//    tax withholding below Step 4(c) shall have no federal income tax withheld from
//    their paychecks except in the case of certain supplemental wages.»
//  · Pub 15 (2026), section 9, https://www.irs.gov/pub/irs-pdf/p15.pdf: «A Form W-4
//    claiming exemption from withholding is effective when it is given to the
//    employer and only for that calendar year. To continue to be exempt from
//    withholding, an employee must give you a new Form W-4 by February 15. If the
//    employee doesn’t give you a new Form W-4 by February 15, begin withholding as
//    if they had checked the box for Single or Married filing separately in Step
//    1(c) and made no entries in Step 2, Step 3, or Step 4 of the 2026 Form W-4.»
//    «When you receive a new Form W-4 from an employee, don’t adjust withholding for
//    pay periods before the effective date of the new form.» «A Form W-4 that makes
//    a change for the next calendar year won’t take effect in the current calendar
//    year.» «You may treat a Form W-4 as invalid if the employee wrote “exempt”
//    below Step 4(c) and checked the box in Step 2(c) or entered numbers for Steps
//    3 and 4.»
//
// Hand figures, written before the code (2026 tables, single, biweekly 2,000.00):
//   H1. A 2026 W-4 claiming exemption, paid 2026-07-17: 0.00, and no table is read.
//   H2. A 2025 W-4 claiming exemption, paid 2026-02-13 or 2026-02-15: 0.00 (the claim
//       runs to 15 February of the next year).
//   H3. The same paid 2026-02-16 or 2026-02-27: expired. As Single with no entries:
//       52,000 − 8,600 = 43,400; 1,240.00 + 12 % × 23,500 = 4,060.00 ÷ 26 = 156.15,
//       even if that form said married filing jointly (as MFJ it would be 52,000 −
//       12,900 = 39,100; 10 % × 19,800 = 1,980.00 ÷ 26 = 76.15).
//   H4. `employees.is_exempt_fit` alone, with form_year 2026: 0.00; with no year: refused.
//   H5. effective_from 2026-08-01: paid 2026-07-17 refused; paid 2026-08-14 156.15.
//   H6. A 2027 form, paid 2026-12-18: refused, in effect from 2027-01-01.
// ============================================================

vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>(
    '../../../src/services/payroll/tax-engine/tax-tables.js'
  );
  return { ...actual, getBrackets: vi.fn() };
});

import { UsFederalFitCalculator } from '../../../src/services/payroll/usa/federal/fit-calculator.js';
import { parseW4 } from '../../../src/services/payroll/usa/federal/w4.js';
import { getBrackets } from '../../../src/services/payroll/tax-engine/tax-tables.js';
import { AppError } from '../../../src/utils/errors.js';
import { t } from '../../../src/i18n/index.js';
import type { TaxInput } from '../../../src/services/payroll/tax-engine/tax-engine.interface.js';

const mockBrackets = getBrackets as unknown as Mock;

/** Pub 15-T (2026), section 1, STANDARD schedules, columns A-D, typed from the PDF. */
const TABLES: Record<string, Array<[number, number | null, number, number]>> = {
  single: [
    [0, 7500, 0, 0], [7500, 19900, 0, 0.1], [19900, 57900, 1240, 0.12], [57900, 113200, 5800, 0.22],
    [113200, 209275, 17966, 0.24], [209275, 263725, 41024, 0.32], [263725, 648100, 58448, 0.35], [648100, null, 192979.25, 0.37],
  ],
  married_jointly: [
    [0, 19300, 0, 0], [19300, 44100, 0, 0.1], [44100, 120100, 2480, 0.12], [120100, 230700, 11600, 0.22],
    [230700, 422850, 35932, 0.24], [422850, 531750, 82048, 0.32], [531750, 788000, 116896, 0.35], [788000, null, 206583.5, 0.37],
  ],
};

beforeEach(() => {
  mockBrackets.mockReset();
  mockBrackets.mockImplementation(async (_j: string, taxType: string, _year: number, fs: string) =>
    (taxType === 'fit' ? TABLES[fs] ?? [] : []).map(([low, high, base, rate], i) => ({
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

const refusal = async (p: Promise<unknown>): Promise<AppError> => {
  const err = await p.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).statusCode).toBe(422);
  return err as AppError;
};

describe('an exemption claim withholds no FIT while it holds (Pub 15-T, Pub 15 section 9)', () => {
  it('H1. a 2026 W-4 claiming exemption, paid in 2026: 0.00, no table read, and the note says why', async () => {
    const r = await fit({ w4_data: { form_year: 2026, exempt: true } });
    expect(r.tax_amount).toBe(0);
    expect(r.notes).toMatch(/exempt/i);
    expect(r.notes).toMatch(/2027-02-15/);
    expect(mockBrackets).not.toHaveBeenCalled();
  });

  it.each(['2026-02-13', '2026-02-15'])('H2. a 2025 claim still holds on %s', async (pay_date) => {
    expect((await fit({ pay_date, w4_data: { form_year: 2025, exempt: true } })).tax_amount).toBe(0);
  });

  it.each(['2026-02-16', '2026-02-27'])('H3. on %s it has expired: Single, no entries, 156.15, whatever status it said', async (pay_date) => {
    const r = await fit({ pay_date, w4_data: { form_year: 2025, exempt: true, filing_status: 'married_jointly' } });
    expect(r.tax_amount).toBe(156.15);
    expect(r.notes).toMatch(/expired on 2026-02-16/);
    expect(r.notes).toMatch(/single/);
  });

  it('H4. employees.is_exempt_fit claims it too, with the year of the form on file', async () => {
    expect((await fit({ fit_exempt: true, w4_data: { form_year: 2026 } })).tax_amount).toBe(0);
    const err = await refusal(fit({ fit_exempt: true, w4_data: { filing_status: 'single' } }));
    expect(err.messageKey).toMatchObject({ key: 'error.FIT_W4_EXEMPT_NEEDS_YEAR' });
  });

  it('an exempt form with Step 3 filled in is invalid, not exempt', async () => {
    const err = await refusal(fit({ w4_data: { form_year: 2026, exempt: true, dependents_amount: 2200 } }));
    expect(err.messageKey).toMatchObject({ key: 'error.FIT_W4_EXEMPT_WITH_STEPS', params: { field: 'dependents_amount' } });
  });

  it('a W-4 without the claim withholds as before', async () => {
    expect((await fit({ fit_exempt: false, w4_data: { form_year: 2026, exempt: false } })).tax_amount).toBe(156.15);
  });
});

describe('a W-4 takes effect on its effective date, never before (Pub 15 section 9)', () => {
  it('H5. effective 2026-08-01: a paycheck paid 2026-07-17 is refused by key, one paid 2026-08-14 withholds 156.15', async () => {
    const err = await refusal(fit({ w4_data: { filing_status: 'single', effective_from: '2026-08-01' } }));
    expect(err.code).toBe('FIT_W4_NOT_YET_IN_EFFECT');
    expect(err.messageKey).toMatchObject({ key: 'error.FIT_W4_NOT_YET_IN_EFFECT', params: { effective: '2026-08-01', payDate: '2026-07-17' } });
    expect((await fit({ pay_date: '2026-08-14', w4_data: { filing_status: 'single', effective_from: '2026-08-01' } })).tax_amount).toBe(156.15);
  });

  it('H6. a 2027 form does not take effect in 2026', async () => {
    const err = await refusal(fit({ pay_date: '2026-12-18', w4_data: { form_year: 2027, filing_status: 'single' } }));
    expect(err.messageKey).toMatchObject({ params: { effective: '2027-01-01', payDate: '2026-12-18' } });
  });
});

describe('parseW4: the W-4 as captured', () => {
  it('keeps the fields the employee filled in, leaves out nulls, defaults nothing', () => {
    expect(parseW4(undefined)).toEqual({});
    expect(parseW4({})).toEqual({});
    const form = {
      form_year: 2026, filing_status: 'married_jointly', multiple_jobs_box: false, dependents_amount: 4400,
      other_income: 1200, deductions: 3000, extra_withholding: 25.5, effective_from: '2026-08-01',
    };
    expect(parseW4({ ...form, exempt: null })).toEqual(form);
    expect(parseW4({ form_year: 2018, filing_status: 'single', allowances: 2, extra_withholding: 20 }))
      .toEqual({ form_year: 2018, filing_status: 'single', allowances: 2, extra_withholding: 20 });
    expect(parseW4({ form_year: 2026, exempt: true, filing_status: 'single', extra_withholding: 0 }))
      .toEqual({ form_year: 2026, exempt: true, filing_status: 'single', extra_withholding: 0 });
  });

  it('refuses a field the form does not have, by key, in English and in Spanish', () => {
    let err: unknown;
    try { parseW4({ filing_status: 'single', two_jobs_box: true, multiple_jobs: true }); } catch (e) { err = e; }
    expect((err as AppError).statusCode).toBe(422);
    expect((err as AppError).messageKey).toEqual({ key: 'error.FIT_W4_UNKNOWN_FIELD', params: { fields: 'two_jobs_box, multiple_jobs' } });
    expect((err as AppError).localized('en')).toMatch(/^A Form W-4 has no field two_jobs_box, multiple_jobs/);
    expect((err as AppError).localized('es')).toMatch(/^Un Form W-4 no tiene el campo two_jobs_box, multiple_jobs/);
  });

  it.each([
    ['w4_data', 'single'],
    ['w4_data', [1]],
    ['form_year', '2026'],
    ['form_year', 1899],
    ['form_year', 2026.5],
    ['filing_status', 'married'],
    ['multiple_jobs_box', 'yes'],
    ['dependents_amount', -1],
    ['dependents_amount', '2200'],
    ['other_income', 10.001],
    ['deductions', 1e999],
    ['extra_withholding', 25.005],
    ['exempt', 'true'],
    ['effective_from', '2026-02-30'],
    ['effective_from', '2026/08/01'],
  ])('refuses %s = %j by key', (field, value) => {
    const raw = field === 'w4_data' ? value : { [field]: value };
    let err: unknown;
    try { parseW4(raw); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).messageKey).toMatchObject({ key: 'error.FIT_W4_FIELD_INVALID', params: { field } });
  });

  it.each([
    [{ form_year: 2019, filing_status: 'head_of_household' }, 'error.FIT_W4_PRE_2020_FILING_STATUS'],
    [{ form_year: 2019, dependents_amount: 500 }, 'error.FIT_W4_PRE_2020_FIELD'],
    [{ form_year: 2026, allowances: 1 }, 'error.FIT_W4_FIELD_INVALID'],
    [{ exempt: true }, 'error.FIT_W4_EXEMPT_NEEDS_YEAR'],
    [{ form_year: 2026, exempt: true, multiple_jobs_box: true }, 'error.FIT_W4_EXEMPT_WITH_STEPS'],
    [{ form_year: 2026, exempt: true, extra_withholding: 10 }, 'error.FIT_W4_EXEMPT_WITH_STEPS'],
  ])('refuses %j: %s', (raw, key) => {
    let err: unknown;
    try { parseW4(raw); } catch (e) { err = e; }
    expect((err as AppError).messageKey).toMatchObject({ key });
  });

  it('every refusal has its Spanish', () => {
    for (const key of ['error.FIT_W4_UNKNOWN_FIELD', 'error.FIT_W4_EXEMPT_WITH_STEPS', 'error.FIT_W4_EXEMPT_NEEDS_YEAR', 'error.FIT_W4_NOT_YET_IN_EFFECT'] as const) {
      const params = { fields: 'x', field: 'x', effective: '2026-08-01', payDate: '2026-07-17' };
      expect(t(key, params, 'es')).not.toBe(t(key, params, 'en'));
    }
  });
});
