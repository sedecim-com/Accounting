import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { requireIdsOfEntity } from '../../database/scope.js';
import { NotFoundError, ValidationError, ConflictError } from '../../utils/errors.js';
import { nextEntityNumber, formatDocumentNumber } from '../../utils/sequence.js';
import { postInvoiceEntry } from '../accounting/ar-ap-posting.js';
import { functionalCurrencyOf } from '../accounting/moneda-origen.js';
import { minorUnitDecimals } from '../fx/conversion.js';
import { attestEntryAsync, voidJournalEntryInTx } from '../accounting/posting.js';
import { OPEN_INVOICE_STATUSES, NEVER_RECEIVABLE_STATUSES, amountDueAsOfSql, receivableOnSql } from './customer-service.js';
import { InvoiceStatus } from '../../types/index.js';
import type { Invoice, InvoiceLine, JournalEntry } from '../../types/index.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { todayForEntity, zoneForEntity } from '../policy/today.js';
import { documentLineAtMinorUnit } from '../fx/conversion.js';
import { attestInvoiceCost, costIssuedInvoice, type InvoiceCost } from '../inventory/invoice-cost.js';
import { recordLineLots } from '../inventory/lots.js';
import { attestReturns, reverseInvoiceCost, type CostReversal } from '../inventory/sale-returns.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { requireDraftVat, vatOfSaleLines } from './sale-line-vat.js';
import { statedPaymentMethod } from './invoice-payment-method.js';
import { reverseParkedVat } from './invoice-stamp-vat.js';

// ============================================================
// CUSTOMER INVOICES — domain service
//
// Extracted from the Express handlers. Three things this file settles
// that the routes left tangled:
//
//   1. ISSUING IS NOT SENDING. The AR/revenue entry used to be posted
//      inside `POST /:id/send` (invoices.ts:237), so the only way to
//      put an invoice in the ledger was to claim it had been delivered.
//      `issueInvoice` posts, and takes `markSent` for the callers that
//      really are delivering. The delivery evidence is sent_at/sent_to;
//      an issue that did not deliver leaves both untouched.
//
//      The status it moves to is 'sent' because that is this schema's
//      name for "issued and open": the aged-receivables report
//      (routes/reports.ts:205), the agent's aging tool
//      (ai/tools/report-tools.ts:217) and bank matching
//      (services/banking/matching.ts:280) all read that value and none
//      of them reads 'pending'. Inventing a different status here would
//      post an invoice to the ledger and hide it from every AR report.
//
//   2. THE POSTING ROUTE IS THE ONLY ROUTE. `postInvoiceEntry` (the
//      single AR→GL path, ar-ap-posting.ts:58) is idempotent behind
//      invoices.journal_entry_id, so issuing twice posts once.
//
//   3. VOIDING HAS PRECONDITIONS. A stamped CFDI cannot be voided
//      locally — that is a cancellation before the PAC — and an invoice
//      with cash applied to it cannot be voided without unapplying
//      first. The HTTP route never checked either; it keeps its exact
//      behaviour by opting out explicitly, so the rule is stated in one
//      place and the legacy leniency is visible at the call site.
//
// Nothing here stamps, cancels before the SAT, or sends anything: an
// invoice created by this service is a LOCAL document.
// ============================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Statuses that can no longer be issued or voided into the ledger. */
export const TERMINAL_INVOICE_STATUSES = ['void', 'cancelled'] as const;

export interface InvoiceFilters {
  customerId?: string;
  /** One or more lifecycle states. */
  statuses?: string[];
  /** Inclusive bounds, on whichever date `dateBasis` names. */
  since?: string;
  until?: string;
  /**
   * WHICH date the bounds and `asOf` mean. 'document' is the invoice's own
   * date and is the default, because that is what the HTTP surface has always
   * filtered on. 'posting' is the date the entry hit the general ledger — an
   * invoice that never posted has none and drops out, which is exactly what
   * filtering by posting date means.
   */
  dateBasis?: 'document' | 'posting';
  /** Matches invoice_number or the customer's company name. */
  search?: string;
  /**
   * Only invoices at least this many days past due at `asOf` that owed something that day (today without it).
   * 0 means "due today or earlier".
   */
  overdueDays?: number;
  /**
   * Reference date. Restricts to the invoices that were receivable that day
   * (not draft, not cancelled, not void by then: `receivableOnSql`) dated on
   * or before it and, with `withAging`, reconstructs the balance as it stood
   * that day (`amountDueAsOfSql`).
   */
  asOf?: string;
  /** Attach days_overdue (and amount_due_as_of when asOf is set). */
  withAging?: boolean;
  limit?: number;
  offset?: number;
}

export interface InvoiceListPage {
  rows: Array<Invoice & { customer_name?: string | null }>;
  total: number;
}

