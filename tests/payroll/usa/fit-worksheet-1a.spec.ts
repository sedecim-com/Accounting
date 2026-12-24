import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-976 · FIT FOLLOWS PUB 15-T WORKSHEET 1A (#91, part 1)
//
// Line 1g, the Step 2 checkbox schedules and the 2019-or-earlier lines 1j-1l.
// The tables below are typed by hand from IRS Publication 15-T of each year,
// section 1 («Percentage Method Tables for Automated Payroll Systems»), columns
// A-D; the line 1g and 1k amounts from Worksheet 1A of the same editions
// (https://www.irs.gov/pub/irs-prior/p15t--YYYY.pdf, read 2026-12-02):
//   «1g If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not
//    checked, enter $12,900 if the taxpayer is married filing jointly or $8,600
//    otherwise»; «1k Multiply line 1j by $4,300».
//
// Hand figures, written before the code (2h = 2g ÷ 1b; 3b = 3a ÷ 1b; cents at the end):
//   A. 2026 single, biweekly 2,000.00, 2020+ W-4, box unchecked: 1c 52,000; 1g 8,600;
//      1i 43,400; STANDARD 19,900-57,900: 1,240.00 + 12 % × 23,500 = 4,060.00; ÷ 26 =
//      156.153 → 156.15 (develop, without 1g: 1,240 + 12 % × 32,100 = 5,092 ÷ 26 = 195.85).
//   B. The same, box checked: 1g 0; 1i 52,000; CHECKBOX 33,250-60,900: 2,900.00 +
//      22 % × 18,750 = 7,025.00; ÷ 26 = 270.192 → 270.19.
//   C. 2026 married filing jointly, monthly 8,000.00, 4(a) 1,200, 4(b) 3,000, Step 3
//      4,400, 4(c) 25.00: 1c 96,000; 1e 97,200; 1h 3,000 + 12,900 = 15,900; 1i 81,300;
//      STANDARD 44,100-120,100: 2,480.00 + 12 % × 37,200 = 6,944.00; 2h 578.67;
//      3b 366.67; 3c = (6,944 − 4,400) ÷ 12 = 212.00; 4b 212.00 + 25.00 = 237.00.
//   D. 2019-or-earlier W-4, 2026 single, monthly 5,000.00, 0 allowances: 1l = 1c =
//      60,000; STANDARD 57,900-113,200: 5,800.00 + 22 % × 2,100 = 6,262.00; ÷ 12 =
//      521.83 (the figure of #1180, unchanged). 2 allowances: 1k 8,600; 1l 51,400;
//      1,240.00 + 12 % × 31,500 = 5,020.00; ÷ 12 = 418.33.
//   E. 2025 single, biweekly 2,000.00: unchecked 43,400 in 18,325-54,875: 1,192.50 +
//      12 % × 25,075 = 4,201.50 ÷ 26 = 161.60; checked 52,000 in 31,738-59,175:
//      2,789.25 + 22 % × 20,262 = 7,246.89 ÷ 26 = 278.73.
//   F. 2024 single, biweekly 2,000.00, checked: 52,000 in 30,875-57,563: 2,713.00 +
//      22 % × 21,125 = 7,360.50 ÷ 26 = 283.10.
//   G. 2026 head of household, monthly 6,000.00, 2020+ unchecked: 72,000 − 8,600 =
//      63,400 in 33,250-83,000: 1,770.00 + 12 % × 30,150 = 5,388.00 ÷ 12 = 449.00.
// ============================================================

type Row = [number, number | null, number, number]; // A, B, C, D

/** Pub 15-T tables by `${tax type}|${year}|${filing status}`, typed from the PDFs. */
const TABLES: Record<string, Row[]> = {
  'fit|2026|single': [
    [0, 7500, 0, 0], [7500, 19900, 0, 0.1], [19900, 57900, 1240, 0.12], [57900, 113200, 5800, 0.22],
    [113200, 209275, 17966, 0.24], [209275, 263725, 41024, 0.32], [263725, 648100, 58448, 0.35], [648100, null, 192979.25, 0.37],
  ],
  'fit|2026|married_jointly': [
    [0, 19300, 0, 0], [19300, 44100, 0, 0.1], [44100, 120100, 2480, 0.12], [120100, 230700, 11600, 0.22],
    [230700, 422850, 35932, 0.24], [422850, 531750, 82048, 0.32], [531750, 788000, 116896, 0.35], [788000, null, 206583.5, 0.37],
  ],
  'fit|2026|head_of_household': [
    [0, 15550, 0, 0], [15550, 33250, 0, 0.1], [33250, 83000, 1770, 0.12], [83000, 121250, 7740, 0.22],
    [121250, 217300, 16155, 0.24], [217300, 271750, 39207, 0.32], [271750, 656150, 56631, 0.35], [656150, null, 191171, 0.37],
  ],
  'fit_w4_step2_checkbox|2026|single': [
    [0, 8050, 0, 0], [8050, 14250, 0, 0.1], [14250, 33250, 620, 0.12], [33250, 60900, 2900, 0.22],
    [60900, 108938, 8983, 0.24], [108938, 136163, 20512, 0.32], [136163, 328350, 29224, 0.35], [328350, null, 96489.63, 0.37],
  ],
  'fit|2025|single': [
    [0, 6400, 0, 0], [6400, 18325, 0, 0.1], [18325, 54875, 1192.5, 0.12], [54875, 109750, 5578.5, 0.22],
    [109750, 203700, 17651, 0.24], [203700, 256925, 40199, 0.32], [256925, 632750, 57231, 0.35], [632750, null, 188769.75, 0.37],
  ],
  'fit_w4_step2_checkbox|2025|single': [
    [0, 7500, 0, 0], [7500, 13463, 0, 0.1], [13463, 31738, 596.25, 0.12], [31738, 59175, 2789.25, 0.22],
    [59175, 106150, 8825.5, 0.24], [106150, 132763, 20099.5, 0.32], [132763, 320675, 28615.5, 0.35], [320675, null, 94384.88, 0.37],
  ],
  'fit_w4_step2_checkbox|2024|single': [
    [0, 7300, 0, 0], [7300, 13100, 0, 0.1], [13100, 30875, 580, 0.12], [30875, 57563, 2713, 0.22],
    [57563, 103275, 8584.25, 0.24], [103275, 129163, 19555.25, 0.32], [129163, 311975, 27839.25, 0.35], [311975, null, 91823.63, 0.37],
  ],
};

vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>(
    '../../../src/services/payroll/tax-engine/tax-tables.js'
  );
  return { ...actual, getBrackets: vi.fn() };
});

vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, legalParameterAt: vi.fn() };
});

import {
  UsFederalFitCalculator,
  fitWorksheetFigures,
  FIT_W4_KEYS,
  FIT_STEP2_CHECKBOX_TABLE,
} from '../../../src/services/payroll/usa/federal/fit-calculator.js';
import { getBrackets } from '../../../src/services/payroll/tax-engine/tax-tables.js';
import { legalParameterAt, LegalParameterUnavailableError } from '../../../src/services/jurisdiction/legal-parameters.js';
import { AppError } from '../../../src/utils/errors.js';
import type { TaxInput } from '../../../src/services/payroll/tax-engine/tax-engine.interface.js';

const mockBrackets = getBrackets as unknown as Mock;
const mockLaw = legalParameterAt as unknown as Mock;

/** Worksheet 1A, lines 1g and 1k, the same in 2024, 2025 and 2026. */
const LAW: Record<string, string> = {
  'fit.w4_line_1g.married_jointly': '12900.0000',
  'fit.w4_line_1g.other': '8600.0000',
  'fit.w4_line_1k.allowance': '4300.0000',
};

beforeEach(() => {
  mockBrackets.mockReset();
  mockBrackets.mockImplementation(async (_j: string, taxType: string, day: string, fs: string) =>
    (TABLES[`${taxType}|${day.slice(0, 4)}|${fs}`] ?? []).map(([low, high, base, rate], i) => ({
      bracket_order: i + 1, bracket_low: low, bracket_high: high, rate, base_tax: base, data: {},
    }))
  );
  mockLaw.mockReset();
  mockLaw.mockImplementation(async (_j: string, key: string, onDate: string) => ({
    jurisdiction: 'US', key, value: LAW[key], unit: 'USD', effectiveFrom: `${onDate.slice(0, 4)}-01-01`,
    sourceUrl: 'test://mne-001-976', sourceNote: null,
  }));
});

const fit = (input: Partial<TaxInput> & { w4_data?: Record<string, unknown> }) =>
  new UsFederalFitCalculator().calculate({
    taxable_wages: 2000, pay_frequency: 'biweekly', tax_year: 2026, pay_date: '2026-07-17',
    ...input,
  } as TaxInput);

