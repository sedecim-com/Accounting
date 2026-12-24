import { addCalendarDays, calendarDateOf } from '../../utils/calendar-date.js';
import type { KeyedText } from '../../utils/errors.js';
import { clasificarRfc } from '../sat/diot/rfc.js';
import type { MonthlyReturnObligation } from './filed-returns.js';

// ============================================================
// WHEN A MONTHLY RETURN TO THE SAT IS DUE (#1321)
//
// Pure: a month, an obligation and an RFC in; a day and the text that sets it
// out. Every rule was read in its official text on 2026-12-22; the quotations
// are in the pull request that added this file.
//
// THE DAY 17 of the month after. LIVA art. 5-D; LISR art. 14 (arts. 106, 113-E
// and 211 say the same); CFF art. 6 fr. I for what is withheld, with LIVA art.
// 1-A; LIEPS art. 5.
//
// THE SIXTH DIGIT. Decree published in the DOF on 26-12-2013, art. 5.1
// (dof.gob.mx, note 5328028): the
// provisional and definitive returns of federal taxes due on the 17th, one's
// own or withheld, may be filed some working days later by the sixth digit of
// the RFC: 1 and 2, one; 3 and 4, two; 5 and 6, three; 7 and 8, four; 9 and 0,
// five. The RMF 2026 still regulates that decree (chapter 11.3). The working
// days are counted from the 17th itself, as the text reads, not from the 17th
// once moved to a working day. The DIOT and the electronic accounting are not
// returns of a tax, so they take no extension. ITS EXCLUSIONS (fr. I to VII:
// who has its statements audited under CFF art. 32-A, who is under art. 32-H,
// public bodies, parties, groups of companies) are facts no table of ours
// holds, so `baseOn` keeps the day without the extension and the reader is
// told.
//
// CFF ART. 12. Not counted: Saturdays, Sundays, 1 January, the first Monday of
// February, the third Monday of March, 1 and 5 May, 16 September, the third
// Monday of November and 25 December. A last day that is not a working day
// moves to the next one, and so does a FRIDAY on which a tax has to be paid
// through a bank: a return that leaves nothing to pay does not take that one
// (`withoutPayment`). The SAT's general vacations do count for returns and
// payments (second paragraph), so none is excluded here.
//
// NOTE: its 1 December of every sixth year, when the presidency changes hands,
// is left out: the term now begins on 1 October (CPEUM art. 83), so the
// condition it sets no longer happens.
//
// THE RMF IS READ BY THE YEAR THE DAY FALLS IN. It is reissued every year, and
// it holds three things: the SAT's own non-working days (2.1.6), the DIOT's
// term (4.5.1: during the month after), and that of the trial balance (2.8.1.6
// fr. II: the first three days of the second month after, five for an
// individual; days are working days by CFF art. 12, and fr. III says calendar
// days when it means them). A year whose RMF nobody read gives no day for
// those two, with the reason, instead of last year's. It is a table of the
// code because no migration was asked for: adding a year is adding one entry,
// read first.
// ============================================================

interface MiscellaneousRules { nonWorking: readonly string[]; source: string }

/** The annual resolution (RMF) read for each year a due day may fall in. */
const RMF: Readonly<Record<number, MiscellaneousRules>> = {
  // DOF 28-12-2025; rule 2.1.6 fr. II as amended on 30-10-2026.
  2026: { nonWorking: ['2026-04-02', '2026-04-03', '2026-11-02'], source: 'RMF 2026' },
};

/** The RMF of a year, when it was read. */
export const rmfOf = (year: number): string | null => RMF[year]?.source ?? null;

export interface FilingDueDate {
  /** YYYY-MM-DD, or null when the text that sets it was not read. */
  on: string | null;
  /** The day without the sixth-digit extension; equal to `on` when there is none. */
  baseOn: string | null;
  /** What sets the day, or why there is none. */
  rule: KeyedText;
  /** The sixth digit and the working days it adds; null when the obligation or the RFC takes none. */
  extension: { digit: number; days: number } | null;
}

const isoYear = (day: string): number => Number(day.slice(0, 4));
const weekday = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();
const FRIDAY = 5;

/** The n-th Monday of a month. */
function nthMonday(year: number, month: number, n: number): string {
  const first = calendarDateOf(year, month, 1);
  return addCalendarDays(first, ((8 - weekday(first)) % 7) + 7 * (n - 1));
}

