import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../database/connection.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';

// ============================================================
// THE DOCUMENT THAT SUPPORTS A BILL'S VAT (MNE-001-1325, #1776)
//
// LIVA art. 5o. fr. II: VAT is credited when a CFDI states it apart, or with
// the customs document of an import. A resident abroad with no permanent
// establishment in Mexico issues no CFDI: RMF 2026 rule 2.7.1.14 lets its
// receipt support the credit when it has the requisites the rule lists, and
// rule 12.1.4 (LIVA art. 18-D fr. V) says what the PDF receipt of a digital
// service states, its VAT apart. Fr. III credits it in the month it was paid.
//
// So each event that would release a bill's VAT from 1135 to 1130 (a
// payment, a later application, the cashing of a check) asks here first, and
// what has no document stays in 1135 and is stored on the application
// (`vat_unsupported_amount`) until `bill support add` gives the bill its document.
//
// A document of the month of the payment, or of an earlier one, supports the
// credit whenever it arrives. One issued in a LATER month is the panel key
// `late_invoice_vat_credit`, because the sources contradict each other.
//
// Left out: a bill without VAT, and a bill of the opening, whose VAT follows
// what the opening said of it (migration 374).
// ============================================================

export const LATE_INVOICE_VAT_KEY = 'late_invoice_vat_credit';

export type LateInvoiceVat = 'not_credited' | 'payment_month';

/** Whether a document issued after the month of the payment supports a credit in that month. */
export async function readLateInvoiceVat(ctx: PolicyContext, client: pg.PoolClient): Promise<LateInvoiceVat> {
  return (await getPolicy(ctx, LATE_INVOICE_VAT_KEY, client)).value === 'payment_month' ? 'payment_month' : 'not_credited';
}

/**
 * The day of the document that supports the VAT of the bill `b`: its customs
 * document's or foreign receipt's, or its CFDI's. A UUID the entity holds no XML for (the opening
 * load writes those) counts with the bill's own date. NULL: it has none.
 */
export const VAT_DOCUMENT_DATE = `COALESCE(b.vat_document_date,
  CASE WHEN b.cfdi_uuid IS NOT NULL THEN COALESCE(
    (SELECT x.cfdi_fecha::date FROM xml_documents x
      WHERE x.entity_id = b.entity_id AND lower(x.cfdi_uuid) = lower(b.cfdi_uuid) LIMIT 1), b.bill_date) END)`;

/** The bills `b` whose VAT needs a document of their own: with VAT, and not of the opening. */
export const NEEDS_VAT_DOCUMENT = `(b.tax_amount > 0 AND b.opening_iva_pending IS NULL
  AND NOT EXISTS (SELECT 1 FROM journal_entries o
                   WHERE o.id = b.journal_entry_id AND o.entity_id = b.entity_id AND o.source_type = 'opening_balance'))`;

/** Of these bills, the ones whose VAT may not be credited on the day `on` for lack of a document. */
export async function billsWithoutVatSupport(
  client: pg.PoolClient, entityId: string, billIds: readonly string[], on: string
): Promise<ReadonlySet<string>> {
  if (billIds.length === 0) return new Set();
  const { rows } = await client.query<{ id: string; tenant_id: string; late: boolean }>(
    `SELECT d.id, d.tenant_id, d.document_on IS NOT NULL AS late
       FROM (SELECT b.id, le.tenant_id, ${VAT_DOCUMENT_DATE} AS document_on
               FROM bills b JOIN legal_entities le ON le.id = b.entity_id
              WHERE b.entity_id = $1 AND b.id = ANY($2::uuid[]) AND ${NEEDS_VAT_DOCUMENT}) d
      WHERE d.document_on IS NULL OR date_trunc('month', d.document_on) > date_trunc('month', $3::date)`,
    [entityId, [...new Set(billIds)], on]
  );
  const late = rows.find((r) => r.late);
  const lateSupports = late !== undefined && (await readLateInvoiceVat({ tenantId: late.tenant_id, entityId }, client)) === 'payment_month';
  return new Set(rows.filter((r) => !(r.late && lateSupports)).map((r) => r.id));
}

/** What the bill's live applications hold for lack of a document: still in 1135, and spoken for. */
export async function vatHeldWithoutDocument(client: pg.PoolClient, entityId: string, billId: string): Promise<Decimal> {
  const { rows } = await client.query<{ held: string }>(
    `SELECT COALESCE(SUM(pa.vat_unsupported_amount), 0)::text AS held
       FROM payment_applications pa JOIN bills b ON b.id = pa.bill_id
      WHERE b.entity_id = $1 AND pa.bill_id = $2 AND pa.unapplied_at IS NULL`,
    [entityId, billId]
  );
  return new Decimal(rows[0]?.held ?? '0');
}

/** A bill `doctor` names: what waits in 1135 without a document, or what was credited without one. */
export interface VatWithoutDocument {
  entityName: string;
  billNumber: string;
  held: string;
  credited: string;
}

/**
 * Every live bill of the active entities whose VAT waits for a document, or
 * was credited by its payments with none. It reads and moves nothing: what an
 * earlier version credited stays credited.
 */
export async function censusVatWithoutDocument(scope: { tenantId?: string; entityId?: string } = {}): Promise<VatWithoutDocument[]> {
  const { rows } = await query<VatWithoutDocument & Record<string, unknown>>(
    `SELECT s.name AS "entityName", s.bill_number AS "billNumber", s.held::numeric(19,2)::text AS held,
            (CASE WHEN s.document_on IS NULL THEN s.released ELSE 0 END)::numeric(19,2)::text AS credited
       FROM (SELECT le.name, b.bill_number, ${VAT_DOCUMENT_DATE} AS document_on,
                    COALESCE(SUM(pa.vat_unsupported_amount), 0) AS held, COALESCE(SUM(pa.iva_reclass_amount), 0) AS released
               FROM payment_applications pa
               JOIN bills b ON b.id = pa.bill_id
               JOIN legal_entities le ON le.id = b.entity_id
              WHERE le.is_active = true AND ($1::uuid IS NULL OR le.tenant_id = $1::uuid) AND ($2::uuid IS NULL OR le.id = $2::uuid)
                AND pa.unapplied_at IS NULL AND b.status NOT IN ('void', 'cancelled') AND ${NEEDS_VAT_DOCUMENT}
              GROUP BY le.name, b.id) s
      WHERE s.held > 0 OR (s.document_on IS NULL AND s.released > 0)
      ORDER BY s.name COLLATE "C", s.bill_number COLLATE "C"`,
    [scope.tenantId ?? null, scope.entityId ?? null]
  );
  return rows;
}
