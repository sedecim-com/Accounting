import type pg from 'pg';
import { ValidationError } from '../../utils/errors.js';
import { calendarDateOf, toCalendarDate } from '../../utils/calendar-date.js';
import { entityUsesCashBasisIva, type MetodoPago } from '../accounting/iva-cash-basis.js';

// ============================================================
// THE PAYMENT METHOD OF A SALE, STATED WHEN IT IS CAPTURED (MNE-001-1334, #1531)
//
// RMF 2026 rule 2.7.1.32: a sale not paid when its CFDI is issued takes a CFDI
// for the total and one payment complement per collection (PPD). Rule 2.7.1.39
// lets it be PUE all the same if it was agreed, or is expected, to be paid
// whole by the last day of the month of the CFDI, and is. So the credit days
// do not say it: a sale at 20 days can be either, and only who issues it
// knows. The word decides the month its VAT is owed (LIVA arts. 1o.-B and 11).
//
// `createInvoice` and `updateDraftInvoice` are the two writers that take it
// from a person, and every door goes through them: the terminal and the API.
// The two that copy a document already issued say what they do at their own
// INSERT (opening-invoices.ts, issued-invoice-approval.ts).
// ============================================================

/** c_MetodoPago of the SAT, whole. */
export const PAYMENT_METHODS = ['PUE', 'PPD'] as const satisfies readonly MetodoPago[];

/** The rule a PUE collected after its month breaks, as it is cited. */
const PUE_RULE = 'RMF 2026, 2.7.1.39';

/**
 * What the invoice stores. Refuses by key, before a number is drawn: on
 * Mexican books an invoice that does not say it, or says another word; and on
 * any other books one that does say it, where it means nothing.
 */
export async function statedPaymentMethod(
  client: pg.PoolClient, entityId: string, stated: string | null | undefined
): Promise<MetodoPago | null> {
  const typed = (stated ?? '').trim();
  if (!(await entityUsesCashBasisIva(client, entityId))) {
    if (typed === '') return null;
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.invoice.payment_method_not_mexican' }, 'cfdi_metodo_pago');
  }
  if (typed === '') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.invoice.payment_method_missing' }, 'cfdi_metodo_pago');
  }
  const method = PAYMENT_METHODS.find((m) => m === typed.toUpperCase());
  if (!method) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.invoice.payment_method_unknown', params: { value: typed, allowed: PAYMENT_METHODS.join(', ') },
    }, 'cfdi_metodo_pago');
  }
  return method;
}

/** A PUE that falls due after the month it is issued in: not refused, because who issues it may still expect to be paid. */
export interface PueDueAfterMonth {
  invoiceNumber: string;
  dueDate: string;
  /** The last day a PUE of that date may be collected. */
  lastDay: string;
  rule: string;
}

export function pueDueAfterMonth(invoice: {
  invoice_number: string; cfdi_metodo_pago: string | null; invoice_date: Date | string; due_date: Date | string;
}): PueDueAfterMonth | null {
  if (invoice.cfdi_metodo_pago !== 'PUE') return null;
  const [year, month] = toCalendarDate(invoice.invoice_date).split('-').map(Number);
  const lastDay = calendarDateOf(year, month + 1, 0);
  const dueDate = toCalendarDate(invoice.due_date);
  return dueDate > lastDay ? { invoiceNumber: invoice.invoice_number, dueDate, lastDay, rule: PUE_RULE } : null;
}