export async function listInvoices(
  entityId: string,
  filters: InvoiceFilters = {}
): Promise<InvoiceListPage> {
  const where: string[] = ['i.entity_id = $1'];
  const params: unknown[] = [entityId];
  let i = 2;

  if (filters.customerId) {
    where.push(`i.customer_id = $${i++}`);
    params.push(filters.customerId);
  }
  if (filters.statuses?.length) {
    where.push(`i.status = ANY($${i++}::text[])`);
    params.push(filters.statuses);
  }
  // The basis says which date the FILTERS mean, so with no date filter it
  // means nothing and the ledger join is not paid for.
  const hasDateFilter = Boolean(filters.since || filters.until || filters.asOf);
  const onPostingDate = filters.dateBasis === 'posting' && hasDateFilter;
  const dateColumn = onPostingDate ? 'je.entry_date' : 'i.invoice_date';

  if (filters.since) {
    where.push(`${dateColumn} >= $${i++}`);
    params.push(filters.since);
  }
  if (filters.until) {
    where.push(`${dateColumn} <= $${i++}`);
    params.push(filters.until);
  }
  if (filters.search) {
    where.push(`(i.invoice_number ILIKE $${i} OR c.company_name ILIKE $${i})`);
    params.push(`%${filters.search}%`);
    i++;
  }

  // "Today" is the entity's day in zona_horaria (#242), and only asked for
  // when something reads it: the aging column or the overdue filter.
  const needsToday = filters.withAging === true || filters.overdueDays !== undefined;
  const asOfValue = filters.asOf ?? (needsToday ? await todayForEntity(entityId) : undefined);

  if (filters.asOf) {
    const dateParam = `$${i++}`;
    where.push(`${dateColumn} <= ${dateParam}::date`);
    params.push(filters.asOf);
    // A dated question asks what was receivable that day: a draft or a
    // cancelled document never was, and a void one was until its reversal
    // (MNE-001-758). It is the set `customer show --as-of` and the dated aging
    // read, so the doors list the same documents.
    where.push(receivableOnSql(dateParam, `$${i++}`));
    params.push([...NEVER_RECEIVABLE_STATUSES]);
  }
  if (filters.overdueDays !== undefined) {
    // "N days overdue" is only meaningful for a document that is still open
    // and still owes something, so the filter carries both conditions.
    const dateParam = i++;
    const daysParam = i++;
    where.push(`i.due_date <= ($${dateParam}::date - $${daysParam}::int)`);
    params.push(asOfValue, filters.overdueDays);
    if (filters.asOf) {
      // MNE-001-1304: open THAT day. `receivableOnSql` above says which documents were receivable; one collected
      // since is `paid` and owes 0 now, and was overdue all the same.
      where.push(`${amountDueAsOfSql(`$${dateParam}`, `$${i++}`)} > 0`);
      params.push(await zoneForEntity(entityId));
    } else {
      where.push('i.amount_due > 0');
      where.push(`i.status = ANY($${i++}::text[])`);
      params.push([...OPEN_INVOICE_STATUSES]);
    }
  }

  // The ledger join only appears when the filters are keyed to the posting
  // date; a LEFT JOIN on the entry's primary key cannot multiply rows.
  const ledgerJoin = onPostingDate ? ' LEFT JOIN journal_entries je ON je.id = i.journal_entry_id' : '';
  const from = `FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id${ledgerJoin} WHERE ${where.join(' AND ')}`;

  // The count binds exactly the WHERE parameters: Postgres rejects a bind
  // that supplies more parameters than the statement references.
  const counted = await query<{ count: string }>(`SELECT COUNT(*) as count ${from}`, params);
  const total = parseInt(counted.rows[0].count, 10);

  const rowParams = [...params];
  let extra = '';
  if (filters.withAging) {
    const asOfParam = `$${rowParams.length + 1}`;
    rowParams.push(asOfValue);
    extra = `, (${asOfParam}::date - i.due_date) AS days_overdue`;
    if (filters.asOf) {
      // The same definition `customer show --as-of` uses: cash, unapplications,
      // NSF reversals and credit notes, each dated.
      const zoneParam = `$${rowParams.length + 1}`;
      rowParams.push(await zoneForEntity(entityId));
      extra += `, ${amountDueAsOfSql(asOfParam, zoneParam)} AS amount_due_as_of`;
    }
  }

  const limit = filters.limit ?? total;
  const offset = filters.offset ?? 0;
  const limitParam = rowParams.length + 1;
  rowParams.push(limit, offset);

  const rows = await query<Invoice & { customer_name: string }>(
    `SELECT i.*, c.company_name as customer_name${extra}
     ${from}
     ORDER BY i.invoice_date DESC
     LIMIT $${limitParam} OFFSET $${limitParam + 1}`,
    rowParams
  );

  return { rows: rows.rows, total };
}

export interface GetInvoiceOptions {
  /** Attach the invoice lines. The HTTP surface always does. */
  includeLines?: boolean;
  /** Attach the cash applied to it, payment by payment. */
  includeAllocations?: boolean;
  /** Attach the general-ledger entry this invoice produced, if any. */
  includeLedger?: boolean;
}

/** One invoice of the entity, or null: one of another entity and a missing one answer alike. */
export async function getInvoiceById(
  entityId: string,
  id: string,
  opts: GetInvoiceOptions = {}
): Promise<Record<string, unknown> | null> {
  const ledgerColumns = opts.includeLedger
    ? ', je.entry_number AS journal_entry_number, je.status AS journal_entry_status, je.entry_date AS journal_entry_date'
    : '';
  const ledgerJoin = opts.includeLedger
    ? ' LEFT JOIN journal_entries je ON je.id = i.journal_entry_id'
    : '';

  const result = await query<Invoice>(
    `SELECT i.*, c.company_name as customer_name, c.email as customer_email${ledgerColumns}
     FROM invoices i
     LEFT JOIN customers c ON c.id = i.customer_id${ledgerJoin}
     WHERE i.id = $1 AND i.entity_id = $2`,
    [id, entityId]
  );
  if (result.rows.length === 0) return null;
  const invoice = result.rows[0] as unknown as Record<string, unknown>;

  if (opts.includeLines !== false) {
    const lines = await query<InvoiceLine>(
      'SELECT * FROM invoice_lines WHERE invoice_id = $1 ORDER BY line_number',
      [id]
    );
    invoice.lines = lines.rows;
  }
  if (opts.includeAllocations) {
    invoice.payment_allocations = await listInvoiceAllocations(id);
  }
  return invoice;
}

/**
 * The cash applied to an invoice: the half of `invoice show` the route omitted.
 * With the customer's withholding that settled it alongside the cash
 * (MNE-001-113), so the rows add up to amount_paid.
 */
export async function listInvoiceAllocations(
  invoiceId: string
): Promise<Record<string, unknown>[]> {
  const result = await query(
    `SELECT pa.id, pa.amount_applied, pa.discount_amount,
            pa.withholding_isr_amount, pa.withholding_iva_amount, pa.created_at,
            p.payment_number, p.payment_date, p.payment_method, p.status AS payment_status
     FROM payment_allocations pa
     JOIN customer_payments p ON p.id = pa.payment_id
     WHERE pa.invoice_id = $1
     ORDER BY p.payment_date ASC`,
    [invoiceId]
  );
  return result.rows;
}

/** Resolves an invoice number or uuid inside one entity. */
export async function resolveInvoice(entityId: string, ref: string): Promise<Invoice> {
  const trimmed = ref.trim();
  if (!trimmed) throw new ValidationError('An invoice reference is required.');

  const result = UUID_RE.test(trimmed)
    ? await query<Invoice>('SELECT * FROM invoices WHERE id = $1 AND entity_id = $2', [trimmed, entityId])
    : await query<Invoice>(
        'SELECT * FROM invoices WHERE invoice_number = $1 AND entity_id = $2',
        [trimmed, entityId]
      );
  if (result.rows.length === 0) throw new NotFoundError('Invoice', trimmed);
  return result.rows[0];
}

