import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { findByIdInScope, condicionDeAlcance, requireIdsOfEntity, type Scope } from '../../database/scope.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { NotFoundError, ValidationError, ConflictError } from '../../utils/errors.js';
import { generateEntryNumber } from '../../utils/sequence.js';
import type { Customer } from '../../types/index.js';
import { SAT_CATALOGS } from '../xml-ingestion/sat-catalogs.js';
import { classedTaxId, isIndividualTinType, normalizeTaxId } from '../ap/vendor-service.js';
import { RFC_GENERICO_EXTRANJERO, RFC_GENERICO_NACIONAL } from '../sat/diot/rfc.js';
import { todayForCustomer, todayForEntity, zoneFor, zoneForEntity } from '../policy/today.js';
// NOTE: an import cycle (report-service imports amountDueAsOfSql from here).
// It is safe: both sides export functions and constants read at call time,
// never while the modules load. The book value has ONE definition, and it
// lives in the report layer (E4.2).
import { bookAmountDueSql } from '../reporting/report-service.js';
import { functionalCurrencyOf } from '../accounting/moneda-origen.js';
import { minorUnitDecimalsSql } from '../fx/conversion.js';

// ============================================================
// CUSTOMERS (AR master data) — domain service
//
// Extracted from the Express handlers so the REST API, the CLI and
// the agent reach one implementation. Behaviour is preserved exactly
// as the routes had it; what this file ADDS is what the routes could
// not express:
//
//   - THE OPEN BALANCE. A customer row alone says nothing about what
//     the customer owes. The balance is computed from the invoices,
//     never stored, so it cannot drift from the subsidiary ledger.
//   - ARCHIVING IS NOT DELETING, and it is not free: a customer with
//     open documents cannot be archived, exactly as an account with
//     history cannot be retired. A caller that can justify itself may
//     override it, and the override is recorded.
//   - THE REASON IS PERSISTED. `audit_log.reason` has existed since
//     001_core_schema.sql:454 and the HTTP audit middleware never
//     filled it (middleware/audit.ts:5 writes new_values only). Any
//     caller that supplies an audit context here writes the reason,
//     the old values and the new values. The REST surface passes no
//     audit context, so its single middleware row is unchanged.
//
// Money stays a decimal STRING end to end: Postgres numerics arrive as
// strings and are never parsed into a float on the way out.
// ============================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The invoice statuses that make a document part of the open subsidiary
 * ledger, and therefore part of what a customer owes.
 *
 * A `draft` is NOT a receivable: it has not been issued and has not touched
 * the general ledger, so counting it would make the auxiliary stop tying to
 * the control account. `void` and `cancelled` are gone; `paid` has nothing
 * left; `uncollectible` was written off to bad debt and is no longer an
 * asset. What remains is this list — the same set the wake gate already
 * uses for overdue receivables (src/ai/jobs/wake-gate.ts:201).
 */
export const OPEN_INVOICE_STATUSES = [
  'pending', 'sent', 'viewed', 'partially_paid', 'overdue',
] as const;

/**
 * The mirror image, for a reconstruction at a PAST date: statuses that mean
 * the document never was a receivable at all. A `paid` invoice belongs in an
 * as-of balance — it may well have been open on the reference date — so the
 * question there is not "is it open now?" but "did it exist and survive?".
 * A `void` one survived until the day of its void (`receivableOnSql`).
 */
export const NEVER_RECEIVABLE_STATUSES = ['draft', 'void', 'cancelled'] as const;

/** The only columns a caller may change; order matches the historical route. */
export const CUSTOMER_UPDATABLE_FIELDS = [
  'company_name', 'first_name', 'last_name', 'email', 'phone',
  'payment_terms', 'credit_limit', 'credit_status', 'is_active', 'notes',
] as const;
export type CustomerUpdatableField = (typeof CUSTOMER_UPDATABLE_FIELDS)[number];
export type CustomerPatch = Partial<Record<CustomerUpdatableField, unknown>>;

/**
 * Who is changing what, and why. Supplying it writes the audit row the HTTP
 * middleware cannot write: it never sees a `reason` and never reads the row
 * before the update, so it has no old values to record.
 */
export interface AuditContext {
  userId: string;
  tenantId: string;
  reason?: string;
  /** Constrained by audit_log's CHECK; 'update' covers archive and restore. */
  action?: 'create' | 'update' | 'delete';
}

/** What a customer owes in ONE currency (MNE-001-741). Amounts in `currency_code`, `book_*` in the functional one. */
export interface CurrencyBalance {
  currency_code: string;
  open_documents: number;
  open_balance: string;
  overdue_balance: string;
  book_open_balance: string;
  book_overdue_balance: string;
  /** Credit notes issued and not applied yet; `open_balance` already subtracts them (MNE-001-1304). */
  unapplied_credit_notes: string;
  book_unapplied_credit_notes: string;
}

export interface CustomerBalance {
  /**
   * What the customer owes, at book value in the functional currency
   * (`book_currency`): each open document's amount_due at the rate it was
   * posted at, less the credit notes issued and not applied, the figure ar
   * reconcile weighs against the control account (MNE-001-741, MNE-001-1304).
   * Negative when the customer is owed. Balances of different currencies are
   * never added raw.
   */
  open_balance: string;
  /** The credit notes issued and not applied, at book value: `open_balance` subtracts them, and no invoice shows them. */
  unapplied_credit_notes: string;
  /** The invoices past due at the reference date, at book value. An unapplied note lowers the customer, not an invoice. */
  overdue_balance: string;
  open_documents: number;
  oldest_due_date: string | null;
  /** The entity's functional currency: the one open_balance is in. */
  book_currency: string;
  /** Per document currency, ordered by its code. */
  balances_by_currency: CurrencyBalance[];
}

/**
 * «MXN 2400.0000; USD 1000.0000»: the per-currency balance as one cell, for
 * the formats that cannot carry a list. Never a sum across currencies.
 */
export function amountsByCurrency(
  balances: CurrencyBalance[] | undefined,
  field: 'open_balance' | 'overdue_balance' | 'unapplied_credit_notes' = 'open_balance'
): string {
  return (balances ?? []).map((b) => `${b.currency_code} ${b[field]}`).join('; ');
}

/** The per-currency balance, and its book value when a foreign currency is in it. */
export function describeBalance(balance: Pick<CustomerBalance, 'balances_by_currency' | 'open_balance' | 'book_currency'>): string {
  const foreign = (balance.balances_by_currency ?? []).some((b) => b.currency_code !== balance.book_currency);
  const text = amountsByCurrency(balance.balances_by_currency);
  return foreign ? `${text} (book value ${balance.open_balance} ${balance.book_currency})` : text;
}

