import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { nextEntityNumber } from '../../utils/sequence.js';
import { postCreditNoteEntry } from '../accounting/ar-ap-posting.js';
import { resolveInvoiceMetodoPago, entityUsesCashBasisIva } from '../accounting/iva-cash-basis.js';
import { AccountingError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { attestEntryAsync, voidJournalEntryInTx } from '../accounting/posting.js';
import { functionalCurrencyOf } from '../accounting/moneda-origen.js';
import { finerThanMinorUnit, minorUnitDecimals } from '../fx/conversion.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import type { JournalEntry } from '../../types/index.js';
import { CREDIT_NOTE_TYPES } from '../../database/enums.js';
import { todayFor, zoneForEntity } from '../policy/today.js';
import { queryOpenInvoicedAdvance } from '../reporting/report-service.js';
import { sqlKeepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import { proportionalNoteVat, vatOffProportion } from './credit-note-vat.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { requirePeriodTakes } from './credit-note-unapply.js';
import { noteRefunds } from './credit-note-refund.js';
import { CREDIT_NOTE_REFUND_SOURCE, noteAppliedOnSql, noteAvailableSql } from './customer-service.js';
import { attestReturns, recordNoteReturns, returnNoteUnits, type NoteReturn, type ReturnedUnits } from '../inventory/sale-returns.js';

// ============================================================
// NOTAS DE CRÉDITO (049 · F03)
//
// The note is its own document with its own folio (CN), not a negative
// invoice: born a draft, it POSTS WHEN ISSUED (DR the base role + DR IVA /
// CR AR) and is APPLIED with no further entry: the ledger moved at issue,
// and applying spreads that credit over invoices in the subledger. A note
// issued and not applied IS the customer's credit balance, which is why
// `ar reconcile` subtracts it from the subledger.
//
// THE TYPE DECIDES THE BASE ROLE (MNE-001-515): devolucion_ventas, except
// for an `anticipo` note, which applies a customer advance and so debits
// anticipo_clientes. It is refused when the customer's advance invoices do
// not hold that much: its entry also debits output IVA, and with no advance
// behind it that would understate the tax due.
//
// LA LIGA FISCAL GOBIERNA EL IVA. El rol de IVA del asiento sale del
// MetodoPago de la factura LIGADA (PUE → iva_trasladado; PPD no cobrada →
// iva_trasladado_no_cobrado, de donde se des-aparca). Por eso la aplicación
// se restringe: una nota ligada sólo se aplica a SU factura, y una nota
// suelta (PUE asumido) no se aplica a una factura PPD — cruzarlas dejaría
// IVA aparcado para siempre o lo sacaría de la cuenta equivocada. El caso
// normal —devolución sobre su factura— cierra redondo: la nota des-aparca
// su parte al emitir y los cobros la suya al cobrar, y las dos proporciones
// son complementarias.
//
// ONCE THE INVOICE OF A LINKED NOTE OWES NOTHING (MNE-001-1308), what the note
// has left is money owed to the customer: it may go to another PUE invoice, as
// an unlinked one does, or back in cash (credit-note-refund.ts).
//
// THE NOTE'S VAT IS THE VAT OF THE PRICE IT LOWERS (#1513, LIVA art. 7o.).
// A linked note with no VAT typed takes its invoice's proportion
// (`credit-note-vat.ts`, the rule `cfdi post` applies to an issued type E);
// a typed one more than a cent off it is refused (except on an advance
// note, whose VAT is its advance's); the invoice total less the
// notes already drafted or issued on it caps the next. A note with no invoice
// states its VAT, and on Mexican books carries none unless it names the CFDI
// it lowers (--relates-to): with nothing to point at, no VAT is given back.
//
// THE UNITS IT RETURNS (MNE-001-1208, #1464). A note of returned goods may state how
// many units of each invoice line come back; issuing it returns them to
// inventory at the cost they left at, in the same transaction
// (inventory/sale-returns.ts). A note that states none moves no unit.
//
// IT IS UNDONE WHOLE (MNE-001-1220, #1695). `voidCreditNote` is the only door
// that reverses a note's entry (document-entry-door.ts), and leaves the note at
// `void`: reversed alone, the note stayed `issued`, `ar reconcile` went on
// subtracting it and the month did not close. One applied to an invoice is
// unapplied first (`credit-note unapply`, credit-note-unapply.ts).
//
// La entidad va DENTRO de cada SQL (frontera TEN) y el ensayo recorre el
// camino real y revierte.
// ============================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Facturas a las que se puede aplicar una nota: abiertas y en el mayor. */
const APLICABLES = ['sent', 'viewed', 'partially_paid', 'overdue'] as const;

export interface CreditNote {
  id: string;
  tenant_id: string;
  entity_id: string;
  credit_note_number: string;
  customer_id: string;
  invoice_id: string | null;
  relates_to_uuid: string | null;
  type: string;
  credit_date: Date;
  subtotal: string;
  tax_amount: string;
  total_amount: string;
  amount_applied: string;
  currency_code: string;
  status: string;
  journal_entry_id: string | null;
  cfdi_uuid: string | null;
  reason: string | null;
  memo: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface CreateCreditNoteInput {
  entity_id: string;
  /** Requerido cuando no hay factura ligada; si la hay, se deriva y se coteja. */
  customer_id?: string;
  invoice_id?: string | null;
  relates_to_uuid?: string | null;
  type: string;
  credit_date?: string;
  subtotal: string;
  /** Required with no linked invoice; with one, derived from its proportion when absent and checked against it when given (#1513). */
  tax_amount?: string;
  currency_code?: string;
  reason?: string | null;
  memo?: string | null;
  /** The note's own CFDI type E, when it arrived issued already (MNE-001-897); the census and the vouchers read it. */
  cfdi_uuid?: string | null;
  /** MNE-001-1208: the units of each invoice line that come back to inventory when the note is issued. */
  returns?: readonly ReturnedUnits[];
}

/** With `client`, the note is written in the caller's transaction (`cfdi post` of an issued type E, MNE-001-897). */
export async function createCreditNote(
  input: CreateCreditNoteInput,
  userId: string,
  opts: { client?: pg.PoolClient } = {}
): Promise<CreditNote> {
  if (!(CREDIT_NOTE_TYPES as readonly string[]).includes(input.type)) {
    throw new ValidationError({
      key: 'credit_note.create.type_unknown',
      params: { type: input.type, types: CREDIT_NOTE_TYPES.join(', ') },
    });
  }
  const subtotal = new Decimal(input.subtotal);
  const typedTax = input.tax_amount === undefined ? null : new Decimal(input.tax_amount);
  if (subtotal.lessThanOrEqualTo(0)) {
    throw new ValidationError({ key: 'credit_note.create.subtotal_not_positive' });
  }
  if (typedTax?.lessThan(0)) {
    throw new ValidationError({ key: 'credit_note.create.vat_negative' });
  }
  if (!input.invoice_id && typedTax === null) {
    throw new ValidationError({ key: 'credit_note.create.tax_required' });
  }
  const relatesTo = input.relates_to_uuid?.trim() || null;

  const write = async (client: pg.PoolClient): Promise<CreditNote> => {
    let customerId = input.customer_id ?? null;
    let currency = input.currency_code ?? null;
    let tax = typedTax ?? new Decimal(0);
    let invoice: { id: string; number: string } | null = null;

    if (input.invoice_id) {
      // The lock serialises the notes of one invoice: two cannot both fit in what it has left.
      const inv = await client.query<{
        id: string; invoice_number: string; customer_id: string; currency_code: string;
        subtotal: string; tax_amount: string; total_amount: string; status: string; credited: string;
      }>(
        `SELECT i.id, i.invoice_number, i.customer_id, i.currency_code, i.subtotal::text, i.tax_amount::text,
                i.total_amount::text, i.status,
                (SELECT COALESCE(SUM(cn.total_amount), 0) FROM credit_notes cn
                  WHERE cn.invoice_id = i.id AND cn.entity_id = i.entity_id AND cn.status <> 'void')::text AS credited
           FROM invoices i WHERE i.id = $1 AND i.entity_id = $2 FOR UPDATE OF i`,
        [input.invoice_id, input.entity_id]
      );
      if (inv.rows.length === 0) throw new NotFoundError('Invoice', input.invoice_id);
      const factura = inv.rows[0];
      invoice = { id: factura.id, number: factura.invoice_number };
      if (customerId && customerId !== factura.customer_id) {
        throw new ValidationError({
          key: 'credit_note.create.invoice_other_customer',
          params: { invoice: factura.invoice_number, customer: factura.customer_id },
        });
      }
      customerId = factura.customer_id;
      if (currency && currency !== factura.currency_code) {
        throw new ValidationError({
          key: 'credit_note.currency_mismatch',
          params: { invoice: factura.invoice_number, invoiceCurrency: factura.currency_code, noteCurrency: currency },
        });
      }
      currency = factura.currency_code;
      const expected = proportionalNoteVat({ subtotal }, { subtotal: factura.subtotal, taxAmount: factura.tax_amount });
      if (typedTax === null) {
        tax = expected.toDecimalPlaces(minorUnitDecimals(currency.trim()), Decimal.ROUND_HALF_UP);
      } else if (input.type !== 'anticipo' && vatOffProportion(typedTax, expected)) {
        // NOTE: an advance note lowers no price of its invoice: it cancels an advance, whose VAT is the one
        // its advance invoice charged (an advance at 0 % applied to a sale at 16 %), so a typed VAT stands;
        // `issueCreditNote` bounds its base by the customer's invoiced advance.
        throw new ValidationError({
          key: 'credit_note.create.vat_out_of_proportion',
          params: {
            invoice: factura.invoice_number, subtotal: subtotal.toFixed(2), vat: typedTax.toFixed(2),
            expected: expected.toFixed(2), invoiceVat: new Decimal(factura.tax_amount).toFixed(2),
            invoiceSubtotal: new Decimal(factura.subtotal).toFixed(2),
          },
        });
      }
      const noteTotal = subtotal.plus(tax);
      if (noteTotal.greaterThan(factura.total_amount)) {
        throw new ValidationError({
          key: 'credit_note.create.exceeds_invoiced',
          params: {
            total: noteTotal.toFixed(2), invoice: factura.invoice_number,
            invoiced: new Decimal(factura.total_amount).toFixed(2),
          },
        });
      }
      const left = new Decimal(factura.total_amount).minus(factura.credited);
      if (noteTotal.greaterThan(left)) {
        throw new ValidationError({
          key: 'credit_note.create.exceeds_invoice_left',
          params: {
            invoice: factura.invoice_number, total: noteTotal.toFixed(2), invoiced: new Decimal(factura.total_amount).toFixed(2),
            credited: new Decimal(factura.credited).toFixed(2), left: Decimal.max(left, 0).toFixed(2),
          },
        });
      }
    } else if (tax.greaterThan(0) && !relatesTo) {
      const books = await client.query<{ mexican: boolean }>(
        `SELECT ${sqlKeepsMexicanBooks('le')} AS mexican FROM legal_entities le WHERE le.id = $1`,
        [input.entity_id]
      );
      if (books.rows[0]?.mexican !== false) {
        throw new ValidationError({ key: 'credit_note.create.vat_without_relation', params: { vat: tax.toFixed(2) } });
      }
    }
    const total = subtotal.plus(tax);

    if (!customerId) {
      throw new ValidationError({ key: 'credit_note.create.customer_required' });
    }
    const cliente = await client.query<{ currency_code: string }>(
      `SELECT currency_code FROM customers WHERE id = $1 AND entity_id = $2`,
      [customerId, input.entity_id]
    );
    if (cliente.rows.length === 0) throw new NotFoundError('Customer', customerId);
    currency = currency ?? cliente.rows[0].currency_code;
    // MNE-001-862 part 2e: a note's subtotal and IVA are its own figures and its entry posts them as they are;
    // one finer than its currency's minor unit is refused, never cut.
    const finer = finerThanMinorUnit(currency.trim(), [input.subtotal, input.tax_amount]);
    if (finer !== undefined) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.customer_amount_minor_unit',
        params: { amount: finer, currency: currency.trim(), decimals: minorUnitDecimals(currency.trim()) },
      });
    }

    // #242: without --date the note is dated on the entity's day, in the zone
    // of `zona_horaria` — not the UTC day, which at 20:00 in Mexico City is
    // already tomorrow and would carry the next folio series and period.
    const tenantId = await tenantDe(client, input.entity_id);
    const fecha =
      input.credit_date ?? (await todayFor({ tenantId, entityId: input.entity_id }, { client }));
    const folio = await nextEntityNumber(client, input.entity_id, 'credit_note', 'CN', fecha);
    const id = uuidv4();

    await client.query(
      `INSERT INTO credit_notes (
         id, tenant_id, entity_id, credit_note_number, customer_id, invoice_id,
         relates_to_uuid, type, credit_date, subtotal, tax_amount, total_amount,
         currency_code, status, reason, memo, created_by, cfdi_uuid
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'draft',$14,$15,$16,$17)`,
      [id, tenantId, input.entity_id, folio, customerId, input.invoice_id ?? null,
       input.relates_to_uuid ?? null, input.type, fecha,
       subtotal.toFixed(4), tax.toFixed(4), total.toFixed(4),
       currency, input.reason ?? null, input.memo ?? null, userId, input.cfdi_uuid ?? null]
    );
    await recordNoteReturns(client, { tenantId, entityId: input.entity_id }, { id, type: input.type, date: fecha, invoice }, input.returns ?? []);

    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: input.entity_id,
      userId,
      action: 'create',
      entityType: 'credit_notes',
      entityId: id,
      newValues: { credit_note_number: folio, type: input.type, total_amount: total.toFixed(2) },
      reason: input.reason ?? undefined,
    });

    const creada = await client.query<CreditNote>(`SELECT * FROM credit_notes WHERE id = $1 AND entity_id = $2`, [id, input.entity_id]);
    return creada.rows[0];
  };
  return opts.client ? write(opts.client) : withTransaction(write);
}

