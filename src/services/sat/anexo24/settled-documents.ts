import { query } from '../../../database/connection.js';
import type { Comprobante } from './polizas-xml.js';

// ============================================================
// MNE-001-1284 (#1532) · WHAT A PAYMENT SETTLES, FOR ITS VOUCHER
//
// PolizasPeriodo_1_3.xsd:24, on CompNal, asks for the documentary support in
// the provision and in the payment or collection, on each account and
// sub-account affected, and RMF 2026 rule 2.8.1.5, section III, asks each
// voucher to tell the CFDI UUIDs behind the operation (both quoted in
// src/ai/docs/accounting.md). So the voucher of a payment carries the CFDI of
// the bills or invoices it settles besides its own REP, and each line carries
// the CFDI that moves it.
//
// This module reads which documents an entry settles, in one query per side
// however many entries the month has, and decides which line carries which.
// ============================================================

/** The entries of a payment to a vendor: the payment, and each later event on it. */
export const VENDOR_PAYMENT_EVENTS = ['vendor_payment', 'vendor_application', 'vendor_unapplication', 'bank_check_clearing'] as const;
/** The same, of a customer's receipt. */
export const RECEIPT_EVENTS = ['customer_payment', 'receipt_application', 'receipt_unapplication', 'customer_cheque_cashing'] as const;

export type PaymentSide = 'vendor' | 'customer';

/** The side of the payment an entry belongs to, by its source; null when it belongs to none. */
export function paymentSideOf(sourceType: string | null): PaymentSide | null {
  if (sourceType === null) return null;
  if ((VENDOR_PAYMENT_EVENTS as readonly string[]).includes(sourceType)) return 'vendor';
  return (RECEIPT_EVENTS as readonly string[]).includes(sourceType) ? 'customer' : null;
}

/** A bill or an invoice a payment settles, as its CompNal needs it. */
export interface SettledDocument {
  document_id: string;
  /** The entry that applied the payment to the document. */
  entry_id: string | null;
  number: string;
  cfdi_uuid: string | null;
  total: string;
  currency_code: string;
  contraparte_rfc: string | null;
  tipo_cambio: string | null;
}

/**
 * The documents each payment was ever applied to, by payment id. The entity is
 * on the payment, the document, its party and the entry: an application row
 * that joined two entities brings nothing of the other one. An application
 * taken off since is read too, because the entry that made it stays posted.
 *
 * NOTE: an application and its entry are written in one transaction, so both
 * have the same `created_at`; the entry is the last of the payment that is not
 * later than the row, as discount-vat-correction.ts reads it. With none, it is
 * the payment's own entry.
 */
export async function settledDocumentsOf(
  entityId: string,
  side: PaymentSide,
  paymentIds: readonly string[]
): Promise<Map<string, SettledDocument[]>> {
  if (paymentIds.length === 0) return new Map();
  const sql =
    side === 'vendor'
      ? {
          document: 'b.bill_number',
          from: `payment_applications a
            JOIN vendor_payments p ON p.id = a.payment_id AND p.entity_id = $1
            JOIN bills b ON b.id = a.bill_id AND b.entity_id = $1
            JOIN vendors t ON t.id = b.vendor_id AND t.entity_id = $1`,
        }
      : {
          document: 'b.invoice_number',
          from: `payment_allocations a
            JOIN customer_payments p ON p.id = a.payment_id AND p.entity_id = $1
            JOIN invoices b ON b.id = a.invoice_id AND b.entity_id = $1
            JOIN customers t ON t.id = b.customer_id AND t.entity_id = $1`,
        };
  const [payment, application] = side === 'vendor' ? VENDOR_PAYMENT_EVENTS : RECEIPT_EVENTS;
  // The names above are this file's, never the caller's.
  const r = await query<SettledDocument & { payment_id: string }>(
    `SELECT p.id::text AS payment_id, COALESCE(ev.id, p.journal_entry_id)::text AS entry_id,
            b.id::text AS document_id, ${sql.document} AS number, b.cfdi_uuid, b.total_amount::text AS total, b.currency_code,
            t.tax_id AS contraparte_rfc, b.exchange_rate::text AS tipo_cambio
       FROM ${sql.from}
       LEFT JOIN LATERAL (
         SELECT je.id FROM journal_entries je
          WHERE je.source_id = p.id AND je.source_type IN ($3, $4) AND je.entity_id = $1
            AND je.status = 'posted' AND je.created_at <= a.created_at
          ORDER BY je.created_at DESC, (je.source_type = $4) DESC, je.entry_number COLLATE "C" DESC
          LIMIT 1) ev ON true
      WHERE a.payment_id = ANY($2::uuid[])
      ORDER BY ${sql.document} COLLATE "C", b.id, a.created_at, a.id`,
    [entityId, [...paymentIds], payment, application]
  );
  const byPayment = new Map<string, SettledDocument[]>();
  for (const { payment_id, ...doc } of r.rows) {
    const list = byPayment.get(payment_id) ?? [];
    list.push(doc);
    byPayment.set(payment_id, list);
  }
  return byPayment;
}

/**
 * Whether a line written by the postings names this document: `… - Bill N`,
 * `… - Invoice N`, `AP reopened N (…)`. The number is matched whole, so BILL-1
 * is not named by a line about BILL-11 or BILL-1-A.
 */
export function namesDocument(description: string | null, number: string): boolean {
  if (description === null) return false;
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:Bill|Invoice|reopened) ${escaped}(?![\\p{L}\\p{N}_-])`, 'u').test(description);
}

/**
 * The documents ONE entry settles, each once. The entry that applied the
 * payment has its own rows. A later event on it applied nothing, and its lines
 * name the documents it moves: the entry that takes an application off, the
 * one of a check that clears, the VAT credited once its support arrives.
 */
export function settledBy(
  documents: readonly SettledDocument[],
  entryId: string,
  descriptions: readonly (string | null)[]
): SettledDocument[] {
  const own = documents.filter((d) => d.entry_id === entryId);
  const mine = own.length > 0 ? own : documents.filter((d) => descriptions.some((text) => namesDocument(text, d.number)));
  return [...new Map(mine.map((d) => [d.document_id, d])).values()];
}

/** A line of the entry, as the choice of its CFDI needs it. */
export interface VoucherLine { description: string | null; account_id: string }

/**
 * The CFDI each line carries, in the order of the lines: all the voucher's,
 * except on a line that names some of the settled documents, which carries
 * those and not the others. The REP and any other support go on every line.
 * `leaveOut` holds the accounts of money left on account, which no settled
 * document moves. A CFDI that ends on no line goes to the `fallback` line, so
 * none of the voucher leaves the file.
 */
export function cfdisByLine(
  lines: readonly VoucherLine[],
  all: readonly Comprobante[],
  settled: ReadonlyMap<string, Comprobante>,
  leaveOut: ReadonlySet<string>,
  fallback: number
): Comprobante[][] {
  const general = all.filter((c) => ![...settled.values()].includes(c));
  const byLine = lines.map((line) => {
    if (leaveOut.has(line.account_id)) return general;
    const named = [...settled].filter(([number]) => namesDocument(line.description, number)).map(([, c]) => c);
    return named.length === 0 ? [...all] : all.filter((c) => general.includes(c) || named.includes(c));
  });
  const placed = new Set(byLine.flat());
  const stray = all.filter((c) => !placed.has(c));
  return byLine.map((cfdis, i) => (i === fallback ? [...cfdis, ...stray] : cfdis));
}
