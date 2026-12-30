import type pg from 'pg';
import type { Queryable } from '../../utils/sequence.js';
import { calendarDateIn, toCalendarDate } from '../../utils/calendar-date.js';
import { AccountingError, AppError, ValidationError } from '../../utils/errors.js';
import { VENDOR_CREDIT_REFUND_SOURCE } from '../ap/vendor-credit-balance.js';
import { CREDIT_NOTE_REFUND_SOURCE } from '../ar/customer-service.js';
import { resolveOwnAccount } from '../payments/own-bank-account.js';
import { zoneForEntity } from '../policy/today.js';
import { assertBankCurrency, bankAccountOf } from './ar-ap-posting.js';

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
// without its account the only bank account, also when a cash box moved. The
// account is the one its audit row names, and only while it still gives the same
// line; if not, the refusal says to check it and does not choose one.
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
  // The money's line is the refund's debit when a vendor gave it and its credit when a customer got it.
  const { rows: [undone] } = await db.query<Undone>(
    `SELECT e.entry_number AS refund, e.source_type AS source, COALESCE(vp.payment_number, cn.credit_note_number) AS document,
            e.total_debits::numeric(19,2)::text AS amount, money.id AS ledger_id, money.code AS ledger,
            COALESCE(vp.currency_code, cn.currency_code) AS currency, le.functional_currency AS functional,
            COALESCE(said.new_values ? 'bank_account_id' OR said.new_values ->> 'bank_account' IS NULL, false) AND said.id IS NOT NULL AS known,
            said.new_values ->> 'bank_account_id' AS bank
       FROM journal_entries e
       JOIN legal_entities le ON le.id = e.entity_id
       LEFT JOIN vendor_payments vp ON vp.id = e.source_id AND vp.entity_id = e.entity_id AND e.source_type = $3
       LEFT JOIN credit_notes cn ON cn.id = e.source_id AND cn.entity_id = e.entity_id AND e.source_type = $4
       LEFT JOIN LATERAL (
         SELECT a.id, a.code FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id AND a.entity_id = e.entity_id
          WHERE l.journal_entry_id = e.id
            AND COALESCE(CASE WHEN e.source_type = $3 THEN l.debit_amount ELSE l.credit_amount END, 0) > 0
          ORDER BY l.line_number LIMIT 1) money ON true
       LEFT JOIN LATERAL (
         SELECT al.id, al.new_values FROM audit_log al
          WHERE al.tenant_id = le.tenant_id AND al.entity_type = CASE WHEN e.source_type = $3 THEN 'vendor_payments' ELSE 'credit_notes' END
            AND al.entity_id = e.source_id AND al.new_values ->> 'evento' = 'refund' AND al.new_values ->> 'entry' = e.entry_number
          LIMIT 1) said ON true
      WHERE e.id = $1 AND e.entity_id = $2 AND e.source_type IN ($3, $4)`,
    [entry.reverses_entry_id, entry.entity_id, VENDOR_CREDIT_REFUND_SOURCE, CREDIT_NOTE_REFUND_SOURCE]
  );
  if (!undone) return null;
  const same = undone.known ? await sameAccountToday(db as pg.PoolClient, entry.entity_id, undone) : null;
  return new AccountingError('REFUND_MIRROR_NOT_REVERSIBLE', {
    key: 'error.REFUND_MIRROR_NOT_REVERSIBLE',
    params: {
      entry: entry.entry_number, refund: undone.refund, document: undone.document, command: REFUND_COMMANDS[undone.source],
      amount: undone.amount, bank: same ? same.id ?? 'none' : 'check', account: same?.name ?? '', ledger: undone.ledger ?? '-',
    },
  });
}

/**
 * The bank account the audit row of each of these refunds says it moved, by entry. Absent for any other entry, for a refund
 * that named none, and for one whose row is from before its id was kept, which says a name and proves no account.
 */
export async function bankAccountsOfRefunds(
  db: Queryable, entityId: string, entryIds: readonly string[]
): Promise<Map<string, { id: string; name: string }>> {
  if (entryIds.length === 0) return new Map();
  const { rows } = await db.query<{ entry_id: string; id: string; name: string }>(
    `SELECT DISTINCT ON (e.id) e.id AS entry_id, b.id, b.account_name AS name
       FROM journal_entries e
       JOIN legal_entities le ON le.id = e.entity_id
       JOIN audit_log al ON al.tenant_id = le.tenant_id AND al.entity_type = CASE WHEN e.source_type = $3 THEN 'vendor_payments' ELSE 'credit_notes' END
        AND al.entity_id = e.source_id AND al.new_values ->> 'evento' = 'refund' AND al.new_values ->> 'entry' = e.entry_number
       JOIN bank_accounts b ON b.id::text = al.new_values ->> 'bank_account_id' AND b.entity_id = e.entity_id
      WHERE e.id = ANY($1::uuid[]) AND e.entity_id = $2 AND e.source_type IN ($3, $4)
      ORDER BY e.id, al.id`,
    [[...entryIds], entityId, VENDOR_CREDIT_REFUND_SOURCE, CREDIT_NOTE_REFUND_SOURCE]
  );
  return new Map(rows.map((r) => [r.entry_id, { id: r.id, name: r.name }]));
}

interface Undone {
  refund: string; source: string; document: string; amount: string; currency: string; functional: string;
  /** The account of the ledger its money line moved. */
  ledger_id: string | null; ledger: string | null;
  /** The audit row of the refund says which account of ours it moved: `bank`, or the bank role's when null. */
  known: boolean; bank: string | null;
}

/**
 * The account the refund moved, when naming it to its command today, or naming
 * none if it named none, gives that same account and the same line; else null.
 * Since then it may have been closed or linked to another ledger account, the
 * role may have changed, or an account may have been opened where there was none.
 */
async function sameAccountToday(client: pg.PoolClient, entityId: string, undone: Undone): Promise<{ id: string | null; name: string } | null> {
  const [currency, functional] = [undone.currency.trim(), undone.functional.trim()];
  try {
    const { account } = await resolveOwnAccount(client, {
      entityId, direction: undone.source === VENDOR_CREDIT_REFUND_SOURCE ? 'in' : 'out', method: null, currency, functional, named: undone.bank,
    });
    const bank = await bankAccountOf(client, entityId, account?.id ?? null);
    assertBankCurrency(bank, currency, undone.document);
    return (account?.id ?? null) === undone.bank && bank.glAccountId === undone.ledger_id ? { id: undone.bank, name: account?.name ?? '' } : null;
  } catch (err) {
    // What the command would refuse is no advice; any other failure is not an answer.
    if (err instanceof AppError) return null;
    throw err;
  }
}
