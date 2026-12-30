import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, NotFoundError, ValidationError, type ErrorMessageKey } from '../../utils/errors.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { attestEntryAsync } from '../accounting/posting.js';
import { postCreditNoteRefundEntry } from '../accounting/ar-ap-posting.js';
import { movedAccounts, resolveOwnAccount, type MovedAccounts } from '../payments/own-bank-account.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { todayFor } from '../policy/today.js';
import { CREDIT_NOTE_REFUND_SOURCE, noteRefundedSql } from './customer-service.js';

// ============================================================
// A CREDIT NOTE PAID BACK TO THE CUSTOMER (MNE-001-1308, #1782)
//
// RLIVA art. 24 lets the VAT of a note on a collected sale be deducted only
// once the money has effectively been returned to the buyer, or once the
// obligation to give it back ends. Applying the note to another invoice is the
// second; this is the first, and nothing recorded it: the only way was an
// entry by hand that named no note, so no paper could tell in which month the
// customer got the money.
//
// It records money that already left, as `payment record` does: DR the
// receivable the note had credited, CR the bank. THE ENTRY IS THE RECORD: the
// note keeps no second figure, and every reader of what a note has left
// subtracts its standing refund entries (`noteRefundedSql`). So `entry
// reverse` on it is the whole undo, from the day of its mirror.
// ============================================================

export interface CreditNoteRefundResult extends MovedAccounts {
  creditNoteNumber: string;
  amount: string;
  date: string;
  entryId: string;
  entryNumber: string;
  availableBefore: string;
  availableAfter: string;
  warnings?: ErrorMessageKey[];
  dryRun: boolean;
}

/** Carries the rehearsal's result out of the transaction it undoes. */
class RefundDryRunRollback extends Error {
  constructor(public readonly payload: CreditNoteRefundResult) {
    super('dry-run');
  }
}

/**
 * What the note gave back in money, and the last day an application or a
 * refund of it was undone: before that day the credit was still in use, so
 * nothing new takes it earlier (the void of a note reads the same bound).
 */
export async function noteRefunds(
  client: pg.PoolClient, entityId: string, noteId: string
): Promise<{ refunded: string; freeSince: string | null }> {
  const { rows: [r] } = await client.query<{ refunded: string; free_since: string | null }>(
    `SELECT ${noteRefundedSql()}::text AS refunded,
            GREATEST((SELECT MAX(a.unapplied_on) FROM credit_note_applications a WHERE a.credit_note_id = cn.id),
                     (SELECT MAX(m.entry_date) FROM journal_entries e JOIN journal_entries m ON m.id = e.reversed_by_entry_id
                       WHERE e.entity_id = cn.entity_id AND e.source_type = '${CREDIT_NOTE_REFUND_SOURCE}' AND e.source_id = cn.id))::text AS free_since
       FROM credit_notes cn WHERE cn.id = $1 AND cn.entity_id = $2`,
    [noteId, entityId]
  );
  return { refunded: r.refunded, freeSince: r.free_since };
}

/**
 * Records the money given back on an issued note, in one transaction with its
 * entry and its audit row. Without `amount`, all it has left; without `date`,
 * today in the entity's zone. Refused, writing nothing: a note that is not
 * issued, or has nothing left; more than it has left; a day before the note or
 * before its last undo, or in the future; and a note in another currency, whose
 * exchange difference nothing here computes. A closed period refuses the entry.
 * Without `bankAccountId`, the entity's only bank account, or a refusal naming
 * them (`resolveOwnAccount`): the note keeps no method, so cash names its box.
 * With `confirmed`, the accounts of the rehearsal, an entry that would move
 * others is refused (`movedAccounts`).
 */
