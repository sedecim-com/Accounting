import { query, withTransaction } from '../../database/connection.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { SOURCES_WITH_OWN_CFDI } from '../sat/anexo24/polizas-service.js';
import { JournalEntryStatus } from '../../types/index.js';
import { MANUAL_ENTRY_TYPES, resolveJournalEntry } from './journal-entry-service.js';

// ============================================================
// MNE-001-875 (#1068) · THE VOUCHERS OF A HAND ENTRY
//
// RCFF art. 33 B fr. III asks each entry to relate the operation to the folios
// of its CFDI or to its supporting documents, and CFF art. 28 fr. I A counts
// that documentation in the accounting (both quoted with their source in
// src/ai/docs/accounting.md). An entry born from a document carries its CFDI
// through its origin; one typed by hand had nothing. `entry support add`
// links a CFDI this entity holds to the entry, posted or not, in
// journal_entry_supports (migration 372): the entry itself is never touched,
// so the immutability of migration 041 stands. `e-accounting voucher
// generate` declares each link as a CompNal, with the CFDI's own UUID, RFC and
// total (see soporteDe in the Anexo 24 journal builder).
//
// What this does NOT do: store a file, require support to post, or touch the
// payment trace of MNE-001-595.
// ============================================================

const UUID_SHAPE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

/** A CFDI of this entity as the link reads it: the counterparty is its other party. */
interface CfdiOnFile {
  id: string;
  cfdi_uuid: string;
  counterparty_rfc: string;
  total: string;
  currency_code: string;
  cancelled: boolean;
}

const CFDI_COLUMNS = `
  upper(btrim(x.cfdi_uuid)) AS cfdi_uuid,
  CASE WHEN upper(btrim(x.emisor_rfc)) = upper(btrim(le.tax_id)) THEN x.receptor_rfc ELSE x.emisor_rfc END
    AS counterparty_rfc,
  x.total::text AS total, x.moneda AS currency_code`;

export interface SupportLinked {
  entryNumber: string;
  cfdiUuid: string;
  counterpartyRfc: string;
  total: string;
  currencyCode: string;
  /** False when the pair was already linked: nothing was written. */
  added: boolean;
  dryRun: boolean;
}

/**
 * `entry support add` · links a CFDI this entity holds to one of its entries.
 *
 * Refused, by key, when the entry is void, when its origin already declares
 * its own CFDI (a bill, an invoice, a payment…), when the UUID has no UUID
 * shape, when the entity holds no such CFDI, and when the SAT reports it
 * cancelled. A pair already linked writes nothing and says so.
 */
export async function addEntrySupport(
  entityId: string,
  entryRef: string,
  cfdi: string,
  userId: string,
  opts: { dryRun?: boolean } = {}
): Promise<SupportLinked> {
  const entry = await resolveJournalEntry(entityId, entryRef);
  if (entry.status === JournalEntryStatus.VOID) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.entry_support.void', params: { entry: entry.entry_number } });
  }
  if (entry.source_type !== null && entry.source_type !== undefined && SOURCES_WITH_OWN_CFDI.includes(entry.source_type)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.entry_support.origin_declares_cfdi',
      params: { entry: entry.entry_number, source: entry.source_type },
    });
  }
  const uuid = cfdi.trim().toUpperCase();
  if (!UUID_SHAPE.test(uuid)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.entry_support.uuid_shape', params: { uuid: cfdi } });
  }
  const found = await query<CfdiOnFile>(
    `SELECT x.id::text AS id, ${CFDI_COLUMNS}, (x.sat_validation_status = 'cancelled') AS cancelled
       FROM xml_documents x
       JOIN legal_entities le ON le.id = x.entity_id
      WHERE x.entity_id = $1 AND upper(btrim(x.cfdi_uuid)) = $2`,
    [entityId, uuid]
  );
  const doc = found.rows[0];
  if (doc === undefined) {
    throw new NotFoundError({ key: 'error.RESOURCE_NOT_FOUND.entry_support.cfdi', params: { uuid } });
  }
  if (doc.cancelled) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.entry_support.cfdi_cancelled', params: { uuid } });
  }
  const linked = (added: boolean, dryRun: boolean): SupportLinked => ({
    entryNumber: entry.entry_number,
    cfdiUuid: doc.cfdi_uuid,
    counterpartyRfc: doc.counterparty_rfc,
    total: doc.total,
    currencyCode: doc.currency_code,
    added,
    dryRun,
  });

  if (opts.dryRun === true) {
    const exists = await query(
      `SELECT 1 FROM journal_entry_supports WHERE entity_id = $1 AND journal_entry_id = $2 AND xml_document_id = $3`,
      [entityId, entry.id, doc.id]
    );
    return linked(exists.rows.length === 0, true);
  }

  return withTransaction(async (client) => {
    // The entry and the CFDI are found again inside the INSERT, each in this
    // entity: the row cannot join an entry or a CFDI of another one.
    const written = await client.query<{ id: string }>(
      `INSERT INTO journal_entry_supports (entity_id, journal_entry_id, xml_document_id, linked_by)
       SELECT $1, je.id, x.id, $4
         FROM journal_entries je
         JOIN xml_documents x ON x.id = $3 AND x.entity_id = $1
        WHERE je.id = $2 AND je.entity_id = $1 AND je.status <> 'void'
       ON CONFLICT (journal_entry_id, xml_document_id) DO NOTHING
       RETURNING id::text AS id`,
      [entityId, entry.id, doc.id, userId]
    );
    const row = written.rows[0];
    if (row === undefined) return linked(false, false);
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, entityId),
      legalEntityId: entityId,
      userId,
      action: 'create',
      entityType: 'journal_entry_supports',
      entityId: row.id,
      newValues: {
        evento: 'link_entry_support',
        journal_entry: entry.entry_number,
        cfdi_uuid: doc.cfdi_uuid,
        counterparty_rfc: doc.counterparty_rfc,
        total: doc.total,
        currency_code: doc.currency_code,
      },
    });
    return linked(true, false);
  });
}

