import Decimal from 'decimal.js';
import type pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { query, withTransaction } from '../../database/connection.js';
import { findByIdInScope, requireByIdInScope, requireIdsOfEntity, type EntityScope, type Scope } from '../../database/scope.js';
import { NotFoundError, ValidationError, ConflictError } from '../../utils/errors.js';
import { encrypt } from '../../utils/encryption.js';
import { nextVendorNumber } from '../../utils/sequence.js';
import { individualTin } from './individual-tin.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import type { Vendor } from '../../types/index.js';
import { bookAmountDueSql, LEDGER_SCALE, PAYABLE_OPEN_STATUSES } from '../reporting/report-service.js';
import { RFC_GENERICO_EXTRANJERO, RFC_GENERICO_NACIONAL } from '../sat/diot/rfc.js';
import { functionalCurrencyOf } from '../accounting/moneda-origen.js';
import {
  VENDOR_DIOT_FIELDS,
  diotIdentityProblem,
  normalizeDiotValue,
  type VendorDiotIdentity,
} from '../sat/diot/tercero.js';

// ============================================================
// VENDOR MASTER — domain service
//
// Extracted from src/api/rest/routes/vendors.ts so the REST API,
// the CLI and the agent share ONE definition of what a vendor is.
// The SQL below is the route's SQL, verbatim in shape and in
// parameter order; what is new here is the part the route could
// only express as a raw constraint failure or not at all:
//
//   - UNIQUE(vendor_number, entity_id) becomes a named conflict.
//     It was reachable while vendor_number was drawn from COUNT(*);
//     the number now comes from the entity counter (nextVendorNumber),
//     so the conflict is only a defence for a hand-set number.
//   - THE TAX ID IS VALIDATED BY COUNTRY. An RFC and an EIN are
//     not interchangeable strings: the RFC is what matches a
//     received CFDI to this vendor and what the DIOT is filed
//     with, and the EIN is what a 1099 is filed with. A typo is
//     not caught downstream — it produces a vendor no CFDI will
//     ever match and a return that cannot be filed.
//   - THE BANK COLUMNS ARE SECRETS. `SELECT *` handed the
//     encrypted blobs to every reader; every function here
//     redacts them, and none hands them out.
//
// Changing a vendor's bank details is one of the three gates a
// human never delegates (catalog: "Cuentas por pagar"), and the
// pending/second-approval machinery that gate needs does not
// exist yet. So nothing here EDITS bank data: createVendor still
// accepts it because the REST contract already did, and the CLI
// deliberately offers no flag to set it.
// ============================================================

export const TAX_ID_TYPES = ['rfc', 'ein', 'vat'] as const;
export type TaxIdType = (typeof TAX_ID_TYPES)[number];
/** The number of a person. A vendor takes the two of them with the treatment of its Form W-9 (vendor-w9.ts). */
export const INDIVIDUAL_TIN_TYPES = ['ssn', 'itin'] as const;
export type IndividualTinType = (typeof INDIVIDUAL_TIN_TYPES)[number];
export const VENDOR_TAX_ID_TYPES = [...TAX_ID_TYPES, ...INDIVIDUAL_TIN_TYPES] as const;
export type VendorTaxIdType = (typeof VENDOR_TAX_ID_TYPES)[number];
export const isIndividualTinType = (type: string | null | undefined): type is IndividualTinType =>
  (INDIVIDUAL_TIN_TYPES as readonly (string | null | undefined)[]).includes(type);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Persona moral: 3 letters. Persona física: 4. Then YYMMDD and a 3-char homoclave. */
const RFC_RE = /^([A-ZÑ&]{3,4})(\d{2})(\d{2})(\d{2})([A-Z0-9]{3})$/;
/** IRS EIN: nine digits, conventionally written NN-NNNNNNN. */
const EIN_RE = /^(\d{2})-?(\d{7})$/;
/** VAT: ISO-3166 country prefix and the national number. */
const VAT_RE = /^[A-Z]{2}[A-Z0-9]{2,13}$/;

export interface TaxIdCheck {
  /** Normalized: upper-cased, and an EIN re-hyphenated as NN-NNNNNNN. */
  taxId: string;
  taxIdType: TaxIdType;
  /** Which country's rule was applied — printed, never guessed at silently. */
  rule: string;
}

/** The tax id a country issues, for defaulting --tax-id-type from the entity. */
export function taxIdTypeForCountry(country?: string | null): TaxIdType | undefined {
  const c = (country ?? '').trim().toUpperCase();
  if (c === 'MX' || c === 'MEX' || c === 'MEXICO') return 'rfc';
  if (c === 'US' || c === 'USA') return 'ein';
  return undefined;
}

/**
 * Validates the SHAPE of a tax id under one country's rule and normalizes it.
 * It does not verify the RFC check digit and does not ask the SAT or the IRS
 * whether the taxpayer exists — `vendor screening run` is the command for
 * that, and it has no backend yet. Shape alone still catches the typo that
 * makes a vendor unmatchable.
 */
