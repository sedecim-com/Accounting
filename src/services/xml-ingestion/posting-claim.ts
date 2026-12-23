import type pg from 'pg';
import { query } from '../../database/connection.js';
import { ConflictError, NotFoundError } from '../../utils/errors.js';
import { LIVE_BILLS } from './voided-bill-cfdi.js';

// ============================================================
// THE CLAIM OF A POSTING (MNE-001-527)
//
// A pre-registration posts once, while it is open, inside its entity. One
// guarded UPDATE takes it to `processing` and returns the row as it stands;
// the posting closes it only while it still holds that claim.
//
// THE CLAIM IS `updated_at`, as the taking wrote it. A run that lost it finds
// no row to close. The close of a bill runs inside the bill's own transaction,
// so that run undoes its bill and its entry. A payment receipt and a credit
// note post in their own transactions and recognise what they already posted,
// so for them a second run finds the first one's entry and returns it.
//
// A ROW LEFT IN `processing` is taken again after 15 minutes, unless a live
// bill already carries its CFDI. The wait does not prove that the first run
// ended; the claim is what keeps the two from both standing.
//
// NOTE: no row lock is held while posting. The classifier writes its warnings
// on the same row from another connection, and would wait for it.
// ============================================================

/** The document types `processToAccounting` posts. */
export const POSTED_TYPES: readonly unknown[] = ['bill', 'payment', 'credit_note'];

export interface PostingClaim {
  /** The row as it stood when it was taken. */
  row: Record<string, unknown>;
  /** `updated_at` in full precision, which a `Date` does not keep. */
  token: string;
}

type Db = Pick<pg.PoolClient, 'query'>;

/** Takes one pre-registration of the entity for one posting, or refuses by key with nothing written. */
export async function claimForPosting(preReg: Record<string, unknown>): Promise<PostingClaim> {
  const claimed = await query<Record<string, unknown> & { claim_token: string }>(
    `UPDATE pre_registrations p SET status = 'processing', updated_at = NOW()
      WHERE p.id = $1 AND p.entity_id = $2 AND p.bill_id IS NULL
        AND (p.requires_approval IS NOT TRUE OR p.approval_status = 'approved')
        AND (p.status IN ('draft', 'ready', 'error')
             OR (p.status = 'processing' AND p.updated_at < NOW() - interval '15 minutes'
                 AND (p.document_type <> 'bill'
                      OR EXISTS (SELECT 1 FROM xml_documents x
                                  WHERE x.id = p.xml_document_id AND x.entity_id = p.entity_id AND ${LIVE_BILLS} IS NULL))))
      RETURNING p.*, p.updated_at::text AS claim_token`,
    [preReg.id, preReg.entity_id]
  );
  if (claimed.rowCount !== 1) throw await notProcessable(preReg);
  const { claim_token: token, ...row } = claimed.rows[0];
  return { row, token };
}

/** Whether the error says that this run did not hold the row: it waits, and nothing failed. */
export const rowNotHeld = (err: unknown): boolean =>
  err instanceof ConflictError && err.messageKey?.key.startsWith('inbox.process.') === true;

