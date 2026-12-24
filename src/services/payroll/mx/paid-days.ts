import Decimal from 'decimal.js';
import { ValidationError } from '../../../utils/errors.js';

// ============================================================
// MX — THE DAYS AN EXTRAORDINARY RECEIPT PAYS (#1526, MNE-001-1322)
//
// NumDiasPagados of a year-end bonus run was the calendar days of its period.
// The SAT's filling guide (last change 16 Jan 2026, quoted in
// src/ai/docs/payroll.md) asks for the days, or the fraction, the payment
// covers, with 5.5 days of year-end bonus as its example, and for 1 when they
// cannot be detailed. So an earning line may state in `days` the days it pays.
//
// `paycheck_earnings.days` is a SMALLINT, made for whole days worked: the
// calculation writes the total of the paycheck, fraction included, in its
// details, and the column only what fits in it.
// ============================================================

/** The key of `paychecks.calculation_details` with the days the earning lines of the paycheck pay. */
export const PAID_DAYS_DETAIL = 'paid_days';

/** The most the standard of the complement takes, rev. C; its least is 0.001. */
const MAX_PAID_DAYS = 36160;
const PAID_DAYS_DECIMALS = 3;
const MAX_SMALLINT = 32767;

interface LineWithDays {
  earning_type: string;
  amount: Decimal.Value;
  cfdi_clave_sat?: string | null;
  days?: number | null;
}

/** The `days` of an overtime line are the days its hours were worked (MNE-001-931), not days it pays. */
export const isOvertimeLine = (e: Pick<LineWithDays, 'earning_type' | 'cfdi_clave_sat'>): boolean =>
  e.earning_type === 'overtime' || e.earning_type === 'overtime_triple' || (e.cfdi_clave_sat ?? '').trim() === '019';

/** The days the lines say they pay, added up, or null when none says. A line of 0.00 pays nothing. */
export function statedPaidDays(earnings: readonly LineWithDays[]): Decimal | null {
  const stated = earnings.filter(
    (e) => e.days !== undefined && e.days !== null && !isOvertimeLine(e) && !new Decimal(e.amount).toDecimalPlaces(2).isZero()
  );
  return stated.length === 0 ? null : Decimal.sum(...stated.map((e) => Number(e.days)));
}

/** Refuses the days of a line that the receipt could not state. */
export function checkPaidDays(earningType: string, days: unknown): void {
  const valid = typeof days === 'number' && Number.isFinite(days) && days > 0 && days <= MAX_PAID_DAYS
    && new Decimal(days).decimalPlaces() <= PAID_DAYS_DECIMALS;
  if (valid) return;
  throw new ValidationError(
    { key: 'error.VALIDATION_ERROR.payroll.paid_days_invalid', params: { type: earningType, value: String(days), max: MAX_PAID_DAYS } },
    'days'
  );
}

/** What the column of the line keeps: whole days. A fraction lives in the total of the paycheck alone. */
export const daysForColumn = (days: number | null | undefined): number | null =>
  days !== null && days !== undefined && Number.isInteger(days) && days <= MAX_SMALLINT ? days : null;

/** CONTRACT: NumDiasPagados as the schema of the complement takes it: a whole number, or three decimals. */
export function formatPaidDays(days: Decimal.Value): string {
  const d = new Decimal(days);
  return d.isInteger() ? d.toFixed(0) : d.toFixed(PAID_DAYS_DECIMALS);
}
