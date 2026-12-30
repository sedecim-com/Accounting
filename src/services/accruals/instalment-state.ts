import type pg from 'pg';
import { query } from '../../database/connection.js';
import { ValidationError, type KeyedText } from '../../utils/errors.js';
import { holdsMonthSql, monthIdSql, type SettledLater } from '../accounting/periodo-de-corrida.js';
import { ROWS_OF_A_RUN } from './month-lock.js';

// ============================================================
// CONTRACT (MNE-001-1433): WHAT BECAME OF AN INSTALMENT, IN ONE PLACE.
//
// Whether a run may post the month of a schedule, of an asset or of a roll is
// answered here and nowhere else: the preview, the run (again under its lock,
// before it creates the entry), the close box, its explanation and the refusal
// to put an entry back all ask this. It is read from the ledger: the entries a
// run posted for the month, each with the chain of its reversals. December and
// the adjustment period that closes it are one month.
//
//   none        nothing charged, or all of it returned by the month's end: owed.
//   charged     an entry of the month stands. Never posted again; `settled`
//               says so when a later date holds it and the month does not.
//   returned    none stands, and the month still holds one: a later date took
//               it back. It is corrected at that date. Posted again, the month
//               would hold two.
//   unproven    an entry stands with no row of its schedule: an earlier version
//               ran the month again, took the row, and let the first entry be
//               put back. Or the month holds more or fewer than one. No sum of
//               rows says what was charged, so nothing is posted for the
//               subject, in any month, until the entry it names is reversed.
// ============================================================

export interface Instalment {
  state: 'charged' | 'returned' | 'unproven';
  /** What the close says of it; null when the month is right. */
  settled: SettledLater | null;
}

/** The entry of one run and what its chain of reversals left of it. */
export interface Root {
  subject: string;
  id: string;
  of_month: boolean;
  /** The row of its subject names it; the one entry of a roll, when the rows of its employees add up to it. */
  recorded: boolean;
  stands: boolean;
  /** How many times the ledger holds it at the end of its month. */
  net: number;
  month_end: string;
  day_after: string;
  entry: string;
  entry_date: string;
}

/**
 * The entries a run posted for the month `periodId` stands for, by subject: the
 * schedule or the asset, and for the benefit accrual the employee; there, an
 * entry whose rows do not add up to it is under the period, its source. With them,
 * the ones of any month that no row records; with no period, only those.
 */
export async function entriesOfMonth(
  sourceType: string,
  entityId: string,
  periodId: string | null,
  opts: { client?: pg.PoolClient; subject?: string } = {}
): Promise<Root[]> {
  const run = ROWS_OF_A_RUN[sourceType];
  const sql = `
    WITH RECURSIVE own AS (
      SELECT s.${run.subject} AS subject, s.journal_entry_id AS id, s.fiscal_period_id AS period_id, ${run.amount} AS amount
        FROM ${run.table} s JOIN journal_entries je ON je.id = s.journal_entry_id AND je.entity_id = $1
       WHERE s.is_posted AND ($4::uuid IS NULL OR s.${run.subject} = $4)
    ), charged AS (
      SELECT subject, id, period_id, true AS recorded FROM own
      UNION ALL
      SELECT je.source_id, je.id, je.fiscal_period_id, false
        FROM journal_entries je LEFT JOIN (SELECT id, SUM(amount) AS amount FROM own GROUP BY id) recorded ON recorded.id = je.id
       WHERE je.entity_id = $1 AND je.source_type = $2 AND je.status = 'posted' AND je.reverses_entry_id IS NULL
         AND ($4::uuid IS NULL OR je.source_id = $4)
         AND je.total_debits - COALESCE(recorded.amount, 0) >= 0.01
         AND NOT EXISTS (SELECT 1 FROM own o WHERE o.id = je.id AND o.subject = je.source_id)
    ), roots AS (
      SELECT c.subject, c.id, c.recorded, mo.end_date AS month_end, ${holdsMonthSql('c.period_id', '$3::uuid')} AS of_month
        FROM charged c
        JOIN fiscal_periods fp ON fp.id = c.period_id AND fp.entity_id = $1
        JOIN fiscal_periods mo ON mo.id = COALESCE(${monthIdSql('fp')}, fp.id) AND mo.entity_id = fp.entity_id
       WHERE c.subject IS NOT NULL
    ), chain AS (
      SELECT r.subject, r.id AS root, r.recorded, r.of_month, r.month_end,
             je.entry_number, je.entry_date, je.reversed_by_entry_id, 1 AS sign
        FROM roots r JOIN journal_entries je ON je.id = r.id AND je.entity_id = $1 AND je.status = 'posted'
       WHERE r.of_month OR EXISTS (SELECT 1 FROM roots u WHERE u.subject = r.subject AND NOT u.recorded)
      UNION ALL
      SELECT c.subject, c.root, c.recorded, c.of_month, c.month_end,
             m.entry_number, m.entry_date, m.reversed_by_entry_id, -c.sign
        FROM chain c JOIN journal_entries m ON m.id = c.reversed_by_entry_id AND m.entity_id = $1
    )
    SELECT subject, root AS id, of_month, recorded, to_char(month_end, 'YYYY-MM-DD') AS month_end, to_char(month_end + 1, 'YYYY-MM-DD') AS day_after,
           bool_or(sign = 1) FILTER (WHERE reversed_by_entry_id IS NULL) AS stands,
           COALESCE(SUM(sign) FILTER (WHERE entry_date <= month_end), 0)::int AS net,
           MAX(entry_number) FILTER (WHERE reversed_by_entry_id IS NULL) AS entry,
           to_char(MAX(entry_date) FILTER (WHERE reversed_by_entry_id IS NULL), 'YYYY-MM-DD') AS entry_date
      FROM chain
     GROUP BY subject, root, of_month, recorded, month_end
     ORDER BY MAX(entry_number) FILTER (WHERE reversed_by_entry_id IS NULL) COLLATE "C", root`;
  const params = [entityId, sourceType, periodId, opts.subject ?? null];
  return (opts.client ? await opts.client.query<Root>(sql, params) : await query<Root>(sql, params)).rows;
}

