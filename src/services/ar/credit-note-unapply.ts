import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { JournalEntryType } from '../../types/index.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { AccountingError, ConflictError, ErrorCodes, NotFoundError, ValidationError } from '../../utils/errors.js';
import { judgeSoftClosedPosting } from '../accounting/soft-close-posting.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { todayFor, zoneFor } from '../policy/today.js';
import { noteAppliedOnSql } from './customer-service.js';
import { noteRefunds } from './credit-note-refund.js';

// ============================================================
// UNDOING A CREDIT NOTE'S APPLICATION (MNE-001-1233, #1695)
//
// The twin of `receipt unapply`: a new dated event, never a delete. The rows
// are closed with who, when and why (414), the invoice owes the amount again
// and the note has it available again.
//
// IT POSTS NOTHING, because the application posted nothing: a note moves the
// ledger when it is issued (credit-note-service.ts), and applying it only
// spread that credit over invoices. What it moved is the subledger, on two
// documents, and both go back here. The note's entry is undone by
// `credit-note void`, which this act opens.
//
// THE DATE follows the receipt's rules: today in the entity's zone when none is
// given, never in the future, never before the application. With no entry, no
// posting judges the period, so this asks what the posting asks: a hard-closed
// or locked one refuses, and a soft-closed one answers by the panel's
// `soft_close_posting`, as the entry of `receipt unapply` would. Otherwise the
// invoice's balance at the end of a closed month would change.
// ============================================================

/** An invoice a note may have lowered: what `applyCreditNote` accepts, and `paid` once something settled it. */
const UNDOABLE = ['sent', 'viewed', 'partially_paid', 'overdue', 'paid'];

export interface CreditNoteUnapplyResult {
  creditNoteNumber: string;
  invoiceNumber: string;
  /** What the note had taken off the invoice, and both balances around the undo, at the cent. */
  amount: string;
  dueBefore: string;
  dueAfter: string;
  invoiceStatus: string;
  availableBefore: string;
  availableAfter: string;
  noteStatus: string;
  date: string;
  dryRun: boolean;
}

class UnapplyDryRunRollback extends Error {
  constructor(readonly payload: CreditNoteUnapplyResult) {
    super('dry run');
    this.name = 'UnapplyDryRunRollback';
  }
}

/**
 * Refuses `date` when its period takes no posting: applying a note, or undoing it, posts nothing, so nothing else asks.
 * The row is held FOR SHARE, so a close cannot pass between this and the commit. A soft-closed period is judged by the
 * panel key as an engine's event, like a receipt's unapply.
 */
export async function requirePeriodTakes(
  client: pg.PoolClient, ctx: { tenantId: string; entityId: string }, date: string, event: 'apply' | 'unapply'
): Promise<void> {
  const { rows: [period] } = await client.query<{ status: string; period_name: string }>(
    `SELECT status, period_name FROM fiscal_periods
      WHERE entity_id = $1 AND start_date <= $2::date AND end_date >= $2::date AND status NOT IN ('hard_close', 'locked')
      ORDER BY period_number LIMIT 1 FOR SHARE`,
    [ctx.entityId, date]
  );
  if (!period) throw new AccountingError(ErrorCodes.PERIOD_CLOSED, { key: `credit_note.${event}.period_closed`, params: { date } });
  await judgeSoftClosedPosting(ctx, period, {
    entry_type: JournalEntryType.AUTO_PAYMENT,
    source_type: event === 'apply' ? 'credit_note_application' : 'credit_note_unapplication', is_reversal: false,
  }, client);
}

/**
 * Undoes every live application of the note on the invoice, in one
 * transaction. The note is locked first and the invoice after it, the order of
 * `applyCreditNote`. A `paid` invoice goes back to `partially_paid` when it
 * carries collections and to `sent` when it does not; the note, `applied` or
 * not, is `issued` with the amount available.
 *
 * Refused, writing nothing: with no reason; with no live application (a second
 * run included); with a bad date; in a closed period; and on an invoice whose
 * status no application leaves.
 */