/** La nota por folio o id, acotada por entidad. */
export async function resolveCreditNote(entityId: string, ref: string): Promise<CreditNote> {
  const trimmed = ref.trim();
  if (!trimmed) throw new ValidationError('A credit note reference is required.');
  const r = UUID_RE.test(trimmed)
    ? await query<CreditNote>(
        `SELECT * FROM credit_notes WHERE id = $1 AND entity_id = $2`, [trimmed, entityId])
    : await query<CreditNote>(
        `SELECT * FROM credit_notes WHERE credit_note_number = $1 AND entity_id = $2`,
        [trimmed, entityId]);
  if (r.rows.length === 0) throw new NotFoundError('Credit note', trimmed);
  return r.rows[0];
}

export interface CreditNoteDetail extends CreditNote {
  customer_name: string | null;
  invoice_number: string | null;
  journal_entry_number: string | null;
  amount_available: string;
  /** The money given back (`credit-note refund record`), the reversed ones too: `reversed_on` is the day of the mirror. */
  refunds: { entry_number: string; date: string; amount: string; reversed_on: string | null }[];
  /** The undone ones too: `applied_on` is its day (MNE-001-1304); `unapplied_on`, the one `credit-note unapply` closed it, null while it stands. */
  aplicaciones: { invoice_number: string; amount_applied: string; created_at: Date; applied_on: string; unapplied_on: string | null; unapply_reason: string | null }[];
}

