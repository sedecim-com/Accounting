import type pg from 'pg';
import { AccountingError } from '../../utils/errors.js';
import type { JournalEntry } from '../../types/index.js';
import { entriesOfMonth } from './instalment-state.js';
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
// The same when another entry holds the month, or when the schedule was
// cancelled and what it had left went out with the cancellation; and when the
// asset was disposed of, with the depreciation it had then.
//
// An entry its month still holds, returned by a later date, or holds with the
// wrong sign, is put back even with its row gone: until that entry is reversed
// again its schedule is `unproven` and no run posts (instalment-state.ts).
// Refused, there would be no way to correct it.
// ============================================================

/**
 * Before `entry` is reversed: takes the lock of the instalment its chain
 * charges, so a run of the month waits for this and this for it, and refuses
 * the reversal of a mirror that would put back an instalment whose place is taken.
 */
export async function refuseReturnOfReplacedInstalment(client: pg.PoolClient, entry: JournalEntry): Promise<void> {
  const chain = await client.query<{ id: string; entry_number: string; source_type: string | null; source_id: string | null; fiscal_period_id: string; mirrors: number }>(
    `WITH RECURSIVE chain AS (
       SELECT $1::uuid AS id, 0 AS mirrors
       UNION ALL
       SELECT m.reverses_entry_id, chain.mirrors + 1
         FROM chain JOIN journal_entries m ON m.id = chain.id AND m.entity_id = $2
        WHERE m.reverses_entry_id IS NOT NULL
     )
     SELECT je.id, je.entry_number, je.source_type, je.source_id, je.fiscal_period_id, chain.mirrors
       FROM chain JOIN journal_entries je ON je.id = chain.id AND je.entity_id = $2
      WHERE je.reverses_entry_id IS NULL`,
    [entry.id, entry.entity_id]
  );
  const first = chain.rows[0];
  const run = first?.source_type ? ROWS_OF_A_RUN[first.source_type] : undefined;
  if (!run || !first.source_id) return;
  // Before the number of the new entry is taken, in the order a run takes them.
  await client.query(run.lock, [first.source_id, entry.entity_id]);
  // With an even number of mirrors the entry stands, and this one takes it out.
  if (first.mirrors % 2 === 0) return;

  const roots = await entriesOfMonth(first.source_type as string, entry.entity_id, first.fiscal_period_id, {
    client, ...(first.source_type === 'benefit_provision' ? {} : { subject: first.source_id }),
  });
  const own = roots.filter((r) => r.id === first.id);
  const whole = own.every((r) => r.recorded);
  // One entry of the benefit accrual is of many employees: the ones of its rows, or any when a row is missing.
  const others = roots.filter((r) => r.of_month && r.id !== first.id &&
    (!whole || r.subject === first.source_id || own.some((o) => o.subject === r.subject)));
  const refuse = (why: 'posted_again' | 'cancelled' | 'disposed'): never => {
    throw new AccountingError('MONTH_NOT_PUT_BACK', {
      key: `error.MONTH_NOT_PUT_BACK.${why}`,
      params: { entry: entry.entry_number, original: first.entry_number },
    });
  };
  const heldApart = own.some((r) => r.net !== 0);
  if (others.some((r) => r.stands) || (!heldApart && (!whole || others.some((r) => r.net > 0)))) refuse('posted_again');
  if (run.table === 'depreciation_schedules') {
    const disposed = await client.query(
      `SELECT 1 FROM fixed_assets WHERE id = $1 AND entity_id = $2 AND status = 'disposed'`, [first.source_id, entry.entity_id]
    );
    if (disposed.rows.length > 0) refuse('disposed');
  }
  if (run.table !== 'prepaid_amortization_schedules') return;
  const cancelled = await client.query(
    `SELECT 1 FROM prepaid_expenses pe
       JOIN ai_drafts d ON d.entity_id = pe.entity_id AND d.status = 'approved' AND d.ai_model = $3
        AND d.payload->>'reference' = $4
       JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = pe.entity_id
      WHERE pe.id = $1 AND pe.entity_id = $2 AND pe.status = 'cancelled' AND ${entryStands('je')}`,
    [first.source_id, entry.entity_id, SCHEDULE_CANCELLATION_PRODUCER, cancellationReference(first.source_id)]
  );
  if (cancelled.rows.length > 0) refuse('cancelled');
}
