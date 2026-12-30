import type pg from 'pg';
import type { Queryable } from '../../utils/sequence.js';
import { calendarDateIn, toCalendarDate } from '../../utils/calendar-date.js';
import { AccountingError, ValidationError } from '../../utils/errors.js';
import { VENDOR_CREDIT_REFUND_SOURCE } from '../ap/vendor-credit-balance.js';
import { CREDIT_NOTE_REFUND_SOURCE } from '../ar/customer-service.js';
import { zoneForEntity } from '../policy/today.js';

// ============================================================
// MNE-001-1251 (#1529) · THE MIRROR OF A REFUND IS NOT REVERSED
//
// The money given back on a credit note, by a vendor or to a customer, has no
// record but its entry: what the note has left subtracts the refunds with no
// posted mirror (`creditLeftSql`, `noteRefundedSql`). Reversing that mirror
// puts the money back in the ledger and leaves the refund undone for every
// reader, so the same amount could be given back twice. The refund is recorded
// again instead, with its own entry, date and audit row. The refusal gives the
// whole command: without its amount it would propose all the note has left, and
// without its account the only bank account, also when a cash box moved.
// CONTRACT: 422 REFUND_MIRROR_NOT_REVERSIBLE on the reversal routes and commands.
//
// Nor is a refund undone on a day before its own. Every reader counts it from
// its day until its mirror's: with the mirror first, the ledger would hold the
// money back on the days between and no reader would, and the balance of those
// days would not be its account's.
//
// Nor in the future: what a note has left today leaves out every refund with a
// posted mirror, so a mirror of a day to come freed the money at once, while
// the balance of today by its date still held it. A refund is not recorded in
// the future either, nor is an application undone there.
// CONTRACT: 422 VALIDATION_ERROR for both, on the same routes and commands.
// ============================================================

const REFUND_COMMANDS: Readonly<Record<string, string>> = {
  [VENDOR_CREDIT_REFUND_SOURCE]: 'vendor-credit refund record',
  [CREDIT_NOTE_REFUND_SOURCE]: 'credit-note refund record',
};

/**
 * Locks the balance whose refund `entry` is, before its mirror is written. Its readers lock it and then read, in separate
 * statements, the day of its last event and what is left (`applyVendorPayment`, `refundVendorCredit`): a mirror that
 * committed between the two gave them the day from before it and the amount from after.
 */
export async function lockRefundedBalance(db: Queryable, entry: EntryToUndo & { source_id?: string | null }): Promise<void> {
  if (!entry.source_id) return;
  if (entry.source_type === VENDOR_CREDIT_REFUND_SOURCE) {
    await db.query('SELECT 1 FROM vendor_payments WHERE id = $1 AND entity_id = $2 FOR UPDATE', [entry.source_id, entry.entity_id]);
  } else if (entry.source_type === CREDIT_NOTE_REFUND_SOURCE) {
    await db.query('SELECT 1 FROM credit_notes WHERE id = $1 AND entity_id = $2 FOR UPDATE', [entry.source_id, entry.entity_id]);
  }
}

type EntryToUndo = {
  entity_id: string; entry_number: string; entry_date: Date | string; source_type?: string | null; reverses_entry_id: string | null;
};

/** What the core of the reversal, and its rehearsal, refuse of a refund undone with a mirror on `day`; null for any other entry. */
export async function refundUndoRefusal(
  db: Queryable, entry: EntryToUndo, day: Date | string
): Promise<AccountingError | ValidationError | null> {
  if (entry.source_type && entry.source_type in REFUND_COMMANDS) {
    const date = toCalendarDate(day);
    const refundedOn = toCalendarDate(entry.entry_date);
    if (date < refundedOn) {
      return new ValidationError({
        key: 'error.VALIDATION_ERROR.refund_undone_before_its_day', params: { entry: entry.entry_number, date, day: refundedOn },
      }, 'date');
    }
    const today = calendarDateIn(await zoneForEntity(entry.entity_id, db as pg.PoolClient));
    if (date > today) {
      return new ValidationError({
        key: 'error.VALIDATION_ERROR.refund_undone_in_the_future', params: { entry: entry.entry_number, date, today },
      }, 'date');
    }
  }
  return refundMirrorRefusal(db, entry);
}

/** The keyed refusal when `entry` is the mirror of a refund's entry, naming what to run instead; null for any other. */
export async function refundMirrorRefusal(
  db: Queryable,
  entry: { entity_id: string; entry_number: string; reverses_entry_id: string | null }
): Promise<AccountingError | null> {
  if (!entry.reverses_entry_id) return null;
  // Of the accounts that share the ledger account the money moved, any one gives the same entry.
  const { rows: [undone] } = await db.query<{ refund: string; source: string; document: string; amount: string; bank: string | null; account: string | null }>(
    `SELECT e.entry_number AS refund, e.source_type AS source, COALESCE(vp.payment_number, cn.credit_note_number) AS document,
            e.total_debits::numeric(19,2)::text AS amount, own.id AS bank, own.account_name AS account
       FROM journal_entries e
       LEFT JOIN LATERAL (
         SELECT b.id, b.account_name
           FROM journal_entry_lines l
           JOIN bank_accounts b ON b.gl_account_id = l.account_id AND b.entity_id = e.entity_id
           JOIN legal_entities le ON le.id = b.entity_id AND TRIM(le.functional_currency) = TRIM(b.currency_code)
          WHERE l.journal_entry_id = e.id
            AND COALESCE(CASE WHEN e.source_type = $3 THEN l.debit_amount ELSE l.credit_amount END, 0) > 0
          ORDER BY b.is_active DESC, b.account_name COLLATE "C", b.id LIMIT 1) own ON true
       LEFT JOIN vendor_payments vp ON vp.id = e.source_id AND vp.entity_id = e.entity_id AND e.source_type = $3
       LEFT JOIN credit_notes cn ON cn.id = e.source_id AND cn.entity_id = e.entity_id AND e.source_type = $4
      WHERE e.id = $1 AND e.entity_id = $2 AND e.source_type IN ($3, $4)`,
    [entry.reverses_entry_id, entry.entity_id, VENDOR_CREDIT_REFUND_SOURCE, CREDIT_NOTE_REFUND_SOURCE]
  );
  if (!undone) return null;
  return new AccountingError('REFUND_MIRROR_NOT_REVERSIBLE', {
    key: 'error.REFUND_MIRROR_NOT_REVERSIBLE',
    params: {
      entry: entry.entry_number, refund: undone.refund, document: undone.document, command: REFUND_COMMANDS[undone.source],
      amount: undone.amount, bank: undone.bank ?? 'none', account: undone.account ?? '',
    },
  });
}
