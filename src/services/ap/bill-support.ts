import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { entityScope } from '../../database/scope.js';
import { JournalEntryType } from '../../types/index.js';
import { isRealCalendarDate } from '../../utils/calendar-date.js';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { creditedBy, reclassPairLines } from '../accounting/ar-ap-posting.js';
import { receivedVatStillParked } from '../accounting/iva-cash-basis.js';
import { functionalCurrencyOf } from '../accounting/moneda-origen.js';
import { complementaryMayBeDue, periodFiledRecord } from '../accounting/period-filed-record.js';
import { attestEntryAsync, createJournalEntry } from '../accounting/posting.js';
import { inReopenedPeriods, periodsFor } from '../accounting/vat-overcredit.js';
import { billsWithoutVatSupport, vatHeldWithoutDocument } from '../accounting/vat-support.js';
import { parkedOf, parkWithheldVat } from '../accounting/withheld-vat-parking.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { APPLICATION_CREDIT_DATE } from '../sat/diot/hechos.js';
import { CANCELLED_AT_SAT, LIVE_BILLS } from '../xml-ingestion/voided-bill-cfdi.js';
import { LINKED_BILL } from './cash-deductibility.js';

// ============================================================
// `bill support add` · A BILL GETS THE DOCUMENT ITS VAT WAITS FOR (MNE-001-1325)
//
// A bill captured by hand has no CFDI, so its payments left its VAT in 1135
// (vat-support.ts). This links the CFDI the entity already holds, or records
// the customs document of an import or the receipt of a resident abroad, and
// credits what was waiting: one entry
// per application, DR 1130 / CR 1135, on the day the application was paid
// (LIVA art. 5o. fr. III), so the month of the payment credits it whenever
// the document arrives. The entry's source is the payment, as a later
// application's is, so `payment reverse` and `payment unapply` undo it.
//
// Run again with no document it reads the bill once more: that is how VAT
// waits no longer after `late_invoice_vat_credit` changes. A second run
// credits nothing, because the first left nothing held.
//
// A CLOSED MONTH takes the entry only with `reopen`, and goes back to its
// state; a locked one never does. When the month has a filed return, or an
// Anexo 24 file, `complementary` names it (CFF art. 32).
//
// THE RECEIPT OF A RESIDENT ABROAD (RMF 2026 rules 2.7.1.14 and 12.1.4) is
// taken only from a vendor whose DIOT third-party type is 05. Its requisites
// are the person's to confirm: nothing here reads the receipt.
//
// THE CURRENCY. The VAT of a customs document or of a foreign receipt is
// compared in the functional currency, with the bill's VAT at the bill's rate:
// that is what the two VAT accounts and the return hold, and what a customs
// document states. A CFDI is compared in its own currency, which has to be
// the bill's.
//
// NOTE: a bill in another currency whose payment already held VAT is refused:
// the credit enters 1130 at the rate of the day of the payment and realises
// an exchange difference (`postVendorPaymentEntry`), which this entry does
// not measure. Its payment is reversed, the document linked, and paid again.
// ============================================================

const UUID_SHAPE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const CENT = '0.01';
/** The DIOT third-party type of a resident abroad. */
const FOREIGN = '05';
/** The width of `bills.vat_document_number`. */
const MAX_RECEIPT_NUMBER = 100;

/** The document of a bill with no CFDI, as the person types it. */
export interface VatDocument {
  type: 'customs' | 'foreign_receipt';
  /** The 15 digits of the pedimento, with or without spaces, or the receipt's own number. */
  number: string;
  date: string;
  /** The VAT of this bill it supports, in the functional currency. */
  vat: string;
}

export interface BillSupportOptions {
  userId: string;
  cfdi?: string;
  document?: VatDocument;
  /** Post in a closed month, and put it back. */
  reopen?: boolean;
  dryRun?: boolean;
}

export interface VatCredited {
  paymentNumber: string;
  date: string;
  amount: string;
  entryNumber: string | null;
}

export interface BillSupported {
  billNumber: string;
  /** What supports the VAT now: the CFDI's UUID or the other document's number; null when it has none. */
  document: string | null;
  credited: VatCredited[];
  /** What still waits in 1135 after this. */
  held: string;
  /** The months, YYYY-MM, whose return or Anexo 24 was already out when this credited VAT in them. */
  complementary: string[];
  /** A month that could not be put back to its state. */
  failures: string[];
}