describe('a 2020-or-later W-4 subtracts line 1g unless the Step 2 box is checked', () => {
  it('A. single, biweekly 2,000.00, box unchecked: 156.15, and the note names line 1g', async () => {
    const r = await fit({ w4_data: { filing_status: 'single' } });
    expect(r.tax_amount).toBe(156.15);
    expect(r.rate_applied).toBe(0.12);
    expect(r.notes).toMatch(/Worksheet 1A/);
    expect(r.notes).toMatch(/line 1g 8600\.00/);
    expect(r.notes).toMatch(/STANDARD/);
    expect(r.notes).toMatch(/adjusted annual 43400\.00/);
  });

  it('A. a declared form_year 2020 or later is the same form', async () => {
    expect((await fit({ w4_data: { filing_status: 'single', form_year: 2026 } })).tax_amount).toBe(156.15);
    expect((await fit({ w4_data: { filing_status: 'single', form_year: 2020 } })).tax_amount).toBe(156.15);
  });

  it('A. an employee with no W-4 at all is Single with no entries on a 2020-or-later form (Pub 15-T)', async () => {
    const r = await fit({ filing_status: undefined });
    expect(r.tax_amount).toBe(156.15);
    expect(r.notes).toMatch(/defaulted to single/);
  });

  it('B. the box checked: line 1g 0 and the Step 2 checkbox schedule: 270.19', async () => {
    const r = await fit({ w4_data: { filing_status: 'single', multiple_jobs_box: true } });
    expect(r.tax_amount).toBe(270.19);
    expect(r.rate_applied).toBe(0.22);
    expect(mockBrackets).toHaveBeenCalledWith('US-FEDERAL', FIT_STEP2_CHECKBOX_TABLE, '2026-07-17', 'single', 'annual');
    expect(r.notes).toMatch(/line 1g 0\.00/);
    expect(r.notes).toMatch(/Step 2 checkbox/);
  });

  it('C. married filing jointly with 4(a), 4(b), Step 3 and 4(c): 237.00', async () => {
    const r = await fit({
      taxable_wages: 8000, pay_frequency: 'monthly',
      w4_data: { filing_status: 'married_jointly', other_income: 1200, deductions: 3000, dependents_amount: 4400, extra_withholding: 25 },
    });
    expect(r.tax_amount).toBe(237);
    expect(r.notes).toMatch(/line 1g 12900\.00/);
  });

  it('Step 3 larger than the tentative amount leaves 3c at zero, and 4(c) is still withheld', async () => {
    const r = await fit({ w4_data: { filing_status: 'single', dependents_amount: 8800, extra_withholding: 10 } });
    // 2g 4,060.00 − 3a 8,800 < 0 → 3c 0; 4b = 0 + 10.00.
    expect(r.tax_amount).toBe(10);
  });

  it('G. head of household, monthly 6,000.00: 449.00', async () => {
    const r = await fit({ taxable_wages: 6000, pay_frequency: 'monthly', w4_data: { filing_status: 'head_of_household' } });
    expect(r.tax_amount).toBe(449);
  });

  it('E/F. 2025 and 2024 read the tables of their pay year: 161.60, 278.73 and 283.10', async () => {
    const at = (pay_date: string, box: boolean) =>
      fit({ tax_year: Number(pay_date.slice(0, 4)), pay_date, w4_data: { filing_status: 'single', multiple_jobs_box: box } });
    expect((await at('2025-07-18', false)).tax_amount).toBe(161.6);
    expect((await at('2025-07-18', true)).tax_amount).toBe(278.73);
    expect((await at('2024-07-19', true)).tax_amount).toBe(283.1);
  });

  it('a row is «at least A but less than B»: on B itself the next row applies', async () => {
    // 2026 checkbox single, paid annually 328,350.00: row 328,350-, 96,489.63 + 0. The row
    // below would give 29,224.00 + 35 % × 192,187 = 96,489.45: the printed C is rounded.
    const r = await fit({ taxable_wages: 328350, pay_frequency: 'annual', w4_data: { filing_status: 'single', multiple_jobs_box: true } });
    expect(r.rate_applied).toBe(0.37);
    expect(r.tax_amount).toBe(96489.63);
  });
});