export interface CustomerFilters {
  /** Matches company_name, customer_number, first_name or last_name. */
  search?: string;
  isActive?: boolean;
  /** One or more credit states: approved, on_hold, suspended. */
  creditStatuses?: string[];
  /**
   * Compute and attach the open balance. Off by default so the HTTP
   * response keeps exactly the columns it always had.
   */
  withBalance?: boolean;
  /** Only customers with something past due at `asOf`. Implies withBalance. */
  overdueOnly?: boolean;
  /**
   * Only customers owing more than this (decimal string), compared with
   * `open_balance`: the book value in the functional currency, the one unit
   * every customer's balance can be weighed in. Implies withBalance.
   */
  balanceGreaterThan?: string;
  /** Reference date for "overdue"; defaults to today. */
  asOf?: string;
  limit?: number;
  offset?: number;
}

export interface CustomerListPage {
  rows: Array<Customer & Partial<CustomerBalance>>;
  /** Total matching rows before limit/offset, so truncation is never silent. */
  total: number;
}

/**
 * What invoice `i` still owed at the end of `asOfParam` (a SQL date parameter).
 * The ONE definition: `customer show --as-of` and `invoice list --as-of` both
 * bind it, so the two doors cannot disagree about the same document.
 *
 * It mirrors what moves the maintained `amount_due`, dated:
 *
 *   - cash: allocations applied on or before the reference date. Since
 *     migration 332 an allocation keeps the day it was applied (`applied_on`:
 *     the receipt's date when `receipt record` applied it, the date given to
 *     `receipt apply` otherwise, MNE-001-460). A row written before it has
 *     none and takes its payment's date, as every row did until then; it does
 *     carry a `created_at`, which for a later `receipt apply` is the day its
 *     entry was posted, but reading it would move balances already shown.
 *     A `void` payment never happened. A `reversed` one happened and was
 *     undone, so it counts only until its `reversed_at`; the allocations the
 *     reversal closed stand until that same day.
 *   - `unapplied_at`: an allocation closed on or before the reference date
 *     no longer settles anything; one closed after it still did that day.
 *   - credit notes: applying one lowers `amount_due` without touching
 *     `payment_allocations`, so it must be subtracted here or a fully
 *     credited invoice reappears as owed.
 *
 * NOTE: a credit note lowers an INVOICE from the day it was applied
 * (`noteAppliedOnSql`), not from its issue: one issued in January and applied
 * in March leaves the invoice owed at 31 January. The CUSTOMER owes less from
 * January, because the note's entry credited the receivable that day; that is
 * `unappliedNoteAsOfSql`, in the balance and not here (MNE-001-1304).
 *
 * #1504 · AN INSTANT IS A DAY ONLY ON THE ENTITY'S CALENDAR. The receipt's
 * reversal (`reversed_at`, and the `unapplied_at` it writes on its allocations
 * with the same NOW()) and an application of a note that says no day of its own
 * (`created_at`) are instants: they are cut to the calendar day in the entity's `zona_horaria`
 * (`zoneParam`, a SQL parameter the caller binds from `zoneForEntity`), the
 * day the system fills in for everything else, never in the database
 * session's zone, which nothing sets and a UTC server would read as the next
 * day after 18:00 in Mexico City. An allocation closed by `receipt unapply`
 * stores the DAY it was dated with (`$1::date`, as migration 105 prescribes
 * for the payables), and is read back as one: cutting that midnight in Mexico
 * City from a UTC session would move it a day earlier.
 *
 * MNE-001-648: a sale collected on the spot is born `paid` with no collection
 * behind it, because its entry debited the bank and never receivables
 * (issued-invoice-approval.ts). It is told apart by what it lacks, and it owed
 * nothing on any date. The count is an index probe per paid invoice; NOT
 * EXISTS can be planned as a scan of every allocation.
 */
export function amountDueAsOfSql(asOfParam: string, zoneParam: string): string {
  const asOf = `${asOfParam}::date`;
  return `(CASE WHEN ${COLLECTED_ON_THE_SPOT_SQL}
      THEN 0.0000 ELSE i.total_amount
      - ${collectedAsOfSql(asOfParam, zoneParam)}
      - COALESCE((
          SELECT SUM(cna.amount_applied)
          FROM credit_note_applications cna
          WHERE cna.invoice_id = i.id AND ${noteAppliedOnSql('cna', zoneParam)} <= ${asOf}
            AND (cna.unapplied_on IS NULL OR cna.unapplied_on > ${asOf})
        ), 0) END)`;
}

/** Invoice `i` was collected on the spot: born `paid`, with no collection row, so it owed nothing on any day (MNE-001-648). */
export const COLLECTED_ON_THE_SPOT_SQL = `i.status = 'paid' AND i.amount_paid >= i.total_amount
        AND (SELECT COUNT(*) FROM payment_allocations born WHERE born.invoice_id = i.id) = 0`;

/** What the receipts had settled of invoice `i` at the end of `asOfParam`: the collected side of `amountDueAsOfSql`, by its rules. */
export function collectedAsOfSql(asOfParam: string, zoneParam: string): string {
  const asOf = `${asOfParam}::date`;
  return `COALESCE((
          -- A withholding settled the invoice with the cash (MNE-001-113).
          SELECT SUM(pa.amount_applied + pa.withholding_isr_amount + pa.withholding_iva_amount)
          FROM payment_allocations pa
          JOIN customer_payments p ON p.id = pa.payment_id
          WHERE pa.invoice_id = i.id
            AND COALESCE(pa.applied_on, p.payment_date) <= ${asOf}
            AND p.status <> 'void'
            AND (p.status <> 'reversed' OR (p.reversed_at AT TIME ZONE ${zoneParam}::text)::date > ${asOf})
            -- One closed by the reversal stands while the reversal's day has not come.
            AND (pa.unapplied_at IS NULL OR pa.unapplied_at = p.reversed_at OR pa.unapplied_at::date > ${asOf})
        ), 0)`;
}

/** The day application `alias` of a credit note took effect: the one it states, or, on a row written before `applied_on`, that of the row in the entity's zone. */
export function noteAppliedOnSql(alias: string, zoneParam: string): string {
  return `COALESCE(${alias}.applied_on, (${alias}.created_at AT TIME ZONE ${zoneParam}::text)::date)`;
}