interface BillRow {
  id: string; tenant_id: string; bill_number: string; status: string; currency: string; tax: string; total: string; vat_functional: string;
  vendor_rfc: string | null; vendor_name: string; vendor_number: string; party_type: string | null;
  cfdi_uuid: string | null; vat_document_type: string | null; vat_document_number: string | null; vat_document_on: string | null;
  journal_entry_id: string | null;
}

const refuse = (key: 'has_document' | 'issuer_differs' | 'vat_differs' | 'total_differs' | 'cfdi_cancelled' | 'cfdi_taken' | 'cfdi_shape'
  | 'one_document' | 'customs_number' | 'receipt_number' | 'document_date' | 'vendor_not_foreign' | 'foreign_held' | 'not_live', params: Record<string, string>): ValidationError =>
  new ValidationError({ key: `bill.support.${key}`, params });

const differs = (a: Decimal.Value, b: Decimal.Value): boolean => new Decimal(a).minus(b).abs().greaterThanOrEqualTo(CENT);
/** What supports the bill's VAT today: it has one document, never two. */
const documentOf = (bill: BillRow): string | null => bill.cfdi_uuid ?? bill.vat_document_number;
const money = (x: Decimal.Value): string => new Decimal(x).toFixed(2);

/** Links the CFDI `uuid` of this entity to the bill, and closes the inbox row it was waiting in. */
async function linkCfdi(client: pg.PoolClient, entityId: string, bill: BillRow, cfdi: string): Promise<string> {
  const uuid = cfdi.trim().toUpperCase();
  if (!UUID_SHAPE.test(uuid)) throw refuse('cfdi_shape', { uuid: cfdi });
  if (bill.cfdi_uuid?.toUpperCase() === uuid) return uuid;
  if (documentOf(bill) !== null) throw refuse('has_document', { bill: bill.bill_number, document: documentOf(bill) ?? '', asked: uuid });
  const { rows: [x] } = await client.query<{
    id: string; issuer: string; total: string; currency: string; vat: string; cancelled: boolean; live: string | null;
  }>(
    `SELECT x.id, upper(btrim(x.emisor_rfc)) AS issuer, x.total::text AS total, x.moneda AS currency,
            (COALESCE(x.total_iva_16, 0) + COALESCE(x.total_iva_8, 0))::text AS vat, ${CANCELLED_AT_SAT} AS cancelled, ${LIVE_BILLS} AS live
       FROM xml_documents x JOIN bills b ON b.id = $3 AND b.entity_id = x.entity_id
      WHERE x.entity_id = $1 AND upper(btrim(x.cfdi_uuid)) = $2 AND x.document_type = 'cfdi_ingreso'
        FOR UPDATE OF x`,
    [entityId, uuid, bill.id]
  );
  if (!x) throw new NotFoundError({ key: 'bill.support.cfdi_unknown', params: { uuid } });
  const at = { uuid, bill: bill.bill_number };
  if (x.cancelled) throw refuse('cfdi_cancelled', at);
  if (x.live) throw refuse('cfdi_taken', { uuid, bills: x.live });
  if (x.issuer !== bill.vendor_rfc?.trim().toUpperCase()) throw refuse('issuer_differs', { ...at, issuer: x.issuer, vendor: bill.vendor_rfc ?? '—' });
  if (differs(x.vat, bill.tax)) throw refuse('vat_differs', { document: uuid, bill: bill.bill_number, stated: money(x.vat), captured: money(bill.tax), currency: bill.currency });
  if (x.currency.trim() !== bill.currency || differs(x.total, bill.total)) {
    throw refuse('total_differs', { ...at, stated: `${money(x.total)} ${x.currency}`, captured: `${money(bill.total)} ${bill.currency}` });
  }
  const linked = await client.query(
    `UPDATE bills SET cfdi_uuid = $3, updated_at = NOW()
      WHERE id = $1 AND entity_id = $2 AND cfdi_uuid IS NULL AND vat_document_number IS NULL AND status NOT IN ('void', 'cancelled')`,
    [bill.id, entityId, uuid]
  );
  if (linked.rowCount !== 1) throw new ConflictError({ key: 'bill.support.race', params: { bill: bill.bill_number } });
  // The inbox stops offering it: the bill it would have made exists. A row being posted right now keeps its claim, and wins.
  const waiting = await client.query<{ status: string }>(
    `SELECT status FROM pre_registrations WHERE entity_id = $1 AND xml_document_id = $2 FOR UPDATE`, [entityId, x.id]
  );
  if (waiting.rows.some((r) => r.status === 'processing' || r.status === 'completed')) {
    throw new ConflictError({ key: 'bill.support.race', params: { bill: bill.bill_number } });
  }
  await client.query(
    `UPDATE pre_registrations SET status = 'completed', result_type = $4, result_id = $3, bill_id = $3, journal_entry_id = $5,
            error_message = NULL, processed_at = NOW(), updated_at = NOW()
      WHERE entity_id = $1 AND xml_document_id = $2 AND status NOT IN ('processing', 'completed')`,
    [entityId, x.id, bill.id, LINKED_BILL, bill.journal_entry_id]
  );
  await client.query(`UPDATE xml_documents SET processing_status = 'completed', updated_at = NOW() WHERE id = $1 AND entity_id = $2`, [x.id, entityId]);
  return uuid;
}

