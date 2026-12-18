import type pg from 'pg';
import { getPolicy } from '../policy/policy-service.js';
import { AccountingError, ErrorCodes } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';
import type { JournalEntry } from '../../types/index.js';

// ============================================================
// MNE-001-868 (#1068) · WHAT A SOFT-CLOSED PERIOD TAKES
//
// A soft close says the month passed its checklist. Until this key, it
// refused nothing: any entry posted into it with a warning nobody saw at
// `entry post`, and the checklist kept describing a month that had changed
// after it. NIF A-1 (chapter 20, accrual, and the close control the
// validation manual names for `periodStatus`) wants the month's figures to be
// the ones that were reviewed. What still belongs there after the cut is a
// question for the firm, so it is the panel key `soft_close_posting`:
//
// - `adjustments_and_engines` (default): an entry typed adjusting or closing,
//   and an entry an engine of the system computed, post; anything else a
//   person wrote is refused, naming the period, the key and the remedy.
// - `anything_with_warning`: what the system did before this key.
// - `nothing`: nothing posts until the period is reopened.
//
// hard_close, locked and the future-period warning are not decided here.
// ============================================================

export const SOFT_CLOSE_POSTING_KEY = 'soft_close_posting';

/**
 * The source of the seal's own entries: the year-end sweep that
 * `hardClosePeriod` posts into the period it seals (period-close.ts names this
 * source as its constant for the close). They are the hard close itself, not a posting after the
 * cut, so no answer of the key refuses them: with `nothing` a year could
 * never be sealed otherwise.
 */
export const PERIOD_CLOSE_SOURCE = 'period_close';

/**
 * Sources whose lines a person or the agent wrote, not an engine: an imported
 * batch of hand entries, and an AI draft a person approved. A source is
 * otherwise the mark an engine leaves (posting.ts, `autorizarPosteo`: only the
 * engine sets `source_type`, never the body of a request), so every other one
 * counts as engine-originated.
 */
const HAND_WRITTEN_SOURCES: ReadonlySet<string> = new Set(['import_batch', 'ai_draft']);

/** The entry types a person may still post into a soft-closed period under the default. */
const ADJUSTMENT_TYPES: ReadonlySet<string> = new Set(['adjusting', 'closing']);

export type SoftCloseVerdict = 'admit' | 'admit_with_warning' | 'refuse';

type Postable = Pick<JournalEntry, 'entry_type' | 'source_type' | 'is_reversal'>;

/**
 * Whether an engine computed the entry: a source an engine sets, or the
 * mirror of a reversal (NIF B-1: a correction is made by reversal, and the
 * mirror's lines are the original's, crossed; nobody chooses them).
 */
export function isEngineEntry(entry: Postable): boolean {
  if (entry.is_reversal) return true;
  return entry.source_type != null && !HAND_WRITTEN_SOURCES.has(entry.source_type);
}

/**
 * The rule, apart and without a database. An unknown value falls on the
 * default, the conservative one, and says so once in the log.
 */
export function softCloseVerdict(policyValue: string, entry: Postable): SoftCloseVerdict {
  if (entry.source_type === PERIOD_CLOSE_SOURCE) return 'admit';
  if (policyValue === 'anything_with_warning') return 'admit_with_warning';
  if (policyValue === 'nothing') return 'refuse';
  if (policyValue !== 'adjustments_and_engines') {
    logger.warn(
      `The policy ${SOFT_CLOSE_POSTING_KEY} has the value "${policyValue}", which is none of its options. ` +
        `Using "adjustments_and_engines", the conservative one. Check the panel: mnemosine pending define ${SOFT_CLOSE_POSTING_KEY}`
    );
  }
  return ADJUSTMENT_TYPES.has(entry.entry_type) || isEngineEntry(entry) ? 'admit' : 'refuse';
}

/** The reader of `soft_close_posting` (ADR-0006: a key and its reader land together). */
export async function readSoftClosePosting(
  ctx: { tenantId: string; entityId: string },
  client?: pg.PoolClient
): Promise<string> {
  return (await getPolicy(ctx, 'soft_close_posting', client)).value;
}

/** The keyed refusal: it names the period, the key with its value and the remedy. */
export function softCloseRefusal(
  period: string,
  policyValue: string,
  entry: Postable
): { key: 'error.PERIOD_CLOSED.soft_close'; params: Record<string, string> } {
  return {
    key: 'error.PERIOD_CLOSED.soft_close',
    params: {
      period,
      policy: SOFT_CLOSE_POSTING_KEY,
      value: policyValue === 'nothing' ? 'nothing' : 'adjustments_and_engines',
      type: entry.entry_type,
    },
  };
}

/**
 * Reads the key and refuses the entry when the period is soft-closed and the
 * answer does not take it. Returns the verdict, so the caller that also warns
 * (validation) can tell the two admissions apart.
 */
export async function judgeSoftClosedPosting(
  ctx: { tenantId: string; entityId: string },
  period: { status: string; period_name: string },
  entry: Postable,
  client?: pg.PoolClient
): Promise<SoftCloseVerdict> {
  if (period.status !== 'soft_close') return 'admit';
  const value = await readSoftClosePosting(ctx, client);
  const verdict = softCloseVerdict(value, entry);
  if (verdict === 'refuse') {
    throw new AccountingError(ErrorCodes.PERIOD_CLOSED, softCloseRefusal(period.period_name, value, entry));
  }
  return verdict;
}
