import type pg from 'pg';
import { ConflictError } from '../../utils/errors.js';
import type { MetodoPago } from '../accounting/iva-cash-basis.js';

// ============================================================
// WHICH INVOICES ARE STAMPED (MNE-001-1335, #1531)
//
// A CFDI is issued for an act already done (CFF art. 29) and only cancelled
// with the receiver's acceptance (art. 29-A), so the stamp asks first: the
// invoice is issued, its entry is posted and stands, and that entry is its
// own. A draft can still change or be deleted, a void one sold nothing, and
// one loaded with the opening balance had its CFDI from the previous system.
// ============================================================

/** What the stamp reads of the invoice, in one statement and with its row held until the PAC has answered. */
export interface InvoiceToStamp {
  id: string;
  invoice_number: string;
  status: string;
  cfdi_uuid: string | null;
  cfdi_status: string | null;
  stamped_at: Date | null;
  cfdi_metodo_pago: MetodoPago | null;
  /** Its entry, when it is posted and nothing reversed it. */
  entry_id: string | null;
  entry_source: string | null;
}

/** The invoice of that entity, or undefined: an id of a sibling company reads like one that does not exist. */
export async function holdInvoiceToStamp(
  client: pg.PoolClient, entityId: string, invoiceId: string
): Promise<InvoiceToStamp | undefined> {
  // FOR NO KEY UPDATE, not FOR UPDATE: while the PAC answers, an insert that
  // only references the invoice (an application of a collection) is not held.
  const { rows } = await client.query<InvoiceToStamp>(
    `SELECT i.id, i.invoice_number, i.status, i.cfdi_uuid, i.cfdi_status, i.stamped_at, i.cfdi_metodo_pago,
            je.id AS entry_id, je.source_type AS entry_source
       FROM invoices i
       LEFT JOIN journal_entries je ON je.id = i.journal_entry_id AND je.entity_id = i.entity_id
                                   AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
      WHERE i.id = $1 AND i.entity_id = $2
        FOR NO KEY UPDATE OF i`,
    [invoiceId, entityId]
  );
  return rows[0];
}

/**
 * The method the CFDI states: the one the invoice does (MNE-001-1334). One
 * issued before it was asked for is stamped PPD, as every invoice was until
 * now: rule 2.7.1.32 of the RMF 2026 is the one that asks nothing of a sale
 * but that it is not paid yet, which `vatToPark` checks.
 */
export const methodToStamp = (invoice: { cfdi_metodo_pago: MetodoPago | null }): MetodoPago => invoice.cfdi_metodo_pago ?? 'PPD';

/** Refuses with a 409 by key, before anything is sent, saying the state of the invoice and what follows. */
export function requireIssuedAndPosted(invoice: InvoiceToStamp): void {
  const params = { number: invoice.invoice_number, id: invoice.id, status: invoice.status };
  if (invoice.status === 'draft') throw new ConflictError({ key: 'ar.invoice.cfdi.stamp_draft', params });
  if (invoice.status === 'void' || invoice.status === 'cancelled') {
    throw new ConflictError({ key: 'ar.invoice.cfdi.stamp_void', params });
  }
  if (invoice.entry_source === 'opening_balance') throw new ConflictError({ key: 'ar.invoice.cfdi.stamp_opening', params });
  if (invoice.entry_id === null) throw new ConflictError({ key: 'ar.invoice.cfdi.stamp_not_posted', params });
}
