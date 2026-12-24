import { ValidationError } from '../../utils/errors.js';

// ============================================================
// HOW THE MONEY MOVED, STATED AND NEVER ASSUMED (MNE-001-1333)
//
// The method decides the VAT and the voucher. The VAT law (art. 1o.-B) takes a
// check as paid on the date it is cashed, and the RMF 2026 (rule 2.8.1.5, III)
// asks each voucher to identify the form of payment. When a transfer was
// assumed, a check that nobody declared released its VAT that same day and
// went into the Anexo 24 as a transfer.
//
// One list per side, read by the terminal, the API and the service. The
// methods the system writes by itself (`vendor_credit`, `balance_transfer`)
// move no money and are in none of them.
// ============================================================

/** What a vendor payment may state: the CHECK of vendor_payments. */
export const VENDOR_PAYMENT_METHODS = ['cash', 'check', 'ach', 'wire', 'spei', 'credit_card', 'debit_card', 'other'] as const;

/** What a customer receipt may state: the CHECK of customer_payments. */
export const CUSTOMER_PAYMENT_METHODS = [...VENDOR_PAYMENT_METHODS, 'stripe', 'paypal'] as const;

/** What the payment of a pay run may state: the vocabulary of `paychecks.payment_method`. */
export const PAYROLL_PAYMENT_METHODS = ['direct_deposit', 'check', 'cash'] as const;

/** Refused by key when it is missing or is none of the methods, listing them. */
export function assertPaymentMethod(method: string | null | undefined, allowed: readonly string[]): string {
  const stated = (method ?? '').trim();
  if (allowed.includes(stated)) return stated;
  throw new ValidationError({
    key: 'error.VALIDATION_ERROR.payment.method_unstated',
    params: { stated: stated === '' ? 'no' : 'yes', value: stated, methods: allowed.join(', ') },
  }, 'payment_method');
}
