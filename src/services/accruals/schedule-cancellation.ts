import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { isRealCalendarDate } from '../../utils/calendar-date.js';
import { createDraft } from '../../ai/draft-service.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { requireProvenCharges } from './instalment-state.js';
import { RENGLON_VIGENTE, type PrepaidKind } from './prepaid-service.js';
import {
  SCHEDULE_CANCELLATION_PRODUCER,
  cancellationReference,
  cancellationRemainder,
  lockSchedule,
} from './schedule-cancellation-link.js';

// ============================================================
// MNE-001-888 (#111) · `prepaid cancel` AND `deferred-revenue cancel`: A
// SCHEDULE ENDED EARLY, AS A DRAFT.
//
// Nothing wrote `cancelled`: every reader of the register left a cancelled
// schedule out, and no UPDATE set it. An insurance of 12,000.00 cancelled on
// 30 April with 4,000.00 accrued kept taking 1,000.00 to expense every month
// to December, and the run never looked at the balance again.
//
// The proposal leaves in `mnemosine review` ONE draft for what the ledger
// still holds of the schedule (the total less its live rows, at the cent):
//
//   prepaid           DR expense, or the account the person names when the
//                     premium is refunded · CR the prepaid account (1160)
//   deferred revenue  DR the contract liability (2158) · CR revenue when the
//                     remainder is recognized, or the account the person
//                     names when it is returned
//
// Whether a deferred revenue's remainder is returned or recognized is a fact
// of the contract, not a policy of the entity: it is asked every time and has
// no default and no panel key. The schedule keeps running until a person
// approves the draft; the approval leaves it `cancelled` in the same
// transaction (schedule-cancellation-link.ts), and the run then skips it.
//
// THE NORM, AS THE CORPUS CARRIES IT, in the C-5 and D-1 sections of the
// agent's manual of how each operation is booked (src/ai/docs). NIF C-5: a
// prepaid is an asset taken to results as it accrues. NIF D-1: revenue
// collected before the service is rendered is a contract liability,
// recognized as the obligation is met. The
// corpus carries no paragraph of either on a contract ended early (the
// derecognition of a prepaid that no longer gives a benefit, or of a contract
// liability that will not be rendered); the task's acceptance marks it as still
// to be checked against the official text. This draft only moves what the
// ledger holds to where the person says it goes.
//
// A live month after the month of the cancellation is refused, naming its
// entry: it would leave the remainder short by what that month took. The
// credit note to a customer, and cancelling in bulk, are not here.
// ============================================================

/** How the remainder of a deferred revenue leaves the liability. Asked, never defaulted. */
export const REMAINDER_DISPOSITIONS = ['return', 'recognize'] as const;
export type RemainderDisposition = (typeof REMAINDER_DISPOSITIONS)[number];
const isDisposition = (v: string): v is RemainderDisposition => (REMAINDER_DISPOSITIONS as readonly string[]).includes(v);

/** The subledger controls a line with no document must not touch: it opens the close's AR or AP delta. */
const CONTROL_ROLES = ['cxc', 'cxp'] as const;

export interface ScheduleCancellation {
  draft_id: string;
  schedule_id: string;
  description: string;
  kind: PrepaidKind;
  date: string;
  total: string;
  /** What the ledger backs as run, before the cancellation. */
  accrued: string;
  /** What leaves the balance account. */
  remainder: string;
  /** Where it goes: a prepaid to `expense` or `refund`; a deferred revenue `recognize` or `return`. */
  disposition: 'expense' | 'refund' | RemainderDisposition;
  /** The code of the account the remainder goes to, and of the balance account it leaves. */
  account: string;
  balance_account: string;
}

export interface CancelOptions {
  /** The caller's transaction: `--dry-run` runs the real path and rolls it back. */
  client?: pg.PoolClient;
  /** The account code the remainder goes to when it is refunded or returned. */
  refundAccount?: string;
  /** A deferred revenue's remainder: `return` or `recognize`. Required for that kind, refused for a prepaid. */
  disposition?: string;
}

