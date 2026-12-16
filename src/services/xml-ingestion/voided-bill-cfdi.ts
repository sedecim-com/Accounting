import type pg from 'pg';
import { query } from '../../database/connection.js';
import { AccountingError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';

// ============================================================
// THE CFDI OF A VOIDED BILL (MNE-001-1011, #1442 from #1079)
//
// An inbox bill is born from its CFDI's pre-registration, which then reads
// `completed` with the bill on `bill_id`. MNE-001-947 measured what `bill
// void` left behind: the CFDI still `completed`, bound to the void bill, and
// no door offering it again, so a bill voided by mistake could only be
// captured again by hand.
//
// ON VOID (`freeCfdiOfVoidedBill`, inside the void's own transaction, so a
// dry run or a refused void changes nothing): the pre-registration waits for
// a person (`draft`, `needs_review`, the state the inbox already gives a CFDI
// that needs a decision), keeps the void bill on `bill_id`, says so in its
// reason, and gets an audit row with the void's reason. Its XML reads
// `pending` again. A CFDI the SAT reports cancelled goes to `rejected`
// instead: it is not offered again.
//
// THE MARK of that state is `bill_id` naming a void bill on a row that is not
// `completed`. Every door that posts a CFDI asks for `bill_id IS NULL`
// (`processToAccounting`'s claim, the retry, the AI draft, inbox coding), so
// none of them takes it. Only `claimVoidedBillCfdi` does: a person, by the
// pre-registration's id, with a reason, through `reprocessVoidedBill`.
//
// ONCE. The claim is one guarded UPDATE to `processing`, so two runs cannot
// both take it, and it refuses while any live bill of the entity carries the
// UUID. Posted, the row is `completed` with the new bill, and every door
// refuses a row that made a bill; voiding the new bill opens the same door again,
// for that bill. A failed posting puts the row back where it was.
//
// NOTE: no migration. `pre_registrations.status` and
// `xml_documents.processing_status` keep the values of 005; the state is
// told by its reason and its trail, not by a new status.
// ============================================================

/** The SAT's word on a CFDI, as migration 340 reads it: the mirror, the census, or the bill's own mark. */
const CANCELLED_AT_SAT = `(x.sat_validation_status IS NOT DISTINCT FROM 'cancelled'
    OR b.cfdi_cancellation_noted_at IS NOT NULL
    OR EXISTS (SELECT 1 FROM sat_cfdi_census c
                WHERE c.entity_id = x.entity_id AND c.cfdi_uuid::text = lower(x.cfdi_uuid) AND c.sat_status = 'cancelled'))`;

/** The live bills of the entity that carry the CFDI's UUID. */
const LIVE_BILLS = `(SELECT string_agg(l.bill_number, ', ' ORDER BY l.bill_number COLLATE "C") FROM bills l
                      WHERE l.entity_id = x.entity_id AND l.cfdi_uuid IS NOT NULL
                        AND lower(l.cfdi_uuid) = lower(x.cfdi_uuid) AND l.status NOT IN ('void', 'cancelled'))`;

export interface VoidedBill {
  tenantId: string;
  entityId: string;
  billId: string;
  /** The bill's number, as the reason and the audit row name it. */
  bill: string;
  userId: string;
  reason: string;
}

/**
 * The CFDI the voided bill came from stops reading as completed. Runs in the
 * void's transaction; a bill captured by hand has no pre-registration, and
 * then this reads one row and writes nothing.
 */
export async function freeCfdiOfVoidedBill(client: pg.PoolClient, v: VoidedBill): Promise<void> {
  const { rows } = await client.query<{ id: string; xml_document_id: string; cancelled: boolean }>(
    `SELECT p.id, p.xml_document_id, ${CANCELLED_AT_SAT} AS cancelled
       FROM pre_registrations p
       JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
       JOIN bills b ON b.id = p.bill_id AND b.entity_id = p.entity_id
      WHERE p.entity_id = $1 AND p.bill_id = $2 AND p.status = 'completed'
        FOR UPDATE OF p`,
    [v.entityId, v.billId]
  );
  for (const row of rows) {
    const status = row.cancelled ? 'rejected' : 'draft';
    // Stored as the inbox stores every reason a CFDI waits on: the English message of its keyed
    // refusal (`reasonText`). No service resolves text in a reader's language (E4.2).
    const key = row.cancelled ? 'inbox.voided_bill.cancelled' : 'inbox.voided_bill.waiting';
    const why = new AccountingError('CFDI_REQUIERE_DECISION', { key, params: { bill: v.bill, reason: v.reason, id: row.id } }).message;
    const freed = await client.query(
      `UPDATE pre_registrations
          SET status = $3, validation_status = 'needs_review', error_message = $4, error_details = $5::jsonb, updated_at = NOW()
        WHERE id = $1 AND entity_id = $2 AND status = 'completed' AND bill_id = $6`,
      [row.id, v.entityId, status, why, JSON.stringify({ motivo: why, key, voided_bill: { id: v.billId, number: v.bill } }), v.billId]
    );
    if (freed.rowCount !== 1) throw new ConflictError({ key: 'bill.void.race', params: { bill: v.bill } });
    await client.query(
      `UPDATE xml_documents SET processing_status = $3, updated_at = NOW() WHERE id = $1 AND entity_id = $2`,
      [row.xml_document_id, v.entityId, row.cancelled ? 'rejected' : 'pending']
    );
    await registrarAuditoria(client, {
      tenantId: v.tenantId, legalEntityId: v.entityId, userId: v.userId,
      action: 'update', entityType: 'pre_registrations', entityId: row.id,
      oldValues: { status: 'completed', bill_id: v.billId },
      newValues: { status, voided_bill: v.bill, bill_id: v.billId },
      reason: v.reason,
    });
  }
}

/** What `claimVoidedBillCfdi` took: the row to post and the bill it replaces. */
export interface ClaimedVoidedCfdi {
  preRegistration: Record<string, unknown>;
  /** The status it was claimed from, which a failed posting puts back. */
  from: string;
  voidedBill: { id: string; number: string };
}

/**
 * Takes the CFDI of a voided bill for one posting: one guarded UPDATE to
 * `processing`, or a refusal by key that names why, with nothing written.
 */
export async function claimVoidedBillCfdi(entityId: string, preRegistrationId: string, reason: string): Promise<ClaimedVoidedCfdi> {
  if (!reason.trim()) throw new ValidationError({ key: 'inbox.reprocess.reason_required' }, 'reason');
  const claimed = await query<Record<string, unknown> & { voided_bill_number: string; claimed_from: string }>(
    `UPDATE pre_registrations p SET status = 'processing', updated_at = NOW()
       FROM bills b, xml_documents x, (SELECT status FROM pre_registrations WHERE id = $1 AND entity_id = $2) was
      WHERE p.id = $1 AND p.entity_id = $2
        AND p.status IN ('draft', 'ready', 'error') AND p.document_type = 'bill'
        AND b.id = p.bill_id AND b.entity_id = p.entity_id AND b.status = 'void'
        AND x.id = p.xml_document_id AND x.entity_id = p.entity_id
        AND NOT ${CANCELLED_AT_SAT}
        AND ${LIVE_BILLS} IS NULL
      RETURNING p.*, b.bill_number AS voided_bill_number, was.status AS claimed_from`,
    [preRegistrationId, entityId]
  );
  if (claimed.rowCount === 1) {
    const { voided_bill_number: number, claimed_from: from, ...row } = claimed.rows[0];
    return { preRegistration: row, from, voidedBill: { id: String(row.bill_id), number } };
  }

  // Why not: read after the refused claim, so it names what stands now.
  const { rows: [found] } = await query<{
    status: string; bill: string | null; bill_status: string | null; uuid: string | null; cancelled: boolean | null; live: string | null;
  }>(
    `SELECT p.status, b.bill_number AS bill, b.status AS bill_status, x.cfdi_uuid AS uuid,
            ${CANCELLED_AT_SAT} AS cancelled, ${LIVE_BILLS} AS live
       FROM pre_registrations p
       LEFT JOIN bills b ON b.id = p.bill_id AND b.entity_id = p.entity_id
       LEFT JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
      WHERE p.id = $1 AND p.entity_id = $2`,
    [preRegistrationId, entityId]
  );
  if (!found) throw new NotFoundError('Pre-Registration', preRegistrationId);
  if (found.bill_status === 'void' && found.cancelled) {
    throw new ConflictError({ key: 'inbox.reprocess.cancelled_at_sat', params: { uuid: String(found.uuid), bill: String(found.bill) } });
  }
  if (found.bill_status === 'void' && found.live && found.status !== 'completed') {
    throw new ConflictError({ key: 'inbox.reprocess.live_bill', params: { uuid: String(found.uuid), bills: found.live } });
  }
  throw new ConflictError({ key: 'inbox.reprocess.not_voided', params: { id: preRegistrationId, status: found.status } });
}

/** Puts a claimed row back where it was when its posting failed, keeping the failure's reason. */
export async function releaseVoidedBillCfdi(entityId: string, claim: ClaimedVoidedCfdi): Promise<void> {
  await query(
    `UPDATE pre_registrations SET status = $3, validation_status = 'needs_review', updated_at = NOW()
      WHERE id = $1 AND entity_id = $2 AND bill_id = $4 AND status IN ('processing', 'draft', 'error')`,
    [claim.preRegistration.id, entityId, claim.from, claim.voidedBill.id]
  );
}

/** The audit row of a CFDI posted again: the reason, the void bill and the new one. */
export async function recordVoidedBillCfdiPosted(
  client: pg.PoolClient,
  e: { tenantId: string; entityId: string; userId: string; reason: string; claim: ClaimedVoidedCfdi; bill: string; billId: string }
): Promise<void> {
  await registrarAuditoria(client, {
    tenantId: e.tenantId, legalEntityId: e.entityId, userId: e.userId,
    action: 'update', entityType: 'pre_registrations', entityId: String(e.claim.preRegistration.id),
    oldValues: { status: e.claim.from, bill_id: e.claim.voidedBill.id },
    newValues: { status: 'completed', voided_bill: e.claim.voidedBill.number, bill: e.bill, bill_id: e.billId },
    reason: e.reason,
  });
}

/**
 * Why `processToAccounting` did not take a row: a completed CFDI, or the CFDI
 * of a voided bill, which only `reprocessVoidedBill` takes. A row of another
 * entity, or none, is not found.
 */
export async function notProcessable(preReg: Record<string, unknown>): Promise<Error> {
  const { rows: [found] } = await query<{ status: string; bill: string | null; bill_status: string | null }>(
    `SELECT p.status, b.bill_number AS bill, b.status AS bill_status
       FROM pre_registrations p LEFT JOIN bills b ON b.id = p.bill_id AND b.entity_id = p.entity_id
      WHERE p.id = $1 AND p.entity_id = $2`,
    [preReg.id, preReg.entity_id]
  );
  if (!found) return new NotFoundError('Pre-Registration', String(preReg.id));
  if (found.status !== 'completed' && found.bill_status === 'void') {
    return new ConflictError({ key: 'inbox.process.voided_bill', params: { bill: String(found.bill), id: String(preReg.id) } });
  }
  return new ConflictError({ key: 'inbox.process.completed', params: { id: String(preReg.id) } });
}