export async function getCreditNote(entityId: string, ref: string): Promise<CreditNoteDetail> {
  const nota = await resolveCreditNote(entityId, ref);
  const extra = await query<{ customer_name: string | null; invoice_number: string | null; journal_entry_number: string | null }>(
    `SELECT COALESCE(cu.company_name, NULLIF(TRIM(CONCAT(cu.first_name, ' ', cu.last_name)), '')) AS customer_name, i.invoice_number, je.entry_number AS journal_entry_number
       FROM credit_notes cn
       LEFT JOIN customers cu ON cu.id = cn.customer_id
       LEFT JOIN invoices i ON i.id = cn.invoice_id
       LEFT JOIN journal_entries je ON je.id = cn.journal_entry_id
      WHERE cn.id = $1 AND cn.entity_id = $2`,
    [nota.id, entityId]
  );
  const apps = await query<CreditNoteDetail['aplicaciones'][number]>(
    `SELECT i.invoice_number, a.amount_applied::text, a.created_at, ${noteAppliedOnSql('a', '$3')}::text AS applied_on,
            a.unapplied_on::text, a.unapply_reason
       FROM credit_note_applications a
       JOIN invoices i ON i.id = a.invoice_id AND i.entity_id = $2
      WHERE a.credit_note_id = $1
      ORDER BY a.created_at`,
    [nota.id, entityId, await zoneForEntity(entityId)]
  );
  const refunds = await query<CreditNoteDetail['refunds'][number]>(
    `SELECT e.entry_number, e.entry_date::text AS date, e.total_debits::numeric(19,2)::text AS amount, m.entry_date::text AS reversed_on
       FROM journal_entries e LEFT JOIN journal_entries m ON m.id = e.reversed_by_entry_id AND m.status = 'posted'
      WHERE e.entity_id = $2 AND e.source_type = '${CREDIT_NOTE_REFUND_SOURCE}' AND e.source_id = $1 AND e.status = 'posted'
      ORDER BY e.entry_date, e.entry_number COLLATE "C"`,
    [nota.id, entityId]
  );
  const disponible =
    nota.status === 'issued' || nota.status === 'applied'
      ? refunds.rows.reduce((left, r) => (r.reversed_on === null ? left.minus(r.amount) : left), new Decimal(nota.total_amount).minus(nota.amount_applied))
      : new Decimal(0);
  return {
    ...nota,
    ...extra.rows[0],
    amount_available: disponible.toFixed(2),
    refunds: refunds.rows,
    aplicaciones: apps.rows.map((a) => ({
      invoice_number: a.invoice_number,
      amount_applied: new Decimal(a.amount_applied).toFixed(2),
      created_at: a.created_at,
      applied_on: a.applied_on,
      unapplied_on: a.unapplied_on,
      unapply_reason: a.unapply_reason,
    })),
  };
}

