import type pg from 'pg';
import Decimal from 'decimal.js';
import { ValidationError } from '../../../utils/errors.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../../jurisdiction/legal-parameters.js';

// ============================================================
// MNE-001-979 (#1084) · WHEN THE TAXES OF A US PAY DATE MUST BE DEPOSITED
//
// IRS Publication 15 (Circular E), section 11 «Depositing Taxes» and section
// 14 «Federal Unemployment (FUTA) Tax», read at https://www.irs.gov/publications/p15
// and in the editions irs-prior/p15--2024.pdf, --2025.pdf and --2026.pdf on
// 2026-12-02. The rules, quoted:
//  · «Under the monthly deposit schedule, deposit employment taxes on payments
//    made during a month by the 15th day of the following month.»
//  · «Under the semiweekly deposit schedule, deposit employment taxes for
//    payments made on Wednesday, Thursday, and/or Friday by the following
//    Wednesday. Deposit taxes for payments made on Saturday, Sunday, Monday,
//    and/or Tuesday by the following Friday.»
//  · «If you accumulate $100,000 or more in taxes on any day during a monthly
//    or semiweekly deposit period […], you must deposit the tax by the next
//    business day» — «don't continue accumulating a tax liability after the end
//    of a deposit period», «once you accumulate at least $100,000 in a deposit
//    period, stop accumulating at the end of that day and begin to accumulate
//    anew on the next day», and a monthly depositor who does so «become[s] a
//    semiweekly schedule depositor on the next day and remain[s] so for at
//    least the rest of the calendar year and for the following calendar year».
//  · FUTA: «If your FUTA tax liability for any calendar quarter is $500 or
//    less, you don't have to deposit the tax. Instead, you may carry it
//    forward»; over $500 «Deposit the FUTA tax by the last day of the first
//    month that follows the end of the quarter»; the fourth quarter, by
//    January 31 either way.
//
// The two thresholds are figures of the law and come from legal_parameters on
// the pay date; the rules are the text's and live here.
//
// THE DATES ARE THE LAW'S, NOT MOVED. A deposit due on a weekend or a DC legal
// holiday is timely the next business day; that shift, the lookback that
// decides the schedule, the $2,500 quarter and the states' rules are
// MNE-001-338's calendar. Without the shift a date here is never LATER than
// the law allows. «Next business day» skips the weekend only, for the same
// reason.
// ============================================================

/** The legal_parameters keys of the deposit rules (docs/jurisdicciones.md §3.4). */
export const US_DEPOSIT_KEYS = {
  nextDayThreshold: 'federal_deposit.next_day_threshold',
  futaDepositThreshold: 'futa.deposit_threshold',
} as const;

/** The answers of the panel key `us_federal_deposit_schedule`. */
export type UsDepositSchedule = 'semiweekly' | 'monthly';

export const US_DEPOSIT_SCHEDULE_KEY = 'us_federal_deposit_schedule';

const SCHEDULES: Record<string, UsDepositSchedule> = { semiweekly: 'semiweekly', monthly: 'monthly' };

/** The panel's answer, read closed: an answer this engine does not know is refused, never read as the default. */
export function usDepositScheduleOf(value: string): UsDepositSchedule {
  const schedule = SCHEDULES[value];
  if (!schedule) {
    const known = Object.keys(SCHEDULES);
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.policy.us_federal_deposit_schedule',
        params: { value, known: known.join(', '), choices: known.join('|') },
      },
      US_DEPOSIT_SCHEDULE_KEY
    );
  }
  return schedule;
}

export interface UsDepositThresholds {
  nextDay: string;
  futa: string;
}

