import type { ITaxCalculator, TaxInput, TaxOutput } from '../../tax-engine/tax-engine.interface.js';
import { payDateOrYearEnd } from '../../tax-engine/tax-tables.js';
import { cappedTaxableWages } from '../../tax-engine/ytd-service.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../../../jurisdiction/legal-parameters.js';

// ============================================================
// FICA: Social Security and Medicare (IRS Publication 15, section 9).
// Social Security on the wages up to its wage base, each side; Medicare on every
// dollar, each side; Additional Medicare, employee only, on the wages paid over a
// withholding threshold in the calendar year. Every figure comes from
// legal_parameters on the pay date: the wage base (MNE-001-275) and the six rates
// (MNE-001-514, #662).
// ============================================================

/** The legal_parameters key of the Social Security wage base (docs/jurisdicciones.md §3.4). */
export const SS_WAGE_BASE_KEY = 'ss.wage_base';

/**
 * The Social Security wage base in force on `onDate` (MNE-001-275, #91): the
 * one source of FICA and of box 3 of the W-2. Without a row in force it refuses
 * by key (`LEGAL_PARAMETER_NOT_IN_FORCE`, naming the key and the day): a cap
 * from another year withholds a wrong figure that still balances.
 */
export async function socialSecurityWageBase(onDate: string): Promise<number> {
  try {
    return Number((await legalParameterAt('US', SS_WAGE_BASE_KEY, onDate)).value);
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
}

/** The cap applies to the wages PAID in a calendar year: the pay date, else the tax year's last day. */
async function wageBaseOf(input: TaxInput): Promise<number> {
  if (input.ss_wage_base !== undefined) return input.ss_wage_base;
  return socialSecurityWageBase(payDateOrYearEnd(input));
}

/** The legal_parameters keys of the six FICA rates (docs/jurisdicciones.md §3.4), read in this order. */
export const FICA_KEYS = {
  ssRateEmployee: 'ss.rate_employee',
  ssRateEmployer: 'ss.rate_employer',
  medicareRateEmployee: 'medicare.rate_employee',
  medicareRateEmployer: 'medicare.rate_employer',
  additionalMedicareRate: 'medicare.additional_rate',
  additionalMedicareThreshold: 'medicare.additional_withholding_threshold',
} as const;

/** The six FICA figures in force on a pay date. */
export type UsFicaRates = { -readonly [K in keyof typeof FICA_KEYS]: number };

/**
 * The FICA rates in force on `onDate` (MNE-001-514): six indexed reads, once per
 * run. Without a row in force for any of them it refuses by key
 * (`LEGAL_PARAMETER_NOT_IN_FORCE`, naming the key and the day), in the order of
 * FICA_KEYS: a rate from another year withholds a wrong figure that still balances.
 */
export async function ficaRates(onDate: string): Promise<UsFicaRates> {
  const rates = {} as UsFicaRates;
  try {
    for (const [name, key] of Object.entries(FICA_KEYS) as Array<[keyof UsFicaRates, string]>) {
      rates[name] = Number((await legalParameterAt('US', key, onDate)).value);
    }
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
  return rates;
}

/** The rates the run already read, else those of the pay date (the tax year's last day without one). */
function ratesOf(input: TaxInput): Promise<UsFicaRates> {
  return input.fica ? Promise.resolve(input.fica) : ficaRates(payDateOrYearEnd(input));
}

export class UsFicaSocialSecurityCalculator implements ITaxCalculator {
  jurisdiction = 'US-FEDERAL';
  taxType = 'fica_ss';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages, ytd_wages = 0 } = input;
    const rate = (await ratesOf(input)).ssRateEmployee;
    const wageBase = await wageBaseOf(input);

    const taxablePortion = cappedTaxableWages(ytd_wages, taxable_wages, wageBase);
    const tax = taxablePortion * rate;

    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: Math.round(tax * 100) / 100,
      taxable_wages_used: taxablePortion,
      rate_applied: rate,
      notes: `SS wage base ${wageBase}, YTD ${ytd_wages.toFixed(2)}`,
    };
  }
}

export class UsFicaMedicareCalculator implements ITaxCalculator {
  jurisdiction = 'US-FEDERAL';
  taxType = 'fica_medicare';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages } = input;
    const rate = (await ratesOf(input)).medicareRateEmployee;
    const tax = taxable_wages * rate;

    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: Math.round(tax * 100) / 100,
      taxable_wages_used: taxable_wages,
      rate_applied: rate,
    };
  }
}

// Employee only: Additional Medicare over the withholding threshold.
export class UsAdditionalMedicareCalculator implements ITaxCalculator {
  jurisdiction = 'US-FEDERAL';
  taxType = 'additional_medicare';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages, ytd_wages = 0 } = input;
    const rates = await ratesOf(input);
    const rate = rates.additionalMedicareRate;
    // The employer withholds over one threshold whatever the filing status (Pub 15, section 9):
    // the filing status settles the tax on the employee's return, not the withholding.
    const threshold = rates.additionalMedicareThreshold;

    const ytdPlus = ytd_wages + taxable_wages;
    if (ytdPlus <= threshold) {
      return { jurisdiction: this.jurisdiction, tax_type: this.taxType, tax_amount: 0, taxable_wages_used: 0, rate_applied: rate };
    }

    const overBefore = Math.max(0, ytd_wages - threshold);
    const overAfter = Math.max(0, ytdPlus - threshold);
    const taxablePortion = overAfter - overBefore;
    const tax = taxablePortion * rate;

    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: Math.round(tax * 100) / 100,
      taxable_wages_used: taxablePortion,
      rate_applied: rate,
      notes: `Additional Medicare over ${threshold} paid in the year (employer withholds)`,
    };
  }
}

// Employer side: Social Security and Medicare (no employer share of Additional Medicare).
export class UsFicaSocialSecurityEmployerCalculator implements ITaxCalculator {
  jurisdiction = 'US-FEDERAL';
  taxType = 'fica_ss_employer';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages, ytd_wages = 0 } = input;
    const rate = (await ratesOf(input)).ssRateEmployer;
    const wageBase = await wageBaseOf(input);
    const taxablePortion = cappedTaxableWages(ytd_wages, taxable_wages, wageBase);
    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: Math.round(taxablePortion * rate * 100) / 100,
      taxable_wages_used: taxablePortion,
      rate_applied: rate,
    };
  }
}

export class UsFicaMedicareEmployerCalculator implements ITaxCalculator {
  jurisdiction = 'US-FEDERAL';
  taxType = 'fica_medicare_employer';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages } = input;
    const rate = (await ratesOf(input)).medicareRateEmployer;
    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: Math.round(taxable_wages * rate * 100) / 100,
      taxable_wages_used: taxable_wages,
      rate_applied: rate,
    };
  }
}