export interface FiltroNotas {
  customerId?: string;
  status?: string;
  /** Emitidas con saldo por aplicar: el saldo a favor vivo. */
  open?: boolean;
  type?: string;
  /** The note's own date, both days included. */
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface NotaResumen {
  id: string;
  credit_note_number: string;
  customer_name: string | null;
  invoice_number: string | null;
  type: string;
  credit_date: Date;
  total_amount: string;
  amount_applied: string;
  amount_available: string;
  currency_code: string;
  status: string;
}

export async function listCreditNotes(
  entityId: string,
  filtro: FiltroNotas = {}
): Promise<{ rows: NotaResumen[]; total: number }> {
  const params: unknown[] = [entityId];
  const where: string[] = ['cn.entity_id = $1'];
  if (filtro.customerId) {
    params.push(filtro.customerId);
    where.push(`cn.customer_id = $${params.length}`);
  }
  if (filtro.status) {
    params.push(filtro.status);
    where.push(`cn.status = $${params.length}`);
  }
  if (filtro.type) {
    params.push(filtro.type);
    where.push(`cn.type = $${params.length}`);
  }
  if (filtro.since) {
    params.push(filtro.since);
    where.push(`cn.credit_date >= $${params.length}`);
  }
  if (filtro.until) {
    params.push(filtro.until);
    where.push(`cn.credit_date <= $${params.length}`);
  }
  if (filtro.open) {
    where.push(`cn.status = 'issued' AND ${noteAvailableSql()} > 0`);
  }

  const r = await query<NotaResumen & { total: number }>(
    `SELECT cn.id, cn.credit_note_number, COALESCE(cu.company_name, NULLIF(TRIM(CONCAT(cu.first_name, ' ', cu.last_name)), '')) AS customer_name, i.invoice_number,
            cn.type, cn.credit_date, cn.total_amount::text, cn.amount_applied::text,
            ${noteAvailableSql()}::text AS amount_available,
            cn.currency_code, cn.status,
            COUNT(*) OVER()::int AS total
       FROM credit_notes cn
       LEFT JOIN customers cu ON cu.id = cn.customer_id
       LEFT JOIN invoices i ON i.id = cn.invoice_id
      WHERE ${where.join(' AND ')}
      ORDER BY cn.credit_date DESC, cn.credit_note_number DESC
      LIMIT ${Math.max(1, Math.min(filtro.limit ?? 50, 500))} OFFSET ${Math.max(0, filtro.offset ?? 0)}`,
    params
  );
  return {
    total: r.rows[0]?.total ?? 0,
    rows: r.rows.map(({ total: _total, ...row }) => ({
      ...row,
      total_amount: new Decimal(row.total_amount).toFixed(2),
      amount_applied: new Decimal(row.amount_applied).toFixed(2),
      amount_available:
        row.status === 'issued' || row.status === 'applied'
          ? new Decimal(row.amount_available).toFixed(2)
          : '0.00',
    })),
  };
}

class EnsayoNota extends Error {
  constructor(public readonly resultado: unknown) {
    super('dry-run');
  }
}

async function ensayable<T>(
  correr: (client: pg.PoolClient) => Promise<T>,
  opts: { dryRun?: boolean; client?: pg.PoolClient }
): Promise<T> {
  if (opts.client) return correr(opts.client);
  try {
    return await withTransaction(correr);
  } catch (e) {
    if (e instanceof EnsayoNota) return e.resultado as T;
    throw e;
  }
}

export interface ResultadoEmision {
  creditNoteNumber: string;
  journalEntry: JournalEntry | null;
  attestation: { entityId: string; entryId: string } | null;
  alreadyPosted: boolean;
  dryRun: boolean;
  /** MNE-001-1208 · the units that came back and their cost; null when the note returns none. Attested here after commit. */
  inventory: NoteReturn | null;
}

/**
 * The customer's invoiced advance still open (MNE-001-515): what the own
 * entries of the customer's invoices credited to the role anticipo_clientes,
 * less what the entries of the customer's credit notes debited to it.
 *
 * NOTE: cash on account is left out on purpose: `receipt apply` cancels it,
 * and counting it would let one advance be cancelled twice. An advance booked
 * by a journal entry or carried in the opening balance names no customer.
 * MNE-001-624: the sum is the report layer's (T14 · #101), read on the issue's client.
 */
async function openInvoicedAdvance(client: pg.PoolClient, entityId: string, customerId: string): Promise<Decimal> {
  return new Decimal(await queryOpenInvoicedAdvance(entityId, customerId, client));
}

/**
 * Issues the note: posts DR the base role + DR IVA / CR AR and moves it to
 * 'issued'. An `anticipo` note with no invoiced advance behind it is refused.
 */
export async function issueCreditNote(
  entityId: string,
  noteId: string,
  userId: string,
  opts: { dryRun?: boolean; client?: pg.PoolClient } = {}
): Promise<ResultadoEmision> {
  const correr = async (client: pg.PoolClient): Promise<ResultadoEmision> => {
    const r = await client.query<CreditNote>(
      `SELECT * FROM credit_notes WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
      [noteId, entityId]
    );
    if (r.rows.length === 0) throw new NotFoundError('Credit note', noteId);
    const nota = r.rows[0];
    if (nota.status !== 'draft') {
      if (nota.journal_entry_id) {
        return {
          creditNoteNumber: nota.credit_note_number,
          journalEntry: null, attestation: null, alreadyPosted: true, dryRun: opts.dryRun === true, inventory: null,
        };
      }
      throw new ValidationError({
        key: 'credit_note.issue.not_draft',
        params: { note: nota.credit_note_number, status: nota.status },
      });
    }

    // MNE-001-955 part 2: a note in another currency posts at its invoice's rate (postCreditNoteEntry), which
    // refuses by key the ones that have no such rate. An advance note is measured against the customer's advance
    // in the books' currency only: a foreign one is refused there, before its dollars are measured as the books' money.
    const functional = await functionalCurrencyOf(client, entityId);
    if (nota.type === 'anticipo' && nota.currency_code === functional) {
      // The lock on the customer's row keeps two notes of one customer from
      // both passing on the same advance.
      const who = await client.query<{ customer_number: string; name: string | null }>(
        `SELECT customer_number,
                COALESCE(company_name, NULLIF(TRIM(CONCAT(first_name, ' ', last_name)), '')) AS name
           FROM customers WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
        [nota.customer_id, entityId]
      );
      if (who.rows.length === 0) throw new NotFoundError('Customer', nota.customer_id);
      const available = await openInvoicedAdvance(client, entityId, nota.customer_id);
      if (new Decimal(nota.subtotal).greaterThan(available)) {
        throw new ValidationError({
          key: 'credit_note.advance.exceeds_invoiced_advance',
          params: {
            note: nota.credit_note_number,
            customer: [who.rows[0].customer_number, who.rows[0].name].filter(Boolean).join(' '),
            requested: new Decimal(nota.subtotal).toFixed(2),
            available: available.toFixed(2),
          },
        });
      }
    }
    const entry = await postCreditNoteEntry(client, nota, userId);
    // MNE-001-1208: the units the note returns, at the cost they left at, in this transaction.
    const inventory = nota.type === 'devolucion' && nota.invoice_id
      ? await returnNoteUnits(client, { tenantId: nota.tenant_id, entityId }, {
          id: nota.id, number: nota.credit_note_number, date: toCalendarDate(nota.credit_date), invoiceId: nota.invoice_id,
        }, userId)
      : null;
    const issued = await client.query(
      `UPDATE credit_notes SET status = 'issued', updated_at = NOW()
        WHERE id = $1 AND entity_id = $2 AND status = 'draft'`,
      [noteId, entityId]
    );
    if (issued.rowCount !== 1) {
      throw new AccountingError(
        'CREDIT_NOTE_NOT_DRAFT',
        `${nota.credit_note_number} is no longer a draft of this entity: it was not issued, and nothing was posted.`
      );
    }
    await registrarAuditoria(client, {
      tenantId: nota.tenant_id,
      legalEntityId: nota.entity_id,
      userId,
      action: 'post',
      entityType: 'credit_notes',
      entityId: noteId,
      oldValues: { status: 'draft' },
      newValues: { status: 'issued', journal_entry_id: entry?.id ?? null },
    });

    const salida: ResultadoEmision = {
      creditNoteNumber: nota.credit_note_number,
      journalEntry: entry,
      attestation: entry ? { entityId, entryId: entry.id } : null,
      alreadyPosted: false,
      dryRun: opts.dryRun === true,
      inventory,
    };
    if (opts.dryRun) throw new EnsayoNota(salida);
    return salida;
  };
  const issued = await ensayable(correr, opts);
  if (!opts.dryRun && !opts.client) attestReturns(issued.inventory);
  return issued;
}

