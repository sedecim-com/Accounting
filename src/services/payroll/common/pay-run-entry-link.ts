import type pg from 'pg';
import { ConflictError } from '../../../utils/errors.js';
import { entityScope } from '../../../database/scope.js';
import { alcanceDeCorrida } from './alcance-nomina.js';

// ============================================================
// ONE PAY RUN, ONE LEDGER ENTRY, WHICHEVER ROAD IT TOOK (MNE-001-069, #306)
//
// A run's entry reaches the ledger either directly (`pay-run post --post`,
// REST `post-to-gl`) or as a draft approved in `mnemosine review`. Both roads
// must leave the same trace: entry_type PAYROLL, source `pay_run`/<run id>,
// reference `pay-run:<run id>`, and `pay_runs.journal_entry_id` filled. What
// both need to agree on lives here, so `draft-service` can close the link at
// approval (as it already closes a bill's or an invoice's) without importing
// the posting service that imports it.
// ============================================================

/** What `ai_drafts.ai_model` says produced a run's draft. The agent cannot set it. */
export const PAYROLL_DRAFT_PRODUCER = 'mnemosine/payroll';

/** The reference that ties an entry, and its draft, to its run. */
export function payRunReference(payRunId: string): string {
  return `pay-run:${payRunId}`;
}

/**
 * TWO REFERENCES OF ONE RUN ARE ONE, however its id was written (MNE-001-1099).
 * An id is accepted in capitals, in braces or without hyphens, and a draft kept
 * the reference as it was typed: comparing the text misses it. Both sides are
 * compared by this key; `referenceKeySql` is the same thing in SQL.
 */
export const referenceKey = (reference: string): string => reference.toLowerCase().replace(/[{}-]/g, '');
export const referenceKeySql = (expression: string): string => `translate(lower(${expression}), '{}-', '')`;

/** The run of a reference, with the id as the database writes it, or null when it is not a reference of that kind. */
function runOfReference(reference: string | undefined, referenceOf: (payRunId: string) => string): string | null {
  const prefix = referenceKey(referenceOf(''));
  const key = referenceKey(reference ?? '');
  const m = key.startsWith(prefix) ? /^(.{8})(.{4})(.{4})(.{4})(.{12})$/.exec(key.slice(prefix.length)) : null;
  return m && /^[0-9a-f]+$/.test(key.slice(prefix.length)) ? m.slice(1).join('-') : null;
}

/**
 * The run a draft books, or null when it is not a run's draft. Both the
 * producer and the reference must say so: a reference alone is free text any
 * AI-authored draft can carry.
 */
export function payRunOfDraft(draft: { ai_model: string; payload: { reference?: string } }): string | null {
  if (draft.ai_model !== PAYROLL_DRAFT_PRODUCER) return null;
  return runOfReference(draft.payload.reference, payRunReference);
}

/**
 * THE PAYMENT OF A RUN WHOSE NET WAS OWED (MNE-001-941, #1330). Under
 * `payroll_wages_recognition` = accrue_at_period_end the run's entry credits
 * the net to wages payable on the period end, and a second entry, on the pay
 * date, debits it against the bank. It is not the run's entry (that one stays
 * the only `pay-run:` and the only link), so it carries a source and a
 * reference of its own on both roads.
 */
export const PAY_RUN_PAYMENT_SOURCE = 'pay_run_payment';

export function payRunPaymentReference(payRunId: string): string {
  return `pay-run-payment:${payRunId}`;
}

/** The run whose net a draft pays, or null; producer and reference both, as `payRunOfDraft`. */
export function payRunPaymentOfDraft(draft: { ai_model: string; payload: { reference?: string } }): string | null {
  if (draft.ai_model !== PAYROLL_DRAFT_PRODUCER) return null;
  return runOfReference(draft.payload.reference, payRunPaymentReference);
}

/**
 * Links the run to its entry inside the caller's transaction. Scoped to the
 * tenant AND the entity in the same statement (AGENTS.md invariant 3), and
 * only while the run has no entry: a second link rolls the caller back.
 */
export async function linkPayRunEntry(
  client: pg.PoolClient,
  link: { payRunId: string; tenantId: string; entityId: string; journalEntryId: string }
): Promise<void> {
  const scope = alcanceDeCorrida(entityScope(link.tenantId, link.entityId), 'pay_runs.pay_period_id', 3);
  const linked = await client.query(
    `UPDATE pay_runs SET journal_entry_id = $1
      WHERE id = $2 AND ${scope.sql} AND journal_entry_id IS NULL`,
    [link.journalEntryId, link.payRunId, ...scope.valores]
  );
  if (linked.rowCount !== 1) {
    throw new ConflictError(
      `Pay run ${link.payRunId} already has an entry, or is not in this entity; nothing was written`
    );
  }
}
