import { Decimal } from './ledger-decimal.js';

// ============================================================
// THE COMPARATIVE COLUMN (MNE-001-872, #1067)
//
// A statement is presented beside the comparable figures of a prior period.
// The prior figures are never stored: each surface asks the SAME service for
// the compared dates (getBalanceSheet, getIncomeStatement,
// getCashFlowStatement), so they come from the ledger with the same panel
// keys as the current column, and a correction posted to the prior year shows
// by itself. This file holds only what is not a ledger read: which dates are
// compared, and how the two columns are put side by side.
//
// Which prior period, as the corpus states it for IAS 34 and NIF B-9 (the
// agent's IFRS presentation manual under src/ai/docs, its IAS 34 section):
// income and cash flows are compared with the equivalent period of the prior
// year, and a balance sheet with the close of the immediately preceding annual
// year (NIF B-9, converging with IAS 34.20a). That is `prior-year`, the
// default of a bare `--compare`. `prior-period` is the reader's other view:
// the period of the same length just before, and for a balance sheet the
// close of that period. Choosing the column is a presentation choice of the
// reader, not an accounting treatment, so it is a flag and not a panel key.
// ============================================================

export const COMPARE_BASES = ['prior-year', 'prior-period'] as const;
export type CompareBasis = (typeof COMPARE_BASES)[number];

/** What a bare `--compare` (or `?compare=`) compares with: the prior year. */
export const DEFAULT_COMPARE_BASIS: CompareBasis = 'prior-year';

/** The basis as given: undefined when not asked for, null when it is not a basis. */
export function compareBasisOf(value: unknown): CompareBasis | undefined | null {
  if (value === undefined || value === false) return undefined;
  if (value === true || value === '') return DEFAULT_COMPARE_BASIS;
  return (COMPARE_BASES as readonly unknown[]).includes(value) ? (value as CompareBasis) : null;
}

const ymd = (date: string): [number, number, number] => date.split('-').map(Number) as [number, number, number];
/** Date.UTC normalises an out-of-range month or day, which the shifts below rely on. */
const iso = (y: number, m: number, d: number): string => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const lastDay = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The same day a year earlier; a month's last day stays the last day (29 Feb → 28 Feb). */
export function yearEarlier(date: string): string {
  const [y, m, d] = ymd(date);
  return iso(y - 1, m, d === lastDay(y, m) ? lastDay(y - 1, m) : Math.min(d, lastDay(y - 1, m)));
}

export function dayBefore(date: string): string {
  const [y, m, d] = ymd(date);
  return iso(y, m, d - 1);
}

export function dayAfter(date: string): string {
  const [y, m, d] = ymd(date);
  return iso(y, m, d + 1);
}

/**
 * The compared range of a statement of a period (income, cash flow).
 * `prior-period`: as many whole months just before when the range is whole
 * months (July → June, a quarter → the quarter before), else as many days.
 */
export function comparedRange(
  basis: CompareBasis,
  range: { startDate: string; endDate: string }
): { startDate: string; endDate: string } {
  if (basis === 'prior-year') return { startDate: yearEarlier(range.startDate), endDate: yearEarlier(range.endDate) };
  const [sy, sm, sd] = ymd(range.startDate);
  const [ey, em, ed] = ymd(range.endDate);
  const endDate = dayBefore(range.startDate);
  if (sd === 1 && ed === lastDay(ey, em)) {
    return { startDate: iso(sy, sm - ((ey - sy) * 12 + em - sm + 1), 1), endDate };
  }
  const days = (Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000 + 1;
  return { startDate: iso(sy, sm, sd - days), endDate };
}

/** `prior-period` for a balance sheet: the close of the period before; without one, of the month before. */
export function priorPeriodCutoff(asOfDate: string, startDate?: string): string {
  if (startDate) return dayBefore(startDate);
  const [y, m] = ymd(asOfDate);
  return iso(y, m, 0);
}

/** The two columns the comparative adds to a row: the compared amount and the change. */
export interface ComparedColumns {
  prior_amount: string;
  change_amount: string;
}

type StatementRow = Record<string, unknown> & { amount?: unknown };

/** A row's identity across the two periods: its place in the statement, and its account or its label. */
const keyOf = (r: StatementRow): string =>
  [r.section, r.category, r.line, r.code || r.name].map((v) => (typeof v === 'string' ? v : '')).join('|');

const zeroLike = (amount: unknown): string => new Decimal(0).toFixed((String(amount).split('.')[1] ?? '').length);

/**
 * The statement's rows with the compared amount and the change beside each.
 *
 * `prior` null means there are no books for the compared period: both columns
 * stay empty and the surface says why. A row only in the prior period (an
 * account emptied since) is kept, with a current amount of zero, right after
 * the row that precedes it there; a row only in the current one compares with
 * zero.
 */
export function withComparative<R extends StatementRow>(
  rows: readonly R[],
  prior: readonly R[] | null
): Array<R & ComparedColumns> {
  const out: Array<R & ComparedColumns> = rows.map((r) => ({ ...r, prior_amount: '', change_amount: '' }));
  if (prior === null) return out;
  const byKey = new Map(out.map((r) => [keyOf(r), r]));
  let anchor: (R & ComparedColumns) | undefined;
  for (const p of prior) {
    let row = byKey.get(keyOf(p));
    if (row === undefined) {
      row = { ...p, amount: zeroLike(p.amount), prior_amount: '', change_amount: '' };
      out.splice(anchor === undefined ? 0 : out.indexOf(anchor) + 1, 0, row);
      byKey.set(keyOf(p), row);
    }
    row.prior_amount = String(p.amount);
    anchor = row;
  }
  for (const r of out) {
    if (r.prior_amount === '') r.prior_amount = zeroLike(r.amount);
    r.change_amount = new Decimal(String(r.amount)).minus(r.prior_amount).toFixed((String(r.amount).split('.')[1] ?? '').length);
  }
  return out;
}