/** What became of each instalment of the month. A subject that is not in the map was charged nothing and may be posted. */
export async function instalmentsOfMonth(...asked: Parameters<typeof entriesOfMonth>): Promise<Map<string, Instalment>> {
  const of = new Map<string, Root[]>();
  for (const root of await entriesOfMonth(...asked)) of.set(root.subject, [...(of.get(root.subject) ?? []), root]);
  const found = new Map<string, Instalment>();
  for (const [subject, roots] of of) {
    const instalment = instalmentOf(roots);
    if (instalment) found.set(subject, instalment);
  }
  return found;
}

/** The table above, from the entries of one subject: those of the month; and when it owes, those of its other months. */
export function instalmentOf(roots: readonly Root[]): Instalment | null {
  const own = ofOneMonth(roots.filter((r) => r.of_month));
  if (own) return own;
  const stray = roots.find((r) => !r.of_month && !r.recorded && r.stands);
  const there = stray && ofOneMonth(roots.filter((r) => !r.of_month && r.month_end === stray.month_end));
  return there ? { state: 'unproven', settled: there.settled } : null;
}

/**
 * One month, by two figures over all its entries: how many stand today, and how
 * many the ledger holds at its end. One and one is right, none and none is owed.
 * Anything else names an entry whose reversal, on the day given, brings the two
 * closer; done again and again, it ends in one of those.
 */
function ofOneMonth(own: readonly Root[]): Instalment | null {
  const standing = own.filter((r) => r.stands);
  const held = own.reduce((sum, r) => sum + r.net, 0);
  const name = (after: SettledLater['after'], r: Root): SettledLater => {
    // Out goes one that stands, or back comes one that does not: inside the month, or on the first day it leaves it as it is.
    const inside = r.stands ? held >= standing.length : held < 1;
    const later = r.entry_date > r.month_end ? r.entry_date : r.day_after;
    return { after, entry: r.entry, entry_date: r.entry_date, reverse_on: inside ? r.month_end : later };
  };
  const stray = standing.find((r) => !r.recorded);
  if (stray) return { state: standing.some((r) => r.recorded) ? 'charged' : 'unproven', settled: name('unproven', stray) };
  if (standing.length > 0) {
    if (held === 0) return { state: 'charged', settled: name('put_back', standing[0]) };
    return { state: 'charged', settled: held < 0 || held > standing.length ? name('unproven', standing[0]) : null };
  }
  const out = own.find((r) => (held > 0 ? r.net > 0 : r.net < 0));
  if (held === 0 || !out) return null;
  return held === 1 ? { state: 'returned', settled: name('reversed', out) } : { state: 'unproven', settled: name('unproven', out) };
}

const unprovenText = (s: SettledLater): KeyedText & { key: 'error.VALIDATION_ERROR.instalment_unproven' } => ({
  key: 'error.VALIDATION_ERROR.instalment_unproven', params: { entry: s.entry, date: s.reverse_on ?? s.entry_date },
});

/** Why nothing is posted for it, for a person: the preview says it in the words of the run. */
export function whyNotPosted(settled: SettledLater, period: string): KeyedText {
  return settled.after === 'unproven'
    ? unprovenText(settled)
    : { key: 'accounting.instalment.returned_later', params: { entry: settled.entry, date: settled.reverse_on ?? settled.entry_date, period } };
}

/** Whether a run may post it: true, false when the month has it or a later date took it back, and an error when that cannot be told. */
export function mayBePosted(instalment: Instalment | undefined): boolean {
  if (instalment?.settled?.after === 'unproven') throw new ValidationError(unprovenText(instalment.settled));
  return instalment === undefined;
}

/** Refuses what takes the whole balance of a subject, a cancellation or a disposal, while an entry that no row records stands for it. */
export async function requireProvenCharges(client: pg.PoolClient, sourceType: string, entityId: string, subject: string): Promise<void> {
  mayBePosted((await instalmentsOfMonth(sourceType, entityId, null, { client, subject })).get(subject));
}