export function normalizeTaxId(raw: string, type: TaxIdType): TaxIdCheck {
  const value = raw.trim().toUpperCase().replace(/\s+/g, '');
  if (!value) throw new ValidationError('The tax id is empty.', 'tax_id');

  if (type === 'rfc') {
    const rule = 'Mexico (SAT) RFC: 12 characters for a persona moral, 13 for a persona física — 3 or 4 letters, YYMMDD, then a 3-character homoclave';
    const m = RFC_RE.exec(value);
    if (!m) {
      throw new ValidationError(
        `"${raw}" is not a valid RFC. Rule applied — ${rule}.`,
        'tax_id'
      );
    }
    const month = Number(m[3]);
    const day = Number(m[4]);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      throw new ValidationError(
        `"${raw}" carries an impossible date (${m[2]}-${m[3]}-${m[4]}) in positions 4-9. Rule applied — ${rule}.`,
        'tax_id'
      );
    }
    return { taxId: value, taxIdType: 'rfc', rule };
  }

  if (type === 'ein') {
    const rule = 'United States (IRS) EIN: nine digits, written NN-NNNNNNN';
    const m = EIN_RE.exec(value);
    if (!m) {
      throw new ValidationError(`"${raw}" is not a valid EIN. Rule applied — ${rule}.`, 'tax_id');
    }
    return { taxId: `${m[1]}-${m[2]}`, taxIdType: 'ein', rule };
  }

  const rule = 'VAT number: an ISO-3166 two-letter country prefix followed by 2 to 13 alphanumerics';
  if (!VAT_RE.test(value)) {
    throw new ValidationError(`"${raw}" is not a valid VAT number. Rule applied — ${rule}.`, 'tax_id');
  }
  return { taxId: value, taxIdType: 'vat', rule };
}

/** A US identifier in the format of the class it was stated with. */
export interface ClassedTaxId {
  /** NN-NNNNNNN for an EIN, XXX-XX-XXXX for an SSN or ITIN. */
  taxId: string;
  taxIdType: 'ein' | IndividualTinType;
}

/**
 * MNE-001-1368 (#1533) · THE IDENTIFIER SAYS ITS CLASS. Nine digits in a row are
 * an EIN or an SSN, and each has its own format and treatment, so the class is
 * stated: `stated` is what the caller was told, never a default taken from the
 * country or from the record. With none, the identifier is refused.
 *
 * Null for any other identifier, the hyphenated NN-NNNNNNN of an EIN included:
 * each door keeps its own rule for those. No refusal repeats the number.
 */
export function classedTaxId(raw: string | null | undefined, stated: string | null | undefined): ClassedTaxId | null {
  const type = stated?.trim().toLowerCase() ?? '';
  const malformed = () =>
    new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.w9_tin_malformed', params: { type } }, 'tax_id');
  if (isIndividualTinType(type)) {
    const taxId = individualTin(raw ?? '');
    if (taxId === null) throw malformed();
    return { taxId, taxIdType: type };
  }
  const compact = (raw ?? '').replace(/\s+/g, '');
  if (!/^\d{9}$/.test(compact.replace(/-/g, '')) || /^\d{2}-\d{7}$/.test(compact)) return null;
  if (type !== 'ein') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.tax_id.class_needed' }, 'tax_id_type');
  }
  if (!EIN_RE.test(compact)) throw malformed();
  return { taxId: normalizeTaxId(compact, 'ein').taxId, taxIdType: 'ein' };
}

/** The columns an identifier goes to: a person's number is encrypted with its last four digits beside it, and `tax_id` stays empty (354). */
function taxIdColumns(taxId: string | null, taxIdType: string | null) {
  return isIndividualTinType(taxIdType) && taxId !== null
    ? { tax_id: null, tax_id_type: taxIdType, tin_encrypted: encrypt(taxId), tin_last4: taxId.slice(-4) }
    : { tax_id: taxId, tax_id_type: taxIdType, tin_encrypted: null, tin_last4: null };
}

// ---------------------------------------------------------------
// PAYMENT TERMS
//
// `vendors.payment_terms` is free text (VARCHAR(100)) and the only
// reader in the repo was an inline regex in the bills route that
// understood `n/m` and nothing else — so "Net 30" set a due date
// nobody computed and "2/10 net 30" lost the net part. Parsing
// lives here now, and both surfaces read the same answer.
// ---------------------------------------------------------------

export interface PaymentTerms {
  raw: string;
  /** Days from bill date to due date. Null when the text says nothing about it. */
  netDays: number | null;
  /** Early-payment discount: pct off if paid within discountDays. */
  discountPct: number | null;
  discountDays: number | null;
  /** Canonical spelling, for storing back. */
  normalized: string;
  /** True when the text was understood at all. */
  recognized: boolean;
}

const ON_RECEIPT_RE = /^(due\s+on\s+receipt|on\s+receipt|immediate|contado|de\s+contado|inmediato|pue)$/i;

