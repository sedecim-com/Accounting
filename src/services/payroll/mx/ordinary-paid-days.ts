import Decimal from 'decimal.js';
import { addCalendarDays, daysBetween } from '../../../utils/calendar-date.js';
import { LEAVE_PERCEPTION_KEY } from './disability-leave.js';
import { REST_DAY_WORKED_EARNING, SUNDAY_PREMIUM_EARNING } from './isr-exemption.js';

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
//   two wage lines or more of S days     E, or 1 if S + L < E 1; refused with L
//   the same, one with no days           E                    1, or L
//   no wages, only leaves                min(L, E)            L
//   no wages, one line of n days alone   min(n, E)            min(n, P)
//   overtime alone, or any other mix     E                    1, or L
//
// Never below 1 nor below L, and in no case above the days of the period.
//
// THE FIGURE IS HELD AGAINST THE REST OF THE RECEIPT. Every line is a claim
// over days of the calendar, and the figure is false when it is less than the
// fewest different days on which all of them can be true at once. That number
// is worked out, not estimated (`fewestDaysWorked`), and held against the days
// the receipt is going to STATE, never against a limit of them. The claims:
//
//   a paid leave (014)      its own dates; nobody worked on them, nor on those
//                           of a discounted one (006)
//   wages of n days         n days of the employment, none of them on leave;
//                           two lines may be of the same days
//   overtime of n days      n days of its week (MNE-001-1318). Those of the week
//                           that are out of the period count for nothing, so a
//                           week paid late proves none. Two lines of one week
//                           may be of the same days. With no week, any n days
//                           of the period
//   a Sunday premium        one Sunday for each line, or as many as its `days`:
//                           no two lines share one. Those the period has no
//                           Sunday for are still a day each
//   a rest day worked       one day for each line, or its `days`, any of them
//
// Whatever is not on leave may be the same day as the wages, the overtime or a
// premium: no sum is made up. Work that finds no day of the employment free of
// leaves contradicts the receipt too, whatever the figure. When the period has
// no day of the employment, any day of it that is not on leave will do.
//
// A premium and a rest day have no date and may be paid late, so they are held
// only beside wages that state their days; one of an earlier period goes in a
// run of its own.
//
// THE 1 OF THE GUIDE is not a count: it says that the days cannot be detailed.
// It stands when two wage lines may share days or not, or when no line states
// any. It does not where the receipt itself details more than that: beside a
// paid leave, or beside days worked that are more than one, it is held as any
// other figure. The days of the leaves alone do not stand for the ones the
// wages add to them, and the way out is one wage line with its `days`.
//
// The calculation refuses the lines, and the stamp a paycheck calculated
// before (`shortOfTheDaysWorked`).
// ============================================================

/** Wages, and what a contract with no employment is paid (c_TipoPercepcion). */
const WAGE_KEYS = ['001', '046'];
const WAGE_TYPES = ['salary', 'hourly'];
const OVERTIME_TYPES = ['overtime', 'overtime_triple'];
const OVERTIME_KEY = '019';
const SUNDAY_PREMIUM_KEY = '020';

interface LineWithDays {
  earning_type: string;
  cfdi_clave_sat: string | null;
  amount: Decimal.Value;
  days: number | null;
  /** The first day of a paid leave (014), 'YYYY-MM-DD'. */
  leave_from?: string | null;
  /** The first day of the week an overtime line was worked in, 'YYYY-MM-DD'; none stated is null. */
  overtime_week?: string | null;
}

/** A leave the receipt pays (014) or discounts (006). A row with no first day counts whole. */
interface LeaveDays {
  from: string | null;
  days: number;
}

const keyOf = (e: LineWithDays): string => (e.cfdi_clave_sat ?? '').trim();
/** The days of an overtime line are those its hours were worked (MNE-001-931), not days it pays. */
const isOvertime = (e: LineWithDays): boolean => OVERTIME_TYPES.includes(e.earning_type) || keyOf(e) === OVERTIME_KEY;
const isLeave = (e: LineWithDays): boolean => keyOf(e) === LEAVE_PERCEPTION_KEY;
const isRestDay = (e: LineWithDays): boolean => e.earning_type === REST_DAY_WORKED_EARNING;
const isSundayPremium = (e: LineWithDays): boolean =>
  !isRestDay(e) && (e.earning_type === SUNDAY_PREMIUM_EARNING || keyOf(e) === SUNDAY_PREMIUM_KEY);
