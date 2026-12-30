import Decimal from 'decimal.js';
import { addCalendarDays, daysBetween } from '../../../utils/calendar-date.js';
import { LEAVE_PERCEPTION_KEY } from './disability-leave.js';

// ============================================================
// MX · THE DAYS AN ORDINARY RECEIPT PAYS (#329, MNE-001-1457)
//
// NumDiasPagados was the calendar days of the pay period, whoever was paid: a
// worker hired on the 10th and paid six days of the fortnight of the 1st to the
// 15th got a receipt of 15. The SAT's filling guide (last change 16 Jan 2026,
// quoted in src/ai/docs/payroll.md) asks for the days «pagados al trabajador».
//
// Three counts of days that are not one another: the calendar days of the
// period (FechaInicialPago to FechaFinalPago), the contribution days the IMSS
// quotas are owed for, and these. An unpaid absence is not a paid day and may
// still be a contribution day, so neither count is read from the other.
//
// WHICH SOURCE WINS. The days of the employment inside the period, less those
// of the leaves the receipt discounts, are the most it can pay: a line that
// says more was typed for the whole period. Under that the line wins, because a
// person typed it and nothing else knows of an unpaid absence, nor of a
// fortnight agreed at 15 days in a period of 16.
//
// The lines say it only when ONE of them does: the wage line, or the only line
// of a receipt with no wages. Days of several concepts are never added up: a
// premium is paid over the same days as the wages, and nothing stored says
// whether two wage lines share theirs. The paid leaves (014) do add up, since
// a day is paid as wages or as a leave, never as both (LFT art. 42).
// ============================================================

/** Wages, and what a contract with no employment is paid (c_TipoPercepcion). */
const WAGE_KEYS = ['001', '046'];
const WAGE_TYPES = ['salary', 'hourly'];
const OVERTIME_TYPES = ['overtime', 'overtime_triple'];
const OVERTIME_KEY = '019';

interface LineWithDays {
  earning_type: string;
  cfdi_clave_sat: string | null;
  amount: Decimal.Value;
  days: number | null;
}

/** A leave the receipt discounts (006). A row with no first day counts whole. */
interface DiscountedLeave {
  from: string | null;
  days: number;
}

/** The days the lines say they pay, or null when they do not settle it. */
function daysOfTheLines(earnings: readonly LineWithDays[]): number | null {
  const keyOf = (e: LineWithDays): string => (e.cfdi_clave_sat ?? '').trim();
  const paid = earnings.filter((e) => !new Decimal(e.amount).toDecimalPlaces(2).isZero());
  const leaves = paid.filter((e) => keyOf(e) === LEAVE_PERCEPTION_KEY);
  // The days of an overtime line are those its hours were worked (MNE-001-931), not days it pays.
  const isOvertime = (e: LineWithDays): boolean => OVERTIME_TYPES.includes(e.earning_type) || keyOf(e) === OVERTIME_KEY;
  const others = paid.filter((e) => !leaves.includes(e) && !isOvertime(e));
  const wages = others.filter((e) => WAGE_TYPES.includes(e.earning_type) || WAGE_KEYS.includes(keyOf(e)));
  const deciding = wages.length > 0 ? wages : others;
  if (deciding.length > 1 || deciding.some((e) => (e.days ?? null) === null) || deciding.length + leaves.length === 0) return null;
  return [...deciding, ...leaves].reduce((sum, e) => sum + Number(e.days ?? 0), 0);
}

/**
 * The days an ordinary receipt pays, its discounted leaves already out, never
 * below 1: the guide's value where the days a payment covers cannot be
 * detailed. All dates are 'YYYY-MM-DD', both ends inclusive.
 */
export function ordinaryPaidDays(p: {
  periodStart: string;
  periodEnd: string;
  hired: string;
  terminated: string | null;
  earnings: readonly LineWithDays[];
  discountedLeaves: readonly DiscountedLeave[];
}): number {
  // A termination before the hire date is of an earlier employment: the receipt states the one in force.
  const left = p.terminated !== null && p.terminated >= p.hired ? p.terminated : p.periodEnd;
  const within = (from: string, to: string): number => Math.max(0, daysBetween(from, to) + 1);
  const later = (a: string, b: string): string => (a > b ? a : b);
  const earlier = (a: string, b: string): string => (a < b ? a : b);
  const first = later(p.hired, p.periodStart);
  const last = earlier(left, p.periodEnd);
  const employed = within(first, last);
  const stated = daysOfTheLines(p.earnings);
  // Paid in a period with no day of the employment: only its lines can say what it covers.
  if (employed === 0) return Math.max(1, stated ?? 1);
  // By its dates, so a day out of the employment is not taken out again as a day on leave.
  const onLeave = p.discountedLeaves.reduce(
    (sum, l) => sum + (l.from === null ? l.days : within(later(l.from, first), earlier(addCalendarDays(l.from, l.days - 1), last))),
    0
  );
  const most = employed - onLeave;
  return Math.max(1, Math.min(stated ?? most, most));
}