export function parsePaymentTerms(raw: string): PaymentTerms {
  const text = (raw ?? '').trim();
  const base: PaymentTerms = {
    raw: text, netDays: null, discountPct: null, discountDays: null,
    normalized: text, recognized: false,
  };
  if (!text) return base;

  if (ON_RECEIPT_RE.test(text)) {
    return { ...base, netDays: 0, normalized: 'Due on receipt', recognized: true };
  }

  // "2/10" — the discount half. Same regex the bills route used, so a term
  // it already honoured keeps meaning exactly what it meant.
  const discount = /(\d+)\/(\d+)/.exec(text);

  // "Net 30", "net30", "30 días", or a bare "30".
  const netMatch = /net\s*(\d+)/i.exec(text) ?? /(\d+)\s*d[ií]as/i.exec(text);
  let netDays: number | null = null;
  if (netMatch) netDays = Number(netMatch[1]);
  else if (/^\d+$/.test(text)) netDays = Number(text);

  if (!discount && netDays === null) return base;

  const discountPct = discount ? Number(discount[1]) : null;
  const discountDays = discount ? Number(discount[2]) : null;

  const normalized = [
    discount ? `${discountPct}/${discountDays}` : null,
    netDays === null ? null : `Net ${netDays}`,
  ].filter(Boolean).join(' ');

  return { raw: text, netDays, discountPct, discountDays, normalized, recognized: true };
}

/** Due date implied by the terms, as YYYY-MM-DD. Null when they imply none. */
export function dueDateFrom(billDate: Date | string, terms: string | null | undefined): string | null {
  const parsed = parsePaymentTerms(terms ?? '');
  if (parsed.netDays === null) return null;
  const base = new Date(`${String(billDate).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) return null;
  base.setUTCDate(base.getUTCDate() + parsed.netDays);
  return base.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------
// BANK SECRETS
// ---------------------------------------------------------------

const BANK_SECRET_COLUMNS = [
  'bank_account_number_encrypted',
  'bank_routing_number_encrypted',
  'clabe_encrypted',
] as const;

/**
 * Drops the encrypted blobs and replaces them with the only fact a reader
 * legitimately needs: whether there is anything on file. Reading the actual
 * numbers is `vendor bank show --reveal`, which needs the audited decrypt
 * path that does not exist yet.
 */
export function redactBankSecrets(row: Record<string, unknown>): Record<string, unknown> {
  const out = withoutTin(row);
  const onFile = BANK_SECRET_COLUMNS.some((c) => out[c] !== null && out[c] !== undefined);
  for (const c of BANK_SECRET_COLUMNS) delete out[c];
  out.bank_details_on_file = onFile;
  return out;
}

/**
 * MNE-001-991 · An individual's SSN or ITIN (`tin_encrypted`, migration 354)
 * leaves no reader: `tin_last4` is what is shown (#96).
 */
export function withoutTin(row: Record<string, unknown>): Record<string, unknown> {
  const { tin_encrypted: _dropped, ...rest } = row;
  return rest;
}

// ---------------------------------------------------------------
// QUERIES
// ---------------------------------------------------------------

export interface VendorFilters {
  isActive?: boolean;
  /** Matches company_name or vendor_number, case-insensitively. */
  search?: string;
  /** Only vendors flagged for a 1099 (US information return). */
  is1099?: boolean;
  /** Only vendors with no tax id on file — the DIOT/1099 blocker list. */
  missingTaxId?: boolean;
  limit?: number;
  offset?: number;
}

export interface VendorListPage {
  rows: Record<string, unknown>[];
  /** Total matching rows before limit/offset, so truncation is never silent. */
  total: number;
}

export async function listVendors(
  entityId: string,
  filters: VendorFilters = {}
): Promise<VendorListPage> {
  const where: string[] = ['entity_id = $1'];
  const params: unknown[] = [entityId];
  let i = 2;

  if (filters.isActive !== undefined) {
    where.push(`is_active = $${i++}`);
    params.push(filters.isActive);
  }
  if (filters.search) {
    where.push(`(company_name ILIKE $${i} OR vendor_number ILIKE $${i})`);
    params.push(`%${filters.search}%`);
    i++;
  }
  if (filters.is1099 !== undefined) {
    where.push(`is_1099_vendor = $${i++}`);
    params.push(filters.is1099);
  }
  if (filters.missingTaxId) {
    where.push(`(tax_id IS NULL OR tax_id = '') AND tin_encrypted IS NULL`);
  }
  const whereClause = `WHERE ${where.join(' AND ')}`;

  const counted = await query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM vendors ${whereClause}`,
    params
  );
  const total = parseInt(counted.rows[0].count, 10);

  const limit = filters.limit ?? total;
  const offset = filters.offset ?? 0;
  const result = await query<Vendor>(
    `SELECT * FROM vendors ${whereClause} ORDER BY company_name LIMIT $${i++} OFFSET $${i}`,
    [...params, limit, offset]
  );

  const rows = result.rows as unknown as Record<string, unknown>[];
  return {
    rows: rows.map(redactBankSecrets),
    total,
  };
}

export interface GetVendorOptions {
  /** Bills and payments summary: what this vendor actually costs us. */
  includeActivity?: boolean;
}

export async function getVendorById(
  id: string,
  scope: Scope,
  opts: GetVendorOptions = {}
): Promise<Record<string, unknown> | null> {
  // R2: la frontera dentro del SQL (scope.ts), con el alcance obligatorio en
  // la firma — un llamador sin alcance no compila (patrón TEN-1).
  const fila = await findByIdInScope<Vendor>('vendors', id, scope);
  if (!fila) return null;

  const raw = fila as unknown as Record<string, unknown>;
  const vendor = redactBankSecrets(raw);

  if (opts.includeActivity) {
    vendor.activity = await vendorActivity(id, String(raw.entity_id));
  }

  return vendor;
}

