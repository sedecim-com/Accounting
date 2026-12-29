import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import type { JournalEntry } from '../../types/index.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { reverseWithinTransaction } from '../accounting/posting.js';
import { closeVendorCredit, lockVendorCredit } from './vendor-credit-balance.js';
import { writtenOffOf } from '../payments/payment-service.js';
import { todayFor } from '../policy/today.js';
import { PAYABLE, VENDOR_CREDIT_NOTE_SOURCE } from '../xml-ingestion/received-credit-note.js';

// ============================================================
// UNDOING A RECEIVED CREDIT NOTE'S APPLICATION (MNE-001-1000, #1079)
//
// A received note is one entry and nothing else (`postReceivedCreditNote`):
// source `vendor_credit_note`, the bill as its source, the note's UUID as its
// reference, and the bill lowered by the entry's debit to accounts payable.
// Its undo is the twin of `payment unapply`: a new dated event that takes the
// ledger back by the entry's mirror (NIF B-1) and gives the bill back what the
// note took, guarded in the SQL, with an audit row. It cancels nothing before
// the SAT. What the note gave back of a bill already paid is a balance with the
// vendor (MNE-001-898, part 2): it is reversed with the note, and first taken
// off every bill it settles, and its refund in money undone.
// ============================================================

/** A bill a note may have lowered: what a note accepts, and `paid` once the note or a payment settled it. */
const UNDOABLE = [...PAYABLE, 'paid'];

export interface ReceivedCreditNoteUnapplyResult {
  note: string;
  billNumber: string;
  /** What the note's entry took off the bill, and the bill's balance around the undo, at the cent. */
  amount: string;
  /** The balance with the vendor the note had left, reversed with it; null when it left none. */
  credit: { number: string; amount: string } | null;
  dueBefore: string;
  dueAfter: string;
  status: string;
  /** The inbox row of the note, which a person names to post it again (MNE-001-1271); null for a note with none. */
  preRegistrationId: string | null;
  mirror: { id: string; entryNumber: string; date: string };
  mirrorLines: Array<{ account_code: string; account_name: string; debit_amount: string | null; credit_amount: string | null }>;
  /** Fire attestEntryAsync with this AFTER the transaction commits. */
  attestation: { entityId: string; entryId: string };
  dryRun: boolean;
}

class UnapplyDryRunRollback extends Error {
  constructor(readonly payload: ReceivedCreditNoteUnapplyResult) {
    super('dry run');
    this.name = 'UnapplyDryRunRollback';
  }
}

/**
 * Undoes the application of the received credit note `note` (its UUID) on the
 * bill `billId`, in one transaction. The bill is locked inside its entity and
 * the note's entry after it; then the mirror of that entry, dated `date`
 * (default today in the entity's zone; never in the future nor before the
 * note's entry, and only in a period that takes postings), so the cost, the
 * 1135 share and the 1130 share come back exactly as the note moved them.
 * The bill owes the note's amount again, never above its total; a `paid` bill
 * goes back to `partially_paid` when it carries payments and to `approved`
 * when it does not.
 *
 * Refused, writing nothing: with no reason; with no standing note of that
 * UUID on that bill (a second run included, so a retry writes nothing); with
 * a bad date; on a bill of another status; and on a bill closed short since,
 * whose write-off no row stores (`writtenOffOf`), as `payment unapply` refuses it.
 * Refused too while the balance the note left settles another bill or was given
 * back in money (MNE-001-1251), and before the day the last of those was undone.
 */