/** The number as it is kept: a pedimento's 15 digits in their four groups, a receipt's as the vendor wrote it. */
function numberOf(doc: VatDocument): string {
  if (doc.type === 'foreign_receipt') {
    const number = doc.number.trim();
    if (number === '' || number.length > MAX_RECEIPT_NUMBER) throw refuse('receipt_number', { max: String(MAX_RECEIPT_NUMBER) });
    return number;
  }
  const digits = doc.number.replace(/\s+/g, '');
  if (!/^\d{15}$/.test(digits)) throw refuse('customs_number', { number: doc.number });
  return digits.replace(/^(\d{2})(\d{2})(\d{4})(\d{7})$/, '$1 $2 $3 $4');
}

/** Records the customs document or the foreign receipt of the bill. */
async function recordDocument(client: pg.PoolClient, entityId: string, bill: BillRow, doc: VatDocument): Promise<string> {
  if (doc.type === 'foreign_receipt' && bill.party_type !== FOREIGN) {
    throw refuse('vendor_not_foreign', { bill: bill.bill_number, vendor: bill.vendor_name, number: bill.vendor_number, type: bill.party_type ?? 'none' });
  }
  const number = numberOf(doc);
  if (!isRealCalendarDate(doc.date)) throw refuse('document_date', { date: doc.date });
  if (!/^\d+(\.\d{1,2})?$/.test(doc.vat) || differs(doc.vat, bill.vat_functional)) {
    throw refuse('vat_differs', {
      document: number, bill: bill.bill_number, stated: doc.vat, captured: money(bill.vat_functional), currency: await functionalCurrencyOf(client, entityId),
    });
  }
  if (bill.vat_document_type === doc.type && bill.vat_document_number === number && bill.vat_document_on === doc.date) return number;
  if (documentOf(bill) !== null) {
    const has = bill.vat_document_on === null ? '' : ` (${bill.vat_document_on})`;
    throw refuse('has_document', { bill: bill.bill_number, document: `${documentOf(bill) ?? ''}${has}`, asked: `${number} (${doc.date})` });
  }
  const recorded = await client.query(
    `UPDATE bills SET vat_document_type = $3, vat_document_number = $4, vat_document_date = $5::date, vat_document_vat = $6, updated_at = NOW()
      WHERE id = $1 AND entity_id = $2 AND cfdi_uuid IS NULL AND vat_document_number IS NULL AND status NOT IN ('void', 'cancelled')`,
    [bill.id, entityId, doc.type, number, doc.date, doc.vat]
  );
  if (recorded.rowCount !== 1) throw new ConflictError({ key: 'bill.support.race', params: { bill: bill.bill_number } });
  return number;
}

interface Waiting { id: string; payment_id: string; payment_number: string; held: string; credited_on: string }

