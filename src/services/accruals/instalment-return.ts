import type pg from 'pg';
import { AccountingError } from '../../utils/errors.js';
import type { JournalEntry } from '../../types/index.js';
import { holdsMonthSql } from '../accounting/periodo-de-corrida.js';
import { ROWS_OF_A_RUN } from './month-lock.js';
import { entryStands } from './prepaid-service.js';
import { SCHEDULE_CANCELLATION_PRODUCER, cancellationReference } from './schedule-cancellation-link.js';

// ============================================================
// MNE-001-1433 · AN INSTALMENT IS PUT BACK ONLY WHILE ITS PLACE IS FREE.
//
// Reversing the reversal of a month's entry puts the month back. The row of
// the schedule is what remembers it: when the month was run again in between,
// that run replaced the row, and the first entry would stand with no row to
// say so. Nothing could tell the month is there, and the next run posted it
// once more. So that reversal is refused before it writes, whatever door it
// comes from; the entry of the later run can be put back, or the month run.
// The same when another entry holds the month today, or when the schedule was
// cancelled and what it had left went out with the cancellation.
// ============================================================

/** Refuses the reversal of `mirror` when it would put back an instalment whose place is taken. */
export async function refuseReturnOfReplacedInstalment(client: pg.PoolClient, mirror: JournalEntry): Promise<void> {
  if (!mirror.reverses_entry_id) return;
  const chain = await client.query<{ id: string; entry_number: string; source_type: string | null; source_id: string | null; mirrors: number }>(
    `WITH RECURSIVE chain AS (
       SELECT $1::uuid AS id, 0 AS mirrors
       UNION ALL
       SELECT m.reverses_entry_id, chain.mirrors + 1
         FROM chain JOIN journal_entries m ON m.id = chain.id AND m.entity_id = $2
        WHERE m.reverses_entry_id IS NOT NULL
     )
     SELECT je.id, je.entry_number, je.source_type, je.source_id, chain.mirrors
       FROM chain JOIN journal_entries je ON je.id = chain.id AND je.entity_id = $2
      WHERE je.reverses_entry_id IS NULL`,
    [mirror.id, mirror.entity_id]
  );
  const first = chain.rows[0];
  const run = first?.source_type ? ROWS_OF_A_RUN[first.source_type] : undefined;
  // With an even number of mirrors the entry stands, and this one takes it out.
  if (!run || !first.source_id || first.mirrors % 2 === 0) return;

  await client.query(run.lock, [first.source_id, mirror.entity_id]);
  const place = await client.query<{ whole: boolean; taken: boolean }>(
    `SELECT COUNT(s.id) > 0 AND je.total_debits - COALESCE(SUM(s.${run.amount}), 0) < 0.01 AS whole,
            COALESCE(bool_or(EXISTS (
              SELECT 1 FROM ${run.table} other JOIN journal_entries o ON o.id = other.journal_entry_id
               WHERE other.${run.subject} = s.${run.subject} AND other.id <> s.id
                 AND ${holdsMonthSql('other.fiscal_period_id', 's.fiscal_period_id')}
                 AND ${entryStands('o')})), false) AS taken
       FROM journal_entries je LEFT JOIN ${run.table} s ON s.journal_entry_id = je.id AND s.is_posted
      WHERE je.id = $1 AND je.entity_id = $2
      GROUP BY je.id`,
    [first.id, mirror.entity_id]
  );
  const refuse = (why: 'posted_again' | 'cancelled'): never => {
    throw new AccountingError('MONTH_NOT_PUT_BACK', {
      key: `error.MONTH_NOT_PUT_BACK.${why}`,
      params: { entry: mirror.entry_number, original: first.entry_number },
    });
  };
  if (!place.rows[0]?.whole || place.rows[0].taken) refuse('posted_again');
  if (run.table !== 'prepaid_amortization_schedules') return;
  const cancelled = await client.query(
    `SELECT 1 FROM prepaid_expenses pe
       JOIN ai_drafts d ON d.entity_id = pe.entity_id AND d.status = 'approved' AND d.ai_model = $3
        AND d.payload->>'reference' = $4
       JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = pe.entity_id
      WHERE pe.id = $1 AND pe.entity_id = $2 AND pe.status = 'cancelled' AND ${entryStands('je')}`,
    [first.source_id, mirror.entity_id, SCHEDULE_CANCELLATION_PRODUCER, cancellationReference(first.source_id)]
  );
  if (cancelled.rows.length > 0) refuse('cancelled');
}