export interface AplicacionNota {
  invoiceId: string;
  amount: string;
}

export interface ResultadoAplicacionNota {
  creditNoteNumber: string;
  documentos: { numero: string; saldoAnterior: string; saldoNuevo: string; estado: string }[];
  disponibleAnterior: string;
  disponibleNuevo: string;
  notaStatus: string;
  /** The day the application takes effect (`applied_on`). */
  date: string;
}

/** Whether the note's own invoice is settled: what the note gives back is then money the customer is owed (MNE-001-1308). */
async function owesNothing(client: pg.PoolClient, entityId: string, invoiceId: string): Promise<boolean> {
  const { rows } = await client.query<{ settled: boolean }>(
    'SELECT amount_due <= 0 AS settled FROM invoices WHERE id = $1 AND entity_id = $2', [invoiceId, entityId]
  );
  return rows[0]?.settled ?? false;
}

/**
 * Aplica la nota emitida a una o varias facturas. Sin asiento: el mayor se
 * movió al emitir; esto reparte el crédito en el auxiliar. La restricción de
 * liga fiscal (ver cabecera) se impone aquí.
 *
 * MNE-001-1304: the application keeps its day. `date` is the one a person
 * states: never before the note or an invoice it lowers, never in the future,
 * and in a period that takes postings, because it moves the invoice's balance
 * at every date from it on. Without it, today in the entity's zone, or
 * `rehearsedOn`: the day a rehearsal without a date gave, so that the write
 * keeps the day the person confirmed and is judged as the rehearsal was.
 */
