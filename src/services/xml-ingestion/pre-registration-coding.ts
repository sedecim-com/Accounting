import { query, withTransaction } from '../../database/connection.js';
import { requireIdsOfEntity } from '../../database/scope.js';
import { AccountingError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import type { LineWithSuggestion } from './pre-registration-service.js';

// ============================================================
// ING-2 · #319 (MNE-001-030) — CODING A CFDI BY HAND.
//
// Without a model, or after it failed, a pre-registration sits in the inbox
// with lines nobody assigned an account to, and `bill inbox run` refuses it
// with «Line N: no account assigned». Until now the only way to code it was
// the REST PATCH. This is the terminal's way: it writes the account (and the
// cost center) on the pre-registration and nothing else. The ledger is
// reached through two doors, neither of them here: `bill inbox run` →
// processToAccounting for a received CFDI, and postIssuedCfdiByHand for an
// issued one (MNE-001-417), which reads this coding as its revenue accounts.
// ============================================================

/** The states a pre-registration can be coded in: before it is posted, never while it posts. */
export const CODABLE_STATUSES = ['draft', 'ready', 'error'] as const;

export const PRE_REGISTRATION_NOT_CODABLE = 'PRE_REGISTRATION_NOT_CODABLE';

export interface PreRegistrationCoding {
  /** The account every line without its own posts to, ahead of any suggestion (MNE-001-552). */
  defaultAccountId?: string;
  /** One line's own coding. */
  line?: { lineNumber: number; accountId?: string; costCenterId?: string };
}

// The guard, shared by the read and the write: no bill, no entry, and no AI
// draft of the same CFDI waiting for review or already approved — coding it
// here too would put the same expense in the ledger twice.
const CODABLE = `
  pr.id = $1 AND pr.entity_id = $2
  AND pr.status = ANY($3::text[])
  AND pr.bill_id IS NULL AND pr.journal_entry_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM ai_drafts d
     WHERE d.pre_registration_id = pr.id AND d.entity_id = pr.entity_id
       AND d.status IN ('pending_review', 'approved'))`;

/**
 * An approval is of the vendor, the accounts and the lines it was given for.
 * The assignments that return it to pending, clearing who gave it and when,
 * where `changed` (SQL over the row as it stood) says that one of them moves.
 */
export function withdrawApprovalIf(changed: string): string {
  const withdrawn = `approval_status = 'approved' AND (${changed})`;
  return `approval_status = CASE WHEN ${withdrawn} THEN 'pending' ELSE approval_status END,
              approved_by = CASE WHEN ${withdrawn} THEN NULL ELSE approved_by END,
              approved_at = CASE WHEN ${withdrawn} THEN NULL ELSE approved_at END`;
}

export interface PreRegistrationPatch {
  vendor_id?: string | null;
  default_account_id?: string | null;
  due_date?: string | null;
  notes?: string | null;
  tags?: string[];
  lines?: Array<Record<string, unknown>>;
}

/** The parts of a pre-registration an approval is given for. */
const APPROVED_PARTS: readonly string[] = ['vendor_id', 'default_account_id', 'lines'];

/**
 * What `PATCH /v1/pre-registrations/:id` changes: only while the document is
 * open to work, with a vendor and accounts of its entity.
 */
export async function editPreRegistration(
  entityId: string,
  preRegistrationId: string,
  patch: PreRegistrationPatch
): Promise<Record<string, unknown>> {
  const json = (value: unknown): string | undefined => (value === undefined ? undefined : JSON.stringify(value));
  const columns: Array<{ name: string; value: unknown; type: string }> = [
    { name: 'vendor_id', value: patch.vendor_id, type: 'uuid' },
    { name: 'default_account_id', value: patch.default_account_id, type: 'uuid' },
    { name: 'due_date', value: patch.due_date, type: 'date' },
    { name: 'notes', value: patch.notes, type: 'text' },
    { name: 'tags', value: json(patch.tags), type: 'jsonb' },
    { name: 'lines', value: json(patch.lines), type: 'jsonb' },
  ];
  const given = columns.filter((c) => c.value !== undefined).map((c, i) => ({ ...c, sql: `$${i + 4}::${c.type}` }));
  if (given.length === 0) throw new ValidationError('No valid fields to update');
  const changed = given.filter((c) => APPROVED_PARTS.includes(c.name)).map((c) => `${c.name} IS DISTINCT FROM ${c.sql}`);
  const sets = [
    ...given.map((c) => `${c.name} = ${c.sql}`),
    ...(changed.length > 0 ? [withdrawApprovalIf(changed.join(' OR '))] : []),
    'updated_at = NOW()',
  ];

  return withTransaction(async (client) => {
    const current = await client.query<{ status: string }>(
      'SELECT status FROM pre_registrations WHERE id = $1 AND entity_id = $2 FOR UPDATE',
      [preRegistrationId, entityId]
    );
    if (current.rows.length === 0) throw new NotFoundError('Pre-Registration', preRegistrationId);
    await requireIdsOfEntity('vendors', [patch.vendor_id], entityId, client);
    const accounts = (patch.lines ?? []).flatMap((l) => [l.account_id, l.suggested_account_id]);
    await requireIdsOfEntity('accounts', [patch.default_account_id, ...accounts], entityId, client);

    const updated = await client.query<Record<string, unknown>>(
      `UPDATE pre_registrations SET ${sets.join(', ')}
        WHERE id = $1 AND entity_id = $2 AND status = ANY($3::text[])
        RETURNING *`,
      [preRegistrationId, entityId, [...CODABLE_STATUSES], ...given.map((c) => c.value)]
    );
    if (updated.rowCount !== 1) {
      throw new ConflictError({ key: 'inbox.edit.not_open', params: { id: preRegistrationId, status: current.rows[0].status } });
    }
    return updated.rows[0];
  });
}

/**
 * Rejects one pre-registration of the entity that is neither posted nor
 * already rejected, and closes the approval it was waiting for, so it leaves
 * the list of documents pending a signature. A second rejection would append
 * a second note and answer that it did something. `note` joins its notes.
 * Answers null, and writes nothing, when its state does not admit it.
 *
 * The one statement of `bill inbox run --action reject`, of
 * `POST /v1/pre-registrations/:id/reject` and of `/bulk`.
 */
export async function rejectPreRegistration(
  entityId: string,
  preRegistrationId: string,
  note: string
): Promise<Record<string, unknown> | null> {
  const rejected = await query<Record<string, unknown>>(
    `UPDATE pre_registrations
        SET status = 'rejected',
            notes = COALESCE(notes, '') || $1,
            approval_status = CASE
              WHEN requires_approval AND approval_status = 'pending' THEN 'rejected'
              ELSE approval_status END
      WHERE id = $2 AND entity_id = $3
        AND status NOT IN ('completed', 'rejected')
      RETURNING *`,
    [note, preRegistrationId, entityId]
  );
  if (rejected.rowCount === 1) return rejected.rows[0];
  const own = await query('SELECT 1 FROM pre_registrations WHERE id = $1 AND entity_id = $2', [preRegistrationId, entityId]);
  if (own.rows.length === 0) throw new NotFoundError('Pre-Registration', preRegistrationId);
  return null;
}

export async function codePreRegistration(
  entityId: string,
  preRegistrationId: string,
  coding: PreRegistrationCoding
): Promise<Record<string, unknown>> {
  const { defaultAccountId, line } = coding;
  if (!defaultAccountId && !line?.accountId && !line?.costCenterId) {
    throw new ValidationError('Nothing to code: pass an account, or a line with an account or a cost center.');
  }

  return withTransaction(async (client) => {
    const current = await client.query<Record<string, unknown>>(
      `SELECT pr.* FROM pre_registrations pr WHERE pr.id = $1 AND pr.entity_id = $2 FOR UPDATE`,
      [preRegistrationId, entityId]
    );
    if (current.rows.length === 0) throw new NotFoundError('Pre-registration', preRegistrationId);
    const pre = current.rows[0];

    // An account of another entity, a header or an inactive one would only
    // fail later, at posting time, with the pre-registration already in error.
    const accountIds = [defaultAccountId, line?.accountId].filter((a): a is string => !!a);
    if (accountIds.length > 0) {
      const postable = await client.query<{ id: string }>(
        `SELECT id FROM accounts
          WHERE id = ANY($1::uuid[]) AND entity_id = $2 AND is_header = false AND is_active = true`,
        [accountIds, entityId]
      );
      const found = new Set(postable.rows.map((r) => r.id));
      const bad = accountIds.find((a) => !found.has(a));
      if (bad) throw new ValidationError(`Account ${bad} is not a postable account of this entity (header or inactive).`, 'account');
    }

    const lines = (pre.lines ?? []) as LineWithSuggestion[];
    if (line) {
      const target = lines.find((l) => Number(l.line_number) === line.lineNumber);
      if (!target) {
        throw new NotFoundError('Pre-registration line', `${preRegistrationId} line ${line.lineNumber}`);
      }
      if (line.accountId) target.account_id = line.accountId;
      if (line.costCenterId) target.cost_center_id = line.costCenterId;
    }

    // `account_mapping_method = 'manual'` is the trace of who decided: a
    // person at the terminal, not a rule and not the model.
    const updated = await client.query<Record<string, unknown>>(
      `UPDATE pre_registrations pr
          SET lines = $4::jsonb,
              default_account_id = COALESCE($5::uuid, pr.default_account_id),
              account_mapping_method = 'manual',
              ${withdrawApprovalIf('lines IS DISTINCT FROM $4::jsonb OR default_account_id IS DISTINCT FROM COALESCE($5::uuid, default_account_id)')},
              updated_at = NOW()
        WHERE ${CODABLE}
        RETURNING pr.*`,
      [preRegistrationId, entityId, [...CODABLE_STATUSES], JSON.stringify(lines), defaultAccountId ?? null]
    );
    if (updated.rowCount !== 1) {
      throw new AccountingError(
        PRE_REGISTRATION_NOT_CODABLE,
        `Pre-registration ${preRegistrationId} is "${String(pre.status)}"` +
          (pre.bill_id ? ', already a bill' : '') +
          ': only one in draft, ready or error, with no bill, no entry and no AI draft in review ' +
          'or approved, can be coded.'
      );
    }
    return updated.rows[0];
  });
}