/** `source_type` of the entry `credit-note refund record` posts; its `source_id` is the note (MNE-001-1308). */
export const CREDIT_NOTE_REFUND_SOURCE = 'credit_note_refund';

/**
 * What credit note `cn` gave back in money (MNE-001-1308): its refund entries,
 * from their day until the day of their mirror. Read from the entries, which
 * are the only record; with no `asOfParam`, the ones standing now.
 */
export function noteRefundedSql(asOfParam?: string): string {
  return `COALESCE((
        SELECT SUM(re.total_debits) FROM journal_entries re
          LEFT JOIN journal_entries rm ON rm.id = re.reversed_by_entry_id AND rm.status = 'posted'
         WHERE re.entity_id = cn.entity_id AND re.source_type = '${CREDIT_NOTE_REFUND_SOURCE}' AND re.source_id = cn.id
           AND re.status = 'posted' AND ${asOfParam === undefined
             ? 'rm.id IS NULL'
             : `re.entry_date <= ${asOfParam}::date AND (rm.id IS NULL OR rm.entry_date > ${asOfParam}::date)`}
      ), 0)`;
}

/** What credit note `cn` has left today: its total less what was applied and what was given back. */
export const noteAvailableSql = (): string => `(cn.total_amount - cn.amount_applied - ${noteRefundedSql()})`;

/**
 * What issued credit note `cn` had left at the end of `asOfParam`
 * (MNE-001-1304): its total less its applications standing that day and what
 * was given back by then. The one definition of `ar reconcile --as-of` and of the customer's dated balance.
 */
export function unappliedNoteAsOfSql(asOfParam: string, zoneParam: string): string {
  return `(cn.total_amount - COALESCE((
        SELECT SUM(cna.amount_applied) FROM credit_note_applications cna
         WHERE cna.credit_note_id = cn.id AND ${noteAppliedOnSql('cna', zoneParam)} <= ${asOfParam}::date
           AND (cna.unapplied_on IS NULL OR cna.unapplied_on > ${asOfParam}::date)
      ), 0) - ${noteRefundedSql(asOfParam)})`;
}

/**
 * Whether credit note `cn` stood at the end of `asOfParam`: issued by then,
 * and not voided by then (MNE-001-1220), by the day of its entry's mirror.
 */
export function noteStoodOnSql(asOfParam: string): string {
  return `(cn.credit_date <= ${asOfParam}::date
     AND (cn.status IN ('issued', 'applied') OR (cn.status = 'void' AND ${voidedAfterSql(asOfParam, 'cn')})))`;
}

/**
 * `amount` of note `cn` in the functional currency, at the rate of its invoice
 * `i` (MNE-001-112): applying it lowers that invoice's book value at that rate,
 * so the note holds the same figure until then. A foreign note with no invoice
 * has no rate to read and stays at face.
 */
export function bookNoteAmountSql(amount: string, functional: string): string {
  return `(CASE WHEN cn.currency_code = ${functional} OR i.id IS NULL THEN ${amount}
        ELSE ROUND(${amount} * i.exchange_rate, ${minorUnitDecimalsSql(functional)}) END)`;
}

/**
 * Whether document `alias`, void today, was voided after `asOfParam`
 * (MNE-001-648): an invoice `i`, a bill `b` (MNE-001-649) or a credit note
 * `cn` (MNE-001-1220). The document keeps no day of its void; the ledger does:
 * the reversal that annulled its entry (`voidInvoice`, `voidBill`,
 * `voidCreditNote`, a reversed opening; NIF B-1). One voided before it was
 * posted has no reversal and never was owed.
 *
 * NOTE: a scalar subquery, not EXISTS: it stays two primary-key reads per
 * void document, where EXISTS can be planned as a hash over every entry.
 */
export function voidedAfterSql(asOfParam: string, alias = 'i'): string {
  return `(SELECT rev.entry_date FROM journal_entries je
        JOIN journal_entries rev ON rev.id = je.reversed_by_entry_id
       WHERE je.id = ${alias}.journal_entry_id AND je.entity_id = ${alias}.entity_id) > ${asOfParam}::date`;
}

/**
 * Whether invoice `i` was a receivable at the end of `asOfParam`, its date
 * apart: any status but `neverParam` (NEVER_RECEIVABLE_STATUSES), or a void
 * document whose reversal is dated after that day. It is the set of the dated
 * aging, bound by the two `--as-of` doors (MNE-001-758, #596).
 */
export function receivableOnSql(asOfParam: string, neverParam: string): string {
  return `(i.status <> ALL(${neverParam}::text[]) OR (i.status = 'void' AND ${voidedAfterSql(asOfParam)}))`;
}

/**
 * What one invoice still owes, and what makes it count as an open document.
 *
 * Two modes, because "what do they owe?" and "what did they owe on 31 March?"
 * are different questions:
 *
 *   NOW (`reconstruct: false`) reads the maintained `amount_due` and the open
 *   statuses. It is the balance every other AR surface shows.
 *
 *   AS OF A DATE (`reconstruct: true`) rebuilds it with `amountDueAsOfSql`:
 *   what was billed on documents dated on or before the reference date, minus
 *   what had settled them by then. A document VOIDED after the reference date
 *   was owed that day and is in it (`receivableOnSql`), as in the aged
 *   receivables since MNE-001-648; one voided on or before it is not.
 */
function openDocumentExpr(
  asOfParam: string,
  statusParam: string,
  reconstruct: boolean,
  zoneParam: string
): { amount: string; where: string } {
  if (!reconstruct) {
    return {
      amount: 'i.amount_due',
      where: `i.status = ANY(${statusParam}::text[])`,
    };
  }
  return {
    amount: amountDueAsOfSql(asOfParam, zoneParam),
    where: `${receivableOnSql(asOfParam, statusParam)} AND i.invoice_date <= ${asOfParam}::date`,
  };
}

/**
 * The open-document aggregate, as a lateral subquery. One pass over the
 * invoices per customer instead of a query per row, and the same expression
 * for the list, the detail and the archive guard — three places that must
 * never disagree about what a customer owes.
 *
 * MNE-001-741: grouped by the document's currency inside, folded to one row
 * per customer outside. The single figures are book values in the functional
 * currency (`bookAmountDueSql`, the aging's and ar reconcile's expression);
 * the raw amounts stay per currency. `entityParam` names the entity whose
 * functional currency is read, uncorrelated so it is read once. OFFSET 0
 * keeps the document's balance from being inlined into every sum below.
 *
 * MNE-001-1304: the credit notes issued and not applied join as rows of their
 * own, by the definitions `ar reconcile` reads. The entry of a note credits the
 * receivable the day it is issued, so the balance the ledger gives (RCFF art.
 * 33, apartado B, fr. V) is already lower that day; the invoices are not.
 */
