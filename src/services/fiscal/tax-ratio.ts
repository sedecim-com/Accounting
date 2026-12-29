import Decimal from 'decimal.js';

/**
 * CFF art. 17-A, last paragraph: when a tax provision calls for arithmetic to determine a factor or a
 * proportion, it is calculated up to the ten-thousandth. Cut, not rounded: rule 7.1 of the RMF 2026 prints
 * 142.645 / 137.424 = 1.03799… as 1.0379.
 */
export const TAX_RATIO_DECIMALS = 4;

/** Decimal divides to 20 significant digits, rounding: 0.50009999999999999999666… would arrive as 0.5001. */
const Exact = Decimal.clone({ precision: 100 });

/**
 * The ratio is cut; the amount it multiplies is rounded as always. It takes the two amounts and
 * not their quotient, so that no digit is rounded before the cut: the whole ten-thousandths the
 * division holds.
 */
export function cutTaxRatio(numerator: Decimal.Value, denominator: Decimal.Value, decimals: number = TAX_RATIO_DECIMALS): Decimal {
  const unit = new Exact(10).pow(decimals);
  return new Decimal(new Exact(numerator).times(unit).dividedToIntegerBy(denominator).dividedBy(unit));
}