type Refusal =
  | 'cancel_reason_required' | 'cancel_date_invalid' | 'cancel_already_cancelled' | 'cancel_nothing_left'
  | 'cancel_months_after' | 'cancel_draft_open' | 'cancel_disposition_required' | 'cancel_disposition_invalid'
  | 'cancel_disposition_unused' | 'cancel_refund_account_required' | 'cancel_refund_account_unused'
  | 'cancel_account_invalid';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function cancelSchedule(
  entityId: string,
  kind: PrepaidKind,
  scheduleId: string,
  date: string,
  reason: string,
  userId: string,
  opts: CancelOptions = {}
): Promise<ScheduleCancellation> {
  const refuse = (key: Refusal, params: Record<string, string> = {}, field = 'schedule'): never => {
    throw new ValidationError({ key: `error.VALIDATION_ERROR.accrual_schedule.${key}`, params: { schedule: scheduleId, ...params } }, field);
  };
  if (reason.trim() === '') refuse('cancel_reason_required', {}, 'reason');
  if (!DATE_RE.test(date) || !isRealCalendarDate(date)) refuse('cancel_date_invalid', { date }, 'date');

  const refundAccount = opts.refundAccount?.trim();
  const given = opts.disposition?.trim();
  let disposition: ScheduleCancellation['disposition'];
  if (kind === 'deferred_revenue') {
    if (given === undefined) refuse('cancel_disposition_required', {}, 'disposition');
    if (!isDisposition(given as string)) refuse('cancel_disposition_invalid', { disposition: given as string }, 'disposition');
    disposition = given as RemainderDisposition;
    if (disposition === 'return' && refundAccount === undefined) refuse('cancel_refund_account_required', {}, 'refundAccount');
    if (disposition === 'recognize' && refundAccount !== undefined) {
      refuse('cancel_refund_account_unused', { account: refundAccount }, 'refundAccount');
    }
  } else {
    if (given !== undefined) refuse('cancel_disposition_unused', { disposition: given }, 'disposition');
    disposition = refundAccount === undefined ? 'expense' : 'refund';
  }

  const run = async (client: pg.PoolClient): Promise<ScheduleCancellation> => {
    const s = await lockSchedule(client, entityId, scheduleId);
    if (!s || s.kind !== kind) {
      throw new NotFoundError(kind === 'deferred_revenue' ? 'Deferred-revenue schedule' : 'Prepaid schedule', scheduleId);
    }
    const name = { schedule: s.description };
    if (s.status === 'cancelled') refuse('cancel_already_cancelled', name);
    // CONTRACT (MNE-001-1433): the remainder is the total less the rows, so an entry no row records would go out twice.
    await requireProvenCharges(client, kind === 'deferred_revenue' ? 'deferred_revenue_recognition' : 'prepaid_amortization', entityId, s.id);
    const remainder = cancellationRemainder(s.total, s.posted);
    if (remainder.isZero()) refuse('cancel_nothing_left', { ...name, total: new Decimal(s.total).toFixed(2) });

    // A month run after the month of the cancellation took part of what is
    // cancelled: reverse it first, or the remainder is short by it.
    const after = await client.query<{ month: string }>(
      `SELECT fp.period_name || ' (' || je.entry_number || ')' AS month
         FROM prepaid_amortization_schedules s
         JOIN fiscal_periods fp ON fp.id = s.fiscal_period_id AND fp.entity_id = s.entity_id
         JOIN journal_entries je ON je.id = s.journal_entry_id
        WHERE s.prepaid_expense_id = $1 AND s.entity_id = $2 AND ${RENGLON_VIGENTE}
          AND s.amortization_date > (date_trunc('month', $3::date) + interval '1 month - 1 day')::date
        ORDER BY s.amortization_date`,
      [s.id, entityId, date]
    );
    if (after.rows.length > 0) refuse('cancel_months_after', { ...name, date, months: after.rows.map((r) => r.month).join(', ') });

    const reference = cancellationReference(s.id);
    const open = await client.query<{ id: string }>(
      `SELECT id FROM ai_drafts
        WHERE entity_id = $1 AND ai_model = $2 AND payload->>'reference' = $3 AND status = 'pending_review'`,
      [entityId, SCHEDULE_CANCELLATION_PRODUCER, reference]
    );
    if (open.rows[0]) refuse('cancel_draft_open', { ...name, draft: open.rows[0].id });

    let account = s.result_code;
    if (refundAccount !== undefined) {
      const found = await client.query<{ code: string; control: boolean }>(
        `SELECT a.code,
                EXISTS (SELECT 1 FROM account_roles r
                         WHERE r.entity_id = a.entity_id AND r.account_id = a.id
                           AND r.role = ANY($3::text[]) AND r.qualifier IS NULL) AS control
           FROM accounts a
          WHERE a.entity_id = $1 AND a.code = $2 AND a.is_active AND NOT a.is_header AND a.allow_manual_entries`,
        [entityId, refundAccount, CONTROL_ROLES]
      );
      const row = found.rows[0];
      if (!row || row.control || row.code === s.balance_code) refuse('cancel_account_invalid', { ...name, account: refundAccount }, 'refundAccount');
      account = refundAccount;
    }

    const amount = remainder.toNumber();
    const liability = kind === 'deferred_revenue';
    const lines = liability
      ? [
          { account_code: s.balance_code, debit: amount, description: 'Cancellation: the contract liability left' },
          {
            account_code: account,
            credit: amount,
            description: disposition === 'return' ? 'Cancellation: returned to the customer' : 'Cancellation: recognized as revenue',
          },
        ]
      : [
          {
            account_code: account,
            debit: amount,
            description: disposition === 'refund' ? 'Cancellation: refunded by the supplier' : 'Cancellation: the rest to expense',
          },
          { account_code: s.balance_code, credit: amount, description: 'Cancellation: the prepaid left' },
        ];

    const tenantId = await tenantDe(client, entityId);
    const what = liability ? 'deferred revenue' : 'prepaid';
    const draft = await createDraft(
      { tenantId, entityId },
      {
        payload: {
          entry_date: date,
          description: `Cancellation of ${what} ${s.description}: ${reason.trim()}`,
          reference,
          lines,
        },
        confidence: 1,
        reasoning:
          `The ${what} schedule ends on ${date}: the ${remainder.toFixed(2)} the ledger still holds of it leaves ` +
          `${s.balance_code} for ${account} (${disposition}). When this draft is approved the schedule is cancelled ` +
          'and the monthly run stops taking it.',
        model: SCHEDULE_CANCELLATION_PRODUCER,
        userRequest: reason.trim(),
      },
      client
    );

    const result: ScheduleCancellation = {
      draft_id: draft.id,
      schedule_id: s.id,
      description: s.description,
      kind,
      date,
      total: new Decimal(s.total).toFixed(2),
      accrued: new Decimal(s.posted).toFixed(2),
      remainder: remainder.toFixed(2),
      disposition,
      account,
      balance_account: s.balance_code,
    };
    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: entityId,
      userId,
      action: 'create',
      entityType: 'ai_drafts',
      entityId: draft.id,
      newValues: { ...result },
      reason: reason.trim(),
    });
    return result;
  };
  return opts.client ? run(opts.client) : withTransaction(run);
}