function balanceLateral(
  customerRef: string,
  asOfParam: string,
  statusParam: string,
  reconstruct: boolean,
  entityParam: string,
  zoneParam: string
): string {
  const { amount, where } = openDocumentExpr(asOfParam, statusParam, reconstruct, zoneParam);
  const overdue = `i.due_date < ${asOfParam}::date`;
  const functional = `(SELECT functional_currency FROM legal_entities WHERE id = ${entityParam})`;
  const note = reconstruct
    ? { amount: unappliedNoteAsOfSql(asOfParam, zoneParam), where: noteStoodOnSql(asOfParam) }
    : { amount: noteAvailableSql(), where: `cn.status = 'issued'` };
  return `LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(cur.book_open), 0) AS open_balance,
             COALESCE(SUM(cur.book_overdue), 0) AS overdue_balance,
             COALESCE(SUM(cur.documents), 0)::int AS open_documents,
             MIN(cur.oldest_due_date) AS oldest_due_date,
             ${functional} AS book_currency,
             COALESCE(SUM(cur.book_unapplied), 0) AS unapplied_credit_notes,
             COALESCE(json_agg(json_build_object(
               'currency_code', cur.currency_code,
               'open_documents', cur.documents,
               'open_balance', cur.open::text,
               'overdue_balance', cur.overdue::text,
               'book_open_balance', cur.book_open::text,
               'book_overdue_balance', cur.book_overdue::text,
               'unapplied_credit_notes', cur.unapplied::text,
               'book_unapplied_credit_notes', cur.book_unapplied::text
             ) ORDER BY cur.currency_code COLLATE "C"), '[]'::json) AS balances_by_currency
      FROM (
        SELECT doc.currency_code,
               COUNT(*) FILTER (WHERE doc.is_invoice)::int AS documents,
               SUM(doc.amount - doc.unapplied) AS open,
               SUM(CASE WHEN doc.overdue THEN doc.amount ELSE 0 END) AS overdue,
               SUM(doc.book - doc.book_unapplied) AS book_open,
               SUM(CASE WHEN doc.overdue THEN doc.book ELSE 0 END) AS book_overdue,
               SUM(doc.unapplied) AS unapplied,
               SUM(doc.book_unapplied) AS book_unapplied,
               MIN(doc.due_date) FILTER (WHERE doc.overdue) AS oldest_due_date
        FROM (
        SELECT true AS is_invoice, i.currency_code, i.due_date, ${overdue} AS overdue, d.amount, d.book,
               0::numeric(19,4) AS unapplied, 0::numeric(19,4) AS book_unapplied
        FROM invoices i
        CROSS JOIN LATERAL (SELECT ${amount} AS amount OFFSET 0) a
        CROSS JOIN LATERAL (SELECT a.amount, ${bookAmountDueSql('i', entityParam, 'a.amount')} AS book) d
        WHERE i.customer_id = ${customerRef}
          AND a.amount > 0
          AND ${where}
        UNION ALL
        SELECT false, cn.currency_code, NULL, false, 0, 0, n.amount, ${bookNoteAmountSql('n.amount', functional)}
        FROM credit_notes cn
        LEFT JOIN invoices i ON i.id = cn.invoice_id AND i.entity_id = cn.entity_id
        CROSS JOIN LATERAL (SELECT ${note.amount} AS amount OFFSET 0) n
        WHERE cn.customer_id = ${customerRef}
          AND n.amount > 0
          AND ${note.where}
        ) doc
        GROUP BY doc.currency_code
      ) cur
    ) bal ON true`;
}

/** The entity of customer `$customerParam`, as an uncorrelated subquery: read once per statement. */
function entityOfCustomer(customerParam: string): string {
  return `(SELECT entity_id FROM customers WHERE id = ${customerParam})`;
}

/** The status list the aggregate binds, which flips meaning with the mode. */
function statusesFor(reconstruct: boolean): string[] {
  return reconstruct ? [...NEVER_RECEIVABLE_STATUSES] : [...OPEN_INVOICE_STATUSES];
}

export async function listCustomers(
  entityId: string,
  filters: CustomerFilters = {}
): Promise<CustomerListPage> {
  const where: string[] = ['c.entity_id = $1'];
  const params: unknown[] = [entityId];
  let i = 2;

  if (filters.isActive !== undefined) {
    where.push(`c.is_active = $${i++}`);
    params.push(filters.isActive);
  }
  if (filters.search) {
    where.push(
      `(c.company_name ILIKE $${i} OR c.customer_number ILIKE $${i} OR c.first_name ILIKE $${i} OR c.last_name ILIKE $${i})`
    );
    params.push(`%${filters.search}%`);
    i++;
  }
  if (filters.creditStatuses?.length) {
    where.push(`c.credit_status = ANY($${i++}::text[])`);
    params.push(filters.creditStatuses);
  }

  const needsBalance =
    filters.withBalance === true ||
    filters.overdueOnly === true ||
    filters.balanceGreaterThan !== undefined;

  let join = '';
  let balanceColumns = '';
  if (needsBalance) {
    const reconstruct = filters.asOf !== undefined;
    const asOfParam = `$${i++}`;
    params.push(filters.asOf ?? (await todayForEntity(entityId)));
    const statusParam = `$${i++}`;
    params.push(statusesFor(reconstruct));
    // #1504: only the past is read on a calendar, so only then is the zone bound.
    const zoneParam = reconstruct ? `$${i++}` : '';
    if (reconstruct) params.push(await zoneForEntity(entityId));
    join = ` ${balanceLateral('c.id', asOfParam, statusParam, reconstruct, '$1', zoneParam)}`;
    balanceColumns =
      ', bal.open_balance, bal.overdue_balance, bal.open_documents, bal.oldest_due_date,' +
      ' bal.book_currency, bal.unapplied_credit_notes, bal.balances_by_currency';

    if (filters.overdueOnly) where.push('bal.overdue_balance > 0');
    if (filters.balanceGreaterThan !== undefined) {
      where.push(`bal.open_balance > $${i++}`);
      params.push(filters.balanceGreaterThan);
    }
  }

  const from = `FROM customers c${join} WHERE ${where.join(' AND ')}`;

  const counted = await query<{ count: string }>(`SELECT COUNT(*) AS count ${from}`, params);
  const total = parseInt(counted.rows[0].count, 10);

  const limit = filters.limit ?? total;
  const offset = filters.offset ?? 0;
  const rows = await query<Customer & Partial<CustomerBalance>>(
    `SELECT c.*${balanceColumns} ${from}
     ORDER BY COALESCE(c.company_name, c.first_name)
     LIMIT $${i++} OFFSET $${i}`,
    [...params, limit, offset]
  );

  return { rows: rows.rows, total };
}