export interface InvoiceLineInput {
  item_id?: string | null;
  /** The lot sold, by its number (`inventory item show`), when the item is costed by specific identification (MNE-001-1210). */
  lot?: string | number | null;
  description?: string | null;
  quantity?: string | number | null;
  unit_price: string | number;
  revenue_account_id: string;
  tax_code?: string | null;
  tax_rate?: string | number | null;
  cost_center_id?: string | null;
  project_id?: string | null;
  cfdi_product_code?: string | null;
  cfdi_unit_code?: string | null;
  /** What the line says of its VAT, one of `VAT_REGIMES` (MNE-001-1305). Mexican books need it, or `tax_rate`; `vatOfSaleLines` is the rule. */
  vat_regime?: string | null;
}

/**
 * MNE-001-862 (#1066) · A line's amount and its tax, at the minor unit of the
 * invoice's currency: half-up per concept and the tax on the rounded amount,
 * the arithmetic its CFDI is built with (`income-cfdi.ts`). Kept at four
 * decimals, 10.01 at 16 % booked a tax of 1.6016 and a receivable of 11.6116
 * that no payment of 11.61 settles, and a concept of 3.125 could not be stamped.
 * A line that rounds to 0.00 is refused by key (MNE-001-1021), inside the
 * caller's transaction: nothing is written and no number is drawn.
 */
function lineMoney(line: InvoiceLineInput, quantity: Decimal, currency: string): { lineAmount: Decimal; lineTax: Decimal } {
  const atMinorUnit = (d: Decimal): Decimal => d.toDecimalPlaces(minorUnitDecimals(currency), Decimal.ROUND_HALF_UP);
  const lineAmount = documentLineAtMinorUnit(quantity.times(line.unit_price), currency);
  const lineTax = line.tax_rate ? atMinorUnit(lineAmount.times(new Decimal(line.tax_rate).dividedBy(100))) : new Decimal(0);
  return { lineAmount, lineTax };
}

/**
 * The customer's currency, read inside the entity in the same statement, or
 * null when it keeps none or the entity has no such customer (the insert's own
 * checks answer for that one, as before).
 */
async function customerCurrencyOf(client: pg.PoolClient, entityId: string, customerId: string): Promise<string | null> {
  const r = await client.query<{ currency_code: string | null }>(
    `SELECT currency_code FROM customers WHERE id = $1 AND entity_id = $2`,
    [customerId, entityId]
  );
  return r.rows[0]?.currency_code?.trim() || null;
}

export interface CreateInvoiceInput {
  entity_id: string;
  customer_id: string;
  invoice_date: string;
  due_date: string;
  currency_code?: string | null;
  /** PUE or PPD. An entity with Mexican books must state it (MNE-001-1334); any other must not. */
  cfdi_metodo_pago?: string | null;
  lines: InvoiceLineInput[];
  terms?: string | null;
  memo?: string | null;
  po_number?: string | null;
  created_by: string;
}

/**
 * Creates a DRAFT invoice with its lines and a folio drawn from the entity's
 * atomic counter. Nothing is posted and nothing is stamped: the document
 * exists only here until someone issues it.
 *
 * MNE-001-1166 (#1296) · The currency is the one stated, else the
 * customer's, else the entity's functional currency (owner's decision of
 * 9 Dec 2026, #1066), settled before the number is drawn. This is the one rule
 * for every door: `POST /v1/invoices` passes `currency_code` as sent and
 * `invoice create` passes --currency or nothing. Before, the route fell to the
 * entity's currency and the command copied the customer's, so a USD customer
 * of an entity kept in MXN got MXN by one door and USD by the other.
 * Absent, null, empty or blank counts as no currency, on the invoice and on
 * the customer (whose CHAR(3) comes back as three spaces when it was blank).
 */
