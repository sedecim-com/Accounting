import Decimal from 'decimal.js';
import { ValidationError } from '../../../utils/errors.js';
import { addCalendarDays, daysBetween, isRealCalendarDate } from '../../../utils/calendar-date.js';

// ============================================================
// THE LABOUR LIMIT OF OVERTIME, WEEK BY WEEK (MNE-001-1318, #1782)
//
// LFT art. 66 limits the overtime per week (9 hours in 2026 and 2027, dated in
// `legal_parameters`), and LISR art. 93 fr. I exempts only what is within that
// limit. It used to be multiplied by the weeks of the period and held against
// the period's total, so 14 hours in one week and none in the next passed.
//
//   · A line states its week by the FIRST DAY of it, `overtime_week`. The law
//     read does not say on which weekday a week starts, so the firm's own is
//     taken as stated, and two weeks of one worker that share days are refused:
//     with them the same week would get the limit twice.
//   · The hours of a week add up across the lines and across every other run
//     that counts, also of the next pay period: a week that straddles two
//     periods has one limit.
//   · Hours with no week could be of any week. They pass only when no way of
//     placing them exceeds the limit: all of them, in the week that already has
//     the most. Otherwise the week is asked for.
//   · The hours paid TRIPLE (LFT art. 68) are the ones over the limit, so they
//     are never counted against it. Their line may state its week too: the days
//     paid of the receipt read it (ordinary-paid-days.ts, MNE-001-1457).
//   · A week before the pay period is taken: overtime is often paid one period
//     late. One that starts after the period is not, nobody worked it yet.
//
// The 5 UMA per week of service are another count, the panel's
// `overtime_exempt_weeks`, and do not change here.
// ============================================================

/** What this file reads of an overtime line. */
export interface OvertimeHours {
  earning_type: string;
  hours?: number;
  /** 'YYYY-MM-DD', the first day of the week in which the hours were worked. */
  overtime_week?: string;
}

/** The hours other runs already paid, by week; `week` null for those that state none. */
export type HoursByWeek = ReadonlyArray<{ week: string | null; hours: Decimal }>;

/** CONTRACT (MNE-001-1457): the lines that may state their week, the hours paid double and the ones paid triple. */
const LINES_WITH_A_WEEK = ['overtime', 'overtime_triple'];

type Refusal = 'over_limit' | 'needed' | 'invalid' | 'wrong_line' | 'overlap';
const refuse = (why: Refusal, params: Record<string, string>): ValidationError =>
  new ValidationError({ key: `error.VALIDATION_ERROR.payroll.overtime_week_${why}`, params }, 'overtime_week');

/** Refuses a week on a line that is not overtime, one that is not a date, and one that starts after the period. */
export function checkOvertimeWeeks(earnings: readonly OvertimeHours[], periodEnd: string): void {
  for (const { earning_type: type, overtime_week: week } of earnings) {
    if (week === undefined || week === null) continue;
    if (!LINES_WITH_A_WEEK.includes(type)) throw refuse('wrong_line', { type });
    if (typeof week !== 'string' || !isRealCalendarDate(week) || week > periodEnd) {
      throw refuse('invalid', { value: String(week), end: periodEnd });
    }
  }
}

/** Refuses the overtime of a paycheck when a week passes the limit, or could: see the header. */
export function checkWeeklyHours(lines: readonly OvertimeHours[], limit: Decimal, others: HoursByWeek): void {
  const stated = new Map<string, Decimal>();
  let unknown = new Decimal(0);
  const add = (week: string | null | undefined, hours: Decimal): void => {
    if (!week) unknown = unknown.plus(hours);
    else stated.set(week, (stated.get(week) ?? new Decimal(0)).plus(hours));
  };
  for (const other of others) add(other.week, other.hours);
  for (const line of lines) {
    const hours: unknown = line.hours;
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.overtime_hours_missing', params: {} }, 'hours');
    }
    add(line.overtime_week, new Decimal(hours));
  }

  const weeks = [...stated.keys()].sort();
  for (const [i, week] of weeks.entries()) {
    if (i > 0 && daysBetween(weeks[i - 1], week) < 7) throw refuse('overlap', { week: weeks[i - 1], other: week });
    const paid = stated.get(week) as Decimal;
    if (paid.greaterThan(limit)) {
      throw refuse('over_limit', {
        week, end: addCalendarDays(week, 6), paid: paid.toString(), limit: limit.toString(), over: paid.minus(limit).toString(),
      });
    }
  }
  const worst = Decimal.max(0, ...stated.values()).plus(unknown);
  if (unknown.greaterThan(0) && worst.greaterThan(limit)) {
    throw refuse('needed', { unknown: unknown.toString(), worst: worst.toString(), limit: limit.toString() });
  }
}
