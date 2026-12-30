import Decimal from 'decimal.js';
import { addCalendarDays, daysBetween } from '../../../utils/calendar-date.js';
import { LEAVE_PERCEPTION_KEY } from './disability-leave.js';
import { REST_DAY_WORKED_EARNING } from './isr-exemption.js';

// ============================================================
// MX · THE DAYS AN ORDINARY RECEIPT PAYS (#329, MNE-001-1457)
//
// NumDiasPagados was the calendar days of the pay period, whoever was paid: a
// worker hired on the 10th and paid six days of the fortnight of the 1st to the
// 15th got a receipt of 15. The SAT's filling guide (last change 16 Jan 2026,
// quoted in src/ai/docs/payroll.md) asks for the days paid to the worker.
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
// The lines say it only when ONE of them does: the one wage line, or the only
// perception of a receipt with no wages. ONLY is counted over everything the
// receipt pays, overtime and leaves too: a Sunday premium of one day beside
// overtime worked on three does not say that the fortnight was one day. Days
// of several concepts are never added up: a premium is paid over the same days
// as the wages, and nothing stored says whether two wage lines share theirs.
// The paid leaves (014) do add up, since a day is paid as wages or as a leave,
// never as both (LFT art. 42).
//
// A paid leave may have days out of the employment recorded, those after the
// person left. The receipt pays them besides the days worked, so they are added
// to the most it can pay: wages of the 1st to the 10th and a leave of the 11th to
// the 15th are 15 days, though the employment ended on the 10th.
//
// What two wage lines state still bounds the answer: together they cannot cover
// more days than their sum. When that is less than the employment's, the
// employment's is impossible and the real figure is not known, so the receipt
// says 1, as the guide asks when the days a payment covers cannot be detailed.
//
// The employment is the one the paycheck was calculated with, too: who leaves
// after the run is approved was paid the days it approved (EMPLOYMENT_DATES_DETAIL).
// A paycheck of an earlier version did not record it: see where the stamp reads it.
//
// The days of the paid leaves are the exception to every limit but the period:
// the receipt states each of them in DiasIncapacidad, so it never pays fewer.
//
// THE DECISION, for the days of the period P, those of the employment in it E,
// with the discounted leaves out and the paid ones after or before it in, and
// those of the paid leaves L:
//
//   the receipt pays                     employment in P      none in P
//   one wage line of n days              min(n + L, E)        min(n + L, P)
//   one wage line with no days           E                    1, or L
//   two wage lines or more of S days     E, or 1 if S + L < E 1, or L
//   the same, one with no days           E                    1, or L
//   no wages, only leaves                min(L, E)            L
//   no wages, one line of n days alone   min(n, E)            min(n, P)
//   overtime alone, or any other mix     E                    1, or L
//
// Never below 1 nor below L, and in no case above the days of the period.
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
  /** The first day of a paid leave (014), 'YYYY-MM-DD'. */
  leave_from?: string | null;
}

/** A leave the receipt pays (014) or discounts (006). A row with no first day counts whole. */
interface LeaveDays {
  from: string | null;
  days: number;
}

/**
 * What the lines say: `stated`, the days they pay, or null when they do not
 * settle it; `atMost`, the days they can cover together, or null when nothing
 * bounds them; and `onLeave`, those of the paid leaves (`leaves`), which are known anyway.
 */