export async function createInvoice(input: CreateInvoiceInput): Promise<Invoice> {
  if (!input.lines?.length) throw new ValidationError('At least 1 line required');

  return withTransaction(async (client) => {
    // An invoice's customer and the accounts of its lines must belong to its entity.
    await requireIdsOfEntity('customers', [input.customer_id], input.entity_id, client);
    await requireIdsOfEntity('accounts', input.lines.map((l) => l.revenue_account_id), input.entity_id, client);
    const currency = input.currency_code?.trim()
      || (await customerCurrencyOf(client, input.entity_id, input.customer_id))
      || (await functionalCurrencyOf(client, input.entity_id));
    // Before the number is drawn: an invoice that does not say its method, or a line its VAT, writes nothing.
    const method = await statedPaymentMethod(client, input.entity_id, input.cfdi_metodo_pago);
    const vat = await vatOfSaleLines(client, input.entity_id, toCalendarDate(input.invoice_date), input.lines);
    const invoiceNumber = await nextEntityNumber(client, input.entity_id, 'invoice', 'INV', input.invoice_date);

    let subtotal = new Decimal(0);
    let taxAmount = new Decimal(0);

    const processedLines = input.lines.map((line, i) => {
      const qty = new Decimal((line.quantity as number) || 1);
      const price = new Decimal(line.unit_price);
      const { lineAmount, lineTax } = lineMoney({ ...line, ...vat[i] }, qty, currency);
      const totalAmt = lineAmount.plus(lineTax);

      subtotal = subtotal.plus(lineAmount);
      taxAmount = taxAmount.plus(lineTax);

      return {
        id: uuidv4(),
        line_number: i + 1,
        item_id: line.item_id || null,
        lot: line.lot,
        description: line.description || '',
        quantity: qty.toFixed(4),
        unit_price: price.toFixed(4),
        revenue_account_id: line.revenue_account_id,
        tax_code: line.tax_code || null,
        tax_rate: vat[i].tax_rate,
        tipo_factor: vat[i].tipo_factor,
        tax_amount: lineTax.toFixed(4),
        line_amount: lineAmount.toFixed(4),
        total_amount: totalAmt.toFixed(4),
        cost_center_id: line.cost_center_id || null,
        project_id: line.project_id || null,
        cfdi_product_code: line.cfdi_product_code || null,
        cfdi_unit_code: line.cfdi_unit_code || null,
      };
    });

    const totalAmount = subtotal.plus(taxAmount);
    const invoiceId = uuidv4();

    await client.query(
      `INSERT INTO invoices (
        id, entity_id, invoice_number, customer_id,
        subtotal, tax_amount, total_amount, amount_due,
        currency_code, invoice_date, due_date,
        status, terms, memo, po_number, created_by, cfdi_metodo_pago
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft', $12, $13, $14, $15, $16)`,
      [
        invoiceId, input.entity_id, invoiceNumber, input.customer_id,
        subtotal.toFixed(4), taxAmount.toFixed(4), totalAmount.toFixed(4), totalAmount.toFixed(4),
        currency, input.invoice_date, input.due_date,
        input.terms || null, input.memo || null, input.po_number || null, input.created_by, method,
      ]
    );

    for (const line of processedLines) {
      await client.query(
        `INSERT INTO invoice_lines (
          id, invoice_id, line_number, item_id, description,
          quantity, unit_price, revenue_account_id,
          tax_code, tax_rate, tax_amount, line_amount, total_amount,
          cost_center_id, project_id, cfdi_product_code, cfdi_unit_code, tipo_factor
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
        [
          line.id, invoiceId, line.line_number, line.item_id, line.description,
          line.quantity, line.unit_price, line.revenue_account_id,
          line.tax_code, line.tax_rate, line.tax_amount, line.line_amount, line.total_amount,
          line.cost_center_id, line.project_id, line.cfdi_product_code, line.cfdi_unit_code, line.tipo_factor,
        ]
      );
    }
    await recordLineLots(client, input.entity_id, processedLines);

    const result = await client.query<Invoice>('SELECT * FROM invoices WHERE id = $1', [invoiceId]);
    return result.rows[0];
  });
}

export interface IssueInvoiceOptions {
  /**
   * La entidad del llamador. OBLIGATORIA, y por eso está en el tipo: la
   * pertenencia se comprueba DENTRO del SQL, no después. Antes esta función
   * recibía sólo el id y `POST /v1/invoices/:id/...` se lo pasaba crudo, así
   * que conocer un UUID bastaba para emitir o anular la factura de otra
   * entidad —y contraasentar su ingreso en el mayor ajeno—. Con el campo en
   * el tipo, un llamador sin alcance no compila.
   */
  entityId: string;
  /**
   * Also stamp the delivery fields (sent_at, sent_to). Only a caller that
   * actually delivered the document may pass this: `invoice issue` does not.
   */
  markSent?: boolean;
  sentTo?: string;
  /**
   * Refuse to issue a void, cancelled or already-paid invoice. The HTTP
   * /send route never checked, and keeps that behaviour by leaving it off.
   */
  enforceStatusGuard?: boolean;
  /**
   * Compute the whole effect — folio, entry, lines — and roll it back.
   * Not a simulation: the real posting code runs, so a missing account role
   * or a closed period fails here exactly as it would for real.
   */
  dryRun?: boolean;
}

export interface PostedLine {
  line_number: number;
  account_code: string;
  account_name: string;
  debit_amount: string | null;
  credit_amount: string | null;
  description: string | null;
}

export interface IssueInvoiceResult {
  invoice: Invoice;
  /** The entry that posted, or null when the invoice was already posted. */
  entry: JournalEntry | null;
  /**
   * The entry's lines, read inside the transaction. That is what makes
   * `--dry-run` show the real posting instead of a re-derived guess: the
   * rows below are the ones that were written and then rolled back.
   */
  entryLines: PostedLine[];
  alreadyPosted: boolean;
  dryRun: boolean;
  /** For the caller to fire attestEntryAsync AFTER commit. */
  attest: { entityId: string; entryId: string } | null;
  /** MNE-001-1207 · the cost of the lines that name an item; null when none does. Attested here after commit. */
  inventory: InvoiceCost | null;
}

/** Internal sentinel: unwinds the transaction after computing a dry run. */
class DryRunRollback extends Error {
  constructor(readonly result: IssueInvoiceResult) {
    super('dry-run');
    this.name = 'DryRunRollback';
  }
}

/**
 * Posts DR accounts receivable / CR revenue per line / CR VAT payable through
 * the single AR posting path and moves the invoice to an open state.
 */
export async function issueInvoice(
  invoiceId: string,
  userId: string,
  opts: IssueInvoiceOptions
): Promise<IssueInvoiceResult> {
  try {
    return await withTransaction(async (client) => {
      const result = await issueInvoiceInTx(client, invoiceId, userId, opts);
      if (opts.dryRun) throw new DryRunRollback(result);
      return result;
    }).then((result) => {
      attestInvoiceCost(result.inventory);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.result;
    throw err;
  }
}

async function issueInvoiceInTx(
  client: pg.PoolClient,
  invoiceId: string,
  userId: string,
  opts: IssueInvoiceOptions
): Promise<IssueInvoiceResult> {
  // El filtro y el candado, en la MISMA sentencia: cero filas significa a la
  // vez «no existe» y «no es de tu entidad», y no hay rama que los distinga.
  const found = await client.query<Invoice>(
    'SELECT * FROM invoices WHERE id = $1 AND entity_id = $2 FOR UPDATE',
    [invoiceId, opts.entityId]
  );
  if (found.rows.length === 0) throw new NotFoundError('Invoice', invoiceId);
  const invoice = found.rows[0];

  if (opts.enforceStatusGuard) {
    if ((TERMINAL_INVOICE_STATUSES as readonly string[]).includes(invoice.status)) {
      throw new ValidationError(
        `Invoice ${invoice.invoice_number} is ${invoice.status} and cannot be issued.`
      );
    }
  }

  const alreadyPosted = Boolean(invoice.journal_entry_id);

  const lines = await client.query<InvoiceLine>(
    'SELECT * FROM invoice_lines WHERE invoice_id = $1 ORDER BY line_number',
    [invoiceId]
  );
  if (!alreadyPosted) {
    await requireDraftVat(client, opts.entityId, { number: invoice.invoice_number, date: toCalendarDate(invoice.invoice_date) }, lines.rows);
  }

  if (opts.markSent) {
    await client.query(
      `UPDATE invoices SET status = 'sent', sent_at = NOW(), sent_to = $1 WHERE id = $2 AND entity_id = $3`,
      [opts.sentTo || '', invoiceId, opts.entityId]
    );
  } else {
    // Issuing does not deliver: sent_at and sent_to stay as they are.
    await client.query(`UPDATE invoices SET status = 'sent' WHERE id = $1 AND entity_id = $2`, [invoiceId, opts.entityId]);
  }

  const entry = await postInvoiceEntry(client, invoice, lines.rows, userId);
  // MNE-001-1207: the lines that name an item post their cost of sales, in this transaction.
  const inventory = entry && lines.rows.some((l) => l.item_id)
    ? await costIssuedInvoice(client, { tenantId: await tenantDe(client, invoice.entity_id), entityId: invoice.entity_id }, {
        id: invoice.id, invoice_number: invoice.invoice_number, invoice_date: toCalendarDate(invoice.invoice_date),
      }, lines.rows, userId)
    : null;

  let entryLines: PostedLine[] = [];
  if (entry) {
    const posted = await client.query<PostedLine>(
      `SELECT jel.line_number, a.code AS account_code, a.name AS account_name,
              jel.debit_amount, jel.credit_amount, jel.description
       FROM journal_entry_lines jel
       JOIN accounts a ON a.id = jel.account_id
       WHERE jel.journal_entry_id = $1
       ORDER BY jel.line_number`,
      [entry.id]
    );
    entryLines = posted.rows;
  }

  // R1: el ciclo de vida deja SU rastro — antes sólo el asiento derivado
  // quedaba auditado, y «quién emitió la factura» no estaba en ninguna parte.
  await registrarAuditoria(client, {
    tenantId: await tenantDe(client, invoice.entity_id),
    legalEntityId: invoice.entity_id,
    userId,
    action: 'update',
    entityType: 'invoices',
    entityId: invoiceId,
    oldValues: { status: invoice.status },
    newValues: {
      status: 'sent',
      invoice_number: invoice.invoice_number,
      journal_entry_id: entry?.id ?? invoice.journal_entry_id ?? null,
    },
  });

  const after = await client.query<Invoice>('SELECT * FROM invoices WHERE id = $1', [invoiceId]);
  return {
    invoice: after.rows[0],
    entry,
    entryLines,
    alreadyPosted,
    dryRun: opts.dryRun === true,
    attest: entry ? { entityId: invoice.entity_id, entryId: entry.id } : null,
    inventory,
  };
}

export interface VoidInvoiceOptions {
  /**
   * La entidad del llamador. OBLIGATORIA, y por eso está en el tipo: la
   * pertenencia se comprueba DENTRO del SQL, no después. Antes esta función
   * recibía sólo el id y `POST /v1/invoices/:id/...` se lo pasaba crudo, así
   * que conocer un UUID bastaba para emitir o anular la factura de otra
   * entidad —y contraasentar su ingreso en el mayor ajeno—. Con el campo en
   * el tipo, un llamador sin alcance no compila.
   */
  entityId: string;
  /** Recorded on the reversal, in the original entry's notes and in the audit row. */
  reason?: string;
  dryRun?: boolean;
}

export interface VoidInvoiceResult {
  invoice: Invoice;
  reversalEntryId: string | null;
  dryRun: boolean;
  attest: { entityId: string; entryId: string } | null;
  /** MNE-001-1208 · the cost of sales taken back; null when no line sold an item. Attested here after commit. */
  inventory: CostReversal | null;
  /** MNE-001-501 · the reversal of the VAT its stamp moved to 2125; null when none stood. Attested here after commit. */
  parkedVat: { tenantId: string; entityId: string; entryId: string } | null;
}

class VoidDryRunRollback extends Error {
  constructor(readonly result: VoidInvoiceResult) {
    super('dry-run');
    this.name = 'VoidDryRunRollback';
  }
}

/**
 * Voids an invoice and annuls its ledger entry, and that of its cost of
 * sales (MNE-001-1208), with a linked reversal (NIF B-1), in one transaction. A paid or already void invoice is not
 * found — the historical contract, preserved.
 */
export async function voidInvoice(
  invoiceId: string,
  userId: string,
  opts: VoidInvoiceOptions
): Promise<VoidInvoiceResult> {
  // ONE DOOR, ONE RULE (decision review #1513, 15 Dec 2026). `invoice void`
  // and POST /v1/invoices/:id/void both land here, and neither may opt out:
  // the route used to, and reversed the revenue and output VAT of invoices
  // whose CFDI was still in force.
  //
  // A CFDI in force still supports the income (LISR art. 17 fr. I a: the
  // income is obtained when the CFDI is issued), and only the SAT cancels it,
  // with the receiver's acceptance and a stated reason (CFF art. 29-A). So an
  // invoice with a UUID is voided only once its CFDI is recorded cancelled
  // (`cfdi status sync` or the census, through markInvoiceCfdiCancelled).
  // Cash applied is unapplied first; an allocation already unapplied is
  // history (`unapplied_at`), not cash on the invoice.
  //
  // The guard reads before the transaction opens, so a payment applied in the
  // same instant could still slip past it. That window is the same one the
  // cash-application path already lives with (it does not lock the invoice
  // either), and closing it belongs with that family, not here.
  const guard = await query<{
    invoice_number: string; cfdi_uuid: string | null; cfdi_status: string | null; applied: string;
  }>(
    `SELECT i.invoice_number, i.cfdi_uuid, i.cfdi_status,
            COALESCE((SELECT SUM(pa.amount_applied) FROM payment_allocations pa
                      WHERE pa.invoice_id = i.id AND pa.unapplied_at IS NULL), 0)::text AS applied
       FROM invoices i WHERE i.id = $1 AND i.entity_id = $2`,
    [invoiceId, opts.entityId]
  );
  if (guard.rows.length === 0) throw new NotFoundError('Invoice', invoiceId);
  const { invoice_number: number, cfdi_uuid: uuid, cfdi_status: cfdiStatus, applied } = guard.rows[0];

  if ((uuid || cfdiStatus === 'stamped') && cfdiStatus !== 'cancelled') {
    throw new ConflictError({
      key: 'error.RESOURCE_ALREADY_EXISTS.invoice.void_cfdi_in_force',
      params: { number, uuid: uuid ?? '-' },
    });
  }
  if (new Decimal(applied).greaterThan(0)) {
    throw new ConflictError({
      key: 'error.RESOURCE_ALREADY_EXISTS.invoice.void_cash_applied',
      params: { number, applied: new Decimal(applied).toFixed(2) },
    });
  }

  try {
    return await withTransaction(async (client) => {
      const updated = await client.query<Invoice>(
        `UPDATE invoices SET status = 'void'
          WHERE id = $1 AND entity_id = $2 AND status NOT IN ('paid', 'void') RETURNING *`,
        [invoiceId, opts.entityId]
      );
      if (updated.rows.length === 0) throw new NotFoundError('Invoice', invoiceId);
      const voided = updated.rows[0];

      let attest: { entityId: string; entryId: string } | null = null;
      let reversalEntryId: string | null = null;
      let inventory: CostReversal | null = null;
      let reclassReversal: { tenantId: string; entityId: string; entryId: string } | null = null;
      if (voided.journal_entry_id) {
        // MNE-001-022: an invoice migrated with the opening balance points at
        // the ONE opening entry every account shares. Reversing it here would
        // undo the whole migration to cancel a single receivable.
        const origin = await client.query<{ source_type: string | null }>(
          `SELECT source_type FROM journal_entries WHERE id = $1 AND entity_id = $2`,
          [voided.journal_entry_id, voided.entity_id]
        );
        if (origin.rows[0]?.source_type === 'opening_balance') {
          throw new ConflictError(
            `${voided.invoice_number} came in with the opening balance and shares its entry. ` +
              'Voiding it would reverse the whole opening; cancel it with a credit note instead.'
          );
        }
        const memo = opts.reason
          ? `Invoice ${voided.invoice_number} voided: ${opts.reason}`
          : `Invoice ${voided.invoice_number} voided`;
        const { reversal } = await voidJournalEntryInTx(
          client, voided.journal_entry_id, userId, memo
        );
        // MNE-001-501: the VAT its stamp moved to 2125 goes back with the entry that charged it.
        reclassReversal = await reverseParkedVat(client, voided.entity_id, voided.journal_entry_id, userId, memo);
        if (reversal) {
          reversalEntryId = reversal.id;
          attest = { entityId: voided.entity_id, entryId: reversal.id };
          // MNE-001-1208: the cost of what it sold is reversed with the revenue, on the same day, or neither is.
          inventory = await reverseInvoiceCost(
            client, { tenantId: await tenantDe(client, voided.entity_id), entityId: voided.entity_id },
            { id: voided.id, number: voided.invoice_number }, { date: toCalendarDate(reversal.entry_date), memo }, userId
          );
        }
      }

      // R1: la anulación deja su rastro con la razón — antes sólo el
      // asiento espejo quedaba auditado.
      await registrarAuditoria(client, {
        tenantId: await tenantDe(client, voided.entity_id),
        legalEntityId: voided.entity_id,
        userId,
        action: 'void',
        entityType: 'invoices',
        entityId: voided.id,
        newValues: {
          status: 'void',
          invoice_number: voided.invoice_number,
          reversal_entry_id: reversalEntryId,
          ...(reclassReversal ? { iva_reclass_reversal_entry_id: reclassReversal.entryId } : {}),
        },
        reason: opts.reason ?? null,
      });

      const result: VoidInvoiceResult = {
        invoice: voided,
        reversalEntryId,
        dryRun: opts.dryRun === true,
        attest,
        inventory,
        parkedVat: reclassReversal,
      };
      if (opts.dryRun) throw new VoidDryRunRollback(result);
      return result;
    }).then((result) => {
      attestReturns(result.inventory);
      if (result.parkedVat) attestEntryAsync(result.parkedVat.tenantId, result.parkedVat.entityId, result.parkedVat.entryId);
      return result;
    });
  } catch (err) {
    if (err instanceof VoidDryRunRollback) return err.result;
    throw err;
  }
}

/**
 * The folio counters an entity has drawn from. `entity_sequences` is the only
 * series registry this system has: one atomic counter per document type
 * (utils/sequence.ts:12), with no prefix column — the prefix lives at the call
 * site, so it is mapped here from the five that exist.
 */
export const SEQUENCE_PREFIXES: Readonly<Record<string, string>> = Object.freeze({
  invoice: 'INV',
  customer_payment: 'PMT',
  bill: 'BILL',
  vendor_payment: 'VPMT',
  journal_entry: 'JE',
  credit_note: 'CN',
});

export interface SequenceRow {
  document_type: string;
  issued: number;
  last_number: string | null;
  next_number: string;
  updated_at: Date | null;
}

export async function listEntitySequences(entityId: string): Promise<SequenceRow[]> {
  const result = await query<{ name: string; value: string; updated_at: Date }>(
    'SELECT name, value, updated_at FROM entity_sequences WHERE entity_id = $1 ORDER BY name',
    [entityId]
  );
  return result.rows.map((row) => {
    const issued = parseInt(row.value, 10);
    // R3: las llaves anuales son `tipo_AAAA`; las viejas sin año quedan como
    // registro histórico del esquema anterior (retiradas en sitio, 043).
    const m = /^(.+)_(\d{4})$/.exec(row.name);
    const tipo = m ? m[1] : row.name;
    const año = m ? Number(m[2]) : new Date().getFullYear();
    const prefix = SEQUENCE_PREFIXES[tipo] ?? tipo.toUpperCase();
    return {
      document_type: row.name,
      issued,
      last_number: issued > 0 ? formatDocumentNumber(prefix, año, issued) : null,
      next_number: formatDocumentNumber(prefix, año, issued + 1),
      updated_at: row.updated_at ?? null,
    };
  });
}

// ============================================================
// EL BORRADOR SE EDITA Y SE ELIMINA; LO EMITIDO, JAMÁS (F03)
//
// Una factura en borrador no tocó el mayor ni consumió folio timbrado: es
// papel de trabajo, y el papel de trabajo se corrige y se tira. La frontera
// exacta la fijan tres hechos, no el status a secas: sin asiento
// (journal_entry_id IS NULL), sin CFDI (cfdi_uuid IS NULL) y sin cobros
// aplicados. Después de emitir, el camino es void (reversa NIF B-1) o nota
// de crédito — nunca la edición en sitio.
// ============================================================

export interface EditDraftInvoiceInput {
  entityId: string;
  invoice_date?: string;
  due_date?: string;
  /** PUE or PPD, as in `CreateInvoiceInput`. Absent: the draft keeps what it says. */
  cfdi_metodo_pago?: string | null;
  memo?: string | null;
  po_number?: string | null;
  /** Reemplaza TODAS las líneas y recalcula los totales. */
  lines?: InvoiceLineInput[];
}

export async function updateDraftInvoice(
  invoiceId: string,
  input: EditDraftInvoiceInput,
  userId: string
): Promise<Invoice> {
  return withTransaction(async (client) => {
    const r = await client.query<Invoice>(
      `SELECT * FROM invoices WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
      [invoiceId, input.entityId]
    );
    if (r.rows.length === 0) throw new NotFoundError('Invoice', invoiceId);
    const factura = r.rows[0];
    if (factura.status !== InvoiceStatus.DRAFT) {
      throw new ConflictError(
        `${factura.invoice_number} is "${factura.status}". Only a draft can be edited: ` +
          'an issued invoice is corrected by voiding it or by a credit note, never in place.'
      );
    }

    const cambios: Record<string, unknown> = {};
    if (input.invoice_date !== undefined) cambios.invoice_date = input.invoice_date;
    if (input.due_date !== undefined) cambios.due_date = input.due_date;
    if (input.memo !== undefined) cambios.memo = input.memo;
    if (input.po_number !== undefined) cambios.po_number = input.po_number;
    if (input.cfdi_metodo_pago !== undefined) {
      cambios.cfdi_metodo_pago = await statedPaymentMethod(client, input.entityId, input.cfdi_metodo_pago);
    }

    if (input.lines) {
      if (input.lines.length === 0) throw new ValidationError('At least 1 line required');
      await requireIdsOfEntity('accounts', input.lines.map((l) => l.revenue_account_id), input.entityId, client);
      const vat = await vatOfSaleLines(client, input.entityId, toCalendarDate(input.invoice_date ?? factura.invoice_date), input.lines);
      let subtotal = new Decimal(0);
      let taxAmount = new Decimal(0);
      const procesadas = input.lines.map((line, i) => {
        const qty = new Decimal(line.quantity || 1);
        const price = new Decimal(line.unit_price);
        const { lineAmount, lineTax } = lineMoney({ ...line, ...vat[i] }, qty, factura.currency_code);
        subtotal = subtotal.plus(lineAmount);
        taxAmount = taxAmount.plus(lineTax);
        return {
          id: uuidv4(),
          line_number: i + 1,
          item_id: line.item_id || null,
          lot: line.lot,
          description: line.description || '',
          quantity: qty.toFixed(4),
          unit_price: price.toFixed(4),
          revenue_account_id: line.revenue_account_id,
          tax_code: line.tax_code || null,
          tax_rate: vat[i].tax_rate,
          tipo_factor: vat[i].tipo_factor,
          tax_amount: lineTax.toFixed(4),
          line_amount: lineAmount.toFixed(4),
          total_amount: lineAmount.plus(lineTax).toFixed(4),
          cost_center_id: line.cost_center_id || null,
          project_id: line.project_id || null,
          cfdi_product_code: line.cfdi_product_code || null,
          cfdi_unit_code: line.cfdi_unit_code || null,
        };
      });

      await client.query(`DELETE FROM invoice_lines WHERE invoice_id = $1`, [invoiceId]);
      for (const line of procesadas) {
        await client.query(
          `INSERT INTO invoice_lines (
            id, invoice_id, line_number, item_id, description,
            quantity, unit_price, revenue_account_id,
            tax_code, tax_rate, tax_amount, line_amount, total_amount,
            cost_center_id, project_id, cfdi_product_code, cfdi_unit_code, tipo_factor
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
          [
            line.id, invoiceId, line.line_number, line.item_id, line.description,
            line.quantity, line.unit_price, line.revenue_account_id,
            line.tax_code, line.tax_rate, line.tax_amount, line.line_amount, line.total_amount,
            line.cost_center_id, line.project_id, line.cfdi_product_code, line.cfdi_unit_code, line.tipo_factor,
          ]
        );
      }
      await recordLineLots(client, input.entityId, procesadas);
      const total = subtotal.plus(taxAmount);
      cambios.subtotal = subtotal.toFixed(4);
      cambios.tax_amount = taxAmount.toFixed(4);
      cambios.total_amount = total.toFixed(4);
      cambios.amount_due = total.toFixed(4);
    } else if (input.invoice_date !== undefined) {
      // A new date asks again whether each rate is in force: the 8 % of the border decrees ends on a day.
      // The lines of a draft state their VAT all or none: one captured before the column is left as it is.
      const { rows } = await client.query<{ vat_regime: string | null; tax_rate: string | null }>(
        `SELECT NULLIF(il.tipo_factor, 'tasa') AS vat_regime, il.tax_rate::text
           FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id AND i.entity_id = $2
          WHERE il.invoice_id = $1 AND il.tipo_factor IS NOT NULL ORDER BY il.line_number`,
        [invoiceId, input.entityId]
      );
      if (rows.length > 0) await vatOfSaleLines(client, input.entityId, toCalendarDate(input.invoice_date), rows);
    }

    if (Object.keys(cambios).length === 0) {
      throw new ValidationError('Nothing to edit: pass dates, the payment method, memo or lines.');
    }

    const columnas = Object.keys(cambios);
    const valores = Object.values(cambios);
    const sets = columnas.map((c, i) => `${c} = $${i + 3}`).join(', ');
    await client.query(
      `UPDATE invoices SET ${sets}, updated_at = NOW() WHERE id = $1 AND entity_id = $2`,
      [invoiceId, input.entityId, ...valores]
    );

    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, input.entityId),
      legalEntityId: input.entityId,
      userId,
      action: 'update',
      entityType: 'invoices',
      entityId: invoiceId,
      oldValues: {
        subtotal: factura.subtotal, tax_amount: factura.tax_amount,
        total_amount: factura.total_amount, due_date: factura.due_date,
        ...(input.cfdi_metodo_pago !== undefined ? { cfdi_metodo_pago: factura.cfdi_metodo_pago } : {}),
      },
      newValues: cambios,
    });

    const actualizada = await client.query<Invoice>(
      `SELECT * FROM invoices WHERE id = $1`, [invoiceId]
    );
    return actualizada.rows[0];
  });
}

export interface DeleteDraftResult {
  invoiceNumber: string;
  folioGap: string;
}

/**
 * Elimina un borrador que nunca tocó nada: sin asiento, sin CFDI, sin
 * cobros. El folio interno que consumió queda como hueco DOCUMENTADO — el
 * audit_log guarda qué número era y por qué se fue, y `invoice series
 * check` lo reportará; eso es lo correcto: los folios no se reciclan.
 */
export async function deleteDraftInvoice(
  invoiceId: string,
  opts: { entityId: string; reason: string },
  userId: string
): Promise<DeleteDraftResult> {
  return withTransaction(async (client) => {
    const r = await client.query<Invoice>(
      `SELECT * FROM invoices WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
      [invoiceId, opts.entityId]
    );
    if (r.rows.length === 0) throw new NotFoundError('Invoice', invoiceId);
    const factura = r.rows[0];
    if (factura.status !== InvoiceStatus.DRAFT) {
      throw new ConflictError(
        `${factura.invoice_number} is "${factura.status}". Only a draft can be deleted; ` +
          'an issued invoice is voided (reversal), never erased.'
      );
    }
    if (factura.journal_entry_id) {
      throw new ConflictError(
        `${factura.invoice_number} has a journal entry: it touched the ledger and cannot be erased.`
      );
    }
    if (factura.cfdi_uuid) {
      throw new ConflictError(
        `${factura.invoice_number} carries CFDI ${factura.cfdi_uuid}: a stamped document is cancelled before the SAT, never erased.`
      );
    }
    const cobros = await client.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM payment_allocations WHERE invoice_id = $1`,
      [invoiceId]
    );
    if (cobros.rows[0].n !== '0') {
      throw new ConflictError(
        `${factura.invoice_number} has payment applications: unapply them first.`
      );
    }

    await client.query(`DELETE FROM invoice_lines WHERE invoice_id = $1`, [invoiceId]);
    await client.query(`DELETE FROM invoices WHERE id = $1 AND entity_id = $2`, [invoiceId, opts.entityId]);

    // El rastro de un DELETE es lo ÚNICO que queda del documento: completo.
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, opts.entityId),
      legalEntityId: opts.entityId,
      userId,
      action: 'delete',
      entityType: 'invoices',
      entityId: invoiceId,
      oldValues: {
        invoice_number: factura.invoice_number,
        customer_id: factura.customer_id,
        total_amount: factura.total_amount,
        invoice_date: factura.invoice_date,
        status: factura.status,
      },
      reason: opts.reason,
    });

    return { invoiceNumber: factura.invoice_number, folioGap: factura.invoice_number };
  });
}

export interface SerieGap {
  year: number;
  prefix: string;
  missing: string[];
  /** Números usados vs contador: el contador puede ir adelante por ensayos revertidos. */
  used: number;
  counterAt: number;
  /** Huecos con rastro en audit_log (borradores eliminados con motivo). */
  explained: { folio: string; reason: string | null; deleted_at: Date }[];
}

/**
 * Huecos y saltos en la serie de folios internos de factura, por ejercicio.
 * Un hueco con rastro (borrador eliminado, con motivo en el audit_log) se
 * reporta EXPLICADO; uno sin rastro es un hallazgo — una transacción
 * revertida a media emisión, o algo peor.
 */
export async function checkInvoiceSeries(
  entityId: string,
  opts: { year?: number } = {}
): Promise<SerieGap[]> {
  const r = await query<{ invoice_number: string }>(
    `SELECT invoice_number FROM invoices WHERE entity_id = $1 ORDER BY invoice_number`,
    [entityId]
  );
  const porAño = new Map<number, Set<number>>();
  for (const row of r.rows) {
    const m = /^INV-(\d{4})-(\d+)$/.exec(row.invoice_number);
    if (!m) continue;
    const año = Number(m[1]);
    if (opts.year && año !== opts.year) continue;
    if (!porAño.has(año)) porAño.set(año, new Set());
    porAño.get(año)!.add(Number(m[2]));
  }

  const contadores = await query<{ name: string; value: string }>(
    `SELECT name, value FROM entity_sequences WHERE entity_id = $1 AND name LIKE 'invoice_%'`,
    [entityId]
  );
  const contadorDe = new Map<number, number>();
  for (const c of contadores.rows) {
    const m = /^invoice_(\d{4})$/.exec(c.name);
    if (m) contadorDe.set(Number(m[1]), parseInt(c.value, 10));
  }

  const resultados: SerieGap[] = [];
  const años = new Set([...porAño.keys(), ...contadorDe.keys()]);
  for (const año of [...años].sort()) {
    if (opts.year && año !== opts.year) continue;
    const usados = porAño.get(año) ?? new Set<number>();
    const tope = Math.max(contadorDe.get(año) ?? 0, ...(usados.size ? [Math.max(...usados)] : [0]));
    const faltantes: string[] = [];
    for (let n = 1; n <= tope; n++) {
      if (!usados.has(n)) faltantes.push(formatDocumentNumber('INV', año, n));
    }
    if (faltantes.length === 0 && usados.size === 0) continue;

    // Los huecos con rastro: borradores eliminados cuyo folio quedó en el
    // audit_log (old_values.invoice_number del DELETE).
    let explicados: SerieGap['explained'] = [];
    if (faltantes.length > 0) {
      const audit = await query<{ folio: string; reason: string | null; ts: Date }>(
        `SELECT old_values->>'invoice_number' AS folio, reason, "timestamp" AS ts
           FROM audit_log
          WHERE action = 'delete' AND entity_type = 'invoices'
            AND (legal_entity_id = $2
                 -- Rows older than migration 324 name no entity, but an
                 -- invoice DELETE row carries the customer, and the customer
                 -- belongs to exactly one entity (append-only: derived here).
                 OR (legal_entity_id IS NULL AND EXISTS (
                       SELECT 1 FROM customers c
                        WHERE c.id::text = audit_log.old_values->>'customer_id'
                          AND c.entity_id = $2)))
            AND old_values->>'invoice_number' = ANY($1)`,
        [faltantes, entityId]
      );
      explicados = audit.rows.map((a) => ({
        folio: a.folio, reason: a.reason, deleted_at: a.ts,
      }));
    }

    resultados.push({
      year: año,
      prefix: 'INV',
      missing: faltantes,
      used: usados.size,
      counterAt: contadorDe.get(año) ?? 0,
      explained: explicados,
    });
  }
  return resultados;
}