/** Closes a claimed row with what it produced, and its XML and its trail. Refuses when the claim was lost. */
export async function closePosting(
  db: Db,
  claim: PostingClaim,
  userId: string,
  result: { billId?: string; paymentId?: string; entryId?: string }
): Promise<void> {
  const { id, entity_id: entityId, xml_document_id: xmlId } = claim.row;
  const closed = await db.query(
    `UPDATE pre_registrations SET
       status = 'completed', result_type = $4, result_id = $5,
       bill_id = $6, journal_entry_id = $7, processed_at = NOW(), processed_by = $8
      WHERE id = $1 AND entity_id = $2 AND status = 'processing' AND updated_at = $3::timestamptz`,
    [
      id, entityId, claim.token,
      result.billId ? 'bill' : result.paymentId ? 'payment' : 'journal_entry',
      result.billId ?? result.paymentId ?? result.entryId ?? null,
      result.billId ?? null, result.entryId ?? null, userId,
    ]
  );
  if (closed.rowCount !== 1) throw new ConflictError({ key: 'inbox.process.taken_over', params: { id: String(id) } });

  // NOTE: no rowCount check on the next two: a row captured by hand has no XML, and a receipt has no trail.
  await db.query(
    `UPDATE xml_documents SET processing_status = 'completed' WHERE id = $1 AND entity_id = $2`,
    [xmlId, entityId]
  );
  // F02: the classifier's trail closes with the entry it produced.
  if (result.entryId) {
    await db.query(
      `UPDATE cfdi_classifications cc
          SET journal_entry_id = $1, status = 'posted', updated_at = NOW()
         FROM xml_documents xd
        WHERE xd.id = $2 AND xd.entity_id = $3 AND cc.entity_id = xd.entity_id AND lower(cc.cfdi_uuid) = lower(xd.cfdi_uuid)`,
      [result.entryId, xmlId, entityId]
    );
  }
}

/** Leaves a claimed row with the reason its posting failed. A row another run holds, or closed, stays as it is. */
export async function failPosting(claim: PostingClaim, reason: string, needsDecision: boolean): Promise<void> {
  await query(
    `UPDATE pre_registrations SET status = $4, validation_status = $5, error_message = $6, error_details = $7::jsonb
      WHERE id = $1 AND entity_id = $2 AND status = 'processing' AND updated_at = $3::timestamptz`,
    [
      claim.row.id, claim.row.entity_id, claim.token,
      needsDecision ? 'draft' : 'error', needsDecision ? 'needs_review' : 'invalid',
      reason, JSON.stringify({ motivo: reason }),
    ]
  );
}

/**
 * Why `claimForPosting` did not take a row, read after the refused claim so it
 * names what stands now. The CFDI of a voided bill is taken only by
 * `reprocessVoidedBill`. A row of another entity, or none, is not found.
 */
async function notProcessable(preReg: Record<string, unknown>): Promise<Error> {
  const id = String(preReg.id);
  const { rows: [found] } = await query<{
    status: string; bill: string | null; bill_status: string | null; held: boolean; approval: string | null; uuid: string | null; live: string | null;
  }>(
    `SELECT p.status, b.bill_number AS bill, b.status AS bill_status,
            (p.requires_approval IS TRUE AND p.approval_status IS DISTINCT FROM 'approved') AS held, p.approval_status AS approval,
            x.cfdi_uuid AS uuid, CASE WHEN p.document_type = 'bill' THEN ${LIVE_BILLS} END AS live
       FROM pre_registrations p
       LEFT JOIN bills b ON b.id = p.bill_id AND b.entity_id = p.entity_id
       LEFT JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
      WHERE p.id = $1 AND p.entity_id = $2`,
    [id, preReg.entity_id]
  );
  if (!found) return new NotFoundError('Pre-Registration', id);
  if (found.status !== 'completed' && found.bill_status === 'void') {
    return new ConflictError({ key: 'inbox.process.voided_bill', params: { bill: String(found.bill), id } });
  }
  if (found.status === 'completed' || found.bill) {
    return new ConflictError({ key: 'inbox.process.completed', params: { id } });
  }
  if (['rejected', 'duplicate', 'validating', 'queued'].includes(found.status)) {
    return new ConflictError({ key: 'inbox.process.not_open', params: { id, status: found.status } });
  }
  if (found.held) {
    return new ConflictError({ key: 'inbox.process.needs_approval', params: { id, state: found.approval ?? 'pending' } });
  }
  if (found.status === 'processing' && found.live) {
    return new ConflictError({ key: 'inbox.reprocess.live_bill', params: { uuid: String(found.uuid), bills: found.live } });
  }
  return new ConflictError({ key: 'inbox.process.in_progress', params: { id } });
}