function daysOfTheLines(
  earnings: readonly LineWithDays[]
): { stated: number | null; atMost: number | null; onLeave: number; leaves: LeaveDays[] } {
  const keyOf = (e: LineWithDays): string => (e.cfdi_clave_sat ?? '').trim();
  const paid = earnings.filter((e) => !new Decimal(e.amount).toDecimalPlaces(2).isZero());
  const isLeave = (e: LineWithDays): boolean => keyOf(e) === LEAVE_PERCEPTION_KEY;
  const leaves = paid.filter(isLeave).map((e) => ({ from: e.leave_from ?? null, days: Number(e.days ?? 0) }));
  const others = paid.filter((e) => !isLeave(e));
  // The days of an overtime line are those its hours were worked (MNE-001-931), not days it pays.
  const isOvertime = (e: LineWithDays): boolean => OVERTIME_TYPES.includes(e.earning_type) || keyOf(e) === OVERTIME_KEY;
  // A rest day worked is paid on top of the wage of that day (LFT art. 73), whichever key the employer chose for it.
  const isWage = (e: LineWithDays): boolean =>
    !isOvertime(e) && e.earning_type !== REST_DAY_WORKED_EARNING && (WAGE_TYPES.includes(e.earning_type) || WAGE_KEYS.includes(keyOf(e)));
  const wages = others.filter(isWage);
  const onLeave = leaves.reduce((sum, l) => sum + l.days, 0);
  if (others.length === 0) return { stated: leaves.length > 0 ? onLeave : null, atMost: null, onLeave, leaves };
  // With no wages, only a line that is alone on the receipt: beside any other it says only its own days.
  const deciding = wages.length > 0 ? wages : paid;
  const days = deciding.length === 1 && !isOvertime(deciding[0]) ? deciding[0].days ?? null : null;
  // Two wage lines may share days or not, but never cover more than both state.
  const bounded = wages.length > 1 && wages.every((e) => e.days !== null);
  return {
    stated: days === null ? null : Number(days) + onLeave,
    atMost: bounded ? wages.reduce((sum, e) => sum + Number(e.days), onLeave) : null,
    onLeave,
    leaves,
  };
}

/** The dates of the employment, 'YYYY-MM-DD'. */
export interface EmploymentDates {
  hired: string;
  terminated: string | null;
}

/**
 * The key of `paychecks.calculation_details` with the EmploymentDates the
 * paycheck was calculated with, in an ordinary receipt only. Persisted: never
 * rename it. Internal: no answer of the API carries it (`paycheckForAnswer`).
 *
 * The stamp reads these and not the employee's of that day: a date recorded
 * after the run is approved, of a person who leaves the next week for example,
 * changes nothing of what the receipt already pays.
 */
export const EMPLOYMENT_DATES_DETAIL = 'employment_dates';

/**
 * The days an ordinary receipt pays, its discounted leaves already out, never
 * below 1: the guide's value where the days a payment covers cannot be
 * detailed. All dates are 'YYYY-MM-DD', both ends inclusive.
 */
export function ordinaryPaidDays(p: {
  periodStart: string;
  periodEnd: string;
  earnings: readonly LineWithDays[];
  discountedLeaves: readonly LeaveDays[];
} & EmploymentDates): number {
  // A termination before the hire date is of an earlier employment: the receipt states the one in force.
  const left = p.terminated !== null && p.terminated >= p.hired ? p.terminated : p.periodEnd;
  const within = (from: string, to: string): number => Math.max(0, daysBetween(from, to) + 1);
  const later = (a: string, b: string): string => (a > b ? a : b);
  const earlier = (a: string, b: string): string => (a < b ? a : b);
  const { stated, atMost, onLeave: paidLeave, leaves } = daysOfTheLines(p.earnings);
  const employment = [later(p.hired, p.periodStart), earlier(left, p.periodEnd)] as const;
  const inside = within(...employment) > 0;
  // Paid in a period with no day of the employment: only its lines can say what it covers, up to the period's days.
  const [first, last] = inside ? employment : [p.periodStart, p.periodEnd];
  // By its dates, so a day out of the employment is not taken out again as a day on leave.
  const daysOf = (those: readonly LeaveDays[], from: string, to: string): number => those.reduce(
    (sum, l) => sum + (l.from === null ? l.days : within(later(l.from, from), earlier(addCalendarDays(l.from, l.days - 1), to))),
    0
  );
  const lessLeave = (from: string, to: string): number => within(from, to) - daysOf(p.discountedLeaves, from, to);
  const paidOutside = daysOf(leaves, p.periodStart, p.periodEnd) - daysOf(leaves, first, last);
  const most = lessLeave(first, last) + paidOutside;
  const unsettled = inside && (atMost === null || atMost >= most) ? most : 1;
  // Each day of a paid leave is on the receipt by itself: no date of the employment takes it out.
  return Math.max(1, Math.min(stated ?? unsettled, most), Math.min(paidLeave, lessLeave(p.periodStart, p.periodEnd)));
}