/** What one vendor's activity holds in ONE currency (MNE-001-741); `book_*` are in the functional currency. */
export interface VendorCurrencyActivity {
  currency_code: string;
  bill_count: string;
  open_count: string;
  billed: string;
  open_balance: string;
  book_billed: string;
  book_open_balance: string;
  payment_count: string;
  paid: string;
  book_paid: string;
}

/**
 * Bills and payments of one vendor, per currency, and their book values in
 * the functional currency (MNE-001-741). Never a sum across currencies: the
 * single figures (`billed`, `open_balance`, `paid`) are book values, each
 * document at the rate it was posted at (`bookAmountDueSql`, the expression of
 * the aging and of ap reconcile). Open means what ap reconcile weighs
 * (`PAYABLE_OPEN_STATUSES`): a draft never reached the ledger and is not owed.
 *
 * Two statements, as before the change (bills, payments), each grouped by
 * currency and bounded by the vendor and its entity; merged here in memory.
 * Money stays a string all the way out: a float round-trip is how an open
 * balance stops matching the control account by a cent.
 */
async function vendorActivity(vendorId: string, entityId: string): Promise<Record<string, unknown>> {
  const open = `b.status = ANY($3::text[]) AND b.amount_due > 0`;
  // LEFT JOIN from the entity: a vendor with no bills still learns its book currency.
  const bills = await query<{
    book_currency: string; currency_code: string | null; bill_count: string; open_count: string;
    billed: string | null; open_balance: string; book_billed: string | null; book_open_balance: string;
    last_bill_date: string | null;
  }>(
    `SELECT le.functional_currency AS book_currency, b.currency_code,
            COUNT(b.id)::text AS bill_count,
            COUNT(b.id) FILTER (WHERE ${open})::text AS open_count,
            SUM(b.total_amount)::text AS billed,
            COALESCE(SUM(b.amount_due) FILTER (WHERE ${open}), 0)::text AS open_balance,
            SUM(${bookAmountDueSql('b', '$2', 'b.total_amount')})::text AS book_billed,
            COALESCE(SUM(${bookAmountDueSql('b', '$2')}) FILTER (WHERE ${open}), 0)::text AS book_open_balance,
            MAX(b.bill_date)::text AS last_bill_date
       FROM legal_entities le
       LEFT JOIN bills b ON b.entity_id = le.id AND b.vendor_id = $1
      WHERE le.id = $2
      GROUP BY le.functional_currency, b.currency_code
      ORDER BY b.currency_code COLLATE "C"`,
    [vendorId, entityId, [...PAYABLE_OPEN_STATUSES]]
  );
  const payments = await query<{
    currency_code: string; payment_count: string; paid: string; book_paid: string; last_payment_date: string | null;
  }>(
    `SELECT p.currency_code,
            COUNT(*)::text AS payment_count,
            SUM(p.payment_amount)::text AS paid,
            SUM(${bookAmountDueSql('p', '$2', 'p.payment_amount')})::text AS book_paid,
            MAX(p.payment_date)::text AS last_payment_date
       FROM vendor_payments p
      WHERE p.vendor_id = $1 AND p.entity_id = $2 AND p.payment_method <> 'vendor_credit'
      GROUP BY p.currency_code
      ORDER BY p.currency_code COLLATE "C"`,
    [vendorId, entityId]
  );

  const zero = (n: Decimal.Value | null | undefined) => new Decimal(n ?? 0);
  const byCurrency = new Map<string, VendorCurrencyActivity>();
  const slot = (code: string): VendorCurrencyActivity => {
    let row = byCurrency.get(code);
    if (!row) {
      row = {
        currency_code: code, bill_count: '0', open_count: '0', billed: '0', open_balance: '0',
        book_billed: '0', book_open_balance: '0', payment_count: '0', paid: '0', book_paid: '0',
      };
      byCurrency.set(code, row);
    }
    return row;
  };
  let lastBill: string | null = null;
  let lastPayment: string | null = null;
  for (const b of bills.rows) {
    if (b.currency_code === null) continue;
    Object.assign(slot(b.currency_code.trim()), {
      bill_count: b.bill_count, open_count: b.open_count, billed: b.billed ?? '0', open_balance: b.open_balance,
      book_billed: b.book_billed ?? '0', book_open_balance: b.book_open_balance,
    });
    if (b.last_bill_date && (!lastBill || b.last_bill_date > lastBill)) lastBill = b.last_bill_date;
  }
  for (const p of payments.rows) {
    Object.assign(slot(p.currency_code.trim()), {
      payment_count: p.payment_count, paid: p.paid, book_paid: p.book_paid,
    });
    if (p.last_payment_date && (!lastPayment || p.last_payment_date > lastPayment)) lastPayment = p.last_payment_date;
  }
  const by_currency = [...byCurrency.values()].sort((a, b) => (a.currency_code < b.currency_code ? -1 : 1));
  const total = (field: keyof VendorCurrencyActivity, scale?: number): string => {
    const sum = by_currency.reduce((s, r) => s.plus(zero(r[field])), new Decimal(0));
    return scale === undefined ? sum.toFixed(0) : sum.toFixed(scale);
  };
  return {
    bill_count: total('bill_count'),
    open_count: total('open_count'),
    billed: total('book_billed', LEDGER_SCALE),
    open_balance: total('book_open_balance', LEDGER_SCALE),
    last_bill_date: lastBill,
    payment_count: total('payment_count'),
    paid: total('book_paid', LEDGER_SCALE),
    last_payment_date: lastPayment,
    book_currency: bills.rows[0]?.book_currency.trim() ?? null,
    by_currency,
  };
}