export async function applyCreditNote(
  entityId: string,
  noteId: string,
  aplicaciones: AplicacionNota[],
  userId: string,
  opts: { dryRun?: boolean; client?: pg.PoolClient; date?: string; rehearsedOn?: string } = {}
): Promise<ResultadoAplicacionNota> {
  if (aplicaciones.length === 0) {
    throw new ValidationError({ key: 'credit_note.apply.which_invoices' });
  }
  const vistos = new Set<string>();
  for (const a of aplicaciones) {
    if (vistos.has(a.invoiceId)) {
      throw new ValidationError({ key: 'credit_note.apply.invoice_repeated', params: { invoice: a.invoiceId } });
    }
    vistos.add(a.invoiceId);
  }

  const correr = async (client: pg.PoolClient): Promise<ResultadoAplicacionNota> => {
    const r = await client.query<CreditNote>(
      `SELECT * FROM credit_notes WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
      [noteId, entityId]
    );
    if (r.rows.length === 0) throw new NotFoundError('Credit note', noteId);
    const nota = r.rows[0];
    if (nota.status !== 'issued') {
      throw new ValidationError({
        key: 'credit_note.apply.not_issued',
        params: { note: nota.credit_note_number, status: nota.status },
      });
    }
    const { refunded, freeSince } = await noteRefunds(client, entityId, noteId);
    const disponible = new Decimal(nota.total_amount).minus(nota.amount_applied).minus(refunded);
    const total = aplicaciones.reduce((s, a) => s.plus(a.amount), new Decimal(0));
    if (total.greaterThan(disponible)) {
      throw new ValidationError({
        key: 'credit_note.apply.exceeds_available',
        params: { note: nota.credit_note_number, available: disponible.toFixed(2), total: total.toFixed(2) },
      });
    }

    const ctx = { tenantId: nota.tenant_id, entityId };
    const today = await todayFor(ctx, { client });
    const date = opts.date === undefined ? opts.rehearsedOn ?? today : toCalendarDate(opts.date);
    const notBefore = (document: string, on: Date | string): void => {
      if (opts.date !== undefined && date < toCalendarDate(on)) {
        throw new ValidationError({
          key: 'credit_note.apply.date_before_document',
          params: { note: nota.credit_note_number, document, documentDate: toCalendarDate(on), date },
        }, 'date');
      }
    };
    if (date > today) {
      throw new ValidationError({ key: 'credit_note.apply.date_future', params: { note: nota.credit_note_number, date, today } }, 'date');
    }
    notBefore(nota.credit_note_number, nota.credit_date);
    if (opts.date !== undefined && freeSince !== null && date < freeSince) {
      throw new ValidationError({ key: 'credit_note.apply.date_before_undo', params: { note: nota.credit_note_number, date, freeSince } }, 'date');
    }
    if (opts.date !== undefined) await requirePeriodTakes(client, ctx, date, 'apply');

    const cashBasis = await entityUsesCashBasisIva(client, entityId);
    const documentos: ResultadoAplicacionNota['documentos'] = [];

    for (const app of aplicaciones) {
      const inv = await client.query<{
        id: string; invoice_number: string; amount_due: string; status: string;
        customer_id: string; currency_code: string; cfdi_uuid: string | null;
        terms: string | null; memo: string | null; invoice_date: Date | string;
      }>(
        `SELECT id, invoice_number, amount_due, status, customer_id, currency_code,
                cfdi_uuid, terms, memo, invoice_date
           FROM invoices WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
        [app.invoiceId, entityId]
      );
      if (inv.rows.length === 0) throw new NotFoundError('Invoice', app.invoiceId);
      const factura = inv.rows[0];

      if (factura.customer_id !== nota.customer_id) {
        throw new ValidationError({ key: 'credit_note.apply.other_customer', params: { invoice: factura.invoice_number } });
      }
      if (!APLICABLES.includes(factura.status as (typeof APLICABLES)[number])) {
        throw new ValidationError({
          key: 'credit_note.apply.invoice_status',
          params: { invoice: factura.invoice_number, status: factura.status, statuses: APLICABLES.join(', ') },
        });
      }
      if (factura.currency_code !== nota.currency_code) {
        throw new ValidationError({
          key: 'credit_note.currency_mismatch',
          params: {
            invoice: factura.invoice_number, invoiceCurrency: factura.currency_code, noteCurrency: nota.currency_code,
          },
        });
      }
      notBefore(factura.invoice_number, factura.invoice_date);
      // La liga fiscal (ver cabecera): ligada → sólo su factura; suelta →
      // sólo facturas PUE, porque el asiento de la nota sacó el IVA de
      // iva_trasladado y aplicarla a una PPD dejaría el aparcado varado.
      // MNE-001-1308: once its own invoice owes nothing, a linked note follows the second rule.
      if (nota.invoice_id && nota.invoice_id !== factura.id && !(await owesNothing(client, entityId, nota.invoice_id))) {
        throw new ValidationError({ key: 'credit_note.apply.linked_elsewhere', params: { note: nota.credit_note_number } });
      }
      if (nota.invoice_id !== factura.id && cashBasis) {
        const metodo = await resolveInvoiceMetodoPago(client, {
          id: factura.id,
          entity_id: entityId,
          invoice_number: factura.invoice_number,
          cfdi_uuid: factura.cfdi_uuid,
          terms: factura.terms,
          memo: factura.memo,
        });
        if (metodo.metodo === 'PPD') {
          throw new ValidationError({
            key: 'credit_note.apply.unlinked_to_ppd',
            params: { invoice: factura.invoice_number, note: nota.credit_note_number },
          });
        }
      }

      const aplicado = new Decimal(app.amount);
      if (aplicado.lessThanOrEqualTo(0)) {
        throw new ValidationError({ key: 'credit_note.apply.amount_not_positive' });
      }
      const saldo = new Decimal(factura.amount_due);
      if (aplicado.greaterThan(saldo)) {
        throw new ValidationError({
          key: 'error.VALIDATION_ERROR.payment.invoice_exceeds_due',
          params: { invoice: factura.invoice_number, due: saldo.toFixed(2), applied: aplicado.toFixed(2) },
        });
      }

      await client.query(
        `INSERT INTO credit_note_applications (id, credit_note_id, invoice_id, amount_applied, created_by, applied_on)
         VALUES ($1,$2,$3,$4,$5,$6::date)`,
        [uuidv4(), noteId, app.invoiceId, aplicado.toFixed(4), userId, date]
      );
      // amount_paid NO se toca: una nota no es efectivo. El saldo baja y el
      // estado refleja «saldado», que es lo que 'paid' significa aquí.
      await client.query(
        `UPDATE invoices SET
           amount_due = amount_due - $1,
           status = CASE WHEN amount_due - $1 <= 0 THEN 'paid' ELSE status END
         WHERE id = $2 AND entity_id = $3`,
        [aplicado.toFixed(4), app.invoiceId, entityId]
      );

      const nuevo = saldo.minus(aplicado);
      documentos.push({
        numero: factura.invoice_number,
        saldoAnterior: saldo.toFixed(2),
        saldoNuevo: nuevo.toFixed(2),
        estado: nuevo.lessThanOrEqualTo(0) ? 'paid' : factura.status,
      });
    }

    const aplicadoTotal = new Decimal(nota.amount_applied).plus(total);
    const statusNota = aplicadoTotal.greaterThanOrEqualTo(nota.total_amount) ? 'applied' : 'issued';
    await client.query(
      `UPDATE credit_notes SET amount_applied = $1, status = $2, updated_at = NOW() WHERE id = $3`,
      [aplicadoTotal.toFixed(4), statusNota, noteId]
    );

    await registrarAuditoria(client, {
      tenantId: nota.tenant_id,
      legalEntityId: nota.entity_id,
      userId,
      action: 'update',
      entityType: 'credit_notes',
      entityId: noteId,
      newValues: {
        evento: 'apply',
        aplicado: total.toFixed(2),
        date,
        documentos: documentos.length,
        status: statusNota,
      },
    });

    const salida: ResultadoAplicacionNota = {
      creditNoteNumber: nota.credit_note_number,
      documentos,
      disponibleAnterior: disponible.toFixed(2),
      disponibleNuevo: disponible.minus(total).toFixed(2),
      notaStatus: statusNota,
      date,
    };
    if (opts.dryRun) throw new EnsayoNota(salida);
    return salida;
  };
  return ensayable(correr, opts);
}