/** Credits each application whose month the bill's document supports. Without `post` it only reads what it would credit. */
async function creditHeld(
  client: pg.PoolClient, entityId: string, bill: BillRow, userId: string, post: boolean
): Promise<{ credited: VatCredited[]; entryIds: string[] }> {
  const { rows } = await client.query<Waiting>(
    `SELECT pa.id, vp.id AS payment_id, vp.payment_number, pa.vat_unsupported_amount::text AS held,
            to_char(${APPLICATION_CREDIT_DATE}, 'YYYY-MM-DD') AS credited_on
       FROM payment_applications pa JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = $1
      WHERE pa.bill_id = $2 AND pa.unapplied_at IS NULL AND pa.vat_unsupported_amount > 0 AND vp.status <> 'void'
        AND ${APPLICATION_CREDIT_DATE} IS NOT NULL
      ORDER BY ${APPLICATION_CREDIT_DATE}, vp.payment_number COLLATE "C", pa.id
        FOR UPDATE OF pa`,
    [entityId, bill.id]
  );
  const out: { credited: VatCredited[]; entryIds: string[] } = { credited: [], entryIds: [] };
  if (rows.length === 0) return out;
  // Never more than 1135 still holds of the bill: a credit note may have taken a part since.
  let left = new Decimal(await receivedVatStillParked(client, entityId, bill.id));
  for (const row of rows) {
    if ((await billsWithoutVatSupport(client, entityId, [bill.id], row.credited_on)).has(bill.id)) continue;
    if (bill.currency !== (await functionalCurrencyOf(client, entityId))) {
      throw refuse('foreign_held', { bill: bill.bill_number, payment: row.payment_number, currency: bill.currency });
    }
    const amount = Decimal.min(row.held, left);
    if (amount.lessThanOrEqualTo(0)) continue;
    left = left.minus(amount);
    const credited: VatCredited = { paymentNumber: row.payment_number, date: row.credited_on, amount: amount.toFixed(4), entryNumber: null };
    out.credited.push(credited);
    if (!post) continue;
    const item = { documentId: bill.id, documentNumber: bill.bill_number, amount: credited.amount };
    // MNE-001-909: what the CFDI says was withheld to the vendor waits for its remittance, as on a payment.
    const parked = await parkWithheldVat(client, entityId, creditedBy([item]), false);
    const entry = await createJournalEntry(
      entityId, row.credited_on, JournalEntryType.AUTO_PAYMENT,
      `VAT of ${bill.bill_number} creditable since ${row.payment_number}: its document arrived after the payment`,
      [...(await reclassPairLines(client, 'received', entityId, [item])), ...parked.lines], userId,
      { autoPost: true, client, sourceType: 'vendor_application', sourceId: row.payment_id, reference: row.payment_number }
    );
    const moved = await client.query(
      `UPDATE payment_applications SET iva_reclass_amount = COALESCE(iva_reclass_amount, 0) + $2::numeric,
              vat_unsupported_amount = vat_unsupported_amount - $2::numeric, withheld_vat_parked = COALESCE(withheld_vat_parked, 0) + $3::numeric
        WHERE id = $1 AND unapplied_at IS NULL AND vat_unsupported_amount >= $2::numeric`,
      [row.id, credited.amount, parkedOf(parked, bill.id)]
    );
    if (moved.rowCount !== 1) throw new ConflictError({ key: 'bill.support.race', params: { bill: bill.bill_number } });
    credited.entryNumber = entry.entry_number;
    out.entryIds.push(entry.id);
  }
  return out;
}

/** Of these days, the months whose return or Anexo 24 is already out. */
async function monthsAlreadyOut(client: pg.PoolClient, tenantId: string, entityId: string, days: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const day of days) {
    const { rows: [period] } = await client.query<{ id: string }>(
      `SELECT id FROM fiscal_periods WHERE entity_id = $1 AND period_type = 'regular' AND $2::date BETWEEN start_date AND end_date`,
      [entityId, day]
    );
    if (period && complementaryMayBeDue(await periodFiledRecord(entityScope(tenantId, entityId), period.id, client))) out.add(day.slice(0, 7));
  }
  return [...out].sort();
}

/** Carries what the first pass read out of the transaction it undoes. */
class Rehearsed extends Error {
  constructor(readonly result: BillSupported) { super('rehearsed'); }
}