/**
 * Resolves what a person types — a vendor number, a name, or a uuid — inside
 * one entity. An ambiguous name is a conflict, never a silent first match:
 * paying the wrong "Servicios Integrales" is not a recoverable mistake.
 */
export async function resolveVendor(entityId: string, ref: string): Promise<Vendor> {
  const trimmed = ref.trim();
  if (!trimmed) throw new ValidationError('No vendor was given.', 'vendor');

  if (UUID_RE.test(trimmed)) {
    const byId = await query<Vendor>('SELECT * FROM vendors WHERE id = $1 AND entity_id = $2', [trimmed, entityId]);
    if (byId.rows.length === 0) throw new NotFoundError('Vendor', trimmed);
    return byId.rows[0];
  }

  const exact = await query<Vendor>(
    `SELECT * FROM vendors
     WHERE entity_id = $1 AND (vendor_number = $2 OR upper(company_name) = upper($2) OR upper(tax_id) = upper($2))
     ORDER BY company_name`,
    [entityId, trimmed]
  );
  if (exact.rows.length === 1) return exact.rows[0];
  if (exact.rows.length > 1) throw ambiguous(trimmed, exact.rows);

  const fuzzy = await query<Vendor>(
    `SELECT * FROM vendors WHERE entity_id = $1 AND company_name ILIKE $2 ORDER BY company_name`,
    [entityId, `%${trimmed}%`]
  );
  if (fuzzy.rows.length === 1) return fuzzy.rows[0];
  if (fuzzy.rows.length === 0) throw new NotFoundError('Vendor', trimmed);
  throw ambiguous(trimmed, fuzzy.rows);
}

function ambiguous(ref: string, rows: Vendor[]): ConflictError {
  const list = rows.slice(0, 10).map((v) => `  - ${v.vendor_number}  ${v.company_name}`).join('\n');
  return new ConflictError(
    `"${ref}" matches ${rows.length} vendors. Name one of them exactly, or use its vendor number:\n${list}`
  );
}

// ---------------------------------------------------------------
// WRITES
// ---------------------------------------------------------------

/** The DIOT identity (decision review #1516) is optional: absent or null is «not declared». */
export interface CreateVendorInput extends Partial<VendorDiotIdentity> {
  entity_id: string;
  company_name: string;
  created_by: string;
  /**
   * G3: por qué se dio de alta. Opcional —el alta de un proveedor no es un
   * acto que exija justificarse, a diferencia de `--force`— pero cuando el
   * llamador lo trae va al rastro, que es donde alguien lo va a buscar.
   */
  reason?: string | null;
  contact_name?: string | null;
  tax_id?: string | null;
  tax_id_type?: string | null;
  email?: string | null;
  phone?: string | null;
  payment_terms?: string | null;
  default_expense_account_id?: string | null;
  currency_code?: string | null;
  /**
   * Bank details at creation. The REST contract has always accepted these
   * unverified, so they stay reachable; the CLI never sends them, because a
   * bank detail that nobody verified out of band is how an invoice gets paid
   * to somebody else's account.
   */
  bank_account_number?: string | null;
  bank_routing_number?: string | null;
  clabe?: string | null;
  bank_name?: string | null;
  is_1099_vendor?: boolean;
  /**
   * #1508: the vendor supplies merchandise for resale. Its received CFDI is then
   * asked for inventory at any amount on an entity that keeps perpetual inventories,
   * and posts to cost of sales on one whose inventory method is periodic or none. Default false.
   */
  supplies_merchandise?: boolean;
}

/**
 * Decision review #1516 · the DIOT identity as it would stand after `patch`,
 * trimmed, with empty values as NULL, and checked against the 2025 layout
 * (§3.1 pairs, §5 countries). The whole identity is checked, not only the
 * fields the caller sent, so a pair can never be left half-changed.
 */
export function checkedDiotIdentity(current: Record<string, unknown>, patch: Record<string, unknown>): VendorDiotIdentity {
  const next = Object.fromEntries(
    VENDOR_DIOT_FIELDS.map((f) => [f, normalizeDiotValue(f, patch[f] !== undefined ? patch[f] : current[f])])
  ) as unknown as VendorDiotIdentity;
  const problem = diotIdentityProblem(next);
  if (problem) throw new ValidationError(problem.message, problem.field);
  return next;
}

/**
 * G3 · LAS COLUMNAS DEL ALTA QUE SÍ VAN AL RASTRO.
 *
 * Enumeradas, no un `{...row}` menos tres: el rastro de un alta se lee años
 * después, y un `SELECT *` que mañana traiga una columna nueva la publicaría
 * en la bitácora sin que nadie lo decidiera. Aquí falta a propósito todo lo
 * bancario —incluidos los blobs YA CIFRADOS—: `audit_log` es de sólo agregar
 * (033) y una CLABE que entra ahí no vuelve a salir jamás, ni rotando la
 * llave. Lo que el rastro guarda de la parte bancaria es el HECHO de si el
 * alta traía datos, que es lo que un investigador necesita saber.
 */