export interface GetCustomerOptions {
  withBalance?: boolean;
  /** Open invoices and the latest payments, for the customer's file card. */
  includeDocuments?: boolean;
  asOf?: string;
  /** How many recent payments to attach with includeDocuments. */
  paymentLimit?: number;
}

export async function getCustomerById(
  id: string,
  scope: Scope,
  opts: GetCustomerOptions = {}
): Promise<Record<string, unknown> | null> {
  // R2: la frontera va DENTRO del SQL (scope.ts). El alcance es parámetro
  // OBLIGATORIO y posicional a propósito: un llamador sin alcance no compila
  // — el patrón de TEN-1. Cero filas = «no existe» y «no es tuyo», indistinguibles.
  const fila = await findByIdInScope<Customer>('customers', id, scope);
  if (!fila) return null;
  const customer = fila as unknown as Record<string, unknown>;

  // #1504: a past day is read on the entity's calendar; resolved once for both reads.
  const zone = opts.asOf === undefined ? undefined : await zoneForEntity(fila.entity_id);
  if (opts.withBalance || opts.includeDocuments) {
    Object.assign(customer, await getCustomerBalance(id, opts.asOf, zone));
  }
  if (opts.includeDocuments) {
    customer.open_invoices = await listCustomerOpenInvoices(id, opts.asOf, zone);
    customer.recent_payments = await listCustomerRecentPayments(id, opts.paymentLimit ?? 5);
  }
  return customer;
}

/**
 * The parameters of a customer's balance: the customer, the day, the statuses
 * and, for a day in the past, the zone of the customer's entity (#1504), the
 * calendar its reversals and credit notes are dated on. `zone` is the caller's
 * when it already holds it; otherwise it is read from the customer's entity.
 */
async function balanceParams(customerId: string, asOf?: string, zone?: string): Promise<unknown[]> {
  if (asOf === undefined) return [customerId, await todayForCustomer(customerId), statusesFor(false)];
  if (zone === undefined) {
    const owner = await query<{ entity_id: string }>('SELECT entity_id FROM customers WHERE id = $1', [customerId]);
    const entityId = owner.rows[0]?.entity_id;
    zone = entityId ? await zoneForEntity(entityId) : await zoneFor(null);
  }
  return [customerId, asOf, statusesFor(true), zone];
}

/** What one customer owes, computed from the documents and never stored. */
export async function getCustomerBalance(
  customerId: string,
  asOf?: string,
  zone?: string
): Promise<CustomerBalance> {
  const reconstruct = asOf !== undefined;
  const result = await query<CustomerBalance>(
    `SELECT bal.open_balance, bal.overdue_balance, bal.open_documents, bal.oldest_due_date,
            bal.book_currency, bal.unapplied_credit_notes, bal.balances_by_currency
     FROM (SELECT $1::uuid AS id) c
     ${balanceLateral('c.id', '$2', '$3', reconstruct, entityOfCustomer('$1'), '$4')}`,
    await balanceParams(customerId, asOf, zone)
  );
  return result.rows[0];
}

/** The documents behind the balance, on the same two-mode footing, each in its currency and at book value. */
export async function listCustomerOpenInvoices(
  customerId: string,
  asOf?: string,
  zone?: string
): Promise<Record<string, unknown>[]> {
  const reconstruct = asOf !== undefined;
  const { amount, where } = openDocumentExpr('$2', '$3', reconstruct, '$4');
  const result = await query(
    `SELECT i.id, i.invoice_number, i.invoice_date, i.due_date, i.status, i.currency_code,
            i.total_amount, i.amount_paid, d.amount AS amount_due,
            ${bookAmountDueSql('i', entityOfCustomer('$1'), 'd.amount')} AS book_amount_due,
            ($2::date - i.due_date) AS days_overdue
     FROM invoices i
     CROSS JOIN LATERAL (SELECT ${amount} AS amount OFFSET 0) d
     WHERE i.customer_id = $1 AND d.amount > 0 AND ${where}
     ORDER BY i.due_date ASC`,
    await balanceParams(customerId, asOf, zone)
  );
  return result.rows;
}

export async function listCustomerRecentPayments(
  customerId: string,
  limit = 5
): Promise<Record<string, unknown>[]> {
  const result = await query(
    `SELECT id, payment_number, payment_date, payment_amount, payment_method, status
     FROM customer_payments
     WHERE customer_id = $1
     ORDER BY payment_date DESC, payment_number DESC
     LIMIT $2`,
    [customerId, limit]
  );
  return result.rows;
}

/**
 * Resolves what a person types — a customer number, a name, or a uuid —
 * inside one entity. Names are ambiguous by nature, so an ambiguous match
 * is a conflict that lists the candidates, never a silent first-row pick.
 */