export async function unapplyCreditNote(
  entityId: string,
  noteId: string,
  args: { invoiceId: string; reason: string; date?: string },
  userId: string,
  opts: { dryRun?: boolean } = {}
): Promise<CreditNoteUnapplyResult> {
  const reason = args.reason.trim();
  if (!reason) throw new ValidationError({ key: 'credit_note.unapply.no_reason' }, 'reason');
  try {
    return await withTransaction(async (client) => {
      const { rows: [note] } = await client.query<{
        tenant_id: string; credit_note_number: string; status: string; total_amount: string; amount_applied: string;
      }>(
        `SELECT tenant_id, credit_note_number, status, total_amount::text, amount_applied::text
           FROM credit_notes WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
        [noteId, entityId]
      );
      if (!note) throw new NotFoundError('Credit note', noteId);
      const { rows: [invoice] } = await client.query<{
        id: string; invoice_number: string; status: string; amount_due: string;
      }>(
        `SELECT id, invoice_number, status, amount_due::text FROM invoices WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
        [args.invoiceId, entityId]
      );
      if (!invoice) throw new NotFoundError('Invoice', args.invoiceId);
      const named = { note: note.credit_note_number, invoice: invoice.invoice_number };

      const ctx = { tenantId: note.tenant_id, entityId };
      const zone = await zoneFor(ctx, client);
      const { rows: live } = await client.query<{ id: string; amount: string; day: string }>(
        `SELECT cna.id, cna.amount_applied::text AS amount, ${noteAppliedOnSql('cna', '$3')}::text AS day
           FROM credit_note_applications cna
          WHERE cna.credit_note_id = $1 AND cna.invoice_id = $2 AND cna.unapplied_on IS NULL
            FOR UPDATE`,
        [noteId, invoice.id, zone]
      );
      if (live.length === 0) throw new ConflictError({ key: 'credit_note.unapply.nothing_to_unapply', params: named });

      const today = await todayFor(ctx, { client });
      const date = args.date === undefined ? today : toCalendarDate(args.date);
      const appliedOn = live.map((r) => r.day).sort().at(-1)!;
      if (date > today) throw new ValidationError({ key: 'credit_note.unapply.date_future', params: { ...named, date, today } }, 'date');
      if (date < appliedOn) {
        throw new ValidationError({ key: 'credit_note.unapply.date_before_application', params: { ...named, date, appliedOn } }, 'date');
      }
      if (!UNDOABLE.includes(invoice.status)) {
        throw new ConflictError({ key: 'credit_note.unapply.invoice_status', params: { ...named, status: invoice.status } });
      }
      await requirePeriodTakes(client, ctx, date, 'unapply');

      // Invariant 3: every live row read above, the note and the invoice of this entity, each within its bounds.
      const amount = live.reduce((s, r) => s.plus(r.amount), new Decimal(0));
      const race = () => new ConflictError({ key: 'credit_note.unapply.race', params: named });
      const closed = await client.query(
        `UPDATE credit_note_applications a SET unapplied_on = $1::date, unapplied_by = $2, unapply_reason = $3
          WHERE a.id = ANY($4::uuid[]) AND a.unapplied_on IS NULL
            AND a.credit_note_id = (SELECT id FROM credit_notes WHERE id = $5 AND entity_id = $6)`,
        [date, userId, reason, live.map((r) => r.id), noteId, entityId]
      );
      if (closed.rowCount !== live.length) throw race();
      const reopened = await client.query<{ amount_due: string; status: string }>(
        `UPDATE invoices SET amount_due = amount_due + $1, updated_at = NOW(),
                status = CASE WHEN status <> 'paid' THEN status WHEN amount_paid > 0 THEN 'partially_paid' ELSE 'sent' END
          WHERE id = $2 AND entity_id = $3 AND status = ANY($4::text[]) AND amount_due + amount_paid + $1 <= total_amount
          RETURNING amount_due::text, status`,
        [amount.toFixed(4), invoice.id, entityId, UNDOABLE]
      );
      if (reopened.rowCount !== 1) throw race();
      const released = await client.query<{ amount_applied: string; status: string }>(
        `UPDATE credit_notes SET amount_applied = amount_applied - $1, status = 'issued', updated_at = NOW()
          WHERE id = $2 AND entity_id = $3 AND status IN ('issued', 'applied') AND amount_applied >= $1
          RETURNING amount_applied::text, status`,
        [amount.toFixed(4), noteId, entityId]
      );
      if (released.rowCount !== 1) throw race();

      const cents = (v: Decimal.Value) => new Decimal(v).toFixed(2);
      const { refunded } = await noteRefunds(client, entityId, noteId);
      const available = (applied: string) => cents(new Decimal(note.total_amount).minus(applied).minus(refunded));
      const out: CreditNoteUnapplyResult = {
        creditNoteNumber: note.credit_note_number, invoiceNumber: invoice.invoice_number, amount: cents(amount),
        dueBefore: cents(invoice.amount_due), dueAfter: cents(reopened.rows[0].amount_due), invoiceStatus: reopened.rows[0].status,
        availableBefore: available(note.amount_applied), availableAfter: available(released.rows[0].amount_applied),
        noteStatus: released.rows[0].status, date, dryRun: opts.dryRun === true,
      };
      await registrarAuditoria(client, {
        tenantId: note.tenant_id, legalEntityId: entityId, userId,
        action: 'update', entityType: 'credit_notes', entityId: noteId,
        oldValues: { status: note.status, available: out.availableBefore, invoice_due: out.dueBefore, invoice_status: invoice.status },
        newValues: {
          evento: 'unapply', invoice: out.invoiceNumber, date, unapplied: out.amount,
          status: out.noteStatus, available: out.availableAfter, invoice_due: out.dueAfter, invoice_status: out.invoiceStatus,
        },
        reason,
      });
      if (opts.dryRun) throw new UnapplyDryRunRollback(out);
      return out;
    });
  } catch (err) {
    if (err instanceof UnapplyDryRunRollback) return err.payload;
    throw err;
  }
}
