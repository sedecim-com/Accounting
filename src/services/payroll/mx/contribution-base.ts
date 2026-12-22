import Decimal from 'decimal.js';
import { contributionMonths, getTaxParameters, requiredParameter } from '../tax-engine/tax-tables.js';

// ============================================================
// MX · THE SBC'S UPPER LIMIT (LSS art. 28 · #1340, MNE-001-1217)
//
// LSS art. 28 (the Social Security Law, quoted in src/ai/docs/payroll.md) sets the
// SBC's upper limit at twenty-five times the general minimum wage of the
// Federal District. The engines read that limit as 25 times the daily UMA
// of each contribution day, from `tax_parameters` (migration 073).
//
// One function, so the quotas and the payroll CFDI cannot disagree: the IMSS
// engines (worker and employer), INFONAVIT's employer contribution and the
// receipt's SalarioBaseCotApor all take the lesser of the SBC and this cap.
// The law fixes it, so it is not a key of the panel.
// ============================================================

/** LSS art. 28's upper limit, in daily UMA. */
export const SBC_CEILING_UMA = 25;

/** The SBC a contribution day pays on: the recorded SBC, at most 25 times that day's UMA. */
export function cappedContributionBase(sbcDaily: Decimal.Value, umaDaily: Decimal.Value): Decimal {
  return Decimal.min(sbcDaily, new Decimal(umaDaily).times(SBC_CEILING_UMA));
}

/**
 * The capped SBC of a period's LAST contribution day, for the payroll CFDI's
 * SalarioBaseCotApor, to two decimals rounded half up.
 *
 * The quotas pay each month's days on that month's cap (`contributionMonths`,
 * #242), and the receipt has room for one figure. A period inside one month
 * has one cap. A period that crosses 1 February, when the UMA changes, has
 * two, and the receipt states the cap in force when the period it covers
 * closes: one of the two figures the quotas actually paid on, never an
 * average of them. The UMA is read through the quotas' own reader, at the
 * first day of that last stretch, as they read it.
 *
 * Capped before it is rounded, so the attribute never states a cent above
 * the cap.
 */
export async function closingContributionBase(
  sbcDaily: Decimal.Value,
  periodStart: string,
  periodEnd: string
): Promise<string> {
  const stretches = contributionMonths(
    { tax_year: Number(periodEnd.slice(0, 4)), period_start: periodStart, period_end: periodEnd },
    0
  );
  const { tax_year, date } = stretches[stretches.length - 1];
  const params = await getTaxParameters('MX', tax_year, date);
  const uma = requiredParameter(params, 'uma_daily', 'MX', tax_year);
  return cappedContributionBase(sbcDaily, uma).toFixed(2, Decimal.ROUND_HALF_UP);
}
