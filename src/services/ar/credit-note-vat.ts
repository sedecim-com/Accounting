import Decimal from 'decimal.js';

// ============================================================
// THE VAT A CUSTOMER CREDIT NOTE GIVES BACK (#1513)
//
// LIVA art. 7o., first and second paragraphs: a return, discount or bonus
// lowers the VAT of the operation it lowers, and the note shows it. The VAT of
// a note on an invoice is therefore read off that invoice: the note's subtotal
// times the invoice's VAT over the invoice's subtotal. Rate by rate, a mixed
// invoice gives the same figure: each rate's base drops in the note's share of
// the subtotal, so its VAT is note subtotal x that rate's VAT / invoice
// subtotal, and the rates add up to the invoice's VAT. One rule for both
// doors that write a note on an invoice: `credit-note create` (which derives
// the VAT when none is typed) and the issued type E that `cfdi post` registers.
// ============================================================

/** How far a note's VAT may sit from its invoice's proportion: one cent, for the rounding of each side. */
const NOTE_VAT_TOLERANCE = new Decimal('0.01');

/** The invoice figures the proportion is read from. */
export interface InvoiceVatProportion {
  subtotal: Decimal.Value;
  taxAmount: Decimal.Value;
}

/**
 * The exact VAT, unrounded, that a note carries in its invoice's proportion; 0 on an invoice with no subtotal.
 * A hand note is measured by its subtotal (subtotal x VAT / invoice subtotal); a CFDI that arrives with its
 * VAT already in it, by its total (total x VAT / invoice total). Both are the same proportion of one invoice.
 */
export function proportionalNoteVat(
  note: { subtotal: Decimal.Value } | { total: Decimal.Value },
  invoice: InvoiceVatProportion
): Decimal {
  const base = new Decimal(invoice.subtotal);
  if (base.lessThanOrEqualTo(0)) return new Decimal(0);
  return 'subtotal' in note
    ? new Decimal(note.subtotal).times(invoice.taxAmount).dividedBy(base)
    : new Decimal(note.total).times(invoice.taxAmount).dividedBy(base.plus(invoice.taxAmount));
}

/** True when `vat` sits more than a cent off `expected` (compared at the ledger's four decimals). */
export function vatOffProportion(vat: Decimal.Value, expected: Decimal.Value): boolean {
  return new Decimal(vat).minus(expected).abs().toDecimalPlaces(4).greaterThan(NOTE_VAT_TOLERANCE);
}