export interface VoidCreditNoteResult {
  creditNoteNumber: string;
  /** Null for a draft, which never reached the ledger; `posted` is false when somebody had already reversed the entry. */
  mirror: { entryNumber: string; date: string; posted: boolean } | null;
  /** What the mirror brought with it: the cost of the returned units, a held check's IVA. */
  followUps: { entryNumber: string; date: string; amount: string }[];
  dryRun: boolean;
}

/**
 * Voids a note with nothing applied, in one transaction: the mirror of its
 * entry (NIF B-1) with what follows it (the IVA of a cashed check, the units
 * it returned), the note at `void`, and its audit row. The twin of
 * `voidInvoice` and `voidBill`; a draft goes to `void` with no mirror. An entry
 * somebody already reversed gets no second one: the note is closed against the
 * mirror that stands.
 *
 * Refused, writing nothing: with no reason; already void; applied to an
 * invoice; and with a CFDI not recorded as cancelled, as `voidInvoice` refuses
 * (decision review #1513): in force it still supports the restitution of the
 * IVA (LIVA art. 7), and only the SAT cancels it (CFF art. 29-A). A note keeps
 * no status of its CFDI, so the mirror of the SAT's answer is read
 * (`xml_documents`, which `cfdi status sync` and the census mark).
 *
 * THE DATE is today in the entity's zone, as `invoice void`, so no month
 * already closed or declared moves; `date` names another day, as
 * `entry reverse --date` did for this entry. Never before the note's entry,
 * nor before the day its last application was undone (MNE-001-1233).
 */
