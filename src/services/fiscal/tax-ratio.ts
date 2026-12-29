import Decimal from 'decimal.js';

/**
 * CFF art. 17-A, last paragraph: when a tax provision calls for arithmetic to determine a factor or a
 * proportion, it is calculated up to the ten-thousandth. Cut, not rounded: rule 7.1 of the RMF 2026 prints
 * 142.645 / 137.424 = 1.03799… as 1.0379. The cut never pays less tax than a rounding.
 */
export const TAX_RATIO_DECIMALS = 4;

/** The ratio is cut; the amount it multiplies is rounded as always. */
export function cutTaxRatio(quotient: Decimal, decimals: number = TAX_RATIO_DECIMALS): Decimal {
  return quotient.toDecimalPlaces(decimals, Decimal.ROUND_DOWN);
}