/** Both thresholds in force on the pay date; without a row in force it refuses by key (`LEGAL_PARAMETER_NOT_IN_FORCE`). */
export async function usDepositThresholds(onDate: string, client?: pg.PoolClient): Promise<UsDepositThresholds> {
  try {
    const nextDay = await legalParameterAt('US', US_DEPOSIT_KEYS.nextDayThreshold, onDate, client);
    const futa = await legalParameterAt('US', US_DEPOSIT_KEYS.futaDepositThreshold, onDate, client);
    return { nextDay: nextDay.value, futa: futa.value };
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
}

// ---- dates, in UTC so the weekday never depends on the machine ----

const asDate = (iso: string): Date => new Date(`${iso.slice(0, 10)}T00:00:00Z`);
const iso = (d: Date): string => d.toISOString().slice(0, 10);
const plusDays = (day: string, n: number): string => {
  const d = asDate(day);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const ymd = (day: string): [number, number, number] => [Number(day.slice(0, 4)), Number(day.slice(5, 7)), Number(day.slice(8, 10))];
/** Date.UTC normalises the overflow: month 13 is January of the next year, day 0 the last of the month before. */
const utc = (y: number, m: number, d: number): string => iso(new Date(Date.UTC(y, m - 1, d)));

/** The 15th of the month after the pay date. */
export function monthlyDueDate(payDate: string): string {
  const [y, m] = ymd(payDate);
  return utc(y, m + 1, 15);
}

/** Wed, Thu, Fri → the following Wednesday; Sat, Sun, Mon, Tue → the following Friday. */
export function semiweeklyDueDate(payDate: string): string {
  const dow = asDate(payDate).getUTCDay(); // 0 Sunday … 6 Saturday
  if (dow >= 3 && dow <= 5) return plusDays(payDate, 10 - dow);
  return plusDays(payDate, (5 - dow + 7) % 7 || 7);
}

/** The first day of the semiweekly deposit period: the Wednesday of Wed–Fri, the Saturday of Sat–Tue. */
function semiweeklyPeriodStart(payDate: string): string {
  const dow = asDate(payDate).getUTCDay();
  return plusDays(payDate, dow >= 3 && dow <= 5 ? 3 - dow : -((dow + 1) % 7));
}

/** The next day that is not a Saturday or a Sunday (legal holidays: MNE-001-338). */
export function nextWeekday(day: string): string {
  let next = plusDays(day, 1);
  while ([0, 6].includes(asDate(next).getUTCDay())) next = plusDays(next, 1);
  return next;
}

/** The earliest pay date whose deposit a new pay date can change: its month or its semiweekly period, whichever starts first. */
export function depositPeriodFloor(payDate: string): string {
  const monthStart = `${payDate.slice(0, 7)}-01`;
  const sw = semiweeklyPeriodStart(payDate);
  return sw < monthStart ? sw : monthStart;
}

export interface PayDateLiability {
  payDate: string;
  amount: string;
}

export interface DepositDate {
  dueDate: string;
  /** The words of `employer_tax_liabilities.deposit_frequency` (migration 008). */
  frequency: 'monthly' | 'semi_weekly' | 'next_day' | 'quarterly';
}

/** Adds the liabilities of each pay date and sorts them by date. */
function byDay(days: readonly PayDateLiability[]): Array<[string, Decimal]> {
  const sums = new Map<string, Decimal>();
  for (const d of days) sums.set(d.payDate, (sums.get(d.payDate) ?? new Decimal(0)).plus(d.amount));
  return [...sums.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * The Form 941 deposit of each pay date, walking the dates in order: the
 * schedule's date, or the next business day for every pay date of an
 * accumulation that reaches the threshold. A monthly depositor that reaches it
 * is semiweekly from the next day through the end of the following year.
 */
export function federalDepositDates(
  days: readonly PayDateLiability[],
  schedule: UsDepositSchedule,
  nextDayThreshold: string
): Map<string, DepositDate> {
  const out = new Map<string, DepositDate>();
  const threshold = new Decimal(nextDayThreshold);
  let semiweeklyThrough = '';
  let period = '';
  let accumulated = new Decimal(0);
  let open: string[] = [];

  for (const [payDate, amount] of byDay(days)) {
    const semiweekly = schedule === 'semiweekly' || payDate <= semiweeklyThrough;
    const thisPeriod = semiweekly ? `sw:${semiweeklyPeriodStart(payDate)}` : `m:${payDate.slice(0, 7)}`;
    if (thisPeriod !== period) {
      period = thisPeriod;
      accumulated = new Decimal(0);
      open = [];
    }
    accumulated = accumulated.plus(amount);
    open.push(payDate);
    if (accumulated.gte(threshold)) {
      const dueDate = nextWeekday(payDate);
      for (const d of open) out.set(d, { dueDate, frequency: 'next_day' });
      accumulated = new Decimal(0);
      open = [];
      if (!semiweekly) {
        semiweeklyThrough = `${Number(payDate.slice(0, 4)) + 1}-12-31`;
        // From the next day on the deposit period is semiweekly: what follows starts anew.
        period = '';
      }
    } else {
      out.set(payDate, semiweekly
        ? { dueDate: semiweeklyDueDate(payDate), frequency: 'semi_weekly' }
        : { dueDate: monthlyDueDate(payDate), frequency: 'monthly' });
    }
  }
  return out;
}

/** The last day of the month after the quarter of `payDate` (the fourth quarter: 31 January). */
function futaQuarterDueDate(year: number, quarter: number): string {
  return utc(year, quarter * 3 + 2, 0);
}

/**
 * The FUTA deposit of each pay date of ONE calendar year: quarter by quarter,
 * what is carried plus the quarter's liability is due after the first quarter
 * where it is over the threshold, or with the fourth quarter.
 */
export function futaDepositDates(days: readonly PayDateLiability[], threshold: string): Map<string, DepositDate> {
  const out = new Map<string, DepositDate>();
  const limit = new Decimal(threshold);
  const sorted = byDay(days);
  if (sorted.length === 0) return out;
  const year = Number(sorted[0][0].slice(0, 4));
  let carried: Array<[string, Decimal]> = [];
  for (let q = 1; q <= 4; q++) {
    carried = [...carried, ...sorted.filter(([d]) => Math.ceil(Number(d.slice(5, 7)) / 3) === q)];
    const total = carried.reduce((s, [, a]) => s.plus(a), new Decimal(0));
    if (total.gt(limit) || q === 4) {
      const dueDate = futaQuarterDueDate(year, q);
      for (const [d] of carried) out.set(d, { dueDate, frequency: 'quarterly' });
      carried = [];
    }
  }
  return out;
}