export async function resolveCustomer(entityId: string, ref: string): Promise<Customer> {
  const trimmed = ref.trim();
  if (!trimmed) throw new ValidationError('A customer reference is required.');

  if (UUID_RE.test(trimmed)) {
    const byId = await query<Customer>(
      'SELECT * FROM customers WHERE id = $1 AND entity_id = $2',
      [trimmed, entityId]
    );
    if (byId.rows.length === 0) throw new NotFoundError('Customer', trimmed);
    return byId.rows[0];
  }

  const byNumber = await query<Customer>(
    'SELECT * FROM customers WHERE customer_number = $1 AND entity_id = $2',
    [trimmed, entityId]
  );
  if (byNumber.rows.length === 1) return byNumber.rows[0];

  const byName = await query<Customer>(
    `SELECT * FROM customers
     WHERE entity_id = $1
       AND (company_name ILIKE $2 OR first_name ILIKE $2 OR last_name ILIKE $2
            OR (COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')) ILIKE $2)
     ORDER BY COALESCE(company_name, first_name)`,
    [entityId, `%${trimmed}%`]
  );
  if (byName.rows.length === 1) return byName.rows[0];
  if (byName.rows.length === 0) throw new NotFoundError('Customer', trimmed);

  throw new ConflictError(
    `"${trimmed}" matches ${byName.rows.length} customers: ` +
      byName.rows
        .slice(0, 5)
        .map((c) => `${c.customer_number} (${c.company_name ?? `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim()})`)
        .join(', ') +
      '. Use the customer number or the id.'
  );
}

export interface CreateCustomerInput {
  entity_id: string;
  created_by: string;
  company_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  tax_id?: string | null;
  tax_id_type?: string | null;
  email?: string | null;
  phone?: string | null;
  billing_address?: Record<string, unknown> | null;
  shipping_address?: Record<string, unknown> | null;
  payment_terms?: string | null;
  credit_limit?: string | number | null;
  currency_code?: string | null;
  default_revenue_account_id?: string | null;
  default_ar_account_id?: string | null;
}

/** Postgres unique-violation. */
const UNIQUE_VIOLATION = '23505';

export interface CreateCustomerOptions {
  /**
   * The caller's transaction (MNE-001-1267): the count, the INSERT and the
   * audit row go on it, so a file's customers are all created or none is.
   */
  client?: pg.PoolClient;
  /** What the audit row says of where the customer came from. Given, the create leaves its audit row. */
  auditedSource?: Record<string, unknown>;
}

/** What the audit row of a create keeps: enumerated, so a new column is not published in it unnoticed. */
const CUSTOMER_AUDIT_FIELDS = [
  'customer_number', 'company_name', 'first_name', 'last_name', 'tax_id', 'tax_id_type',
  'email', 'phone', 'payment_terms', 'credit_limit', 'currency_code',
];

/**
 * MNE-001-1368 (#1533) · The identifier of a new customer: nine digits say their
 * class, as a vendor's do (`classedTaxId`). `customers` has no column for a
 * person's number with its treatment, so an SSN or an ITIN is refused.
 */
export function customerTaxId(
  taxId: string | null | undefined,
  taxIdType: string | null | undefined
): { taxId: string | null; taxIdType: string | null } {
  const type = taxIdType?.trim().toLowerCase();
  if (isIndividualTinType(type)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.tax_id.customer_individual', params: { type: type.toUpperCase() } },
      'tax_id_type'
    );
  }
  return classedTaxId(taxId, taxIdType) ?? { taxId: taxId || null, taxIdType: taxIdType || null };
}

export async function createCustomer(
  input: CreateCustomerInput,
  opts: CreateCustomerOptions = {}
): Promise<Customer> {
  if (!input.company_name && !input.first_name) {
    throw new ValidationError('company_name or first_name is required');
  }
  const tax = customerTaxId(input.tax_id, input.tax_id_type);

  await requireIdsOfEntity('accounts', [input.default_revenue_account_id, input.default_ar_account_id], input.entity_id, opts.client);

  // Historical numbering, kept byte for byte: C-<year>-<count+1>. It is
  // COUNT-based and therefore race-prone, which is why the unique violation
  // below is translated instead of surfacing as an unhandled 500.
  // On the caller's client it also counts the ones its transaction created.
  const COUNTED = 'SELECT COUNT(*) as count FROM customers WHERE entity_id = $1';
  const counted = opts.client
    ? await opts.client.query<{ count: string }>(COUNTED, [input.entity_id])
    : await query<{ count: string }>(COUNTED, [input.entity_id]);
  const customerNumber = generateEntryNumber('C', parseInt(counted.rows[0].count, 10));

  try {
    // MNE-001-1180: with no currency (absent or blank) the customer keeps the
    // entity's functional one, read in the same transaction as the INSERT;
    // it was USD whatever the entity kept its books in.
    const insert = async (client: pg.PoolClient): Promise<Customer> => {
      const result = await client.query<Customer>(
        `INSERT INTO customers (
          id, entity_id, customer_number, company_name, first_name, last_name,
          tax_id, tax_id_type, email, phone,
          billing_address, shipping_address, payment_terms,
          credit_limit, currency_code, default_revenue_account_id,
          default_ar_account_id, created_by
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
        [
          uuidv4(), input.entity_id, customerNumber,
          input.company_name || null, input.first_name || null, input.last_name || null,
          tax.taxId, tax.taxIdType, input.email || null, input.phone || null,
          input.billing_address ? JSON.stringify(input.billing_address) : null,
          input.shipping_address ? JSON.stringify(input.shipping_address) : null,
          input.payment_terms || 'Net 30', input.credit_limit || null,
          input.currency_code?.trim() || (await functionalCurrencyOf(client, input.entity_id)),
          input.default_revenue_account_id || null,
          input.default_ar_account_id || null, input.created_by,
        ]
      );
      const created = result.rows[0];
      if (opts.auditedSource) {
        await registrarAuditoria(client, {
          tenantId: await tenantDe(client, input.entity_id),
          legalEntityId: input.entity_id,
          userId: input.created_by,
          action: 'create',
          entityType: 'customers',
          entityId: created.id,
          newValues: { ...pick(created as unknown as Record<string, unknown>, CUSTOMER_AUDIT_FIELDS), ...opts.auditedSource },
        });
      }
      return created;
    };
    return await (opts.client ? insert(opts.client) : withTransaction(insert));
  } catch (err) {
    if ((err as { code?: string }).code === UNIQUE_VIOLATION) {
      throw new ConflictError(
        `Customer number ${customerNumber} already exists in this entity. ` +
          'The number is derived from the customer count, so two simultaneous ' +
          'creations draw the same one; retry.'
      );
    }
    throw err;
  }
}

export interface UpdateCustomerOptions {
  audit?: AuditContext;
}

export async function updateCustomer(
  id: string,
  scope: Scope,
  patch: CustomerPatch,
  opts: UpdateCustomerOptions = {}
): Promise<Customer> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;

  for (const field of CUSTOMER_UPDATABLE_FIELDS) {
    if (patch[field] === undefined) continue;
    sets.push(`${field} = $${i++}`);
    params.push(patch[field]);
  }
  if (sets.length === 0) throw new ValidationError('No valid fields to update');

  // Only read the previous values when someone is going to record them:
  // the HTTP path must keep making exactly one round trip.
  const before = opts.audit ? await getCustomerById(id, scope) : null;

  sets.push('updated_at = NOW()');
  params.push(id);
  // R2: la frontera dentro del MISMO UPDATE — un viaje, sin ventana entre
  // comprobar y escribir. Cero filas = no existe o no es tuyo.
  const alcance = await condicionDeAlcance('customers', scope, i + 1);
  params.push(alcance.valor);
  const sql = `UPDATE customers SET ${sets.join(', ')} WHERE id = $${i} AND ${alcance.sql} RETURNING *`;

  // Sin auditoría, un solo viaje: es la ruta HTTP caliente.
  if (!opts.audit) {
    const result = await query<Customer>(sql, params);
    if (result.rows.length === 0) throw new NotFoundError('Customer', id);
    return result.rows[0];
  }

  // Con auditoría, cambio y rastro se confirman juntos. Antes eran dos
  // query() sueltos: si el renglón de auditoría fallaba, el cliente quedaba
  // modificado sin constancia de quién lo hizo ni por qué.
  const audit = opts.audit;
  const result = await withTransaction(async (client) => {
    const r = await client.query<Customer>(sql, params);
    if (r.rows.length === 0) throw new NotFoundError('Customer', id);
    await registrarAuditoria(client, {
      tenantId: audit.tenantId,
      legalEntityId: r.rows[0].entity_id,
      userId: audit.userId,
      action: audit.action ?? 'update',
      entityType: 'customers',
      entityId: id,
      oldValues: pick(before, Object.keys(patch)),
      newValues: patch,
      reason: audit.reason ?? null,
    });
    return r;
  });
  return result.rows[0];
}

