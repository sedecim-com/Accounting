import Decimal from 'decimal.js';
import type pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../database/connection.js';
import { nextEntityNumber } from '../../utils/sequence.js';
import { registrarAuditoria } from '../audit/audit-log.js';

// ============================================================
// THE BALANCE IN THE ENTITY'S FAVOUR WITH A VENDOR (MNE-001-898, part 2, #1074)
//
// A received credit note on a bill already paid has no payable to lower. What
// the vendor gives back waits as a row of its own in vendor_payments (415,
// method `vendor_credit`) and in the account of advances to vendors, exactly
// where `payment unapply` leaves the cash of a payment taken off its bill.
// `payment apply` then settles another bill of the same vendor with it: two
// reciprocal debts extinguish each other up to the smaller one (CCF arts. 2185
// and 2186), and that extinction is the payment that makes the other bill's
// VAT creditable (LIVA arts. 1o.-B and 5o. fr. III).
//
// Or the vendor gives it back in money (MNE-001-1251, vendor-credit-refund.ts).
// The refund's entry is its only record, so every reader of what a balance has
// left goes through `creditLeftSql`, which subtracts the standing ones.
//
// NOTE: a row there and not a table of its own, as the customer's transferred
// credit is a customer_payments row (339): the application, its undo, the
// DIOT, the IVA paper and the dated aging read it with no second source.
// ============================================================

/** `vendor_payments.payment_method` of a balance a credit note left (415). It moved no money. */
export const VENDOR_CREDIT_METHOD = 'vendor_credit';

/** `source_type` of the entry `vendor-credit refund record` posts; its `source_id` is the balance's row (MNE-001-1251). */
export const VENDOR_CREDIT_REFUND_SOURCE = 'vendor_credit_refund';

/**
 * SQL: what the vendor gave back in money of the credit row `alias`: its refund
 * entries, from their day until the day of their mirror. Read from the entries,
 * which are the only record; with `asOf` null, the ones standing now.
 */
function creditRefundedSql(alias: string, asOf: string | null): string {
  return `COALESCE((SELECT SUM(re.total_debits) FROM journal_entries re
                      LEFT JOIN journal_entries rm ON rm.id = re.reversed_by_entry_id AND rm.status = 'posted'
                     WHERE re.entity_id = ${alias}.entity_id AND re.source_type = '${VENDOR_CREDIT_REFUND_SOURCE}'
                       AND re.source_id = ${alias}.id AND re.status = 'posted'
                       AND ${asOf === null ? 'rm.id IS NULL' : `re.entry_date <= ${asOf} AND (rm.id IS NULL OR rm.entry_date > ${asOf})`}), 0)`;
}

/**
 * SQL: what the vendor_payments row `alias` still has to apply, live, or at the
 * end of the day `asOf` (a SQL date): its amount less what settles bills and,
 * on a balance a note left, less what the vendor gave back in money.
 */
export function creditLeftSql(alias: string, asOf: string | null): string {
  const standing = asOf === null
    ? 'vc_pa.unapplied_at IS NULL'
    : `COALESCE(vc_pa.applied_on, ${alias}.payment_date) <= ${asOf}
         AND (vc_pa.unapplied_at IS NULL OR vc_pa.unapplied_at::date > ${asOf})`;
  return `(${alias}.payment_amount - COALESCE((SELECT SUM(vc_pa.amount_applied) FROM payment_applications vc_pa
                                                WHERE vc_pa.payment_id = ${alias}.id AND ${standing}), 0)
           - ${creditRefundedSql(alias, asOf)})`;
}

/** Records the balance the entry `journalEntryId` left with the vendor, on the entry's own client; its number. */
export async function openVendorCredit(
  client: pg.PoolClient,
  credit: {
    tenantId: string; entityId: string; vendorId: string; billId: string; billNumber: string;
    note: string; amount: string; currency: string; date: string; journalEntryId: string;
  },
  userId: string
): Promise<string> {
  const number = await nextEntityNumber(client, credit.entityId, VENDOR_CREDIT_METHOD, 'VCR', credit.date);
  const id = uuidv4();
  await client.query(
    `INSERT INTO vendor_payments (
       id, entity_id, payment_number, vendor_id, payment_amount, currency_code, exchange_rate, payment_method,
       payment_date, status, journal_entry_id, memo, created_by, credit_note_uuid, credit_note_bill_id
     ) VALUES ($1, $2, $3, $4, $5, $6, 1.0, $7, $8, 'completed', $9, $10, $11, $12, $13)`,
    [id, credit.entityId, number, credit.vendorId, credit.amount, credit.currency, VENDOR_CREDIT_METHOD,
     credit.date, credit.journalEntryId, `Credit note ${credit.note} on paid bill ${credit.billNumber}`, userId,
     credit.note, credit.billId]
  );
  await registrarAuditoria(client, {
    tenantId: credit.tenantId, legalEntityId: credit.entityId, userId,
    action: 'create', entityType: 'vendor_payments', entityId: id,
    newValues: {
      evento: 'vendor_credit', payment_number: number, payment_amount: credit.amount, note: credit.note,
      bill_number: credit.billNumber, journal_entry_id: credit.journalEntryId,
    },
  });
  return number;
}

