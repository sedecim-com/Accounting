import type pg from 'pg';
import Decimal from 'decimal.js';
import { ConflictError, NotFoundError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { amountToPost } from './amortization-math.js';
import { requireProvenCharges } from './instalment-state.js';
import { DEVENGADO_VIGENTE, type PrepaidKind } from './prepaid-service.js';

// ============================================================
// MNE-001-888 (#111) · A SCHEDULE ENDS WHEN ITS CANCELLATION IS APPROVED,
// NOT WHEN IT IS PROPOSED.
//
// `prepaid cancel` and `deferred-revenue cancel` leave a draft in `mnemosine
// review` for what the ledger still holds of the schedule; the schedule keeps
// running as it was. When a person approves that draft, `draft-service` posts
// its entry and calls `closeCancelledSchedule` in the same transaction, as it
// closes a disposed asset (asset-disposal-link.ts): the schedule becomes
// `cancelled`, and every reader of the register already leaves a cancelled
// schedule out (the run's list and its INSERT, the close box, the backing,
// the gap). This module holds what both sides agree on, so the draft service
// needs no import of the proposing service that imports it. That includes the
// proof of what was charged (MNE-001-1433): it is asked when the cancellation
// is proposed, and again when it is approved.
// ============================================================

/** What `ai_drafts.ai_model` says produced a cancellation draft. The agent cannot set it. */
export const SCHEDULE_CANCELLATION_PRODUCER = 'mnemosine/schedule-cancellation';

/** The reference that ties a cancellation draft, and its entry, to its schedule. */
export function cancellationReference(scheduleId: string): string {
  return `schedule-cancel:${scheduleId}`;
}

const REFERENCE_RE = /^schedule-cancel:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The schedule a draft cancels, or null. The producer AND the reference must say so. */
export function scheduleOfCancellationDraft(draft: { ai_model: string; payload: { reference?: string } }): string | null {
  if (draft.ai_model !== SCHEDULE_CANCELLATION_PRODUCER) return null;
  return REFERENCE_RE.exec(draft.payload.reference ?? '')?.[1] ?? null;
}

/**
 * What the cancellation takes out of the balance account: the total less what
 * the ledger backs as run (the live rows), cut down to the cent as the run
 * cuts its last month (`amountToPost`, MNE-001-862). The draft and its
 * approval read it here, so the two cannot disagree.
 */
export function cancellationRemainder(total: Decimal.Value, postedToDate: Decimal.Value): Decimal {
  const left = new Decimal(total).minus(postedToDate);
  return amountToPost(left, left);
}

export interface LockedSchedule {
  id: string;
  kind: PrepaidKind;
  description: string;
  status: string;
  total: string;
  /** What the ledger backs as run so far: the sum of the live rows. */
  posted: string;
  /** The code of the balance account (1160 or 2158) and of the result account it runs to. */
  balance_code: string;
  result_code: string;
}

/**
 * The schedule, locked, in its entity, with what the ledger backs and its two
 * account codes. The id is compared as text, so a reference that is no uuid
 * finds nothing instead of failing the cast.
 *
 * MNE-001-1433 · Locked by one statement and read by the next: one that waits
 * for a lock goes on with what it saw before the wait, so the reversal it
 * waited for would be missing from `posted`.
 */
export async function lockSchedule(
  client: pg.PoolClient,
  entityId: string,
  scheduleId: string
): Promise<LockedSchedule | null> {
  const locked = await client.query<{ id: string }>(
    'SELECT id FROM prepaid_expenses WHERE id::text = lower($1) AND entity_id = $2 FOR UPDATE',
    [scheduleId.trim(), entityId]
  );
  if (!locked.rows[0]) return null;
  const r = await client.query<LockedSchedule>(
    `SELECT pe.id, pe.kind, pe.description, pe.status, pe.total_amount::text AS total,
            (${DEVENGADO_VIGENTE})::text AS posted,
            ba.code AS balance_code, ra.code AS result_code
       FROM prepaid_expenses pe
       JOIN accounts ba ON ba.id = pe.prepaid_account_id AND ba.entity_id = pe.entity_id
       JOIN accounts ra ON ra.id = pe.expense_account_id AND ra.entity_id = pe.entity_id
      WHERE pe.id = $1 AND pe.entity_id = $2`,
    [locked.rows[0].id, entityId]
  );
  return r.rows[0] ?? null;
}

/**
 * CONTRACT (MNE-001-1433): refuses to end a schedule while an entry stands that
 * no row of it records. The remainder is the total less the rows, so what that
 * entry took would leave the balance account twice. Asked under the lock of
 * `lockSchedule`, by the proposal and by its approval.
 */
export async function requireProvenSchedule(client: pg.PoolClient, entityId: string, s: Pick<LockedSchedule, 'id' | 'kind'>): Promise<void> {
  await requireProvenCharges(client, s.kind === 'deferred_revenue' ? 'deferred_revenue_recognition' : 'prepaid_amortization', entityId, s.id);
}

interface ApprovedCancellation {
  scheduleId: string;
  tenantId: string;
  entityId: string;
  userId: string;
  entryNumber: string;
  /** The day of the cancellation: the entry date of the draft as it was proposed. */
  proposedDate: string;
  /** What the person who proposed it wrote as the reason. */
  reason: string | null;
  /** What is about to post. */
  approved: { entry_date: string; lines: Array<{ account_code: string; debit?: number | null; credit?: number | null }> };
}

/**
 * Leaves the schedule `cancelled`, with an audit row of the change.
 *
 * The draft is checked against the schedule as it is NOW, under its lock: it
 * must take out of the balance account exactly what the ledger still holds of
 * it. A month run after the draft was proposed makes it stale, and the
 * approval rolls back: reject it and cancel again. A correction may change
 * where the remainder goes; not how much leaves the balance account, nor the
 * day.
 *
 * An entry put back meanwhile that no row records leaves the remainder as it
 * was, so the amount does not tell: the proof is asked again (MNE-001-1433).
 */
export async function closeCancelledSchedule(client: pg.PoolClient, c: ApprovedCancellation): Promise<void> {
  const s = await lockSchedule(client, c.entityId, c.scheduleId);
  if (!s) throw new NotFoundError('Schedule', c.scheduleId);

  await requireProvenSchedule(client, c.entityId, s);
  const remainder = cancellationRemainder(s.total, s.posted);
  // A prepaid's asset leaves by its credit; a contract liability by its debit.
  const leaves = c.approved.lines
    .filter((l) => l.account_code === s.balance_code)
    .reduce(
      (sum, l) =>
        s.kind === 'deferred_revenue'
          ? sum.plus(l.debit ?? 0).minus(l.credit ?? 0)
          : sum.plus(l.credit ?? 0).minus(l.debit ?? 0),
      new Decimal(0)
    );
  if (s.status === 'cancelled' || c.approved.entry_date !== c.proposedDate || !leaves.equals(remainder)) {
    throw new ConflictError({
      key: 'error.RESOURCE_ALREADY_EXISTS.accrual_schedule.cancel_draft_stale',
      params: { schedule: s.description, remainder: remainder.toFixed(2) },
    });
  }

  const updated = await client.query(
    `UPDATE prepaid_expenses SET status = 'cancelled', updated_at = NOW()
      WHERE id = $1 AND entity_id = $2 AND status = $3`,
    [s.id, c.entityId, s.status]
  );
  if (updated.rowCount !== 1) throw new NotFoundError('Schedule', c.scheduleId);

  await registrarAuditoria(client, {
    tenantId: c.tenantId,
    legalEntityId: c.entityId,
    userId: c.userId,
    action: 'update',
    entityType: 'prepaid_expenses',
    entityId: s.id,
    oldValues: { status: s.status },
    newValues: { status: 'cancelled', cancelled_on: c.proposedDate, remainder: remainder.toFixed(2), entry: c.entryNumber },
    reason: c.reason,
  });
}
