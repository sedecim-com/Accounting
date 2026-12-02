import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>(
    '../../../src/services/payroll/tax-engine/tax-tables.js'
  );
  return {
    ...actual,
    // The stale 2026 row of migration 009 held 168,600 and the six rates: a trap. The cap
    // (MNE-001-275) and the rates (MNE-001-514) come from legal_parameters, never from here;
    // these figures are wrong on purpose, so a calculator that still read them would show it.
    getTaxParameters: vi.fn(async () => ({
      ss_wage_base: 168600,
      ss_rate_employee: 0.07,
      ss_rate_employer: 0.07,
      medicare_rate_employee: 0.02,
      medicare_rate_employer: 0.02,
      additional_medicare_rate: 0.01,
      additional_medicare_threshold_single: 250000,
    })),
  };
});

vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, legalParameterAt: vi.fn() };
});

import {
  UsFicaSocialSecurityCalculator,
  UsFicaMedicareCalculator,
  UsAdditionalMedicareCalculator,
  UsFicaSocialSecurityEmployerCalculator,
  UsFicaMedicareEmployerCalculator,
  ficaRates,
  FICA_KEYS,
} from '../../../src/services/payroll/usa/federal/fica-calculator.js';
import {
  legalParameterAt,
  LegalParameterUnavailableError,
} from '../../../src/services/jurisdiction/legal-parameters.js';
import { AppError } from '../../../src/utils/errors.js';

import { getTaxParameters } from '../../../src/services/payroll/tax-engine/tax-tables.js';

const mockLaw = legalParameterAt as unknown as Mock;
const mockParams = getTaxParameters as unknown as Mock;

/**
 * Synthetic rows of legal_parameters for the test: the figures of IRS Publication 15 (2026),
 * section 9, typed by hand, not loaded law (MNE-001-275, MNE-001-514).
 */
const LAW: Record<string, string> = {
  'ss.wage_base': '184500.0000',
  'ss.rate_employee': '0.0620',
  'ss.rate_employer': '0.0620',
  'medicare.rate_employee': '0.0145',
  'medicare.rate_employer': '0.0145',
  'medicare.additional_rate': '0.0090',
  'medicare.additional_withholding_threshold': '200000.0000',
};
const lawRow = (key: string, value: string) => ({
  jurisdiction: 'US', key, value, unit: key === 'ss.wage_base' || key.endsWith('_threshold') ? 'USD' : 'rate',
  effectiveFrom: '2026-01-01', sourceUrl: 'test://mne-001-514', sourceNote: null,
});
const readLaw = async (_j: string, key: string) => lawRow(key, LAW[key]);
/** Every key reads as loaded except `missing`, which no row covers on the pay date. */
const refuse = (missing: string) =>
  mockLaw.mockImplementation(async (j: string, key: string) => {
    if (key === missing) throw new LegalParameterUnavailableError('US', key, '2026-07-15', 'never_loaded', 'none');
    return readLaw(j, key);
  });

const baseInput = {
  pay_frequency: 'biweekly' as const,
  tax_year: 2026,
  pay_date: '2026-07-15',
};

beforeEach(() => {
  mockLaw.mockReset();
  mockLaw.mockImplementation(readLaw);
  mockParams.mockClear();
});