/** The balance the entry `journalEntryId` left, for the receipt of the inbox; null when it left none. */
export async function vendorCreditOfEntry(entityId: string, journalEntryId: string): Promise<{ number: string; amount: string } | null> {
  const { rows } = await query<{ number: string; amount: string }>(
    `SELECT payment_number AS number, payment_amount::numeric(19,2)::text AS amount
       FROM vendor_payments WHERE entity_id = $1 AND payment_method = $2 AND journal_entry_id = $3`,
    [entityId, VENDOR_CREDIT_METHOD, journalEntryId]
  );
  return rows[0] ?? null;
}

/** What a balance is in use for. Read it after its row is locked: `payment apply` and the refund lock the same row. */
export interface VendorCreditUse {
  /** What is left to apply or to give back. */
  left: string;
  /** The bills it settles, and the entries of the refunds standing. */
  appliedTo: string[];
  refundEntries: string[];
  /** The last day it was taken off a bill or a refund of it was undone: the note itself is not undone before it. */
  lastUndo: string | null;
}

export async function vendorCreditUse(client: pg.PoolClient, entityId: string, creditId: string): Promise<VendorCreditUse> {
  const { rows: [use] } = await client.query<{ left: string; applied: string[] | null; refunds: string[] | null; last_undo: string | null }>(
    `SELECT ${creditLeftSql('vp', null)}::text AS left, a.applied, r.refunds, GREATEST(a.last_undo, r.last_undo)::text AS last_undo
       FROM vendor_payments vp
      CROSS JOIN LATERAL (
        SELECT array_agg(DISTINCT b.bill_number) FILTER (WHERE pa.unapplied_at IS NULL) AS applied, MAX(pa.unapplied_at)::date AS last_undo
          FROM payment_applications pa JOIN bills b ON b.id = pa.bill_id AND b.entity_id = vp.entity_id
         WHERE pa.payment_id = vp.id) a
      CROSS JOIN LATERAL (
        SELECT array_agg(e.entry_number ORDER BY e.entry_number COLLATE "C") FILTER (WHERE m.id IS NULL) AS refunds, MAX(m.entry_date) AS last_undo
          FROM journal_entries e LEFT JOIN journal_entries m ON m.id = e.reversed_by_entry_id AND m.status = 'posted'
         WHERE e.entity_id = vp.entity_id AND e.source_type = $3 AND e.source_id = vp.id AND e.status = 'posted') r
      WHERE vp.id = $1 AND vp.entity_id = $2`,
    [creditId, entityId, VENDOR_CREDIT_REFUND_SOURCE]
  );
  return { left: use.left, appliedTo: use.applied ?? [], refundEntries: use.refunds ?? [], lastUndo: use.last_undo };
}

/**
 * What the balance had left at the end of `date` and of each later day it moved,
 * in order. Money given back on `date` has to be free on every one of them: a
 * later day may already have used it. Read it after the balance's row is locked.
 */
export async function vendorCreditLeftFrom(
  client: pg.PoolClient, entityId: string, creditId: string, date: string
): Promise<{ day: string; left: string }[]> {
  const { rows } = await client.query<{ day: string; left: string }>(
    `SELECT d.day::text AS day, ${creditLeftSql('vp', 'd.day')}::text AS left
       FROM vendor_payments vp
      CROSS JOIN LATERAL (
        SELECT $3::date AS day
        UNION SELECT COALESCE(pa.applied_on, vp.payment_date) FROM payment_applications pa WHERE pa.payment_id = vp.id
        UNION SELECT pa.unapplied_at::date FROM payment_applications pa WHERE pa.payment_id = vp.id
        UNION SELECT e.entry_date FROM journal_entries e
               WHERE e.entity_id = vp.entity_id AND e.source_type = $4 AND e.source_id = vp.id AND e.status = 'posted'
        UNION SELECT m.entry_date FROM journal_entries e JOIN journal_entries m ON m.id = e.reversed_by_entry_id AND m.status = 'posted'
               WHERE e.entity_id = vp.entity_id AND e.source_type = $4 AND e.source_id = vp.id AND e.status = 'posted') d
      WHERE vp.id = $1 AND vp.entity_id = $2 AND d.day >= $3::date
      ORDER BY d.day`,
    [creditId, entityId, date, VENDOR_CREDIT_REFUND_SOURCE]
  );
  return rows;
}

