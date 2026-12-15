import type { PoolClient } from 'pg';
import { ConflictError } from '../../utils/errors.js';
import { getPolicy } from '../policy/policy-service.js';

// ============================================================
// ONE VENDOR INVOICE, ONE BILL (MNE-001-953, #1079)
//
// A liability is a present obligation that comes from a past event (NIF A-1,
// cap. 50, as the framework manual of this system carries it). A second
// capture of one vendor invoice books a payable, an expense and its IVA with
// no event behind them. The inbox already refuses a CFDI it holds (the UUID
// is unique per entity in `xml_documents`); nothing compared the vendor's own
// invoice number, which is all a bill captured by hand has.
//
// This is the guard of the doors that write a bill: `createBill` (`bill
// create`, POST /v1/bills), `approveBill` (`bill approve`, its REST route),
// and the inbox's last door, `insertarFacturaDePreRegistro`. What it does on
// a repeat is the panel's (`duplicate_vendor_bill`): `refuse`, the default,
// or `warn`. The opening load keeps its own check (opening-bills.ts).
//
// THE SAME NUMBER is the same vendor and the same letters and digits, read
// upper case: `F-881`, ` f 881` and the inbox's `F881` (series and number
// run together) are one; `F-0881` is another. A bill with no number is
// never compared.
//
// THE INBOX compares only against bills with no UUID. Two CFDIs of one
// issuer with one number and two UUIDs are two fiscal documents, and their
// relation (a substitution, MNE-001-999) is the inbox's to ask; `ap check`
// names the pair all the same.
//
// NOTE: a lock, not a unique index. The census comes first (`ap check
// --check duplicate-bill`), and `warn` must be able to let a repeat in; the
// transaction lock keeps two captures of one number from passing each other.
// ============================================================

export const DUPLICATE_VENDOR_BILL_KEY = 'duplicate_vendor_bill';

/** A vendor's invoice number as the guard and `ap check` compare it: its letters and digits, upper case. */
export const invoiceNumberKeySql = (expr: string): string => `upper(regexp_replace(${expr}, '[^[:alnum:]]', '', 'g'))`;

/** What a bill entered with under `warn`: its vendor invoice number and the live bills of its vendor that already carry it. */
export interface DuplicateVendorInvoice {
  invoiceNumber: string;
  vendor: string;
  bills: string[];
}

export interface VendorInvoiceRef {
  entityId: string;
  vendorId: string;
  /** `bills.vendor_invoice_number`, as typed or as the inbox wrote series and number. */
  invoiceNumber: string | null | undefined;
  /** The bill being approved, which does not count against itself. */
  billId?: string;
  /** The inbox: only bills with no UUID are compared (see above). */
  withoutUuidOnly?: boolean;
}

/**
 * Refuses (`refuse`) or reports (`warn`) another live bill of the vendor with
 * the same invoice number. Runs inside the caller's transaction, which it locks on the
 * invoice number until it commits.
 */
export async function guardVendorInvoice(client: PoolClient, bill: VendorInvoiceRef): Promise<DuplicateVendorInvoice | null> {
  const invoiceNumber = bill.invoiceNumber?.trim();
  if (!invoiceNumber) return null;
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('bill-folio:' || $1 || ':' || $2 || ':' || ${invoiceNumberKeySql('$3::text')}, 0))`,
    [bill.entityId, bill.vendorId, invoiceNumber]
  );
  const { rows } = await client.query<{ bill_number: string; vendor: string; tenant_id: string }>(
    `SELECT b.bill_number, v.company_name AS vendor, le.tenant_id
       FROM bills b
       JOIN vendors v ON v.id = b.vendor_id AND v.entity_id = b.entity_id
       JOIN legal_entities le ON le.id = b.entity_id
      WHERE b.entity_id = $1 AND b.vendor_id = $2
        AND ${invoiceNumberKeySql('$3::text')} <> ''
        AND ${invoiceNumberKeySql('b.vendor_invoice_number')} = ${invoiceNumberKeySql('$3::text')}
        AND b.status NOT IN ('void', 'cancelled')
        AND b.id IS DISTINCT FROM $4::uuid
        AND (NOT $5::boolean OR b.cfdi_uuid IS NULL)
      ORDER BY b.bill_number COLLATE "C"`,
    [bill.entityId, bill.vendorId, invoiceNumber, bill.billId ?? null, bill.withoutUuidOnly === true]
  );
  if (rows.length === 0) return null;
  const found: DuplicateVendorInvoice = { invoiceNumber, vendor: rows[0].vendor, bills: rows.map((r) => r.bill_number) };
  const answer = await getPolicy({ tenantId: rows[0].tenant_id, entityId: bill.entityId }, DUPLICATE_VENDOR_BILL_KEY, client);
  if (answer.value === 'warn') return found;
  throw new ConflictError({
    key: 'bill.duplicate_vendor_invoice.refused',
    params: { invoice: invoiceNumber, vendor: found.vendor, bills: found.bills.join(', ') },
  });
}