describe('FICA Social Security (employee)', () => {
  const calc = new UsFicaSocialSecurityCalculator();

  it('charges 6.2% under cap', async () => {
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 0 });
    expect(r.tax_amount).toBeCloseTo(310, 2);
  });

  it('caps at the wage base of legal_parameters, not at the 168,600 of tax_parameters', async () => {
    // YTD 180,000, new 5,000, cap 184,500 → 4,500 taxable → 4,500 × 6.2 % = 279.00
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 180000 });
    expect(r.taxable_wages_used).toBe(4500);
    expect(r.tax_amount).toBe(279);
  });

  it('returns 0 when YTD already at cap', async () => {
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 184500 });
    expect(r.tax_amount).toBe(0);
  });

  it('a 2026 year of 200,000 in twenty paychecks withholds 11,439.00 on 184,500.00', async () => {
    // 18 × 620.00 = 11,160.00; the 19th has 4,500 left under the cap: 279.00; the 20th, 0.
    let ytd = 0;
    let taxable = 0;
    let withheld = 0;
    for (let i = 0; i < 20; i++) {
      const r = await calc.calculate({ ...baseInput, taxable_wages: 10000, ytd_wages: ytd });
      ytd += 10000;
      taxable += r.taxable_wages_used;
      withheld = Math.round((withheld + r.tax_amount) * 100) / 100;
    }
    expect(taxable).toBe(184500);
    expect(withheld).toBe(11439);
  });

  it('reads the wage base on the pay date, and on 31 December of the tax year without one', async () => {
    await calc.calculate({ ...baseInput, taxable_wages: 100, ytd_wages: 0 });
    expect(mockLaw).toHaveBeenLastCalledWith('US', 'ss.wage_base', '2026-07-15');
    await calc.calculate({ pay_frequency: 'biweekly', tax_year: 2025, taxable_wages: 100, ytd_wages: 0 });
    expect(mockLaw).toHaveBeenLastCalledWith('US', 'ss.wage_base', '2025-12-31');
  });

  it('takes the wage base the run already read, without reading it again', async () => {
    const fica = await ficaRates('2026-07-15');
    mockLaw.mockClear();
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 180000, ss_wage_base: 184500, fica });
    expect(r.tax_amount).toBe(279);
    expect(mockLaw).not.toHaveBeenCalled();
  });

  it('with no wage base in force it refuses by key, naming ss.wage_base and the day', async () => {
    refuse('ss.wage_base');
    const err = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey).toMatchObject({
      key: 'error.LEGAL_PARAMETER_NOT_IN_FORCE',
      params: { key: 'ss.wage_base', jurisdiction: 'US', date: '2026-07-15', gap: 'never_loaded' },
    });
  });
});

describe('FICA Medicare (employee, uncapped)', () => {
  const calc = new UsFicaMedicareCalculator();
  it('charges 1.45% on every dollar', async () => {
    const r = await calc.calculate({ ...baseInput, taxable_wages: 10000 });
    expect(r.tax_amount).toBeCloseTo(145, 2);
  });
});

describe('Additional Medicare 0.9% (employer threshold $200k)', () => {
  const calc = new UsAdditionalMedicareCalculator();

  it('returns 0 when YTD + new is under threshold', async () => {
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 100000 });
    expect(r.tax_amount).toBe(0);
  });

  it('charges 0.9% on portion over threshold (crossing)', async () => {
    // YTD 198000, new 5000 → 3000 over threshold → 0.9% × 3000 = 27
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 198000 });
    expect(r.tax_amount).toBeCloseTo(27, 2);
  });

  it('charges 0.9% on full new wages once already over threshold', async () => {
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 250000 });
    expect(r.tax_amount).toBeCloseTo(45, 2);
  });
});

describe('SS Employer mirrors employee rate', () => {
  it('matches employee SS exactly under cap', async () => {
    const ee = await new UsFicaSocialSecurityCalculator().calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 0 });
    const er = await new UsFicaSocialSecurityEmployerCalculator().calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 0 });
    expect(er.tax_amount).toBe(ee.tax_amount);
  });

  it('caps at the same wage base, read from the same row', async () => {
    const r = await new UsFicaSocialSecurityEmployerCalculator().calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 180000 });
    expect(r.tax_amount).toBe(279);
    expect(mockLaw).toHaveBeenLastCalledWith('US', 'ss.wage_base', '2026-07-15');
  });

  it('refuses by the same key when the wage base is missing', async () => {
    refuse('ss.wage_base');
    await expect(
      new UsFicaSocialSecurityEmployerCalculator().calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 0 })
    ).rejects.toMatchObject({ code: 'LEGAL_PARAMETER_NOT_IN_FORCE' });
  });
});

describe('one source for the cap (MNE-001-275)', () => {
  it('no wage base literal is left in FICA or the W-2', () => {
    for (const file of ['src/services/payroll/usa/federal/fica-calculator.ts', 'src/services/payroll/usa/forms/w2-generator.ts']) {
      const code = readFileSync(join(process.cwd(), file), 'utf8');
      expect(code, file).not.toMatch(/ssCapByYear|params\.ss_wage_base|\b1[678]\d,?\d{3}\b/);
    }
  });
});