describe('a W-4 of 2019 or earlier follows lines 1j-1l', () => {
  it('D. single, monthly 5,000.00, no allowances: 521.83, without line 1g', async () => {
    const r = await fit({ taxable_wages: 5000, pay_frequency: 'monthly', w4_data: { filing_status: 'single', form_year: 2019 } });
    expect(r.tax_amount).toBe(521.83);
    expect(r.notes).toMatch(/2019 or earlier/);
    expect(r.notes).not.toMatch(/line 1g/);
  });

  it('D. two allowances subtract 2 × 4,300: 418.33', async () => {
    const r = await fit({
      taxable_wages: 5000, pay_frequency: 'monthly', w4_data: { filing_status: 'single', form_year: 2017, allowances: 2 },
    });
    expect(r.tax_amount).toBe(418.33);
    expect(r.notes).toMatch(/line 1k 8600\.00/);
  });

  it('«Married» on line 3 uses the married filing jointly table, and line 6 is added', async () => {
    // 2026 MFJ monthly 10,000.00: 120,000 in 44,100-120,100: 2,480 + 12 % × 75,900 = 11,588.00 ÷ 12 = 965.67 + 20.00.
    const r = await fit({
      taxable_wages: 10000, pay_frequency: 'monthly',
      w4_data: { filing_status: 'married_jointly', form_year: 2019, extra_withholding: 20 },
    });
    expect(r.tax_amount).toBe(985.67);
  });

  it.each(['head_of_household', 'married_separately'])('refuses %s by key: a 2019 form has no such table', async (fs) => {
    const err = await fit({ w4_data: { filing_status: fs as never, form_year: 2019 } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(422);
    expect((err as AppError).messageKey).toMatchObject({ key: 'error.FIT_W4_PRE_2020_FILING_STATUS', params: { status: fs } });
  });

  it.each(['multiple_jobs_box', 'dependents_amount', 'other_income', 'deductions'])(
    'refuses %s on a 2019 form by key: the field is not on that form',
    async (field) => {
      const err = await fit({ w4_data: { filing_status: 'single', form_year: 2019, [field]: field === 'multiple_jobs_box' ? true : 100 } })
        .catch((e: unknown) => e);
      expect((err as AppError).messageKey).toMatchObject({ key: 'error.FIT_W4_PRE_2020_FIELD', params: { field } });
    }
  );
});

describe('the W-4 fields the worksheet reads are refused by key when malformed', () => {
  it.each([
    ['form_year', '2019'],
    ['form_year', 2019.5],
    ['allowances', -1],
    ['allowances', '2'],
    ['multiple_jobs_box', 'yes'],
  ])('%s = %j', async (field, value) => {
    const err = await fit({ w4_data: { filing_status: 'single', form_year: 2019, [field]: value } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(422);
    expect((err as AppError).messageKey).toMatchObject({ key: 'error.FIT_W4_FIELD_INVALID', params: { field } });
  });

  it('allowances on a 2020-or-later form are refused: that form has none', async () => {
    const err = await fit({ w4_data: { filing_status: 'single', allowances: 1 } }).catch((e: unknown) => e);
    expect((err as AppError).messageKey).toMatchObject({ key: 'error.FIT_W4_FIELD_INVALID', params: { field: 'allowances' } });
  });
});

describe('the worksheet amounts come from legal_parameters on the pay date', () => {
  it('reads the three keys on the pay date, and on 31 December of the tax year without one', async () => {
    expect(await fitWorksheetFigures('2026-07-17')).toEqual({ line1gMarriedJointly: 12900, line1gOther: 8600, allowance: 4300 });
    expect(mockLaw.mock.calls).toEqual([
      ['US', 'fit.w4_line_1g.married_jointly', '2026-07-17'],
      ['US', 'fit.w4_line_1g.other', '2026-07-17'],
      ['US', 'fit.w4_line_1k.allowance', '2026-07-17'],
    ]);
    mockLaw.mockClear();
    await fit({ tax_year: 2025, pay_date: undefined, w4_data: { filing_status: 'single' } });
    expect(mockLaw).toHaveBeenLastCalledWith('US', 'fit.w4_line_1k.allowance', '2025-12-31');
    expect(Object.values(FIT_W4_KEYS)).toEqual(Object.keys(LAW));
  });

  it('takes the figures the run already read, without reading them again', async () => {
    const fit_w4 = await fitWorksheetFigures('2026-07-17');
    mockLaw.mockClear();
    expect((await fit({ fit_w4, w4_data: { filing_status: 'single' } })).tax_amount).toBe(156.15);
    expect(mockLaw).not.toHaveBeenCalled();
  });

  it('with no line 1g in force it refuses by key, naming it and the pay date', async () => {
    mockLaw.mockImplementation(async (_j: string, key: string, onDate: string) => {
      if (key === 'fit.w4_line_1g.other') throw new LegalParameterUnavailableError('US', key, onDate, 'never_loaded', 'none');
      return { key, value: LAW[key] };
    });
    const err = await fit({ w4_data: { filing_status: 'single' } }).catch((e: unknown) => e);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey).toMatchObject({
      params: { key: 'fit.w4_line_1g.other', jurisdiction: 'US', date: '2026-07-17', gap: 'never_loaded' },
    });
  });

  it('a checkbox table that is not loaded is named, not a 0.00', async () => {
    const err = await fit({ tax_year: 2027, pay_date: '2027-01-15', fit_w4: { line1gMarriedJointly: 12900, line1gOther: 8600, allowance: 4300 },
      w4_data: { filing_status: 'single', multiple_jobs_box: true } }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/No fit_w4_step2_checkbox brackets for US-FEDERAL, 2027, filing_status «single»/);
  });
});