export async function unapplyReceivedCreditNote(
  entityId: string,
  args: { note: string; billId: string; reason: string; date?: string },
  userId: string,
  opts: { dryRun?: boolean } = {}
): Promise<ReceivedCreditNoteUnapplyResult> {
  const reason = args.reason.trim();
  if (!reason) throw new ValidationError({ key: 'vendor_credit.unapply.no_reason' }, 'reason');
  try {
    const payload = await withTransaction(async (client) => {
      const { rows: [bill] } = await client.query<{
        id: string; bill_number: string; status: string; amount_due: string; amount_paid: string;
        total_amount: string; tenant_id: string;
      }>(
        `SELECT b.id, b.bill_number, b.status, b.amount_due::text, b.amount_paid::text, b.total_amount::text, le.tenant_id
           FROM bills b JOIN legal_entities le ON le.id = b.entity_id
          WHERE b.id = $1 AND b.entity_id = $2
            FOR UPDATE OF b`,
        [args.billId, entityId]
      );
      if (!bill) throw new NotFoundError('Bill', args.billId);
      const named = { note: args.note, bill: bill.bill_number };

      const { rows: [entry] } = await client.query<JournalEntry & { payable: string }>(
        `SELECT je.*,
                (SELECT COALESCE(SUM(l.debit_amount), 0) FROM journal_entry_lines l
                   JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = je.entity_id
                                        AND ar.role = 'cxp' AND ar.qualifier IS NULL
                  WHERE l.journal_entry_id = je.id)::text AS payable
           FROM journal_entries je
          WHERE je.entity_id = $1 AND je.source_type = $2 AND je.source_id = $3 AND upper(je.reference) = upper($4)
            AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
            FOR UPDATE OF je`,
        [entityId, VENDOR_CREDIT_NOTE_SOURCE, bill.id, args.note.trim()]
      );
      if (!entry) throw new ConflictError({ key: 'vendor_credit.unapply.no_standing_note', params: named });
      const note = entry.reference ?? args.note;

      const today = await todayFor({ tenantId: bill.tenant_id, entityId }, { client });
      const date = args.date === undefined ? today : toCalendarDate(args.date);
      const noteDay = toCalendarDate(entry.entry_date);
      if (date > today) throw new ValidationError({ key: 'vendor_credit.unapply.future_date', params: { date } }, 'date');
      if (date < noteDay) {
        throw new ValidationError({ key: 'vendor_credit.unapply.before_note', params: { ...named, date, noteDay } }, 'date');
      }
      if (!UNDOABLE.includes(bill.status)) {
        throw new ConflictError({ key: 'vendor_credit.unapply.bill_status', params: { ...named, status: bill.status } });
      }
      const credit = await lockVendorCredit(client, entityId, bill.id, note);
      if (credit && credit.appliedTo.length > 0) {
        throw new ConflictError({
          key: 'vendor_credit.unapply.credit_applied',
          params: { ...named, credit: credit.number, bills: credit.appliedTo.join(', ') },
        });
      }
      if (credit && credit.refundEntries.length > 0) {
        throw new ConflictError({
          key: 'vendor_credit.unapply.credit_refunded',
          params: { ...named, credit: credit.number, entries: credit.refundEntries.join(', '), entry: credit.refundEntries[0] },
        });
      }
      if (credit?.lastUndo && date < credit.lastUndo) {
        throw new ValidationError({
          key: 'vendor_credit.unapply.before_credit_undo', params: { credit: credit.number, date, since: credit.lastUndo },
        }, 'date');
      }
      const lowersBill = new Decimal(entry.payable).greaterThan(0);
      const writtenOff = lowersBill ? await writtenOffOf(client, entityId, bill) : new Decimal(0);
      if (writtenOff.abs().greaterThanOrEqualTo('0.01')) {
        throw new ConflictError({ key: 'vendor_credit.unapply.closed_short', params: { ...named, amount: writtenOff.toFixed(2) } });
      }

      const mirror = await reverseWithinTransaction(
        client, entry, userId, `Credit note ${note} on bill ${bill.bill_number} unapplied: ${reason}`, date
      );
      if (credit && !(await closeVendorCredit(client, entityId, credit.id, date))) {
        throw new ConflictError({ key: 'vendor_credit.unapply.race', params: named });
      }
      // Invariant 3: entity, status and the bound in the statement; the row is locked, so a miss is a change under it.
      const reopened = await client.query<{ amount_due: string; status: string }>(
        `UPDATE bills SET amount_due = amount_due + $1::numeric, updated_at = NOW(),
                status = CASE WHEN status <> 'paid' OR $1::numeric = 0 THEN status
                              WHEN amount_paid > 0 THEN 'partially_paid' ELSE 'approved' END
          WHERE id = $2 AND entity_id = $3 AND status = ANY($4::text[]) AND amount_due + $1::numeric <= total_amount
          RETURNING amount_due::text, status`,
        [entry.payable, bill.id, entityId, UNDOABLE]
      );
      if (reopened.rowCount !== 1) throw new ConflictError({ key: 'vendor_credit.unapply.race', params: named });
      const after = reopened.rows[0];
      const cents = (v: Decimal.Value) => new Decimal(v).toFixed(2);

      await registrarAuditoria(client, {
        tenantId: bill.tenant_id, legalEntityId: entityId, userId,
        action: 'update', entityType: 'bills', entityId: bill.id,
        oldValues: { status: bill.status, amount_due: cents(bill.amount_due) },
        newValues: {
          evento: 'credit_note_unapply', note, bill_number: bill.bill_number, date,
          unapplied: cents(entry.payable), ...(credit ? { credit_reversed: credit.number, credit_amount: credit.amount } : {}), reversal_entry_id: mirror.id, status: after.status, amount_due: cents(after.amount_due),
        },
        reason,
      });

      const lines = await client.query<ReceivedCreditNoteUnapplyResult['mirrorLines'][number]>(
        `SELECT a.code AS account_code, a.name AS account_name, l.debit_amount, l.credit_amount
           FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id AND a.entity_id = $2
          WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
        [mirror.id, entityId]
      );
      const { rows: [inbox] } = await client.query<{ id: string }>(
        `SELECT p.id FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
          WHERE p.entity_id = $1 AND p.document_type = 'credit_note' AND p.status = 'completed' AND lower(x.cfdi_uuid) = lower($2)
          ORDER BY p.created_at DESC LIMIT 1`,
        [entityId, note]
      );
      const out: ReceivedCreditNoteUnapplyResult = {
        note, billNumber: bill.bill_number, amount: cents(entry.payable),
        credit: credit && { number: credit.number, amount: credit.amount },
        dueBefore: cents(bill.amount_due), dueAfter: cents(after.amount_due), status: after.status,
        preRegistrationId: inbox?.id ?? null,
        mirror: { id: mirror.id, entryNumber: mirror.entry_number, date },
        mirrorLines: lines.rows,
        attestation: { entityId, entryId: mirror.id },
        dryRun: Boolean(opts.dryRun),
      };
      if (opts.dryRun) throw new UnapplyDryRunRollback(out);
      return out;
    });
    return payload;
  } catch (err) {
    if (err instanceof UnapplyDryRunRollback) return err.payload;
    throw err;
  }
}