/** The live balance the note left on that paid bill, locked, with what it is in use for; null when it left none. */
export async function lockVendorCredit(
  client: pg.PoolClient, entityId: string, billId: string, note: string
): Promise<({ id: string; number: string; amount: string } & VendorCreditUse) | null> {
  const { rows: [row] } = await client.query<{ id: string; number: string; amount: string }>(
    `SELECT id, payment_number AS number, payment_amount::numeric(19,2)::text AS amount
       FROM vendor_payments
      WHERE entity_id = $1 AND payment_method = $2 AND credit_note_bill_id = $3 AND upper(credit_note_uuid) = upper($4)
        AND status = 'completed' FOR UPDATE`,
    [entityId, VENDOR_CREDIT_METHOD, billId, note]
  );
  return row ? { ...row, ...(await vendorCreditUse(client, entityId, row.id)) } : null;
}

/** Marks the balance reversed on `date`, with the note it came from. The caller holds the lock and posts the mirror. */
export async function closeVendorCredit(client: pg.PoolClient, entityId: string, creditId: string, date: string): Promise<boolean> {
  const closed = await client.query(
    `UPDATE vendor_payments SET status = 'reversed', reversed_at = $1::date, updated_at = NOW()
      WHERE id = $2 AND entity_id = $3 AND payment_method = $4 AND status = 'completed'
        AND NOT EXISTS (SELECT 1 FROM payment_applications pa WHERE pa.payment_id = $2 AND pa.unapplied_at IS NULL)`,
    [date, creditId, entityId, VENDOR_CREDIT_METHOD]
  );
  return closed.rowCount === 1;
}

/** A balance in the entity's favour, as the payables aging lists it beside the bills. */
export interface VendorCreditRow {
  vendor_id: string;
  vendor_name: string;
  vendor_number: string;
  /** What `payment apply` takes. */
  credit_number: string;
  credit_date: string;
  credit_note_uuid: string;
  bill_number: string;
  currency_code: string;
  amount: string;
  /** What is left to apply. */
  amount_left: string;
}

/**
 * Every balance with something left: today's, or what was left at the end of
 * `asOfDate` when `reconstruct` asks for that day, as the aging reads its
 * bills. One statement, bounded by the entity.
 */
export async function queryVendorCredits(
  entityId: string, opts: { asOfDate: string; reconstruct?: boolean }
): Promise<VendorCreditRow[]> {
  const left = creditLeftSql('vp', opts.reconstruct ? '$3::date' : null);
  const stood = opts.reconstruct
    ? `vp.payment_date <= $3::date AND (vp.status = 'completed' OR (vp.status = 'reversed' AND vp.reversed_at::date > $3::date))`
    : `vp.status = 'completed'`;
  const { rows } = await query<VendorCreditRow>(
    `SELECT v.id AS vendor_id, v.company_name AS vendor_name, v.vendor_number,
            vp.payment_number AS credit_number, to_char(vp.payment_date, 'YYYY-MM-DD') AS credit_date,
            vp.credit_note_uuid, b.bill_number, vp.currency_code,
            vp.payment_amount::text AS amount, ${left}::text AS amount_left
       FROM vendor_payments vp
       JOIN vendors v ON v.id = vp.vendor_id AND v.entity_id = vp.entity_id
       JOIN bills b ON b.id = vp.credit_note_bill_id AND b.entity_id = vp.entity_id
      WHERE vp.entity_id = $1 AND vp.payment_method = $2 AND ${stood} AND ${left} > 0
      ORDER BY v.company_name COLLATE "C", vp.payment_number COLLATE "C"`,
    opts.reconstruct ? [entityId, VENDOR_CREDIT_METHOD, opts.asOfDate] : [entityId, VENDOR_CREDIT_METHOD]
  );
  return rows;
}

/** Σ `amount_left`. A balance is always in the entity's functional currency: a note in another one waits. */
export function totalVendorCredits(rows: readonly VendorCreditRow[], scale: number): string {
  return rows.reduce((sum, row) => sum.plus(row.amount_left), new Decimal(0)).toFixed(scale);
}
