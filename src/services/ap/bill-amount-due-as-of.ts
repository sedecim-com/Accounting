import { VENDOR_CREDIT_NOTE_SOURCE } from '../xml-ingestion/received-credit-note.js';

// ============================================================
// WHAT A BILL OWED AT THE END OF A PAST DAY (MNE-001-649, #596)
//
// The payables mirror of `amountDueAsOfSql` (src/services/ar/customer-service.ts):
// the maintained `bills.amount_due` says what is owed now; this rebuilds what
// was owed at the end of a stated day from the rows and entries that date
// each event that moved it. Every writer of `bills.amount_due` was read:
//
//   event                              writer                           dated by
//   the bill itself                    bill approve, inbox, opening     bills.bill_date
//   cash and discount applied          payment create / apply           payment_applications.applied_on
//                                                                       (a row before 344: its payment_date)
//   unapply                            payment unapply --date           payment_applications.unapplied_at
//   reversal of the payment            payment reverse --date           vendor_payments.reversed_at, and the
//                                                                       unapplied_at it writes on its rows
//   received credit note               postReceivedCreditNote           its entry (vendor_credit_note), entry_date
//   short pay (`--mode residual`)      payment apply                    the application that closed the bill
//   void                               bill void, reversed opening      the reversal of its entry (the caller
//                                                                       binds voidedAfterSql)
//
// No event needs a column the schema lacks: no migration.
//
// NOTE (#1504): `unapplied_at` and `reversed_at` hold the DAY the operator
// dated the event with (`$1::date`, migrations 105 and 118), never an instant,
// so they are read back with `::date` on the same pool. The receivables twin
// cuts ITS reversal and credit-note instants in the entity's `zona_horaria`;
// cutting these midnights that way from a UTC session would move every
// payables event to the day before.
// ============================================================

/**
 * Statuses that mean the bill never was a payable: one never approved, and
 * one void or cancelled. A void bill can still have been owed on a past day;
 * the caller asks the ledger when it stopped (`voidedAfterSql`).
 */
export const NEVER_PAYABLE_STATUSES = ['draft', 'pending_approval', 'void', 'cancelled'] as const;

/** Cash and discount applied to bill `b`: standing at the end of `asOf`, or live today when null. */
function appliedSql(asOf: string | null): string {
  const standing = asOf === null
    ? 'pa.unapplied_at IS NULL'
    : `COALESCE(pa.applied_on, p.payment_date) <= ${asOf}
            AND p.status <> 'void'
            AND (p.status <> 'reversed' OR p.reversed_at::date > ${asOf})
            AND (pa.unapplied_at IS NULL OR pa.unapplied_at::date > ${asOf})`;
  return `COALESCE((
          SELECT SUM(pa.amount_applied + COALESCE(pa.discount_amount, 0))
          FROM payment_applications pa
          JOIN vendor_payments p ON p.id = pa.payment_id
          WHERE pa.bill_id = b.id AND ${standing}
        ), 0)`;
}

/**
 * Received credit notes on bill `b`: what their entries took off its payable
 * line, posted by the end of `asOf` and not reversed by then, or standing
 * today when null. The same reading as `writtenOffOf` (payment-service.ts).
 */
function notedSql(asOf: string | null): string {
  const standing = asOf === null
    ? 'je.reversed_by_entry_id IS NULL'
    : `je.entry_date <= ${asOf}
            AND (je.reversed_by_entry_id IS NULL
              OR (SELECT rev.entry_date FROM journal_entries rev WHERE rev.id = je.reversed_by_entry_id) > ${asOf})`;
  return `COALESCE((
          SELECT SUM(l.debit_amount)
          FROM journal_entries je
          JOIN journal_entry_lines l ON l.journal_entry_id = je.id
          JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = b.entity_id
                               AND ar.role = 'cxp' AND ar.qualifier IS NULL
          WHERE je.entity_id = b.entity_id AND je.source_type = '${VENDOR_CREDIT_NOTE_SOURCE}'
            AND je.source_id = b.id AND je.status = 'posted' AND ${standing}
        ), 0)`;
}

/**
 * What bill `b` still owed at the end of `asOfParam` (a SQL date parameter).
 * The ONE definition for payables, as `amountDueAsOfSql` is for receivables:
 * the total, less the cash and discount applied (header), the notes, and a
 * short pay once its day has come.
 *
 * A SHORT PAY is stored nowhere: `payment apply --mode residual` lowers the
 * balance by more than the row it writes. It is what the standing rows and
 * notes do not explain (the reading of `writtenOffOf`), and it happened on the
 * day of the application that closed the bill: the last one written, because a
 * bill closed short takes no further application, note, unapply or reversal.
 *
 * A bill PAID ON THE SPOT (an inbox CFDI approved with its debit to the bank:
 * born `paid`, `amount_paid` = total, no application row) never was a payable
 * and owed 0 on every date, as `amountDueAsOfSql` reads a cash sale.
 *
 * NOTE: the counts and the last row are index probes per paid bill; NOT
 * EXISTS can be planned as a scan of every application.
 */
export function billAmountDueAsOfSql(asOfParam: string): string {
  const asOf = `${asOfParam}::date`;
  return `(CASE WHEN b.status = 'paid' AND b.amount_paid >= b.total_amount
        AND (SELECT COUNT(*) FROM payment_applications born WHERE born.bill_id = b.id) = 0
      THEN 0.0000 ELSE b.total_amount
      - ${appliedSql(asOf)}
      - ${notedSql(asOf)}
      - (CASE WHEN b.status = 'paid' AND (
          SELECT COALESCE(last.applied_on, lp.payment_date)
          FROM payment_applications last
          JOIN vendor_payments lp ON lp.id = last.payment_id
          WHERE last.bill_id = b.id AND last.unapplied_at IS NULL
          ORDER BY last.created_at DESC, last.id DESC LIMIT 1
        ) <= ${asOf}
        THEN b.total_amount - b.amount_due - ${appliedSql(null)} - ${notedSql(null)}
        ELSE 0 END) END)`;
}