/**
 * Gives the bill its document, when one is named, and credits the VAT that
 * waited for it. The first pass writes the document, reads what it would
 * credit and undoes it: a dry run ends there, and otherwise it says which
 * months must take an entry before any of them is reopened.
 */
export async function supportBill(entityId: string, billId: string, opts: BillSupportOptions): Promise<BillSupported> {
  if (opts.cfdi !== undefined && opts.document !== undefined) throw refuse('one_document', {});
  let attest: { tenantId: string; entryIds: string[] } = { tenantId: '', entryIds: [] };

  const act = async (client: pg.PoolClient, post: boolean): Promise<BillSupported> => {
    const { rows: [bill] } = await client.query<BillRow>(
      `SELECT b.id, le.tenant_id, b.bill_number, b.status, btrim(b.currency_code) AS currency, b.tax_amount::text AS tax, b.total_amount::text AS total,
              ROUND(b.tax_amount * COALESCE(b.exchange_rate, 1), 2)::text AS vat_functional,
              v.tax_id AS vendor_rfc, v.company_name AS vendor_name, v.vendor_number, v.tipo_tercero AS party_type, b.cfdi_uuid,
              b.vat_document_type, b.vat_document_number, b.vat_document_date::text AS vat_document_on, b.journal_entry_id
         FROM bills b
         JOIN legal_entities le ON le.id = b.entity_id
         JOIN vendors v ON v.id = b.vendor_id AND v.entity_id = b.entity_id
        WHERE b.id = $1 AND b.entity_id = $2 FOR UPDATE OF b`,
      [billId, entityId]
    );
    if (!bill) throw new NotFoundError('Bill', billId);
    if (bill.status === 'void' || bill.status === 'cancelled') throw refuse('not_live', { bill: bill.bill_number, status: bill.status });
    const document = opts.cfdi !== undefined ? await linkCfdi(client, entityId, bill, opts.cfdi)
      : opts.document ? await recordDocument(client, entityId, bill, opts.document) : documentOf(bill);

    const { credited, entryIds } = await creditHeld(client, entityId, bill, opts.userId, post);
    const paid = credited.reduce((s, c) => s.plus(c.amount), new Decimal(0));
    const held = (await vatHeldWithoutDocument(client, entityId, bill.id)).minus(post ? 0 : paid).toFixed(4);
    const complementary = await monthsAlreadyOut(client, bill.tenant_id, entityId, credited.map((c) => c.date));
    if (post && (document !== documentOf(bill) || credited.length > 0)) {
      await registrarAuditoria(client, {
        tenantId: bill.tenant_id, legalEntityId: entityId, userId: opts.userId, action: 'update', entityType: 'bills', entityId: bill.id,
        oldValues: { document: documentOf(bill) },
        newValues: { evento: 'support', document, vat_credited: credited, vat_held: held, journal_entry_ids: entryIds },
      });
    }
    attest = { tenantId: bill.tenant_id, entryIds };
    return { billNumber: bill.bill_number, document, credited, held, complementary, failures: [] };
  };

  const preview = await withTransaction(async (client): Promise<BillSupported> => {
    throw new Rehearsed(await act(client, false));
  }).catch((e: unknown) => {
    if (e instanceof Rehearsed) return e.result;
    throw e;
  });
  const days = [...new Set(preview.credited.map((c) => c.date))];
  const periods = await periodsFor(entityId, days, 'payment_month', opts.reopen === true);
  if ('blocked' in periods) {
    throw new ValidationError({
      key: 'bill.support.period_closed', params: { bill: preview.billNumber, days: days.join(', '), reopen: opts.reopen === true ? 'yes' : 'no' },
    });
  }
  if (opts.dryRun === true) return preview;

  const failures: string[] = [];
  const reason = `MNE-001-1325 · the VAT of ${preview.billNumber} is credited in the month it was paid, now that the bill has its document`;
  const done = await inReopenedPeriods(entityId, periods.toReopen, opts.userId, reason, (m) => failures.push(m),
    () => withTransaction((client) => act(client, true)));
  for (const entryId of attest.entryIds) attestEntryAsync(attest.tenantId, entityId, entryId);
  return { ...done, failures };
}
