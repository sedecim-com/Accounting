import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-327 · FUTA, FIT and FICA read the law of the PAY DATE (#123)
//
// FUTA reads futa.wage_base, futa.rate and futa.max_credit_rate from
// legal_parameters on the pay date and refuses by key without a row in force;
// the 7,000 and 0.6 % fallbacks of tax_parameters are gone. FIT takes the
// brackets of the payment year; FICA reads its six rates from legal_parameters on
// the pay date (MNE-001-514).
//
// Hand figures (Pub 15, section 14: 6.0 % on the first 7,000, credit up to 5.4 %):
//   net rate 0.060 − 0.054 = 0.006
//   5,000 with no YTD            → 5,000 × 0.006 = 30.00
//   5,000 over 4,000 YTD         → 3,000 × 0.006 = 18.00
//   26 paychecks of 2,000        → 12.00 × 3 + 1,000 × 0.006 = 42.00 on 7,000
// ============================================================

vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>(
    '../../../src/services/payroll/tax-engine/tax-tables.js'
  );
  return {
    ...actual,
    // A trap: if FUTA still read tax_parameters it would cap at 9,000 and charge 0.8 %.
    getTaxParameters: vi.fn(async () => ({
      futa_wage_base: 9000,
      futa_rate_net: 0.008,
      ss_rate_employee: 0.062,
      ss_rate_employer: 0.062,
      medicare_rate_employee: 0.0145,
      medicare_rate_employer: 0.0145,
      additional_medicare_rate: 0.009,
      additional_medicare_threshold_single: 200000,
    })),
    getBrackets: vi.fn(async () => [
      { bracket_order: 1, bracket_low: 0, bracket_high: null, rate: 0.1, base_tax: 0, data: {} },
    ]),
  };
});

vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, legalParameterAt: vi.fn() };
});

import { UsFutaCalculator, futaFigures } from '../../../src/services/payroll/usa/federal/futa-calculator.js';
import { UsFederalFitCalculator } from '../../../src/services/payroll/usa/federal/fit-calculator.js';
import {
  UsFicaMedicareCalculator,
  UsFicaSocialSecurityCalculator,
} from '../../../src/services/payroll/usa/federal/fica-calculator.js';
import { getBrackets, getTaxParameters } from '../../../src/services/payroll/tax-engine/tax-tables.js';
import {
  legalParameterAt,
  LegalParameterUnavailableError,
} from '../../../src/services/jurisdiction/legal-parameters.js';
import { AppError } from '../../../src/utils/errors.js';

const mockLaw = legalParameterAt as unknown as Mock;
const mockBrackets = getBrackets as unknown as Mock;
const mockParams = getTaxParameters as unknown as Mock;

/** Synthetic rows: the figures of Pub 15, section 14, not loaded law. */
const LAW: Record<string, string> = {
  'futa.wage_base': '7000.0000',
  'futa.rate': '0.0600',
  'futa.max_credit_rate': '0.0540',
};
/** The six FICA figures of Pub 15 (2026), section 9 (MNE-001-514). */
const FICA: Record<string, string> = {
  'ss.rate_employee': '0.0620',
  'ss.rate_employer': '0.0620',
  'medicare.rate_employee': '0.0145',
  'medicare.rate_employer': '0.0145',
  'medicare.additional_rate': '0.0090',
  'medicare.additional_withholding_threshold': '200000.0000',
};
/** The Worksheet 1A amounts of Pub 15-T (2026), lines 1g and 1k (MNE-001-976). */
const FIT_W4: Record<string, string> = {
  'fit.w4_line_1g.married_jointly': '12900.0000',
  'fit.w4_line_1g.other': '8600.0000',
  'fit.w4_line_1k.allowance': '4300.0000',
};
const row = (key: string, value: string) => ({
  jurisdiction: 'US', key, value, unit: key === 'futa.wage_base' ? 'USD' : 'rate', effectiveFrom: '2026-01-01',
  sourceUrl: 'test://mne-001-327', sourceNote: null,
});

const baseInput = { pay_frequency: 'biweekly' as const, tax_year: 2026, pay_date: '2026-07-15' };

beforeEach(() => {
  mockLaw.mockReset();
  mockLaw.mockImplementation(async (_j: string, key: string) => {
    if (key === 'ss.wage_base') return row(key, '184500.0000');
    return row(key, LAW[key] ?? FICA[key] ?? FIT_W4[key]);
  });
  mockBrackets.mockClear();
  mockParams.mockClear();
});