const VENDOR_AUDIT_FIELDS = [
  'vendor_number', 'company_name', 'contact_name', 'tax_id', 'tax_id_type',
  'is_1099_vendor', 'email', 'phone', 'payment_terms',
  'default_expense_account_id', 'currency_code', 'bank_name', 'supplies_merchandise', ...VENDOR_DIOT_FIELDS,
] as const;

function vendorParaRastro(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of VENDOR_AUDIT_FIELDS) out[f] = row[f] ?? null;
  // Of a person's number, the last four digits: what the audit row of the W-9 keeps.
  if (row.tin_last4) out.tin_last4 = row.tin_last4;
  out.bank_details_on_file = BANK_SECRET_COLUMNS.some(
    (c) => row[c] !== null && row[c] !== undefined
  );
  return out;
}

export interface CreateVendorOptions {
  /** The caller's transaction (MNE-001-1268): the vendor and its audit row go on it, so a file is loaded whole or not at all. */
  client?: pg.PoolClient;
  /** What the audit row adds of where the vendor came from. */
  auditedSource?: Record<string, unknown>;
}

export async function createVendor(
  input: CreateVendorInput,
  opts: CreateVendorOptions = {}
): Promise<Record<string, unknown>> {
  // G3: el alta y su rastro en UNA transacción. `query()` saca una conexión
  // por sentencia, así que el conteo, el INSERT y la auditoría se confirmaban
  // por separado: si el INSERT moría, quedaba un renglón de auditoría de un
  // proveedor que no existe; si moría la auditoría, quedaba el proveedor sin
  // autor. Un proveedor es a DÓNDE va el dinero —la cuenta de gasto por
  // omisión y, con `vendor bank set`, la cuenta bancaria de destino—: darlo
  // de alta sin dejar quién lo hizo es el hueco que el argumento de venta de
  // mnemosine no puede permitirse.
  const diot = checkedDiotIdentity({}, input as unknown as Record<string, unknown>);
  const classed = classedTaxId(input.tax_id, input.tax_id_type);
  const tax = taxIdColumns(classed?.taxId ?? (input.tax_id || null), classed?.taxIdType ?? (input.tax_id_type || null));
  const create = async (client: pg.PoolClient): Promise<Record<string, unknown>> => {
    await requireIdsOfEntity('accounts', [input.default_expense_account_id], input.entity_id, client);
    const vendorNumber = await nextVendorNumber(client, input.entity_id);
    // MNE-001-1180: no currency (absent or blank) is the entity's functional one, never USD.
    const currency = input.currency_code?.trim() || (await functionalCurrencyOf(client, input.entity_id));

    let result;
    try {
      result = await client.query<Vendor>(
        `INSERT INTO vendors (
          id, entity_id, vendor_number, company_name, contact_name, tax_id, tax_id_type,
          is_1099_vendor, email, phone, payment_terms, default_expense_account_id,
          currency_code, bank_account_number_encrypted, bank_routing_number_encrypted,
          clabe_encrypted, bank_name, created_by, tipo_tercero, tipo_operacion, id_fiscal_extranjero,
          pais_residencia, nacionalidad, foreign_tax_jurisdiction, supplies_merchandise, tin_encrypted, tin_last4
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING *`,
        [
          uuidv4(), input.entity_id, vendorNumber, input.company_name, input.contact_name || null,
          tax.tax_id, tax.tax_id_type, input.is_1099_vendor || false,
          input.email || null, input.phone || null, input.payment_terms || 'Net 30',
          input.default_expense_account_id || null, currency,
          input.bank_account_number ? encrypt(input.bank_account_number) : null,
          input.bank_routing_number ? encrypt(input.bank_routing_number) : null,
          input.clabe ? encrypt(input.clabe) : null, input.bank_name || null,
          input.created_by, ...VENDOR_DIOT_FIELDS.map((f) => diot[f]), input.supplies_merchandise === true,
          tax.tin_encrypted, tax.tin_last4,
        ]
      );
    } catch (err) {
      // vendor_number comes from COUNT(*), so UNIQUE(vendor_number, entity_id)
      // is reachable by two concurrent creates. Name it instead of letting a
      // 23505 surface as an unexplained failure.
      if ((err as { code?: string }).code === '23505') {
        throw new ConflictError(
          `Vendor number "${vendorNumber}" already exists in this entity. Two vendors were created at the same time; run the command again.`
        );
      }
      throw err;
    }

    const creado = result.rows[0] as unknown as Record<string, unknown>;
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, input.entity_id),
      legalEntityId: input.entity_id,
      userId: input.created_by,
      action: 'create',
      // 'vendor' en singular, como el que ya escribe `updateVendor`: dos
      // grafías para el mismo objeto parten su historial en dos.
      entityType: 'vendor',
      entityId: creado.id as string,
      oldValues: null,
      newValues: { ...vendorParaRastro(creado), ...opts.auditedSource },
      reason: input.reason ?? null,
    });
    return creado;
  };
  const row = await (opts.client ? create(opts.client) : withTransaction(create));

  return redactBankSecrets(row);
}

/**
 * The only columns a caller may change here. Bank columns are absent on
 * purpose: changing them is `vendor bank set`, a two-person irreversible
 * flow whose table does not exist yet. The tax id is absent too: its only
 * writer after the create is `setVendorTaxId`, which demands a reason.
 * The DIOT identity is here (decision review #1516): it is checked as a whole
 * against the 2025 layout before it is written.
 */