// A rest day worked is paid on top of the wage of that day (LFT art. 73), whichever key the employer chose for it.
const isWage = (e: LineWithDays): boolean =>
  !isLeave(e) && !isOvertime(e) && !isRestDay(e) && (WAGE_TYPES.includes(e.earning_type) || WAGE_KEYS.includes(keyOf(e)));
const linesPaid = (earnings: readonly LineWithDays[]): LineWithDays[] =>
  earnings.filter((e) => !new Decimal(e.amount).toDecimalPlaces(2).isZero());
const paidLeavesOf = (earnings: readonly LineWithDays[]): LeaveDays[] =>
  linesPaid(earnings).filter(isLeave).map((e) => ({ from: e.leave_from ?? null, days: Number(e.days ?? 0) }));

/**
 * What the lines say: `stated`, the days they pay, or null when they do not
 * settle it; `atMost`, the days they can cover together, or null when nothing
 * bounds them; and `onLeave`, those of the paid leaves (`leaves`), which are known anyway.
 */
function daysOfTheLines(
  earnings: readonly LineWithDays[]
): { stated: number | null; atMost: number | null; onLeave: number; leaves: LeaveDays[] } {
  const paid = linesPaid(earnings);
  const leaves = paidLeavesOf(earnings);
  const wages = paid.filter(isWage);
  const onLeave = leaves.reduce((sum, l) => sum + l.days, 0);
  if (paid.every(isLeave)) return { stated: leaves.length > 0 ? onLeave : null, atMost: null, onLeave, leaves };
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

/** What an ordinary receipt pays, in which period and to whom. All dates are 'YYYY-MM-DD', both ends inclusive. */
export interface OrdinaryReceipt extends EmploymentDates {
  periodStart: string;
  periodEnd: string;
  earnings: readonly LineWithDays[];
  discountedLeaves: readonly LeaveDays[];
}

const within = (from: string, to: string): number => Math.max(0, daysBetween(from, to) + 1);
const later = (a: string, b: string): string => (a > b ? a : b);
const earlier = (a: string, b: string): string => (a < b ? a : b);

/**
 * The days an ordinary receipt pays, its discounted leaves already out, never
 * below 1: the guide's value where the days a payment covers cannot be
 * detailed.
 */
export function ordinaryPaidDays(p: OrdinaryReceipt): number {
  return readDays(p).days;
}

/**
 * `days`, the figure; `settled`, whether it is a count and not the guide's 1;
 * `free`, the days that may have been worked, by their dates, of which a leave
 * with no first day takes `undated`; and `onLeave`, those of the paid leaves.
 */
function readDays(p: OrdinaryReceipt): { days: number; settled: boolean; free: string[]; undated: number; onLeave: number } {
  // A termination before the hire date is of an earlier employment: the receipt states the one in force.
  const left = p.terminated !== null && p.terminated >= p.hired ? p.terminated : p.periodEnd;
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
  const settled = stated !== null || (inside && (atMost === null || atMost >= most));
  const unsettled = settled ? most : 1;
  const allLeaves = [...leaves, ...p.discountedLeaves];
  return {
    // Each day of a paid leave is on the receipt by itself: no date of the employment takes it out.
    days: Math.max(1, Math.min(stated ?? unsettled, most), Math.min(paidLeave, lessLeave(p.periodStart, p.periodEnd))),
    settled,
    free: datesOf(first, last).filter((d) => !onOneOf(allLeaves, d)),
    undated: allLeaves.reduce((sum, l) => sum + (l.from === null ? l.days : 0), 0),
    onLeave: Math.min(daysOf(leaves, p.periodStart, p.periodEnd), within(p.periodStart, p.periodEnd)),
  };
}

const datesOf = (from: string, to: string): string[] =>
  Array.from({ length: within(from, to) }, (_, i) => addCalendarDays(from, i));
const onOneOf = (leaves: readonly LeaveDays[], day: string): boolean =>
  leaves.some((l) => l.from !== null && day >= l.from && daysBetween(l.from, day) < l.days);
/** 4 January 1970 was a Sunday. */
const isSunday = (day: string): boolean => daysBetween('1970-01-04', day) % 7 === 0;

/** What the lines claim of the days worked in the period. */
interface DaysWorked {
  /** By the first day of each week, the days of it that have to be inside the period. */
  weeks: [week: string, days: number][];
  /** Different Sundays of the period. */
  sundays: number;
  /** The days, any of them, that some concept needs by itself. */
  any: number;
}

function daysWorked(p: OrdinaryReceipt): DaysWorked {
  const paid = linesPaid(p.earnings);
  // Who worked in it worked one day at least.
  const days = (e: LineWithDays): number => Number(e.days ?? 1);
  const sum = (lines: readonly LineWithDays[]): number => lines.reduce((total, e) => total + days(e), 0);
  const weeks = new Map<string | null, number>();
  for (const e of paid.filter(isOvertime)) {
    const week = e.overtime_week ?? null;
    weeks.set(week, Math.max(weeks.get(week) ?? 0, days(e)));
  }
  const inPeriod = (week: string): number => within(later(week, p.periodStart), earlier(addCalendarDays(week, 6), p.periodEnd));
  const wages = paid.filter(isWage);
  const dated = wages.length > 0 && wages.every((e) => e.days !== null);
  const premiums = dated ? sum(paid.filter(isSundayPremium)) : 0;
  return {
    weeks: [...weeks].flatMap(([week, n]): [string, number][] => (week === null ? [] : [[week, Math.max(0, n - (7 - inPeriod(week)))]])),
    sundays: Math.min(premiums, datesOf(p.periodStart, p.periodEnd).filter(isSunday).length),
    any: Math.max(weeks.get(null) ?? 0, premiums, dated ? sum(paid.filter(isRestDay)) : 0),
  };
}

/** Every way of taking n of these. A period has five Sundays at most, so they are ten or fewer. */
function choicesOf(from: readonly string[], n: number): string[][] {
  if (n === 0) return [[]];
  return from.flatMap((day, i) => choicesOf(from.slice(i + 1), n - 1).map((rest) => [day, ...rest]));
}

/**
 * The fewest different days, among `allowed`, on which all that work fits, and
 * whether it does: a day that finds no place counts as one more.
 *
 * It is the exact minimum. For each choice of the Sundays, the weeks are taken
 * by their end and what each still lacks is taken from its LAST days: all weeks
 * are of seven days, so a later day of this one is in every later week that an
 * earlier day is in, and no other choice can serve them better. What only needs
 * a number of days is met by those, or by adding any others.
 */
function fewestDaysWorked({ weeks, sundays, any }: DaysWorked, allowed: readonly string[]): { days: number; fits: boolean } {
  const free = allowed.filter(isSunday);
  const taken = Math.min(sundays, free.length);
  const inOrder = [...weeks].sort(([a], [b]) => (a < b ? -1 : 1));
  const answers = choicesOf(free, taken).map((chosen) => {
    const days = new Set(chosen);
    let missing = sundays - taken;
    for (const [week, needed] of inOrder) {
      const ofIt = allowed.filter((d) => d >= week && daysBetween(week, d) < 7);
      const lacking = Math.max(0, needed - ofIt.filter((d) => days.has(d)).length);
      const more = lacking === 0 ? [] : ofIt.filter((d) => !days.has(d)).slice(-lacking);
      more.forEach((d) => days.add(d));
      missing += lacking - more.length;
    }
    return { days: days.size + missing, fits: missing === 0 };
  });
  const best = answers.reduce((a, b) => (b.days < a.days ? b : a));
  return { days: Math.max(best.days, any), fits: best.fits };
}

/**
 * The days the receipt would state and the fewest that its lines prove, when
 * the figure cannot be true beside them; null when nothing contradicts it. See
 * the header: what each line claims, and when the guide's 1 stands.
 */
export function shortOfTheDaysWorked(p: OrdinaryReceipt): { stated: number; proven: number } | null {
  const { days, settled, free, undated, onLeave } = readDays(p);
  const room = Math.max(0, free.length - undated);
  const claims = daysWorked(p);
  const worked = fewestDaysWorked(claims, free);
  const fits = worked.fits && worked.days <= room;
  if (fits && !settled && onLeave === 0 && worked.days <= 1) return null;
  // A line typed for the whole period claims no more than the days there are.
  const wages = Math.min(room, Math.max(0, ...linesPaid(p.earnings).filter(isWage).map((e) => Number(e.days ?? 0))));
  if (fits) {
    const proven = onLeave + Math.max(wages, worked.days);
    return proven > days ? { stated: days, proven } : null;
  }
  // It was worked on a day that the employment or a leave rules out: one more, at least, than those the figure counts.
  const anywhere = datesOf(p.periodStart, p.periodEnd).filter((d) => !onOneOf(paidLeavesOf(p.earnings), d));
  return { stated: days, proven: Math.max(days + 1, onLeave + Math.max(wages, fewestDaysWorked(claims, anywhere).days)) };
}