export interface ArchiveCustomerOptions {
  /** Archive despite open documents. The override is what --force means. */
  allowWithBalance?: boolean;
  audit?: AuditContext;
}

/**
 * Deactivates a customer. Refuses while the customer still owes something:
 * an archived customer disappears from the pickers, and a receivable whose
 * counterparty cannot be selected is a receivable nobody will collect.
 */
export async function archiveCustomer(
  id: string,
  scope: Scope,
  opts: ArchiveCustomerOptions = {}
): Promise<{ customer: Customer; balance: CustomerBalance }> {
  const balance = await getCustomerBalance(id);
  if (balance.open_documents > 0 && !opts.allowWithBalance) {
    throw new ValidationError(
      `Cannot archive a customer with ${balance.open_documents} open document(s) ` +
        `totalling ${describeBalance(balance)}. Collect or void them first, or override with --force and a --reason.`
    );
  }
  const customer = await updateCustomer(
    id,
    scope,
    { is_active: false },
    { audit: opts.audit ? { action: 'update', ...opts.audit } : undefined }
  );
  return { customer, balance };
}

export async function restoreCustomer(
  id: string,
  scope: Scope,
  opts: UpdateCustomerOptions = {}
): Promise<Customer> {
  return updateCustomer(id, scope, { is_active: true }, opts);
}

/** The audited fields only: an audit row is a diff, not a copy of the table. */
function pick(
  row: Record<string, unknown> | null,
  keys: string[]
): Record<string, unknown> | null {
  if (!row) return null;
  return Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));
}

