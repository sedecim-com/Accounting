import Decimal from 'decimal.js';
import type { ITaxCalculator, TaxInput, TaxOutput } from '../../tax-engine/tax-engine.interface.js';
import { payDateOrYearEnd } from '../../tax-engine/tax-tables.js';
import { cappedTaxableWages } from '../../tax-engine/ytd-service.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../../../jurisdiction/legal-parameters.js';

// ============================================================
// FUTA (Federal Unemployment Tax Act), employer only.
// The rate on the federal wage base, less the credit for state unemployment
// taxes paid in full and on time (IRS Publication 15, section 14). Every figure
// comes from legal_parameters on the pay date (MNE-001-327, #123); the credit
// reduction of the worker's state is added when the run accrues it
// (futa-credit-reduction.ts, MNE-001-981).
// ============================================================

/** The legal_parameters keys of FUTA (docs/jurisdicciones.md §3.4), read in this order. */
export const FUTA_KEYS = {
  wageBase: 'futa.wage_base',
  rate: 'futa.rate',
  maxCreditRate: 'futa.max_credit_rate',
} as const;

/** What a paycheck needs of FUTA: the wage base and the rate after the maximum credit. */
export interface UsFutaFigures {
  wageBase: number;
  netRate: number;
  /** The credit reduction of the worker's state the run accrues on top (futa-credit-reduction.ts); none when absent. */
  creditReductionRate?: number;
}

/**
 * The FUTA figures in force on `onDate`: three indexed reads, once per run.
 * Without a row in force for any of them it refuses by key
 * (`LEGAL_PARAMETER_NOT_IN_FORCE`, naming the key and the day), in the order of
 * FUTA_KEYS: a rate from another year charges a wrong figure that still balances.
 */
export async function futaFigures(onDate: string): Promise<UsFutaFigures> {
  try {
    const wageBase = await legalParameterAt('US', FUTA_KEYS.wageBase, onDate);
    const rate = await legalParameterAt('US', FUTA_KEYS.rate, onDate);
    const maxCredit = await legalParameterAt('US', FUTA_KEYS.maxCreditRate, onDate);
    return {
      wageBase: Number(wageBase.value),
      netRate: new Decimal(rate.value).minus(maxCredit.value).toNumber(),
    };
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
}

export class UsFutaCalculator implements ITaxCalculator {
  jurisdiction = 'US-FEDERAL';
  taxType = 'futa';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages, ytd_wages = 0 } = input;
    const { wageBase, netRate, creditReductionRate = 0 } = input.futa ?? (await futaFigures(payDateOrYearEnd(input)));

    const taxablePortion = cappedTaxableWages(ytd_wages, taxable_wages, wageBase);
    const rate = new Decimal(netRate).plus(creditReductionRate);
    const tax = rate.times(taxablePortion).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const reduction = creditReductionRate
      ? ` plus the state's credit reduction ${new Decimal(creditReductionRate).times(100).toString()}%`
      : '';

    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: tax.toNumber(),
      taxable_wages_used: taxablePortion,
      rate_applied: rate.toNumber(),
      notes: `FUTA ${new Decimal(netRate).times(100).toString()}% after the maximum credit${reduction}, on the first $${wageBase} YTD`,
    };
  }
}
