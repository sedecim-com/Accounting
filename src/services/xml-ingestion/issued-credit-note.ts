import Decimal from 'decimal.js';
import type pg from 'pg';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { AccountingError, NotFoundError, type ErrorMessageKey } from '../../utils/errors.js';
import { createCreditNote, issueCreditNote } from '../ar/credit-note-service.js';
import { CFDIParser } from './cfdi-parser.js';
import { TIPO_RELACION, extractFacts, relatedUuids, relationsOf, type CfdiFacts } from './cfdi-facts.js';
import { noteVat } from './received-credit-note.js';
import { proportionalNoteVat, vatOffProportion } from '../ar/credit-note-vat.js';

// ============================================================
// THE ISSUED CREDIT NOTE THAT ARRIVES AS A CFDI (MNE-001-897, #1074)
//
// A type E the entity issued, with TipoRelacion 01 (credit note) or 03
// (return) on one live customer invoice of the same customer, in that
// invoice's currency, is registered by `cfdi post` through the receivables door:
// `createCreditNote` with its CFDI's UUID, then `issueCreditNote`, in the
// caller's transaction. Where its VAT leaves (2125 while the invoice still
// parks it, 2120 once caused) is that door's rule (postCreditNoteEntry), not
// a second one here (LIVA art. 7). The note is issued, not applied: issued and
// unapplied it is the customer's credit balance, and `credit-note apply` takes
// it to the invoice. Every other case waits for a person, its reason by key.
// MNE-001-955 part 2: a note in another currency than the books' posts at its
// invoice's rate, not at the TipoCambio of its own CFDI, as that door posts it;
// the notes that door refuses in another currency are refused here the same way.
// ============================================================

/** A customer invoice of the entity whose UUID the note names among its related CFDI. */
export interface RelatedInvoice {
  id: string;
  invoiceNumber: string;
  cfdiUuid: string;
  status: string;
  currency: string;
  customerRfc: string | null;
  /** The invoice has its entry in the ledger. */
  posted: boolean;
  taxAmount: string;
  totalAmount: string;
}

type RefusalReason =
  | 'not_credit_note' | 'other_taxes' | 'related_invoices' | 'other_currency'
  | 'other_customer' | 'invoice_not_posted' | 'exceeds_invoice' | 'vat_out_of_proportion';

const rfc = (value: string | null | undefined): string => (value ?? '').trim().toUpperCase();

/**
 * Why this issued note waits for a person, or null when it can be registered.
 * The first reason that holds is the one named.
 */
export function issuedCreditNoteRefusal(
  note: CfdiFacts,
  invoices: readonly RelatedInvoice[]
): ErrorMessageKey | null {
  const refuse = (reason: RefusalReason, params: Record<string, string | number> = {}): ErrorMessageKey => ({
    key: `credit_note.issued.refusal.${reason}`,
    params: { note: note.uuid, ...params },
  });
  const money = (v: Decimal.Value): string => new Decimal(v).toFixed(2);

  // A CFDI 4.0 can carry several relation nodes (cfdv40.xsd:39): the note is one only when every node says so.
  const relations = [...new Set(relationsOf(note).map((r) => r.tipoRelacion))];
  const creditNote = relations.length > 0 &&
    relations.every((r) => r === TIPO_RELACION.NOTA_CREDITO || r === TIPO_RELACION.DEVOLUCION);
  if (note.tipo !== 'E' || !creditNote) {
    return refuse('not_credit_note', { type: note.tipo, relation: relations.join(', ') || '-' });
  }
  const otherTaxes = [note.iepsTrasladado, note.impuestosLocalesTrasladados, note.isrRetenido, note.ivaRetenido, note.impuestosLocalesRetenidos];
  if (otherTaxes.some((amount) => amount !== 0)) return refuse('other_taxes');

  const [invoice] = invoices;
  if (!invoice || invoices.length !== 1) return refuse('related_invoices', { count: invoices.length });
  const named = { invoice: invoice.invoiceNumber };
  if (invoice.currency.trim() !== note.moneda) {
    return refuse('other_currency', { ...named, currency: note.moneda, invoiceCurrency: invoice.currency.trim() });
  }
  if (rfc(invoice.customerRfc) !== rfc(note.receptorRfc)) {
    return refuse('other_customer', { ...named, receiver: note.receptorRfc, customer: invoice.customerRfc ?? '-' });
  }
  if (!invoice.posted) return refuse('invoice_not_posted', { ...named, status: invoice.status });
  // The bound `createCreditNote` already keeps, said here by key.
  if (new Decimal(note.total).greaterThan(invoice.totalAmount)) {
    return refuse('exceeds_invoice', { ...named, total: money(note.total), invoiced: money(invoice.totalAmount) });
  }
  // The note's VAT is read off the invoice's own proportion, the rule `credit-note create` keeps for a
  // hand note (#1513, `credit-note-vat.ts`), so a note whose VAT the invoice never transferred does not
  // move the VAT accounts.
  const vat = noteVat(note);
  const invoiceSubtotal = new Decimal(invoice.totalAmount).minus(invoice.taxAmount);
  const expected = proportionalNoteVat({ total: note.total }, { subtotal: invoiceSubtotal, taxAmount: invoice.taxAmount });
  if (vatOffProportion(vat, expected)) {
    return refuse('vat_out_of_proportion', { ...named, vat: money(vat), expected: money(expected) });
  }
  return null;
}