/** A customer's display name, from whichever of the three columns is filled. */
export function customerLabel(row: {
  company_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
}): string {
  if (row.company_name) return row.company_name;
  return [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
}

// ============================================================
// EL PERFIL FISCAL DEL CLIENTE (049 · F03)
//
// RFC, régimen, CP y UsoCFDI: los cuatro datos que el timbrado CFDI 4.0
// valida contra el padrón del SAT — si no casan, el PAC rechaza. Vivían en
// ninguna parte (tax_id crudo y sin validar), así que el control previo a
// facturar era imposible. La validación usa los catálogos de código
// (sat-catalogs.ts): un código nuevo del SAT es un cambio de código, no
// una migración.
// The RFC is checked by `normalizeTaxId`, the vendor side's validator
// (MNE-001-665): shape and date, one rule for both sides.
// ============================================================

/** Whether the vendor side's validator accepts `taxId` as an RFC. */
function isValidRfc(taxId: string): boolean {
  try {
    normalizeTaxId(taxId, 'rfc');
    return true;
  } catch {
    return false;
  }
}

export interface TaxProfilePatch {
  taxId?: string;
  taxRegime?: string;
  postalCode?: string;
  usoCfdi?: string;
}

export interface TaxProfile {
  id: string;
  customer_number: string;
  name: string | null;
  tax_id: string | null;
  tax_id_type: string | null;
  tax_regime: string | null;
  tax_regime_name: string | null;
  tax_postal_code: string | null;
  uso_cfdi: string | null;
  uso_cfdi_name: string | null;
  complete: boolean;
  missing: string[];
}

function perfilDe(row: {
  id: string; customer_number: string; company_name: string | null;
  first_name: string | null; last_name: string | null;
  tax_id: string | null; tax_id_type: string | null; tax_regime: string | null;
  tax_postal_code: string | null; uso_cfdi: string | null;
}): TaxProfile {
  const missing: string[] = [];
  if (!row.tax_id) missing.push('tax_id');
  if (!row.tax_regime) missing.push('tax_regime');
  if (!row.tax_postal_code) missing.push('postal_code');
  if (!row.uso_cfdi) missing.push('uso_cfdi');
  const regimenes = SAT_CATALOGS.REGIMEN_FISCAL as Record<string, string>;
  const usos = SAT_CATALOGS.USO_CFDI as Record<string, string>;
  return {
    id: row.id,
    customer_number: row.customer_number,
    name: row.company_name ?? [row.first_name, row.last_name].filter(Boolean).join(' ') ?? null,
    tax_id: row.tax_id,
    tax_id_type: row.tax_id_type,
    tax_regime: row.tax_regime,
    tax_regime_name: row.tax_regime ? (regimenes[row.tax_regime] ?? null) : null,
    tax_postal_code: row.tax_postal_code,
    uso_cfdi: row.uso_cfdi,
    uso_cfdi_name: row.uso_cfdi ? (usos[row.uso_cfdi] ?? null) : null,
    complete: missing.length === 0,
    missing,
  };
}

export async function getCustomerTaxProfile(id: string, scope: Scope): Promise<TaxProfile> {
  const alcance = await condicionDeAlcance('customers', scope, 2);
  const r = await query<{
    id: string; customer_number: string; company_name: string | null;
    first_name: string | null; last_name: string | null;
    tax_id: string | null; tax_id_type: string | null; tax_regime: string | null;
    tax_postal_code: string | null; uso_cfdi: string | null;
  }>(
    `SELECT c.id, c.customer_number, c.company_name, c.first_name, c.last_name,
            c.tax_id, c.tax_id_type, c.tax_regime, c.tax_postal_code, c.uso_cfdi
       FROM customers c
      WHERE c.id = $1 AND ${alcance.sql}`,
    [id, alcance.valor]
  );
  if (r.rows.length === 0) throw new NotFoundError('Customer', id);
  return perfilDe(r.rows[0]);
}

/**
 * Fija el perfil fiscal, validando contra los catálogos del SAT ANTES de
 * escribir: un RFC malformado, un régimen inexistente o un UsoCFDI inventado
 * fallarían el timbrado semanas después, donde ya nadie recuerda el alta.
 */
export async function setCustomerTaxProfile(
  id: string,
  scope: Scope,
  patch: TaxProfilePatch,
  audit: AuditContext
): Promise<TaxProfile> {
  const cambios: Record<string, string> = {};
  if (patch.taxId !== undefined) {
    // MNE-001-665 (#607): the RFC is the taxpayer's identity, so changing it
    // needs a reason, as `vendor tax set` does; the audit row keeps it.
    if (!(audit.reason ?? '').trim()) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.customer.tax_id_reason_required' }, 'reason');
    }
    const checked = normalizeTaxId(patch.taxId, 'rfc');
    cambios.tax_id = checked.taxId;
    cambios.tax_id_type = checked.taxIdType;
  }
  if (patch.taxRegime !== undefined) {
    const regimenes = SAT_CATALOGS.REGIMEN_FISCAL as Record<string, string>;
    if (!regimenes[patch.taxRegime]) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.customer.tax_regime_unknown',
        params: { regime: patch.taxRegime },
      });
    }
    cambios.tax_regime = patch.taxRegime;
  }
  if (patch.postalCode !== undefined) {
    if (!/^\d{5}$/.test(patch.postalCode)) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.customer.postal_code_invalid',
        params: { postalCode: patch.postalCode },
      });
    }
    cambios.tax_postal_code = patch.postalCode;
  }
  if (patch.usoCfdi !== undefined) {
    const usos = SAT_CATALOGS.USO_CFDI as Record<string, string>;
    if (!usos[patch.usoCfdi]) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.customer.uso_cfdi_unknown',
        params: { usoCfdi: patch.usoCfdi },
      });
    }
    cambios.uso_cfdi = patch.usoCfdi;
  }
  if (Object.keys(cambios).length === 0) {
    throw new ValidationError('Nothing to set: pass --rfc, --tax-regime, --postal-code or --uso-cfdi.');
  }

  const alcance = await condicionDeAlcance('customers', scope, 2);
  return withTransaction(async (client) => {
    const previo = await client.query<{
      id: string; entity_id: string; customer_number: string; company_name: string | null;
      first_name: string | null; last_name: string | null;
      tax_id: string | null; tax_id_type: string | null; tax_regime: string | null;
      tax_postal_code: string | null; uso_cfdi: string | null;
    }>(
      `SELECT id, entity_id, customer_number, company_name, first_name, last_name,
              tax_id, tax_id_type, tax_regime, tax_postal_code, uso_cfdi
         FROM customers WHERE id = $1 AND ${alcance.sql} FOR UPDATE`,
      [id, alcance.valor]
    );
    if (previo.rows.length === 0) throw new NotFoundError('Customer', id);
    const antes = previo.rows[0];

    const rfc = cambios.tax_id;
    if (rfc && rfc !== RFC_GENERICO_NACIONAL && rfc !== RFC_GENERICO_EXTRANJERO) {
      // `customers` has no unique index on the RFC: the lock keeps two
      // corrections from both passing the check. The SAT generic RFCs
      // identify nobody, and many customers legitimately carry them.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `customer-tax-id:${antes.entity_id}:${rfc}`,
      ]);
      const holder = await client.query<{ customer_number: string; company_name: string | null;
        first_name: string | null; last_name: string | null }>(
        `SELECT customer_number, company_name, first_name, last_name FROM customers
          WHERE entity_id = $2 AND id <> $1
            AND upper(regexp_replace(tax_id, '[[:space:]-]', '', 'g')) = $3::text
          ORDER BY customer_number COLLATE "C" LIMIT 1`,
        [id, antes.entity_id, rfc]
      );
      if (holder.rows.length > 0) {
        throw new ConflictError({
          key: 'error.RESOURCE_ALREADY_EXISTS.customer.tax_id_taken',
          params: { taxId: rfc, number: holder.rows[0].customer_number, name: customerLabel(holder.rows[0]) },
        });
      }
    }

    // Invariant 3: the RFC read under the lock in the WHERE, and the row count checked.
    const columnas = Object.keys(cambios);
    const sets = columnas.map((c, i) => `${c} = $${i + 3}`).join(', ');
    const guardIndex = columnas.length + 3;
    const updated = await client.query(
      `UPDATE customers SET ${sets}, updated_at = NOW()
        WHERE id = $1 AND ${alcance.sql} AND tax_id IS NOT DISTINCT FROM $${guardIndex}`,
      [id, alcance.valor, ...Object.values(cambios), antes.tax_id]
    );
    if (updated.rowCount !== 1) throw new NotFoundError('Customer', id);

    await registrarAuditoria(client, {
      tenantId: audit.tenantId,
      legalEntityId: antes.entity_id,
      userId: audit.userId,
      action: 'update',
      entityType: 'customers',
      entityId: id,
      oldValues: {
        tax_id: antes.tax_id, tax_regime: antes.tax_regime,
        tax_postal_code: antes.tax_postal_code, uso_cfdi: antes.uso_cfdi,
      },
      newValues: cambios,
      reason: audit.reason,
    });

    return perfilDe({ ...antes, ...cambios });
  });
}

/**
 * El control previo a facturar: clientes activos con el perfil incompleto o
 * con RFC que no pasa la forma. Con --missing sólo los incompletos.
 */
export async function listCustomerTaxProfiles(
  scope: Scope,
  opts: { missing?: boolean; limit?: number } = {}
): Promise<{ rows: TaxProfile[]; total: number }> {
  const alcance = await condicionDeAlcance('customers', scope, 1);
  const r = await query<{
    id: string; customer_number: string; company_name: string | null;
    first_name: string | null; last_name: string | null;
    tax_id: string | null; tax_id_type: string | null; tax_regime: string | null;
    tax_postal_code: string | null; uso_cfdi: string | null;
  }>(
    `SELECT c.id, c.customer_number, c.company_name, c.first_name, c.last_name,
            c.tax_id, c.tax_id_type, c.tax_regime, c.tax_postal_code, c.uso_cfdi
       FROM customers c
      WHERE c.is_active = true AND ${alcance.sql}
      ORDER BY c.customer_number`,
    [alcance.valor]
  );
  let perfiles = r.rows.map(perfilDe);
  if (opts.missing) {
    perfiles = perfiles.filter(
      (p) => !p.complete || (p.tax_id !== null && !isValidRfc(p.tax_id))
    );
  }
  const total = perfiles.length;
  return { rows: perfiles.slice(0, Math.max(1, Math.min(opts.limit ?? 100, 500))), total };
}