// ============================================================
// MNE-001-514 · THE SIX RATES OF FICA COME FROM THE LAW OF THE PAY DATE (#662)
//
// Before, the five calculators read ss_rate_employee, ss_rate_employer,
// medicare_rate_employee, medicare_rate_employer, additional_medicare_rate and
// additional_medicare_threshold_single from 009's tax_parameters row and fell back
// to 0.062, 0.0145, 0.009 and 200,000 when one was missing. Now they read six keys
// of legal_parameters on the pay date and refuse by key without one.
//
// Hand figures (IRS Publication 15 (2026), section 9): on 2,000.00,
//   SS 2,000 × 6.2 % = 124.00 (each side); Medicare 2,000 × 1.45 % = 29.00 (each side);
//   Additional Medicare: YTD 199,000 + 2,000 → 1,000 over 200,000 × 0.9 % = 9.00.
// ============================================================

describe('MNE-001-514 · the FICA rates come from legal_parameters on the pay date', () => {
  const input = { ...baseInput, taxable_wages: 2000, ytd_wages: 0 };

  it('withholds 124.00, 124.00, 29.00 and 29.00 on 2,000.00, never with the rates of tax_parameters', async () => {
    expect((await new UsFicaSocialSecurityCalculator().calculate(input)).tax_amount).toBe(124);
    expect((await new UsFicaSocialSecurityEmployerCalculator().calculate(input)).tax_amount).toBe(124);
    expect((await new UsFicaMedicareCalculator().calculate(input)).tax_amount).toBe(29);
    expect((await new UsFicaMedicareEmployerCalculator().calculate(input)).tax_amount).toBe(29);
    expect(mockParams).not.toHaveBeenCalled();
  });

  it('withholds Additional Medicare on the 1,000.00 over the 200,000.00 threshold: 9.00', async () => {
    const r = await new UsAdditionalMedicareCalculator().calculate({ ...input, ytd_wages: 199000 });
    expect(r.taxable_wages_used).toBe(1000);
    expect(r.tax_amount).toBe(9);
    expect(r.rate_applied).toBe(0.009);
  });

  it('reads the six keys once, on the pay date, and on 31 December of the tax year without one', async () => {
    expect(await ficaRates('2026-07-15')).toEqual({
      ssRateEmployee: 0.062,
      ssRateEmployer: 0.062,
      medicareRateEmployee: 0.0145,
      medicareRateEmployer: 0.0145,
      additionalMedicareRate: 0.009,
      additionalMedicareThreshold: 200000,
    });
    expect(mockLaw.mock.calls).toEqual(Object.values(FICA_KEYS).map((k) => ['US', k, '2026-07-15']));
    mockLaw.mockClear();
    await new UsFicaMedicareCalculator().calculate({ pay_frequency: 'biweekly', tax_year: 2025, taxable_wages: 100 });
    expect(mockLaw).toHaveBeenLastCalledWith('US', 'medicare.additional_withholding_threshold', '2025-12-31');
  });

  it('takes the rates the run already read, without reading them again', async () => {
    const fica = await ficaRates('2026-07-15');
    mockLaw.mockClear();
    const r = await new UsFicaMedicareCalculator().calculate({ ...input, fica });
    expect(r.tax_amount).toBe(29);
    expect(mockLaw).not.toHaveBeenCalled();
  });

  it.each([
    ['ss.rate_employee', UsFicaSocialSecurityCalculator],
    ['ss.rate_employer', UsFicaSocialSecurityEmployerCalculator],
    ['medicare.rate_employee', UsFicaMedicareCalculator],
    ['medicare.rate_employer', UsFicaMedicareEmployerCalculator],
    ['medicare.additional_rate', UsAdditionalMedicareCalculator],
    ['medicare.additional_withholding_threshold', UsAdditionalMedicareCalculator],
  ] as const)('with no %s in force it refuses by key, naming it and the pay date', async (missing, Calc) => {
    refuse(missing);
    const err = await new Calc().calculate(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey).toMatchObject({
      key: 'error.LEGAL_PARAMETER_NOT_IN_FORCE',
      params: { key: missing, jurisdiction: 'US', date: '2026-07-15', gap: 'never_loaded' },
    });
  });

  it('no FICA rate literal and no tax_parameters read is left in the calculator', () => {
    const code = readFileSync(join(process.cwd(), 'src/services/payroll/usa/federal/fica-calculator.ts'), 'utf8');
    expect(code).not.toMatch(/0\.062|0\.0145|0\.009|200,?000|getTaxParameters|_rate_employee|_rate_employer|additional_medicare_/);
  });
});