/** What the door wrote: the note, the invoice it lowers and the entry of its issue. */
export interface IssuedCreditNotePosting {
  creditNote: { id: string; number: string; status: string; total: string };
  invoice: { id: string; number: string; status: string; amountDue: string };
  entry: { id: string; number: string };
}

/**
 * Registers the issued note of an open, locked `credit_note` pre-registration
 * in the caller's transaction, and closes the pre-registration and its XML.
 * A refusal throws before anything is written.
 */
export async function postIssuedCreditNote(
  client: pg.PoolClient,
  preReg: { id: string; entityId: string; xmlDocumentId: string; documentDate: Date | string; entityRfc: string },
  userId: string
): Promise<IssuedCreditNotePosting> {
  const { entityId } = preReg;
  const { rows: [source] } = await client.query<{ xml_content: string | null }>(
    `SELECT xml_content FROM xml_documents WHERE id = $1 AND entity_id = $2`,
    [preReg.xmlDocumentId, entityId]
  );
  if (!source?.xml_content) throw new NotFoundError('XML of the credit note', preReg.xmlDocumentId);
  const note = extractFacts(new CFDIParser().parse(source.xml_content), preReg.entityRfc);

  const { rows: invoices } = await client.query<RelatedInvoice & { amountDue: string }>(
    `SELECT i.id, i.invoice_number AS "invoiceNumber", i.cfdi_uuid AS "cfdiUuid", i.status, i.currency_code AS currency,
            c.tax_id AS "customerRfc", (i.journal_entry_id IS NOT NULL AND i.status <> 'draft') AS posted,
            i.tax_amount::text AS "taxAmount", i.total_amount::text AS "totalAmount", i.amount_due::text AS "amountDue"
       FROM invoices i JOIN customers c ON c.id = i.customer_id AND c.entity_id = i.entity_id
      WHERE i.entity_id = $1 AND upper(i.cfdi_uuid) = ANY($2::text[]) AND i.status NOT IN ('void', 'cancelled')
      ORDER BY i.invoice_number`,
    [entityId, relatedUuids(note).map((uuid) => uuid.toUpperCase())]
  );
  const refusal = issuedCreditNoteRefusal(note, invoices);
  if (refusal) throw new AccountingError('CFDI_REQUIERE_DECISION', refusal);
  const [invoice] = invoices;

  const vat = noteVat(note);
  const created = await createCreditNote(
    {
      entity_id: entityId,
      invoice_id: invoice.id,
      relates_to_uuid: invoice.cfdiUuid,
      // Both post to the sales returns role (4400); the type only records which relation the CFDI carries.
      type: relationsOf(note).every((r) => r.tipoRelacion === TIPO_RELACION.DEVOLUCION) ? 'devolucion' : 'descuento',
      credit_date: toCalendarDate(preReg.documentDate),
      subtotal: new Decimal(note.total).minus(vat).toFixed(2),
      tax_amount: vat.toFixed(2),
      currency_code: note.moneda,
      cfdi_uuid: note.uuid,
    },
    userId,
    { client }
  );
  const issued = await issueCreditNote(entityId, created.id, userId, { client });
  const entry = issued.journalEntry;
  if (!entry) throw new AccountingError('CREDIT_NOTE_NOT_DRAFT', `Credit note ${created.credit_note_number} posted no entry; nothing was written.`);

  const closed = await client.query(
    `UPDATE pre_registrations SET
       status = 'completed', result_type = 'credit_note', result_id = $1, journal_entry_id = $2,
       processed_at = NOW(), processed_by = $3, error_message = NULL,
       approval_status = CASE WHEN requires_approval THEN 'approved' ELSE approval_status END,
       approved_by = CASE WHEN requires_approval THEN $3::uuid ELSE approved_by END,
       approved_at = CASE WHEN requires_approval THEN NOW() ELSE approved_at END
      WHERE id = $4 AND entity_id = $5 AND status IN ('ready', 'draft', 'error') AND result_id IS NULL`,
    [created.id, entry.id, userId, preReg.id, entityId]
  );
  const processed = await client.query(
    `UPDATE xml_documents SET processing_status = 'completed'
      WHERE id = $1 AND entity_id = $2 AND processing_status IS DISTINCT FROM 'completed'`,
    [preReg.xmlDocumentId, entityId]
  );
  if (closed.rowCount !== 1 || processed.rowCount !== 1) {
    throw new AccountingError('ISSUED_CFDI_NOT_OPEN', `CFDI ${note.uuid} changed while it was being registered; everything was rolled back.`);
  }
  return {
    creditNote: { id: created.id, number: created.credit_note_number, status: 'issued', total: new Decimal(created.total_amount).toFixed(2) },
    invoice: { id: invoice.id, number: invoice.invoiceNumber, status: invoice.status, amountDue: invoice.amountDue },
    entry: { id: entry.id, number: entry.entry_number },
  };
}
