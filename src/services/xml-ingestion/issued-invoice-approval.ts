import Decimal from 'decimal.js';
import type pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { getPolicy } from '../policy/policy-service.js';
import { nextEntityNumber } from '../../utils/sequence.js';
import { AccountingError, ValidationError } from '../../utils/errors.js';
import { decideMetodoPago } from '../accounting/iva-cash-basis.js';
import { IEPS_DUE_ROLE, IEPS_UNCOLLECTED_ROLE } from '../accounting/ieps-cash-basis.js';
import { keepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import { identityRfc } from '../ar/opening-invoices.js';
import { CFDIParser, type CFDIParsed } from './cfdi-parser.js';
import { TIPO_RELACION, extractImpuestosLocales, hasRelation, relatedUuids, thirdPartiesOf } from './cfdi-facts.js';
import { money, sumTax } from './cfdi-amounts.js';
import { standingSubstitute, substitutedChain, substitutionLinks } from './substitution-chain.js';
import type { ApprovedLine } from './pre-registration-service.js';

/** What approveDraftInternal needs back: the document the entry posts as, and how to close it. */
export interface ApprovedDraftInvoice {
  invoiceId: string;
  invoiceNumber: string;
  close(journalEntryId: string): Promise<void>;
}

/** The role of the CFDI's local taxes (ISH and other state taxes), as the check row names it. */
const LOCAL_TAX_ROLE = 'impuestos_locales_por_pagar';

/** The roles the core checks against the CFDI. A credit on any other account is revenue, and an invoice line. */
const AR_ROLES = [
  'cxc', 'banco', 'iva_trasladado', 'iva_trasladado_no_cobrado', 'isr_retenido_a_favor', 'iva_retenido_a_favor',
  'ieps_por_pagar', IEPS_UNCOLLECTED_ROLE, LOCAL_TAX_ROLE,
];

/**
 * The refusal of a PPD sale with IEPS on an entity with no account for the
 * role where that IEPS waits: one seeded before MNE-001-505, until the
 * backfill gives it 2181. Both doors say the same.
 */
export function ppdIepsWithoutRole(uuid: string, ieps: Decimal.Value): ValidationError {
  return new ValidationError({
    key: 'error.ISSUED_CFDI_PPD_IEPS',
    params: { uuid, ieps: new Decimal(ieps).toFixed(2), role: IEPS_UNCOLLECTED_ROLE },
  });
}

/** `customer create` as printed in the refusal, runnable: both values come from the XML. */
export function customerCreateCommand(name: string, rfc: string): string {
  const q = (raw: string) => `'${raw.replace(/'/g, "'\\''")}'`;
  return `mnemosine customer create --name ${q(name)} --tax-id ${q(rfc)}`;
}

/** A customer of the entity that carries the receiver's RFC; `name` is its company name, or first plus last name. */
export interface CustomerCandidate {
  id: string;
  customer_number: string;
  is_active: boolean;
  name: string | null;
}

export type CustomerChoice =
  | { customer: CustomerCandidate }
  | { none: 'no-match' | 'unnamed'; sameRfc: string[] }
  | { several: CustomerCandidate[] };

// NOTE: accents and punctuation are not folded. A miss only refuses; a fold would make «Peña» and
// «Pena» one customer, and where both exist every sale to either would be an ambiguity with no way out.
const comparableName = (name: string | null): string => (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Whose receivable the CFDI is, among `rows`: every customer of the entity with
 * the receiver's RFC, oldest first (MNE-001-523 · #671). A generic RFC
 * identifies nobody, so the CFDI's name narrows the rows first; `unnamed` is
 * that RFC with no name to match. Then active customers come before archived
 * ones, and only exactly one is an answer: two are never settled by age.
 * `sameRfc` carries up to five customer numbers under the RFC when none matches.
 */
export function chooseCustomer(rows: CustomerCandidate[], rfc: string, name: string): CustomerChoice {
  let matching = rows;
  if (identityRfc(rfc.trim().toUpperCase()) === null) {
    const wanted = comparableName(name);
    if (wanted === '') return { none: 'unnamed', sameRfc: [] };
    matching = rows.filter((r) => comparableName(r.name) === wanted);
  }
  const active = matching.filter((r) => r.is_active);
  const candidates = active.length > 0 ? active : matching;
  if (candidates.length === 1) return { customer: candidates[0] };
  if (candidates.length > 1) return { several: candidates };
  return { none: 'no-match', sameRfc: rows.slice(0, 5).map((r) => r.customer_number) };
}

/** A live invoice this CFDI would book again. */
interface TypedSale {
  number: string;
  status: string;
  date: string;
  total: string;
  /** It came in with the opening balance: `invoice void` refuses it, and what is set aside is the CFDI. */
  opening: boolean;
}

/**
 * MNE-001-1432 · The live invoices this CFDI would book again, the nearest date first: typed by hand, so with no UUID,
 * in the month of the CFDI or up to three days from it, for the same customer, currency and amount. Every sale of 1.0
 * is stamped outside the program, so its CFDI comes later.
 *
 * All of them, since a reason given for one says nothing of the next. `customerIds` is everyone with the receiver's
 * RFC: an archived duplicate may hold the typed one. `totals` is the CFDI's total, and also what it was before the
 * withholdings, which a typed invoice never subtracts. A typed line rounds its VAT to the cent and a CFDI may round
 * only the sum, so each line widens the tolerance by one cent.
 */
async function typedSalesOf(client: pg.PoolClient, sale: {
  entityId: string; customerIds: string[]; currency: string; date: Date; totals: Decimal[]; tolerance: Decimal;
}): Promise<TypedSale[]> {
  const { rows } = await client.query<TypedSale>(
    `SELECT i.invoice_number AS number, i.status, i.invoice_date::text AS date, round(i.total_amount, 2)::text AS total,
            COALESCE(je.source_type = 'opening_balance', false) AS opening
       FROM invoices i
       LEFT JOIN journal_entries je ON je.id = i.journal_entry_id AND je.entity_id = i.entity_id
      WHERE i.entity_id = $1 AND i.customer_id = ANY($2::uuid[]) AND i.currency_code = $3
        AND NULLIF(TRIM(i.cfdi_uuid), '') IS NULL AND i.status NOT IN ('void', 'cancelled')
        AND (date_trunc('month', i.invoice_date) = date_trunc('month', $4::date) OR abs(i.invoice_date - $4::date) <= 3)
        AND EXISTS (SELECT 1 FROM unnest($5::numeric[]) AS t(total)
                     WHERE abs(i.total_amount - t.total) <= GREATEST($6::numeric,
                       (SELECT count(*) FROM invoice_lines l WHERE l.invoice_id = i.id) * 0.01))
      ORDER BY abs(i.invoice_date - $4::date), i.invoice_number COLLATE "C"`,
    [sale.entityId, sale.customerIds, sale.currency, sale.date, sale.totals.map((t) => t.toFixed(2)), sale.tolerance.toFixed(2)]
  );
  return rows;
}

/** One entry line as the core reads it: the account already resolved to its id. */
export interface IssuedInvoiceLine {
  accountId: string;
  debit?: number | string | null;
  credit?: number | string | null;
  description?: string;
}

/** Who is registering: the approval of an AI draft, or a person coding the CFDI by hand. */
export type IssuedInvoiceDoor = 'draft' | 'manual';

/** What each door is told. The draft's sentences are matched by its callers' tests: do not reword them. */
const WORDING: Record<IssuedInvoiceDoor, {
  notOpen: (preRegistrationId: string) => string;
  afterCustomer: string;
  entry: string;
  afterMismatch: string;
  changed: string;
}> = {
  draft: {
    notOpen: (id) =>
      `The CFDI behind this draft (pre-registration ${id}) is no longer open: it was already ` +
      'turned into a customer invoice. Nothing was posted; reject this draft.',
    afterCustomer: 'and approve again; the draft stays pending and nothing was posted.',
    entry: 'The approved entry',
    afterMismatch: 'Nothing was posted; correct the draft and approve again.',
    changed: 'changed while the draft was being approved; everything was rolled back.',
  },
  manual: {
    notOpen: (id) =>
      `The CFDI of pre-registration ${id} is no longer open: it was already turned into a customer invoice. ` +
      'Nothing was posted.',
    afterCustomer: 'and run the command again; nothing was posted.',
    entry: 'The entry',
    afterMismatch: 'Nothing was posted; correct the lines and run the command again.',
    changed: 'changed while it was being registered; everything was rolled back.',
  },
};

/**
 * THE CUSTOMER INVOICE OF AN ISSUED CFDI (ING-3 · #320, S3; MNE-001-454).
 *
 * The receivables mirror of registrarFacturaDeBorradorAprobado, shared by the
 * two doors: the approval of an AI draft (registerInvoiceFromApprovedDraft
 * below) and a person coding the CFDI by hand. Called inside the caller's
 * transaction, before the entry posts with `sourceType: 'invoice'`, so any
 * throw rolls the whole operation back; a draft stays pending. It guarantees:
 *   - the pre-registration is an open 'invoice' whose CFDI the entity itself
 *     issued, locked and entity-scoped; a second draft of it finds nothing;
 *   - the receiver is already in the customer catalog (never created or
 *     renamed here: the XML's name only selects among existing customers), and
 *     it is exactly one customer (chooseCustomer): by RFC, or by name under a
 *     generic RFC. Two that match stop the posting;
 *   - one CFDI gives one invoice, whichever door or import wrote the first:
 *     a UUID already on an invoice of the entity that is not void or
 *     cancelled is refused, in any letter case, naming that invoice. It is a
 *     read, not a constraint: a writer that does not take this
 *     pre-registration's lock is not serialised by it;
 *   - it is not the sale a person already typed (MNE-001-1432): a live invoice
 *     with no UUID, of the same month, customer, currency and total, refuses
 *     it, unless a person says why it is another sale (hand door only);
 *   - every concept is the entity's own sale (MNE-001-1430): one billed on
 *     behalf of a third party is refused naming the third party;
 *   - the CFDI is a new sale by its relations, read from every
 *     CfdiRelacionados node of the stored XML (CFDI 4.0 admits several,
 *     cfdv40.xsd:39): one that applies an advance (TipoRelacion 07) is refused,
 *     and so is a substitute (04) of a CFDI that is still a live invoice of
 *     the entity (MNE-001-895), directly or through the entity's other nodes
 *     04 (A ← B ← C); and an original that another CFDI of the entity
 *     substitutes, unless a person rejected every one that does, which waits
 *     naming it (MNE-001-1032, substitution-chain.ts);
 *   - the CFDI is in the currency the entity keeps its books in: one in
 *     another is refused naming its currency, its TipoCambio (or that it
 *     states none) and the books', until a sale is posted converted
 *     (MNE-001-1016; the received side converts since MNE-001-894);
 *   - the entry matches the CFDI figure by figure within
 *     `cfdi_tolerancia_cuadre`. The VAT must sit in the role the MetodoPago
 *     selects: a PPD parks it in iva_trasladado_no_cobrado, which is the
 *     balance the issued REP releases through the payments gate
 *     (rep-linkage.ts resolves the invoice by its cfdi_uuid). A CFDI with no
 *     MetodoPago is a PUE sale, VAT in iva_trasladado: that is how the
 *     collection, the credit note and the IVA working paper will read the
 *     invoice, so VAT parked for it would never be released (#668);
 *   - IEPS and local taxes each sit on their own role and are checked like
 *     the VAT on every CFDI: neither is revenue, an invoice line, or part of
 *     `tax_amount`, which stays the VAT alone because the VAT release
 *     prorates it. Local taxes sit on impuestos_locales_por_pagar, read from
 *     the stored XML: they live in their own complement, outside the tax
 *     breakdown (MNE-001-521, #669);
 *   - the IEPS sits where the MetodoPago says, as the VAT does: a PUE's on
 *     ieps_por_pagar (2180), a PPD's on ieps_trasladado_no_cobrado (2181),
 *     because it is caused on collection (LIEPS art. 10) and each collection
 *     moves its share to 2180 (ieps-cash-basis.ts). An entity with no account
 *     for that role refuses a PPD with IEPS, naming the backfill (#699);
 *   - all of the above on Mexican books. On an entity that does not keep them
 *     (keepsMexicanBooks) no collection moves tax, so each tax counts on its
 *     due role and its parked role together (2120 with 2125, 2180 with
 *     2181), whatever the MetodoPago, and 2181 is never asked for
 *     (MNE-001-759).
 */
export async function registerIssuedInvoice(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    entityId: string;
    preRegistrationId: string;
    userId: string;
    description: string;
    lines: IssuedInvoiceLine[];
    door: IssuedInvoiceDoor;
    /** MNE-001-1432 · Why this sale is not the one already typed by hand; it stays in the invoice's description. */
    anotherSaleReason?: string;
  }
): Promise<ApprovedDraftInvoice> {
  const { entityId, preRegistrationId, userId } = opts;
  const wording = WORDING[opts.door];
  const locked = await client.query<Record<string, unknown>>(
    `SELECT p.*, x.cfdi_uuid AS x_cfdi_uuid, x.subtotal AS x_subtotal, COALESCE(x.descuento, 0) AS x_descuento,
            x.total AS x_total, x.metodo_pago AS x_metodo_pago, x.receptor_rfc AS x_receptor_rfc,
            x.receptor_nombre AS x_receptor_nombre, x.xml_content AS x_xml_content, x.emisor_rfc AS x_emisor_rfc,
            le.incorporation_country AS x_entity_country, le.accounting_standard AS x_entity_standard,
            le.functional_currency AS x_functional_currency
       FROM pre_registrations p
       JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
       JOIN legal_entities le ON le.id = p.entity_id AND UPPER(TRIM(le.tax_id)) = UPPER(TRIM(x.emisor_rfc))
      WHERE p.id = $1 AND p.entity_id = $2 AND p.document_type = 'invoice'
        AND p.status IN ('ready', 'draft', 'error') AND p.result_id IS NULL
      FOR UPDATE OF p`,
    [preRegistrationId, entityId]
  );
  const preReg = locked.rows[0];
  if (!preReg) {
    throw new AccountingError(
      'CFDI_ALREADY_INVOICED',
      wording.notOpen(preRegistrationId)
    );
  }
  const uuid = String(preReg.x_cfdi_uuid);
  const receiverRfc = String(preReg.x_receptor_rfc);

  // The sale cases do not read TipoRelacion: an invoice that applies an advance would post as a new sale.
  const cfdi = new CFDIParser().parse(String(preReg.x_xml_content));
  const related = { relations: cfdi.cfdiRelacionados };
  if (hasRelation(related, TIPO_RELACION.APLICACION_ANTICIPO)) {
    throw new ValidationError({ key: 'error.ISSUED_CFDI_NOT_SUPPORTED', params: { uuid, reason: 'applies_advance', detail: '' } });
  }
  // MNE-001-1430 · A concept billed on behalf of a third party is that party's sale, and its VAT that party's to pay
  // (RLIVA art. 35); the entity's own income is its commission (RMF 2.7.1.3). Splitting the invoice is not built yet.
  // A node that gives no RFC says it all the same.
  const { thirdParties = [] } = thirdPartiesOf(cfdi);
  const unnamed = cfdi.conceptos.some((c) => c.onBehalfOfUnnamed);
  if (thirdParties.length > 0 || unnamed) {
    // CONTRACT (MNE-001-1430): both doors refuse it, `cfdi post` and POST /v1/ai/drafts/:id/approve.
    const parties = thirdParties.map((p) => `${p.rfc} ${p.name ?? ''}`.trim()).join(', ');
    throw new ValidationError({ key: 'error.ISSUED_CFDI_THIRD_PARTY', params: { uuid, parties, unnamed: !unnamed ? 'no' : parties ? 'too' : 'only', id: preRegistrationId } });
  }
  // A substitute (TipoRelacion 04) of a CFDI that is still a live invoice would book the sale twice. MNE-001-1032:
  // so would one that names it through others of the entity's (A ← B ← C), and the original, unposted, after its
  // substitute. One read of the entity's nodes 04 serves both walks.
  const links = await substitutionLinks(client, entityId, String(preReg.x_emisor_rfc), String(preReg.xml_document_id));
  const chain = substitutedChain(uuid, relatedUuids(related, TIPO_RELACION.SUSTITUCION), links);
  const replaced = chain.length === 0 ? [] : (await client.query<{ invoice_number: string; status: string; cfdi_uuid: string }>(
    `SELECT invoice_number, status, cfdi_uuid FROM invoices
      WHERE entity_id = $1 AND lower(cfdi_uuid) = ANY($2::text[]) AND status NOT IN ('void', 'cancelled')
      ORDER BY array_position($2::text[], lower(cfdi_uuid)), created_at LIMIT 1`,
    [entityId, chain.map((hop) => hop.uuid)]
  )).rows;
  if (replaced.length > 0) {
    const through = chain.find((hop) => hop.uuid === replaced[0].cfdi_uuid.toLowerCase())?.through ?? [];
    const params = { uuid, invoice: replaced[0].invoice_number, status: replaced[0].status };
    throw new AccountingError('ISSUED_CFDI_SUBSTITUTES_INVOICE', through.length === 0
      ? { key: 'error.ISSUED_CFDI_SUBSTITUTES_INVOICE', params }
      : { key: 'error.ISSUED_CFDI_SUBSTITUTES_INVOICE.through', params: { ...params, substituted: replaced[0].cfdi_uuid, through: through.join(', ') } });
  }
  const substitute = standingSubstitute(uuid, links);
  if (substitute) {
    throw new AccountingError('CFDI_REQUIERE_DECISION', {
      key: 'error.CFDI_REQUIERE_DECISION.issued_substituted_by',
      params: { uuid, substitute: substitute.uuid, through: substitute.through.join(', ') || 'none', id: preRegistrationId },
    });
  }
  // MNE-001-1016 · A sale in a currency other than the books' would post its figures as they stand (USD 1,160.00
  // as MXN 1,160.00), and converting a sale is not built yet. `cfdi post` refuses it before; the draft door, here.
  const currency = typeof preReg.currency_code === 'string' ? preReg.currency_code.trim() : '';
  const functional = typeof preReg.x_functional_currency === 'string' ? preReg.x_functional_currency.trim() : '';
  if (currency !== '' && functional !== '' && currency !== functional) {
    throw new AccountingError('ISSUED_CFDI_FOREIGN_CURRENCY', {
      key: 'error.ISSUED_CFDI_FOREIGN_CURRENCY',
      params: {
        uuid, currency, functional,
        rate: new Decimal(cfdi.tipoCambio ?? 1).toString(),
        stated: cfdi.tipoCambio === undefined ? 'no' : 'yes',
      },
    });
  }

  const receiverName = typeof preReg.x_receptor_nombre === 'string' ? preReg.x_receptor_nombre : '';
  const sameRfc = await client.query<CustomerCandidate>(
    `SELECT id, customer_number, is_active,
            COALESCE(company_name, NULLIF(TRIM(CONCAT(first_name, ' ', last_name)), '')) AS name
       FROM customers WHERE entity_id = $1 AND UPPER(TRIM(tax_id)) = UPPER(TRIM($2))
      ORDER BY created_at, customer_number`,
    [entityId, receiverRfc]
  );
  const choice = chooseCustomer(sameRfc.rows, receiverRfc, receiverName);
  if ('several' in choice) {
    const active = choice.several[0].is_active;
    throw new ValidationError(
      `CFDI ${uuid} is issued to "${receiverName}" (RFC ${receiverRfc}), and ${choice.several.length} ` +
        `${active ? 'active' : 'archived'} customers of this entity match it: ` +
        `${choice.several.map((c) => c.customer_number).join(', ')}. ` +
        (active
          ? "Archive the duplicate with `mnemosine customer archive <number> --reason '<why>'` "
          : 'Restore the one it belongs to with `mnemosine customer restore <number>` ') +
        wording.afterCustomer,
      'customer_id'
    );
  }
  if ('none' in choice) {
    if (choice.none === 'unnamed') {
      throw new ValidationError(
        `CFDI ${uuid} is issued to the generic RFC ${receiverRfc} with no receiver name. A generic RFC identifies ` +
          'nobody, so the customer is matched by name, and this CFDI names nobody. Nothing was posted.',
        'customer_id'
      );
    }
    // Only a generic RFC leaves customers behind here: under a real one, any row is a candidate.
    const others = choice.sameRfc.length === 0
      ? ''
      : ` The generic RFC ${receiverRfc} identifies nobody, so the customer is matched by name; ` +
        `under that RFC and another name there are: ${choice.sameRfc.join(', ')}.`;
    throw new ValidationError(
      `CFDI ${uuid} is issued to "${receiverName}" (RFC ${receiverRfc}), who is not in this entity's customer catalog. ` +
        `Register it with \`${customerCreateCommand(receiverName, receiverRfc)}\` ${wording.afterCustomer}${others}`,
      'customer_id'
    );
  }

  const existing = await client.query<{ invoice_number: string; status: string }>(
    `SELECT invoice_number, status FROM invoices
      WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2) AND status NOT IN ('void', 'cancelled')
      ORDER BY created_at LIMIT 1`,
    [entityId, uuid]
  );
  if (existing.rows.length > 0) {
    const { invoice_number: number, status } = existing.rows[0];
    throw new AccountingError(
      'CFDI_ALREADY_INVOICED',
      `CFDI ${uuid} is already customer invoice ${number} (${status}). Nothing was posted.`,
      { cfdi_uuid: uuid, invoice_number: number }
    );
  }

  const answered = new Decimal(
    (await getPolicy({ tenantId: opts.tenantId, entityId }, 'cfdi_tolerancia_cuadre', client)).value || '0.01'
  );
  const tolerance = answered.isNegative() ? new Decimal('0.01') : answered;

  const summary = (preReg.tax_breakdown ?? {}) as Partial<CFDIParsed['impuestos']>;
  const withheld = sumTax(summary.retenciones, '001').plus(sumTax(summary.retenciones, '002'));
  const localTaxes = extractImpuestosLocales(cfdi);
  const total = money(preReg.x_total);
  // A generic RFC is many people: there, the same customer is the one of the same name.
  const receivers = identityRfc(receiverRfc.trim().toUpperCase()) === null
    ? sameRfc.rows.filter((r) => comparableName(r.name) === comparableName(choice.customer.name))
    : sameRfc.rows;
  const typed = await typedSalesOf(client, {
    entityId, customerIds: receivers.map((r) => r.id), currency: currency || 'MXN',
    date: preReg.document_date as Date, totals: [total, total.plus(withheld).plus(money(localTaxes.retenidos))], tolerance,
  });
  if (typed.length > 0 && !opts.anotherSaleReason) {
    const [only] = typed;
    const way = typed.length > 1 ? 'several' : only.opening ? 'opening' : only.status === 'draft' ? 'draft' : 'other';
    // CONTRACT (MNE-001-1432): both doors answer this code, `cfdi post` and POST /v1/ai/drafts/:id/approve.
    throw new AccountingError('ISSUED_CFDI_TYPED_INVOICE', {
      key: 'error.ISSUED_CFDI_TYPED_INVOICE',
      params: { uuid, id: preRegistrationId, way, invoice: only.number, total: total.toFixed(2), currency: currency || 'MXN' },
      lists: { invoices: { join: '; ', items: typed.map((i) => ({
        key: 'error.ISSUED_CFDI_TYPED_INVOICE.invoice' as const,
        params: { number: i.number, status: i.status, date: i.date, total: i.total, opening: i.opening ? 'yes' : 'no' },
      })) } },
    });
  }
  // The reason stays even when nothing was found: whoever gave it saw another sale.
  const description = !opts.anotherSaleReason
    ? opts.description
    : `${opts.description} · ${typed.length > 0 ? `not ${typed.map((i) => i.number).join(', ')}` : 'another sale'}: ${opts.anotherSaleReason}`;

  const roles = await client.query<{ role: string; account_id: string }>(
    `SELECT role, account_id FROM account_roles WHERE entity_id = $1 AND role = ANY($2::text[])`,
    [entityId, AR_ROLES]
  );
  const accountsOf = (...names: string[]) =>
    new Set(roles.rows.filter((r) => names.includes(r.role)).map((r) => r.account_id));
  const withRole = accountsOf(...AR_ROLES);
  // The ledger's one rule, not a copy of it. Only the CFDI is passed: the invoice born here has
  // no terms and no memo, so it is the only signal a later reader of that invoice will have.
  const method = decideMetodoPago('issued', { cfdiMetodoPago: preReg.x_metodo_pago });
  const pue = method.metodo === 'PUE';
  // MNE-001-759: on books that are not Mexican no collection moves tax, so `cfdi post` books it due
  // (cfdi-classifier.ts, `offCashBasis`); the parked role is still counted, as the received approval
  // counts any VAT account on such books. The two columns ride on the locked read above.
  const mexicanBooks = keepsMexicanBooks(preReg.x_entity_country as string | null, preReg.x_entity_standard as string | null);
  const vatRole = !mexicanBooks
    ? 'iva_trasladado or iva_trasladado_no_cobrado; books off the Mexican cash basis'
    : !pue
      ? 'iva_trasladado_no_cobrado, parked until the REP'
      : method.assumed ? 'iva_trasladado; no MetodoPago, read as PUE' : 'iva_trasladado';
  const vatRoles = !mexicanBooks
    ? ['iva_trasladado', 'iva_trasladado_no_cobrado']
    : [pue ? 'iva_trasladado' : 'iva_trasladado_no_cobrado'];
  const lines = opts.lines.map((l) => ({
    accountId: l.accountId,
    description: l.description,
    dr: money(l.debit),
    cr: money(l.credit),
  }));
  const net = (accounts: Set<string>, side: 'debit' | 'credit'): Decimal =>
    lines
      .filter((l) => accounts.has(l.accountId))
      .reduce((s, l) => s.plus(side === 'debit' ? l.dr.minus(l.cr) : l.cr.minus(l.dr)), new Decimal(0));
  const revenue = lines.filter((l) => !withRole.has(l.accountId) && l.cr.gt(0));

  const toAr = net(accountsOf('cxc'), 'debit');
  const paid = toAr.isZero() && pue && net(accountsOf('banco'), 'debit').gt(0);
  const vat = sumTax(summary.traslados, '002');
  const ieps = sumTax(summary.traslados, '003');
  const iepsRoles = !mexicanBooks ? [IEPS_DUE_ROLE, IEPS_UNCOLLECTED_ROLE] : [pue ? IEPS_DUE_ROLE : IEPS_UNCOLLECTED_ROLE];
  if (mexicanBooks && !pue && ieps.gt(0) && accountsOf(IEPS_UNCOLLECTED_ROLE).size === 0) throw ppdIepsWithoutRole(uuid, ieps);
  const figures = [
    {
      figure: paid ? 'total (debit to bank, collected PUE)' : 'total (debit to accounts receivable)',
      entry: paid ? net(accountsOf('banco'), 'debit') : toAr,
      cfdi: total,
    },
    {
      figure: `transferred VAT (${vatRole})`,
      entry: net(accountsOf(...vatRoles), 'credit'),
      cfdi: vat,
    },
    {
      figure: `transferred IEPS (${iepsRoles.join(' or ')})`,
      entry: net(accountsOf(...iepsRoles), 'credit'),
      cfdi: ieps,
    },
    {
      figure: `transferred local taxes (${LOCAL_TAX_ROLE})`,
      entry: net(accountsOf(LOCAL_TAX_ROLE), 'credit'),
      cfdi: money(localTaxes.trasladados),
    },
    {
      figure: 'withholdings by the customer (ISR + VAT)',
      entry: net(accountsOf('isr_retenido_a_favor', 'iva_retenido_a_favor'), 'debit'),
      cfdi: withheld,
    },
    {
      figure: 'subtotal minus discount (non-tax credits)',
      entry: revenue.reduce((s, l) => s.plus(l.cr), new Decimal(0)),
      cfdi: money(preReg.x_subtotal).minus(money(preReg.x_descuento)),
    },
  ];
  const mismatches = figures.filter((c) => c.entry.minus(c.cfdi).abs().gt(tolerance));
  if (mismatches.length > 0) {
    throw new AccountingError(
      'CFDI_RECONCILIATION_FAILED',
      `${wording.entry} does not match CFDI ${uuid}: ` +
        mismatches.map((c) => `${c.figure} is ${c.entry.toFixed(2)} in the entry and ${c.cfdi.toFixed(2)} in the CFDI`).join('; ') +
        `. Tolerance per figure: ${tolerance.toFixed(2)} (cfdi_tolerancia_cuadre). ${wording.afterMismatch}`,
      { cfdi_uuid: uuid, figures: mismatches.map((c) => c.figure) }
    );
  }

  const invoiceId = uuidv4();
  const invoiceNumber = await nextEntityNumber(client, entityId, 'invoice', 'INV', preReg.document_date as Date);
  await client.query(
    `INSERT INTO invoices (
       id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, exchange_rate, invoice_date, due_date,
       status, cfdi_uuid, cfdi_status, description, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'stamped',$16,$17)`,
    [
      invoiceId, entityId, invoiceNumber, choice.customer.id,
      money(preReg.x_subtotal).toFixed(2), vat.toFixed(2), total.toFixed(2),
      paid ? '0.00' : total.toFixed(2), paid ? total.toFixed(2) : '0.00',
      preReg.currency_code ?? 'MXN', preReg.exchange_rate ?? 1,
      preReg.document_date, preReg.due_date ?? preReg.document_date,
      paid ? 'paid' : 'sent', uuid, description, userId,
    ]
  );
  // One line for each credit of revenue, and no concept of the CFDI is the same line: its factor stays null and the
  // regime is the CFDI's own, which the VAT paper reads from its taxes (sale-sources.ts, MNE-001-1305).
  for (const [i, l] of revenue.entries()) {
    await client.query(
      `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price,
         revenue_account_id, line_amount, total_amount)
       VALUES ($1, $2, $3, $4, 1, $5, $6, $5, $5)`,
      [uuidv4(), invoiceId, i + 1, l.description ?? opts.description, l.cr.toFixed(2), l.accountId]
    );
  }

  return {
    invoiceId,
    invoiceNumber,
    async close(journalEntryId: string): Promise<void> {
      const linked = await client.query(
        `UPDATE invoices SET journal_entry_id = $1, updated_at = NOW()
          WHERE id = $2 AND entity_id = $3 AND journal_entry_id IS NULL`,
        [journalEntryId, invoiceId, entityId]
      );
      const closed = await client.query(
        `UPDATE pre_registrations SET
           status = 'completed', result_type = 'invoice', result_id = $1, journal_entry_id = $2,
           processed_at = NOW(), processed_by = $3, error_message = NULL,
           approval_status = CASE WHEN requires_approval THEN 'approved' ELSE approval_status END,
           approved_by = CASE WHEN requires_approval THEN $3::uuid ELSE approved_by END,
           approved_at = CASE WHEN requires_approval THEN NOW() ELSE approved_at END
          WHERE id = $4 AND entity_id = $5 AND status IN ('ready', 'draft', 'error') AND result_id IS NULL`,
        [invoiceId, journalEntryId, userId, preRegistrationId, entityId]
      );
      const processed = await client.query(
        `UPDATE xml_documents SET processing_status = 'completed'
          WHERE id = $1 AND entity_id = $2 AND processing_status IS DISTINCT FROM 'completed'`,
        [preReg.xml_document_id, entityId]
      );
      if (linked.rowCount !== 1 || closed.rowCount !== 1 || processed.rowCount !== 1) {
        throw new AccountingError(
          'CFDI_ALREADY_INVOICED',
          `CFDI ${uuid} ${wording.changed}`
        );
      }
    },
  };
}

/**
 * The draft door of registerIssuedInvoice: the approval of an AI draft, whose
 * lines name their accounts by code.
 */
export function registerInvoiceFromApprovedDraft(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    entityId: string;
    preRegistrationId: string;
    approvedLines: ApprovedLine[];
    approvedDescription: string;
    accountIdByCode: Map<string, string>;
    userId: string;
  }
): Promise<ApprovedDraftInvoice> {
  return registerIssuedInvoice(client, {
    tenantId: opts.tenantId,
    entityId: opts.entityId,
    preRegistrationId: opts.preRegistrationId,
    userId: opts.userId,
    description: opts.approvedDescription,
    lines: opts.approvedLines.map((l) => ({
      accountId: opts.accountIdByCode.get(l.account_code) as string,
      debit: l.debit,
      credit: l.credit,
      description: l.description,
    })),
    door: 'draft',
  });
}
