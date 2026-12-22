import { hasPermission } from '../../auth/roles.js';
import { query } from '../../database/connection.js';

/**
 * SECURITY: the permission an issued payment receipt asks for. Processing it
 * records customer collections, which every other door of the program asks
 * `invoices:create` for; a received document pays or books a vendor and needs
 * the `bills:create` its route already asked for.
 */
export const ISSUED_RECEIPT_PERMISSION = 'invoices:create';

/**
 * The permission `granted` lacks to process this pre-registration, or null
 * (MNE-001-526). One question for the three REST doors: the single route, the
 * bulk and each row of a batch ask it before the row is taken.
 */
export async function missingToProcess(
  preReg: Record<string, unknown>,
  granted: readonly string[]
): Promise<string | null> {
  if (preReg.document_type !== 'payment' || hasPermission(granted, ISSUED_RECEIPT_PERMISSION)) return null;
  const issued = await query(
    `SELECT 1 FROM xml_documents x JOIN legal_entities le ON le.id = x.entity_id
      WHERE x.id = $1 AND x.entity_id = $2 AND x.emisor_rfc = le.tax_id`,
    [preReg.xml_document_id, preReg.entity_id]
  );
  return issued.rows.length > 0 ? ISSUED_RECEIPT_PERMISSION : null;
}
