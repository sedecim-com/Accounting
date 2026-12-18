import type { JournalEntry } from '../../types/index.js';

// ============================================================
// MNE-001-643 (#593) · WHAT MAKES AN ENTRY AN ENGINE'S
//
// `allow_manual_entries = false` closes an account (receivables, payables,
// VAT) to entries a person writes, and leaves it open to the engines that
// post there by design: the invoice, the payment, the payroll run, the
// close. Which of the two an entry is used to be decided by its
// `entry_type`, and `entry_type` travels in the body of
// `POST /v1/journal-entries`: a client typed `auto_invoice` and posted by
// hand to a closed account, with a null `source_type`.
//
// The mark is now the one no request can write. `source_type` is set only
// by the engine that calls `createJournalEntry` (neither the REST route nor
// the CLI pass one), and `is_reversal` only by `reverseJournalEntry`; the
// maker-checker (`autorizarPosteo`, posting.ts) already exempts by the same
// two marks. The declared type no longer exempts anything.
//
// Two sources are set by an engine and still carry lines a person or the
// agent wrote: an imported batch of hand entries and an approved AI draft
// with no document behind it. They count as manual, as they always did.
// ============================================================

/** Sources whose lines a person or the agent wrote, not an engine. */
export const HAND_WRITTEN_SOURCES: ReadonlySet<string> = new Set(['import_batch', 'ai_draft']);

/**
 * Whether an engine computed the entry: a source an engine sets that is not
 * hand-written, or the mirror of a reversal (NIF B-1: a correction is made by
 * reversal, and the mirror's lines are the original's, crossed).
 */
export function isEngineEntry(entry: Pick<JournalEntry, 'source_type' | 'is_reversal'>): boolean {
  if (entry.is_reversal) return true;
  return entry.source_type != null && !HAND_WRITTEN_SOURCES.has(entry.source_type);
}
