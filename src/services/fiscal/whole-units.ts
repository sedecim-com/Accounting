import Decimal from 'decimal.js';

// ============================================================
// THE ONE ROUNDING OF A RETURN'S AMOUNTS (CFF art. 20)
//
// The working papers write a line with it, and the IVA withheld to vendors is
// compared with its return by it (MNE-001-909). It is applied ONCE, to the total of a
// line, and never to the parts that make it up: 100.50 and 100.50 are 201 on
// the return, not 100 and 100.
// ============================================================

/** The ledger's four decimals to the cent, half up. */
export function toCents(amount: Decimal.Value): Decimal {
  return new Decimal(amount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * CFF art. 20: amounts are adjusted to the nearest whole unit, 1 to 50 cents down and
 * 51 to 99 up. The cent comes first, so 10.5049 is 10.50 and goes DOWN to 10.
 * A negative amount is adjusted on its magnitude.
 */
export function roundToWhole(amount: Decimal.Value): Decimal {
  const cents = toCents(amount);
  const units = cents.abs().floor();
  const whole = cents.abs().minus(units).greaterThan('0.50') ? units.plus(1) : units;
  return cents.isNegative() ? whole.negated() : whole;
}