export async function refundCreditNote(
  entityId: string,
  noteId: string,
  args: { amount?: string; date?: string; bankAccountId?: string | null },
  userId: string,
  opts: { dryRun?: boolean; confirmed?: MovedAccounts } = {}
): Promise<CreditNoteRefundResult> {
  let tenantId = '';
  const run = async (client: pg.PoolClient): Promise<CreditNoteRefundResult> => {
    const { rows: [note] } = await client.query<{
      tenant_id: string; credit_note_number: string; status: string; credit_date: string; currency_code: string;
      functional: string; total_amount: string; amount_applied: string;
    }>(
      `SELECT cn.tenant_id, cn.credit_note_number, cn.status, cn.credit_date::text AS credit_date, cn.currency_code,
              le.functional_currency AS functional, cn.total_amount::text, cn.amount_applied::text
         FROM credit_notes cn JOIN legal_entities le ON le.id = cn.entity_id
        WHERE cn.id = $1 AND cn.entity_id = $2 FOR UPDATE OF cn`,
      [noteId, entityId]
    );
    if (!note) throw new NotFoundError('Credit note', noteId);
    tenantId = note.tenant_id;
    const named = { note: note.credit_note_number };
    const { refunded, freeSince } = await noteRefunds(client, entityId, noteId);
    const available = new Decimal(note.total_amount).minus(note.amount_applied).minus(refunded);
    if (note.status !== 'issued' || !available.greaterThan(0)) {
      throw new ConflictError({ key: 'credit_note.refund.nothing_left', params: { ...named, status: note.status } });
    }
    if (note.currency_code !== note.functional) {
      throw new ValidationError({
        key: 'credit_note.refund.foreign', params: { ...named, currency: note.currency_code, functional: note.functional },
      });
    }
    const amount = new Decimal(args.amount ?? available);
    if (!amount.isFinite() || !amount.greaterThan(0) || amount.decimalPlaces() > 2) {
      throw new ValidationError({ key: 'credit_note.refund.amount_invalid', params: { ...named, amount: String(args.amount) } }, 'amount');
    }
    if (amount.greaterThan(available)) {
      throw new ValidationError({
        key: 'credit_note.refund.exceeds_available', params: { ...named, available: available.toFixed(2), amount: amount.toFixed(2) },
      }, 'amount');
    }
    const today = await todayFor({ tenantId, entityId }, { client });
    const date = args.date === undefined ? today : toCalendarDate(args.date);
    const from = freeSince !== null && freeSince > note.credit_date ? freeSince : note.credit_date;
    if (date < from || date > today) {
      throw new ValidationError({ key: 'credit_note.refund.date', params: { ...named, date, from, to: today } }, 'date');
    }

    const own = await resolveOwnAccount(client, {
      entityId, direction: 'out', method: null, currency: note.currency_code, functional: note.functional, named: args.bankAccountId,
    });
    const entry = await postCreditNoteRefundEntry(client, {
      id: noteId, entity_id: entityId, credit_note_number: note.credit_note_number, currency: note.currency_code,
      amount: amount.toFixed(2), date, bank_account_id: own.account?.id ?? null,
    }, userId);
    const moved = await movedAccounts(client, entityId, entry.id, note.credit_note_number, own.account, opts.confirmed);
    const out: CreditNoteRefundResult = {
      creditNoteNumber: note.credit_note_number, amount: amount.toFixed(2), date, entryId: entry.id, entryNumber: entry.entry_number,
      availableBefore: available.toFixed(2), availableAfter: available.minus(amount).toFixed(2),
      ...moved, warnings: own.warning ? [own.warning] : [], dryRun: opts.dryRun === true,
    };
    await registrarAuditoria(client, {
      tenantId, legalEntityId: entityId, userId, action: 'update', entityType: 'credit_notes', entityId: noteId,
      oldValues: { available: out.availableBefore },
      newValues: { evento: 'refund', amount: out.amount, date, entry: out.entryNumber, available: out.availableAfter, bank_account: own.account?.name ?? null, bank_account_id: own.account?.id ?? null },
    });
    if (opts.dryRun) throw new RefundDryRunRollback(out);
    return out;
  };
  try {
    const done = await withTransaction(run);
    attestEntryAsync(tenantId, entityId, done.entryId);
    return done;
  } catch (err) {
    if (err instanceof RefundDryRunRollback) return err.payload;
    throw err;
  }
}