export async function voidCreditNote(
  entityId: string,
  noteId: string,
  args: { reason: string; date?: string },
  userId: string,
  opts: { dryRun?: boolean } = {}
): Promise<VoidCreditNoteResult> {
  const reason = args.reason.trim();
  if (!reason) throw new ValidationError({ key: 'error.VALIDATION_ERROR.schema.void_reason_required' }, 'reason');
  const attest: string[] = [];
  let tenantId = '';
  const result = await ensayable(async (client): Promise<VoidCreditNoteResult> => {
    const { rows: [note] } = await client.query<CreditNote>(
      `SELECT * FROM credit_notes WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
      [noteId, entityId]
    );
    if (!note) throw new NotFoundError('Credit note', noteId);
    tenantId = note.tenant_id;
    const number = note.credit_note_number;
    if (note.status === 'void') throw new ConflictError({ key: 'credit_note.void.already_void', params: { note: number } });
    const { rows: [facts] } = await client.query<{ applied: string | null; cancelled: boolean }>(
      `SELECT (SELECT string_agg(i.invoice_number || ' (' || a.amount_applied::numeric(19,2) || ')', ', ' ORDER BY a.created_at, i.invoice_number COLLATE "C")
                 FROM credit_note_applications a JOIN invoices i ON i.id = a.invoice_id AND i.entity_id = $2
                WHERE a.credit_note_id = $1 AND a.unapplied_on IS NULL) AS applied,
              EXISTS (SELECT 1 FROM xml_documents x
                       WHERE x.entity_id = $2 AND lower(x.cfdi_uuid) = lower($3) AND x.sat_validation_status = 'cancelled') AS cancelled`,
      [noteId, entityId, note.cfdi_uuid]
    );
    const { refunded, freeSince } = await noteRefunds(client, entityId, noteId);
    if (!new Decimal(refunded).isZero()) {
      throw new ConflictError({ key: 'credit_note.void.refunded', params: { note: number, amount: new Decimal(refunded).toFixed(2) } });
    }
    if (facts.applied) throw new ConflictError({ key: 'credit_note.void.applied', params: { note: number, invoices: facts.applied } });
    if (note.cfdi_uuid && !facts.cancelled) {
      throw new ConflictError({ key: 'credit_note.void.cfdi_in_force', params: { note: number, uuid: note.cfdi_uuid } });
    }

    let mirror: VoidCreditNoteResult['mirror'] = null;
    let mirrorId: string | null = null;
    let followUps: JournalEntry[] = [];
    if (note.journal_entry_id) {
      // The mirror somebody already posted, while it stands. One itself reversed is not found, and the core refuses a second.
      const { rows: [entry] } = await client.query<{ day: string; mirror_id: string | null; mirror_number: string; mirror_day: string }>(
        `SELECT to_char(je.entry_date, 'YYYY-MM-DD') AS day, m.id AS mirror_id, m.entry_number AS mirror_number,
                to_char(m.entry_date, 'YYYY-MM-DD') AS mirror_day
           FROM journal_entries je
           LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $2
                AND m.status = 'posted' AND m.reversed_by_entry_id IS NULL
          WHERE je.id = $1 AND je.entity_id = $2`,
        [note.journal_entry_id, entityId]
      );
      if (entry.mirror_id) {
        mirrorId = entry.mirror_id;
        mirror = { entryNumber: entry.mirror_number, date: entry.mirror_day, posted: false };
      } else {
        const today = await todayFor({ tenantId, entityId }, { client });
        // Until its application or its refund was undone the credit was in use, so its mirror is not dated before that day either.
        const from = freeSince !== null && freeSince > entry.day ? freeSince : entry.day;
        const latest = today < from ? from : today;
        const date = args.date === undefined ? latest : toCalendarDate(args.date);
        if (date < from || date > latest) {
          throw new ValidationError({ key: 'credit_note.void.date', params: { note: number, date, from, to: latest } }, 'date');
        }
        const done = await voidJournalEntryInTx(client, note.journal_entry_id, userId, `Credit note ${number} voided: ${reason}`, date);
        const posted = done.reversal!; // The entry of an issued note is posted, so its void posts a mirror or throws.
        followUps = done.followUps;
        mirrorId = posted.id;
        mirror = { entryNumber: posted.entry_number, date, posted: true };
        attest.push(posted.id, ...followUps.map((e) => e.id));
      }
    }

    const voided = await client.query(
      `UPDATE credit_notes SET status = 'void', updated_at = NOW()
        WHERE id = $1 AND entity_id = $2 AND status = $3 AND amount_applied = 0`,
      [noteId, entityId, note.status]
    );
    if (voided.rowCount !== 1) throw new ConflictError({ key: 'credit_note.void.race', params: { note: number } });
    await registrarAuditoria(client, {
      tenantId, legalEntityId: entityId, userId,
      action: 'void', entityType: 'credit_notes', entityId: noteId,
      oldValues: { status: note.status },
      newValues: { status: 'void', credit_note_number: number, reversal_entry_id: mirrorId, mirror_date: mirror?.date ?? null },
      reason,
    });

    const out: VoidCreditNoteResult = {
      creditNoteNumber: number,
      mirror,
      followUps: followUps.map((e) => ({
        entryNumber: e.entry_number, date: toCalendarDate(e.entry_date), amount: new Decimal(e.total_debits).toFixed(2),
      })),
      dryRun: opts.dryRun === true,
    };
    if (opts.dryRun) throw new EnsayoNota(out);
    return out;
  }, {});
  if (!opts.dryRun) for (const id of attest) attestEntryAsync(tenantId, entityId, id);
  return result;
}