describe('FUTA reads its figures from legal_parameters on the pay date', () => {
  const calc = new UsFutaCalculator();

  it('charges 6.0 % less the 5.4 % credit, 0.6 %, on wages under 7,000: 30.00 on 5,000', async () => {
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 0 });
    expect(r.tax_amount).toBe(30);
    expect(r.rate_applied).toBe(0.006);
    expect(mockParams).not.toHaveBeenCalled();
  });

  it('caps at the 7,000 of legal_parameters, not at the 9,000 of tax_parameters: 18.00 on 3,000', async () => {
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 4000 });
    expect(r.taxable_wages_used).toBe(3000);
    expect(r.tax_amount).toBe(18);
  });

  it('a year of 26 paychecks of 2,000 pays 42.00 on 7,000', async () => {
    let ytd = 0;
    let taxable = 0;
    let paid = 0;
    for (let i = 0; i < 26; i++) {
      const r = await calc.calculate({ ...baseInput, taxable_wages: 2000, ytd_wages: ytd });
      ytd += 2000;
      taxable += r.taxable_wages_used;
      paid = Math.round((paid + r.tax_amount) * 100) / 100;
    }
    expect(taxable).toBe(7000);
    expect(paid).toBe(42);
  });

  it('reads the three keys on the pay date, and on 31 December of the tax year without one', async () => {
    await calc.calculate({ ...baseInput, taxable_wages: 100, ytd_wages: 0 });
    expect(mockLaw.mock.calls).toEqual([
      ['US', 'futa.wage_base', '2026-07-15'],
      ['US', 'futa.rate', '2026-07-15'],
      ['US', 'futa.max_credit_rate', '2026-07-15'],
    ]);
    mockLaw.mockClear();
    await calc.calculate({ pay_frequency: 'biweekly', tax_year: 2025, taxable_wages: 100, ytd_wages: 0 });
    expect(mockLaw).toHaveBeenLastCalledWith('US', 'futa.max_credit_rate', '2025-12-31');
  });

  it('takes the figures the run already read, without reading them again', async () => {
    const futa = await futaFigures('2026-07-15');
    expect(futa).toEqual({ wageBase: 7000, netRate: 0.006 });
    mockLaw.mockClear();
    const r = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 0, futa });
    expect(r.tax_amount).toBe(30);
    expect(mockLaw).not.toHaveBeenCalled();
  });

  it.each(['futa.wage_base', 'futa.rate', 'futa.max_credit_rate'])(
    'with no %s in force it refuses by key, naming it and the pay date',
    async (missing) => {
      mockLaw.mockImplementation(async (_j: string, key: string) => {
        if (key === missing) throw new LegalParameterUnavailableError('US', key, '2026-07-15', 'never_loaded', 'none');
        return row(key, LAW[key]);
      });
      const err = await calc.calculate({ ...baseInput, taxable_wages: 5000, ytd_wages: 0 }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
      expect((err as AppError).messageKey).toMatchObject({
        key: 'error.LEGAL_PARAMETER_NOT_IN_FORCE',
        params: { key: missing, jurisdiction: 'US', date: '2026-07-15', gap: 'never_loaded' },
      });
    }
  );

  it('no FUTA literal is left in the calculator', () => {
    const code = readFileSync(join(process.cwd(), 'src/services/payroll/usa/federal/futa-calculator.ts'), 'utf8');
    expect(code).not.toMatch(/\b7,?000\b|0\.006|futa_wage_base|futa_rate_net|getTaxParameters/);
  });
});

describe('FIT and FICA read the law of the pay date', () => {
  it('FIT takes the brackets of the payment date: paid 2026-01-05 for a 2025 period, the 2026 table', async () => {
    await new UsFederalFitCalculator().calculate({
      taxable_wages: 2000, pay_frequency: 'biweekly', tax_year: 2025, pay_date: '2026-01-05', filing_status: 'single',
    });
    expect(mockBrackets).toHaveBeenCalledWith('US-FEDERAL', 'fit', '2026-01-05', 'single', 'annual');
  });

  it('FICA reads its rates from legal_parameters on the pay date, not from tax_parameters (MNE-001-514)', async () => {
    await new UsFicaMedicareCalculator().calculate({ ...baseInput, taxable_wages: 1000 });
    expect(mockLaw).toHaveBeenCalledWith('US', 'medicare.rate_employee', '2026-07-15');
    await new UsFicaSocialSecurityCalculator().calculate({
      taxable_wages: 1000, pay_frequency: 'biweekly', tax_year: 2025, pay_date: '2026-01-05', ss_wage_base: 184500,
    });
    expect(mockLaw).toHaveBeenCalledWith('US', 'ss.rate_employee', '2026-01-05');
    expect(mockParams).not.toHaveBeenCalled();
  });
});
