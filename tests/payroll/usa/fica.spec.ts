import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>(
    '../../../src/services/payroll/tax-engine/tax-tables.js'
  );
  return {
    ...actual,
    // The stale 2026 row of migration 009 still holds 168,600: a trap. The cap
    // must come from legal_parameters, never from here (MNE-001-275).
    getTaxParameters: vi.fn(async () => ({
      ss_wage_base: 168600,
      ss_rate_employee: 0.062,
      ss_rate_employer: 0.062,
      medicare_rate_employee: 0.0145,
      medicare_rate_employer: 0.0145,
      additional_medicare_rate: 0.009,
      additional_medicare_threshold_single: 200000,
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
} from '../../../src/services/payroll/usa/federal/fica-calculator.js';
import {
  legalParameterAt,
  LegalParameterUnavailableError,
} from '../../../src/services/jurisdiction/legal-parameters.js';
import { AppError } from '../../../src/utils/errors.js';

const mockLaw = legalParameterAt as unknown as Mock;

/** A synthetic row of legal_parameters for the test: the figure of the acceptance, not loaded law. */
const wageBaseRow = (value: string) => ({
  jurisdiction: 'US', key: 'ss.wage_base', value, unit: 'USD', effectiveFrom: '2026-01-01',
  sourceUrl: 'test://mne-001-275', sourceNote: null,
});

const baseInput = {
  pay_frequency: 'biweekly' as const,
  tax_year: 2026,
  pay_date: '2026-07-15',
};

beforeEach(() => {
  mockLaw.mockReset();
  mockLaw.mockResolvedValue(wageBaseRow('184500.0000'));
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
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 180000, ss_wage_base: 184500 });
    expect(r.tax_amount).toBe(279);
    expect(mockLaw).not.toHaveBeenCalled();
  });

  it('with no wage base in force it refuses by key, naming ss.wage_base and the day', async () => {
    mockLaw.mockRejectedValue(new LegalParameterUnavailableError('US', 'ss.wage_base', '2026-07-15', 'never_loaded', 'none'));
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
    mockLaw.mockRejectedValue(new LegalParameterUnavailableError('US', 'ss.wage_base', '2026-07-15', 'never_loaded', 'none'));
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