export interface SupportRow {
  entry_number: string;
  entry_date: string;
  cfdi_uuid: string;
  counterparty_rfc: string;
  total: string;
  currency_code: string;
  linked_at: string;
}

/** `entry support list` · the CFDI linked to the entity's entries, by entry date and number. */
export async function listEntrySupports(
  entityId: string,
  filter: { entryId?: string; fiscalPeriodId?: string } = {}
): Promise<SupportRow[]> {
  const r = await query<SupportRow>(
    `SELECT je.entry_number, je.entry_date::text AS entry_date, ${CFDI_COLUMNS}, s.linked_at::text AS linked_at
       FROM journal_entry_supports s
       JOIN journal_entries je ON je.id = s.journal_entry_id AND je.entity_id = $1
       JOIN xml_documents x ON x.id = s.xml_document_id AND x.entity_id = $1
       JOIN legal_entities le ON le.id = s.entity_id
      WHERE s.entity_id = $1
        AND ($2::uuid IS NULL OR je.id = $2::uuid)
        AND ($3::uuid IS NULL OR je.fiscal_period_id = $3::uuid)
      ORDER BY je.entry_date, je.entry_number COLLATE "C", s.linked_at`,
    [entityId, filter.entryId ?? null, filter.fiscalPeriodId ?? null]
  );
  return r.rows;
}

export interface EntryWithoutSupport {
  entry_number: string;
  entry_date: string;
  entry_type: string;
  description: string | null;
  total_debits: string;
}

/**
 * `entry support list --missing` · the posted hand entries with no CFDI
 * linked. A hand entry is one a person typed: no `source_type`, not a
 * reversal mirror, and of a type a person can type (`MANUAL_ENTRY_TYPES`).
 */
export async function listEntriesWithoutSupport(
  entityId: string,
  filter: { fiscalPeriodId?: string } = {}
): Promise<EntryWithoutSupport[]> {
  const r = await query<EntryWithoutSupport>(
    `SELECT je.entry_number, je.entry_date::text AS entry_date, je.entry_type, je.description,
            je.total_debits::text AS total_debits
       FROM journal_entries je
      WHERE je.entity_id = $1 AND je.status = 'posted'
        AND je.source_type IS NULL AND je.is_reversal = false
        AND je.entry_type = ANY($2::text[])
        AND ($3::uuid IS NULL OR je.fiscal_period_id = $3::uuid)
        AND NOT EXISTS (
          SELECT 1 FROM journal_entry_supports s
           WHERE s.journal_entry_id = je.id AND s.entity_id = $1
        )
      ORDER BY je.entry_date, je.entry_number COLLATE "C"`,
    [entityId, [...MANUAL_ENTRY_TYPES], filter.fiscalPeriodId ?? null]
  );
  return r.rows;
}