/** CFF art. 12, first paragraph, plus the days the RMF of that year declares when it was read. */
export function isWorkingDay(day: string): boolean {
  const [year, week] = [isoYear(day), weekday(day)];
  if (week === 0 || week === 6) return false;
  if (['01-01', '05-01', '05-05', '09-16', '12-25'].includes(day.slice(5))) return false;
  if ([nthMonday(year, 2, 1), nthMonday(year, 3, 3), nthMonday(year, 11, 3)].includes(day)) return false;
  return !(RMF[year]?.nonWorking.includes(day) ?? false);
}

/** `count` working days after `day`, which is not counted itself. */
function workingDaysAfter(day: string, count: number): string {
  let at = day;
  for (let left = count; left > 0;) {
    at = addCalendarDays(at, 1);
    if (isWorkingDay(at)) left -= 1;
  }
  return at;
}

/** CFF art. 12, fifth paragraph: a last day that is not a working day, or a Friday to pay on, moves to the next. */
function lastDay(day: string, pays: boolean): string {
  if (!isWorkingDay(day)) return lastDay(workingDaysAfter(day, 1), pays);
  return pays && weekday(day) === FRIDAY ? workingDaysAfter(day, 1) : day;
}

/** The month `ahead` months after YYYY-MM, as its first day. */
function monthAfter(period: string, ahead: number): { year: number; month: number } {
  const at = Number(period.slice(0, 4)) * 12 + Number(period.slice(5)) - 1 + ahead;
  return { year: Math.floor(at / 12), month: (at % 12) + 1 };
}

/** The working days art. 5.1 of the decree adds, or null when the RFC is not one that can be read. */
export function sixthDigitExtension(taxId: string | null | undefined): FilingDueDate['extension'] {
  const classified = clasificarRfc(taxId);
  if (classified.estado !== 'valido') return null;
  const digit = Number(/^[A-ZÑ&]{3,4}\d{5}(\d)/.exec(classified.rfc)![1]);
  return { digit, days: digit === 0 ? 5 : Math.ceil(digit / 2) };
}

/** The article that puts each payment on the 17th. The ISR's depends on the regime: its caller says it, or the general rule stands. */
const DAY_17 = {
  iva_monthly: 'LIVA art. 5o.-D', isr_provisional: 'CFF art. 6o. fr. I',
  withholdings: 'CFF art. 6 fr. I; LIVA art. 1-A', ieps_monthly: 'LIEPS art. 5o.',
} as const;

export interface DueDateQuestion {
  obligation: MonthlyReturnObligation;
  /** The month the return covers, YYYY-MM. */
  period: string;
  taxId: string | null;
  isIndividual: boolean;
  /** True when the return in force left nothing to pay: the Friday of CFF art. 12 is about paying. */
  withoutPayment?: boolean;
  /** The article of the provisional ISR of the entity's regime. */
  incomeTaxArticle?: string;
}

/** The last day to file, with the text that sets it. */
export function filingDueDate(q: DueDateQuestion): FilingDueDate {
  if (q.obligation === 'diot' || q.obligation === 'e_accounting') return informativeDueDate(q);
  const { year, month } = monthAfter(q.period, 1);
  const seventeenth = calendarDateOf(year, month, 17);
  const pays = q.withoutPayment !== true;
  const extension = sixthDigitExtension(q.taxId);
  const baseOn = lastDay(seventeenth, pays);
  const article = q.obligation === 'isr_provisional' && q.incomeTaxArticle ? q.incomeTaxArticle : DAY_17[q.obligation];
  return {
    baseOn,
    on: extension ? lastDay(workingDaysAfter(seventeenth, extension.days), pays) : baseOn,
    extension,
    rule: extension
      ? { key: 'obligation.due.day_17_extended', params: { article, digit: extension.digit, days: extension.days, base: baseOn } }
      : { key: 'obligation.due.day_17_no_rfc', params: { article } },
  };
}

function informativeDueDate(q: DueDateQuestion): FilingDueDate {
  const diot = q.obligation === 'diot';
  const { year, month } = monthAfter(q.period, diot ? 1 : 2);
  const rmf = rmfOf(year);
  if (rmf === null) {
    return { on: null, baseOn: null, extension: null, rule: {
      key: diot ? 'obligation.due.diot_rmf_not_read' : 'obligation.due.e_accounting_rmf_not_read', params: { year },
    } };
  }
  const first = calendarDateOf(year, month, 1);
  const days = q.isIndividual ? 5 : 3;
  const on = diot
    ? lastDay(addCalendarDays(calendarDateOf(year + (month === 12 ? 1 : 0), (month % 12) + 1, 1), -1), false)
    : workingDaysAfter(addCalendarDays(first, -1), days);
  return { on, baseOn: on, extension: null, rule: diot
    ? { key: 'obligation.due.diot', params: { rmf } }
    : { key: 'obligation.due.e_accounting', params: { rmf, days } } };
}