export const VENDOR_UPDATABLE_FIELDS = [
  'company_name', 'contact_name', 'email', 'phone', 'payment_terms', 'is_active', 'notes', ...VENDOR_DIOT_FIELDS,
  // #1508: whether its purchases are merchandise for resale; written with its audit row.
  'supplies_merchandise',
] as const;
export type VendorUpdatableField = (typeof VENDOR_UPDATABLE_FIELDS)[number];
export type VendorPatch = Partial<Record<VendorUpdatableField, unknown>>;

export interface VendorUpdateContext {
  userId: string;
  /**
   * Present ⇒ the change is written to audit_log (which is tenant-scoped).
   * The catalog's gap for `vendor edit` was exactly this: seven columns
   * changed with no trail of who or why.
   */
  tenantId?: string;
  reason?: string;
}

export async function updateVendor(
  id: string,
  scope: Scope,
  patch: VendorPatch,
  ctx: VendorUpdateContext
): Promise<Record<string, unknown>> {
  const fields = VENDOR_UPDATABLE_FIELDS.filter((f) => patch[f] !== undefined);
  if (fields.length === 0) {
    throw new ValidationError(
      `No updatable field given. One of: ${VENDOR_UPDATABLE_FIELDS.join(', ')}.`
    );
  }

  const row = await withTransaction(async (client) => {
    // R2: pertenencia y candado en la MISMA sentencia (scope.ts); el UPDATE
    // por id que sigue es seguro: la fila ya está probada y bloqueada.
    const beforeRow = await requireByIdInScope<Vendor>('vendors', id, scope, {
      forUpdate: true,
      client,
    });
    const values: Record<string, unknown> = { ...patch };
    if (fields.some((f) => (VENDOR_DIOT_FIELDS as readonly string[]).includes(f))) {
      const diot = checkedDiotIdentity(beforeRow as unknown as Record<string, unknown>, patch);
      for (const f of VENDOR_DIOT_FIELDS) if (patch[f] !== undefined) values[f] = diot[f];
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    for (const field of fields) {
      sets.push(`${field} = $${i++}`);
      params.push(values[field]);
    }
    sets.push('updated_at = NOW()');
    params.push(id);

    const updated = await client.query<Vendor>(
      `UPDATE vendors SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
      params
    );

    if (ctx.tenantId) {
      const previous = beforeRow as unknown as Record<string, unknown>;
      await registrarAuditoria(client, {
        tenantId: ctx.tenantId,
        legalEntityId: updated.rows[0].entity_id,
        userId: ctx.userId,
        action: 'update',
        entityType: 'vendor',
        entityId: id,
        oldValues: Object.fromEntries(fields.map((f) => [f, previous[f] ?? null])),
        newValues: Object.fromEntries(fields.map((f) => [f, values[f] ?? null])),
        reason: ctx.reason,
      });
    }
    return updated.rows[0] as unknown as Record<string, unknown>;
  });

  return redactBankSecrets(row);
}

/**
 * Sets payment terms through the parser, so what lands in the column is a
 * term something can compute a due date from. `updateVendor` still accepts
 * free text: that is the REST contract, and it is not this function.
 */
export async function setVendorTerms(
  id: string,
  scope: Scope,
  input: { terms?: string; currencyCode?: string },
  ctx: VendorUpdateContext
): Promise<{ vendor: Record<string, unknown>; terms: PaymentTerms | null }> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  let parsed: PaymentTerms | null = null;

  if (input.terms !== undefined) {
    parsed = parsePaymentTerms(input.terms);
    if (!parsed.recognized) {
      throw new ValidationError(
        `Payment terms "${input.terms}" were not understood, so no due date could ever be computed from them. ` +
          'Use "Net 30", "2/10 Net 30", or "Due on receipt".',
        'payment_terms'
      );
    }
    sets.push(`payment_terms = $${i++}`);
    params.push(parsed.normalized);
  }
  if (input.currencyCode !== undefined) {
    const code = input.currencyCode.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) {
      throw new ValidationError(`"${input.currencyCode}" is not a 3-letter ISO currency code.`, 'currency_code');
    }
    sets.push(`currency_code = $${i++}`);
    params.push(code);
  }
  if (sets.length === 0) {
    throw new ValidationError('Nothing to set: pass terms, a currency, or both.');
  }

  const vendor = await withTransaction(async (client) => {
    // R2: pertenencia y candado en la MISMA sentencia (scope.ts); el UPDATE
    // por id que sigue es seguro: la fila ya está probada y bloqueada.
    const beforeRow = await requireByIdInScope<Vendor>('vendors', id, scope, {
      forUpdate: true,
      client,
    });

    sets.push('updated_at = NOW()');
    params.push(id);
    const updated = await client.query<Vendor>(
      `UPDATE vendors SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
      params
    );

    if (ctx.tenantId) {
      const previous = beforeRow;
      await registrarAuditoria(client, {
        tenantId: ctx.tenantId,
        legalEntityId: updated.rows[0].entity_id,
        userId: ctx.userId,
        action: 'update',
        entityType: 'vendor',
        entityId: id,
        oldValues: { payment_terms: previous.payment_terms, currency_code: previous.currency_code },
        newValues: { payment_terms: updated.rows[0].payment_terms, currency_code: updated.rows[0].currency_code },
        reason: ctx.reason,
      });
    }
    return updated.rows[0] as unknown as Record<string, unknown>;
  });

  return { vendor: redactBankSecrets(vendor), terms: parsed };
}

/** What `setVendorTaxId` did, for the receipt. */
export interface VendorTaxIdChange {
  /** The vendor after the change, bank secrets redacted. */
  vendor: Record<string, unknown>;
  previous: { tax_id: string | null; tax_id_type: string | null };
  /** Which country's rule accepted the new id (`normalizeTaxId`). */
  rule: string;
  /** Documents of this vendor already in the ledger. None is rewritten: they carry `vendor_id`, not the tax id. */
  posted: { bills: number; payments: number };
}

/**
 * MNE-001-664 (#607) · Corrects the tax id of a vendor: its only writer after
 * the create. The reason is mandatory and the audit row keeps old and new,
 * because the DIOT and the Anexo 24 payment nodes read this column when they
 * are generated: a month generated again declares the new id.
 *
 * An id another vendor of the entity carries is refused. `vendors` has no
 * unique index on it, so the advisory lock keeps two corrections from both
 * passing the check. The two SAT generic RFCs identify nobody and several
 * vendors legitimately carry them.
 *
 * SECURITY: an RFC is personal data. It goes to `audit_log`, because the
 * correction has to be traceable, and nowhere else.
 */
export async function setVendorTaxId(
  id: string,
  scope: EntityScope,
  input: { taxId: string; taxIdType: TaxIdType },
  ctx: { userId: string; reason: string }
): Promise<VendorTaxIdChange> {
  const reason = (ctx.reason ?? '').trim();
  if (!reason) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.tax_id_reason_required' }, 'reason');
  }
  const checked = normalizeTaxId(input.taxId, input.taxIdType);
  const generic = checked.taxId === RFC_GENERICO_NACIONAL || checked.taxId === RFC_GENERICO_EXTRANJERO;
  // How the id is compared with what other vendors store: no spaces, hyphens or case.
  const comparable = generic ? null : checked.taxId.replace(/-/g, '');

  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `vendor-tax-id:${scope.entityId}:${checked.taxId}`,
    ]);
    const before = await requireByIdInScope<Vendor>('vendors', id, scope, { forUpdate: true, client });

    const facts = await client.query<{ taken_by: string | null; bills: number; payments: number }>(
      `SELECT (SELECT o.vendor_number FROM vendors o
                WHERE o.entity_id = $2 AND o.id <> $1
                  AND upper(regexp_replace(o.tax_id, '[[:space:]-]', '', 'g')) = $3::text
                ORDER BY o.vendor_number COLLATE "C" LIMIT 1) AS taken_by,
              (SELECT COUNT(*) FROM bills b
                WHERE b.vendor_id = $1 AND b.entity_id = $2 AND b.journal_entry_id IS NOT NULL)::int AS bills,
              (SELECT COUNT(*) FROM vendor_payments p
                WHERE p.vendor_id = $1 AND p.entity_id = $2 AND p.journal_entry_id IS NOT NULL)::int AS payments`,
      [id, scope.entityId, comparable]
    );
    const { taken_by: takenBy, bills, payments } = facts.rows[0];
    if (takenBy) {
      throw new ConflictError({
        key: 'error.RESOURCE_ALREADY_EXISTS.vendor.tax_id_taken',
        params: { taxId: checked.taxId, number: takenBy },
      });
    }
    if (before.tax_id === checked.taxId && before.tax_id_type === checked.taxIdType) {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.vendor.tax_id_unchanged', params: { taxId: checked.taxId, number: before.vendor_number } },
        'tax_id'
      );
    }

    // Invariants 3 and 4: entity, tenant and the state read under the lock, in the statement itself.
    const updated = await client.query<Vendor>(
      // An SSN or ITIN on file (MNE-001-991) gives way to the new id: never left behind.
      `UPDATE vendors SET tax_id = $4, tax_id_type = $5, tin_encrypted = NULL, tin_last4 = NULL, updated_at = NOW()
        WHERE id = $1 AND entity_id = $2
          AND entity_id IN (SELECT id FROM legal_entities WHERE tenant_id = $3)
          AND tax_id IS NOT DISTINCT FROM $6 AND tax_id_type IS NOT DISTINCT FROM $7
        RETURNING *`,
      [id, scope.entityId, scope.tenantId, checked.taxId, checked.taxIdType, before.tax_id, before.tax_id_type]
    );
    if (updated.rowCount !== 1) throw new NotFoundError('Vendor', id);

    const previous = { tax_id: before.tax_id, tax_id_type: before.tax_id_type };
    await registrarAuditoria(client, {
      tenantId: scope.tenantId,
      legalEntityId: scope.entityId,
      userId: ctx.userId,
      action: 'update',
      entityType: 'vendor',
      entityId: id,
      oldValues: previous,
      newValues: { tax_id: checked.taxId, tax_id_type: checked.taxIdType },
      reason,
    });

    return {
      vendor: redactBankSecrets(updated.rows[0] as unknown as Record<string, unknown>),
      previous,
      rule: checked.rule,
      posted: { bills, payments },
    };
  });
}
