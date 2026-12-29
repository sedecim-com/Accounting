import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { CFDIParser, type CFDIParsed } from './cfdi-parser.js';
import { TIPO_RELACION, billedConcepts, extractFacts, hasRelation, relatedUuids, type CfdiFacts } from './cfdi-facts.js';
import { matchCase, type AccountRole, type CfdiCase } from './cfdi-taxonomy.js';
import {
  billedSubtotal, decisionsFor, getDecision, isBarBill, lawFigure, lawFiguresNeeded, mealLinesBesideOthers, mealTakes, partInside, partOutside, restaurantShare, RESTAURANT_MEAL, DEFAULT_THRESHOLDS, FOOD_TO_CONFIRM, purchasesToCostOfSales, LAW_KEYS,
  RESTAURANT_SPLIT,
  type DecisionPoint, type LawFigureName, type LawFigures, type PolicyThresholds,
} from './cfdi-decisions.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../jurisdiction/legal-parameters.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import type { TranslationKey } from '../../i18n/index.js';
import { convertirImporte } from '../fx/conversion.js';
import { reclassRoles } from '../accounting/iva-cash-basis.js';
import { IEPS_DUE_ROLE, IEPS_UNCOLLECTED_ROLE } from '../accounting/ieps-cash-basis.js';
import { RECEIVED_IEPS_CREDITABLE_ROLE, RECEIVED_IEPS_PENDING_ROLE } from '../accounting/ieps-roles.js';
import {
  borderFreightNotice, inseparableIsrFinding, isrOfRent, isUnwithheldProfessionalFees, settleWithholding, substituteCfdiFinding,
  unwithheldFeesPolicyOf, withholdingByLaw, withholdingMismatchPolicyOf, withholdingQualifierOf,
  WITHHOLDING_MISMATCH_POLICIES, type LegalParameterReader,
} from './withholding-law.js';
import { answeredRole } from './decision-answers.js';
import { assertBorderRateInForce, type BorderRateReader, type BorderRegionDeclaration } from '../jurisdiction/border-region.js';

// ============================================================
// CFDI CLASSIFIER
// Joins the three pieces: facts → taxonomy case → concrete
// entry, making the missing decisions explicit.
// It writes nothing: it returns the verdict so the caller
// decides (post, propose a draft, or ask).
// ============================================================

export interface ProposedLine {
  role: AccountRole;
  accountCode: string | null;
  accountName: string | null;
  debit: number | null;
  credit: number | null;
  description: string;
  /**
   * MNE-001-908: the shares of the document's concepts this expense line carries,
   * each a rate (the deductible share of a restaurant meal). The posting plan opens
   * the line by concept at its share. A concept in none, or no share at all, is carried whole.
   * `amount` is what the line carries of each share's concepts; the rest of the line is of the others.
   * MNE-001-1435: `lines` are the line numbers the share is of; null, every one.
   */
  conceptShares?: Array<{ share: string; lines: number[] | null; amount: string }>;
  /**
   * MNE-001-1056: the VAT of the CFDI this expense line carries in its debit,
   * before any share of it, on an entity whose purchase tax is cost. The
   * posting plan opens the line by concept with each concept's own VAT.
   */
  vatInCost?: string;
  /**
   * MNE-001-494: the IEPS of the CFDI this expense line carries in its debit,
   * before any share of it, when the panel's IEPS treatment makes it cost. The
   * posting plan opens the line by concept with each concept's own IEPS.
   */
  iepsInCost?: string;
}

export interface PendingDecision {
  id: string;
  severity: DecisionPoint['severity'];
  question: string;
  context: string;
  options: Array<{ value: string; label: string; labelKey?: TranslationKey }>;
  default?: string;
  topic: string;
  basis?: string;
}

export type Verdict =
  /** Ready to post: there is a case, accounts, and no blocking decisions. */
  | 'ready'
  /** Blocking decisions or role mappings still need to be resolved. */
  | 'needs_input'
  /** Generates no journal entry by design (transfer, informational). */
  | 'no_posting'
  /** Cannot be recorded (foreign, unstamped, unbalanced). */
  | 'blocked';

export interface Classification {
  facts: CfdiFacts;
  case: CfdiCase | null;
  verdict: Verdict;
  reason: string;
  lines: ProposedLine[];
  decisions: PendingDecision[];
  /** Roles without a configured account in the entity. */
  missingRoles: AccountRole[];
  /** MNE-001-1435: the decisions answered about concepts that come to 0.00: their answer is followed with no line. */
  answeredOnNothing?: string[];
  /** Prior documents that must be linked (payments, credit notes). */
  linkage: Array<{ uuid: string; amount: number }>;
  warnings: string[];
}

const parser = new CFDIParser();

/** The question whose expense answer takes an advance to the expense case (MNE-001-1002). */
const ADVANCE_OR_EXPENSE = 'anticipo_o_gasto';

/**
 * MNE-001-494 · The question the panel's IEPS treatment key answers. The answer
 * places the IEPS line alone: answered creditable, it keeps the role the
 * taxonomy debits it to, the pending one until it is paid (MNE-001-496);
 * answered cost, or with no answer, it joins the expense line (LIEPS art. 4:
 * only a taxpayer of the tax credits it). It never moves the expense line, so
 * `resolveRoleOverride` skips it.
 */
const IEPS_TREATMENT = 'ieps_acreditable';

/** Key of a qualified mapping in the role map: `isr_retenido_por_pagar:lease`. */
export const qualifiedRole = (role: string, qualifier: string): string => `${role}:${qualifier}`;

/** Role → account map for the entity (account_roles table), qualified variants included. */
async function loadRoleMap(entityId: string): Promise<Map<string, { code: string; name: string }>> {
  const r = await query<{ role: string; qualifier: string | null; code: string; name: string }>(
    `SELECT ar.role, ar.qualifier, a.code, a.name
     FROM account_roles ar JOIN accounts a ON a.id = ar.account_id
     WHERE ar.entity_id = $1`,
    [entityId]
  );
  return new Map(r.rows.map((x) => [
    x.qualifier == null ? x.role : qualifiedRole(x.role, x.qualifier),
    { code: x.code, name: x.name },
  ]));
}

/**
 * MNE-001-326 · The figures of the LISR this CFDI's questions need, read on its date
 * (one read per figure, none when no question needs one). A figure with no row in
 * force refuses the CFDI by key, naming the parameter and the command that loads it:
 * the question is never asked, or skipped, against a number nobody loaded.
 */
async function readLawFigures(
  names: readonly LawFigureName[],
  onDate: string,
  read: LegalParameterReader
): Promise<LawFigures> {
  const law: LawFigures = {};
  for (const name of names) {
    try {
      const row = await read(LAW_KEYS[name], onDate);
      law[name] = { value: row.value, key: row.key, effectiveFrom: row.effectiveFrom, sourceUrl: row.sourceUrl };
    } catch (err) {
      throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
    }
  }
  return law;
}

export interface ClassifyOptions {
  entityId: string;
  entityRfc: string;
  /** Already-known answers: { decisionId: chosenValue }. */
  answers?: Record<string, string>;
  /** If the issuer does not exist as a vendor, the decision is added. */
  vendorExists?: boolean;
  /** Whether the fiscal period for the CFDI date is open. */
  periodOpen?: boolean;
  /** CFDI status at the SAT, if validated. */
  satStatus?: 'vigente' | 'cancelado' | 'no_encontrado' | 'sin_validar';
  roleMap?: Map<string, { code: string; name: string }>;
  /**
   * MNE-001-742: `false` when the caller has read that the entity does not keep
   * Mexican books (`keepsMexicanBooks`). No payment releases VAT on those books,
   * so the VAT a received CFDI would park is posted to the role a payment would
   * release it to. MNE-001-759: the same on a sale, whose VAT and IEPS no
   * collection moves there (`offCashBasis`). Absent, the taxonomy's roles are
   * used as written.
   */
  cashBasisVat?: boolean;
  /**
   * MNE-001-1056: `true` when the caller has read that the entity's purchase
   * tax is cost (`purchaseTaxIsCost`: an entity of the United States). The VAT
   * of a received CFDI is then not recovered: it joins the expense line, as
   * `bill approve` puts sales tax into the cost of a bill's lines, and no line
   * asks a creditable-tax role. Absent, the VAT keeps its role.
   */
  purchaseTaxIsCost?: boolean;
  /** Policy-resolved thresholds; without them the defaults are used. */
  thresholds?: PolicyThresholds;
  /** Where the withholding rates are read; Postgres' `legal_parameters` by default. */
  readLegalParameter?: LegalParameterReader;
  /** MNE-001-894: the currency the entity keeps its books in. Absent, MXN. */
  functionalCurrency?: string;
  /**
   * MNE-001-894, part 2: the rate the door converts a received CFDI in another currency at, and the
   * answer of `received_cfdi_exchange_rate` that chose it. Absent, such a CFDI is held.
   */
  foreignRate?: { rate: string; basis: string };
  /** MNE-001-999: the live bill a received invoice substitutes (TipoRelacion 04), as the door found it. Absent, none. */
  substitutedBill?: SubstitutedBill;
  /** MNE-001-1027: the UUID of a received invoice that substitutes this one (its node 04 names it), as the door found it. */
  substitutedBy?: string;
  /** MNE-001-922: the border region the entity declared, as the door read it. Absent or null, none declared. */
  borderRegion?: BorderRegionDeclaration | null;
  /** MNE-001-922: where the rows of the 8 % are read; Postgres' `legal_parameters` by default. */
  readBorderRate?: BorderRateReader;
  /**
   * #1508: `true` when the door read that the issuer is a vendor marked as a
   * supplier of merchandise for resale. On perpetual inventories the inventory
   * question is asked whatever the amount; on direct-cost books the expense line
   * posts to cost of sales. Absent, neither.
   */
  merchandiseVendor?: boolean;
}

/** What the door read of a received invoice's substitutions, for the classifier's hold. */
export type ReceivedRelation = Pick<ClassifyOptions, 'substitutedBill' | 'substitutedBy'>;

/** MNE-001-999: the ids of the two holds on a received invoice for what its CfdiRelacionados say. */
export const RECEIVED_SUBSTITUTES_LIVE_BILL = 'received_substitutes_live_bill';
export const RECEIVED_APPLIES_ADVANCE = 'received_applies_advance';
/** MNE-001-1027: the id of the hold on a received invoice that a later one substitutes. */
export const RECEIVED_SUBSTITUTED_BY = 'received_substituted_by';

/** A bill still live in the books whose CFDI a received invoice says it substitutes. */
export interface SubstitutedBill {
  uuid: string;
  billNumber: string;
  status: string;
  /** MNE-001-1032: the CFDIs between this invoice and the bill's, along the chain of nodes 04; empty when it names it. */
  through?: string[];
}

/**
 * MNE-001-999 (#1073) · A received invoice (type I) is the purchase again when
 * it substitutes a CFDI whose bill is still live (TipoRelacion 04), and is not
 * the whole purchase when it applies an advance already paid (07): posting
 * either as it stands books the purchase twice. Both are held with no option:
 * neither is answered for one CFDI. The first is released by voiding the bill
 * it substitutes; the second waits for the door that applies a vendor advance
 * (MNE-001-898). Whether a bill is live is the door's read, so it comes in.
 * MNE-001-1027: an invoice that a later one of the same issuer substitutes is
 * cancelled at the SAT, and its substitute is the purchase: held too, after
 * the 04 of its own and before the 07, naming the substitute. Released by
 * rejecting one of the two; which CFDI names it is also the door's read.
 */
function receivedRelationHold(f: CfdiFacts, { substitutedBill: substituted, substitutedBy }: ReceivedRelation): PendingDecision | null {
  if (f.tipo !== 'I' || f.direction !== 'recibido') return null;
  const hold = { severity: 'blocking' as const, context: `${f.emisorNombre} · ${f.total.toFixed(2)} ${f.moneda}`, options: [] };
  if (substituted) {
    return {
      ...hold,
      id: RECEIVED_SUBSTITUTES_LIVE_BILL,
      question:
        `This invoice substitutes (TipoRelacion 04)${substituted.through?.length ? `, through CFDI ${substituted.through.join(', ')},` : ''} ` +
        `CFDI ${substituted.uuid}, which is bill ${substituted.billNumber}, ` +
        `still ${substituted.status}: posting it would record the purchase twice. Void that bill first ` +
        `(\`mnemosine bill void ${substituted.billNumber} --reason <text>\`) and run this CFDI again.`,
      topic: `${RECEIVED_SUBSTITUTES_LIVE_BILL}:${substituted.uuid}`,
      basis: 'CFF art. 29-A; Anexo 20, c_TipoRelacion 04',
    };
  }
  if (substitutedBy) {
    return {
      ...hold,
      id: RECEIVED_SUBSTITUTED_BY,
      question:
        `This invoice was substituted (TipoRelacion 04) by CFDI ${substitutedBy}, of the same issuer: the substitute is the ` +
        'purchase, and posting this one too would record it twice. Reject this CFDI, or reject its substitute and run this one again.',
      topic: `${RECEIVED_SUBSTITUTED_BY}:${substitutedBy}`,
      basis: 'CFF art. 29-A; Anexo 20, c_TipoRelacion 04',
    };
  }
  if (!hasRelation(f, TIPO_RELACION.APLICACION_ANTICIPO)) return null;
  const advances = relatedUuids(f, TIPO_RELACION.APLICACION_ANTICIPO);
  return {
    ...hold,
    id: RECEIVED_APPLIES_ADVANCE,
    question:
      `This invoice applies an advance (TipoRelacion 07) of CFDI ${advances.join(', ')}: posting it whole would record ` +
      'again what the advance already paid. The application of a vendor advance has no door yet (a pending task), so it waits.',
    topic: `${RECEIVED_APPLIES_ADVANCE}:${f.emisorRfc}`,
    basis: 'Anexo 20, c_TipoRelacion 07',
  };
}

/** MNE-001-894: the id of the hold on a received CFDI whose currency is not the entity's. */
export const RECEIVED_FOREIGN_CURRENCY = 'received_foreign_currency';

/**
 * MNE-001-894 (#1073) · What a CFDI in another currency is told: its figures
 * are its own currency's, and the classifier converts none (NIF B-15). A
 * received one is held on a decision the firm answers in the panel
 * (`received_cfdi_exchange_rate`), not per document: its options name the two
 * rates the door can convert it at.
 */
function foreignCurrencyHold(f: CfdiFacts, functional: string): { stated: string; decision: PendingDecision } {
  const rate = f.exchangeRateMissing ? 'that states no exchange rate (TipoCambio)' : `at an exchange rate of ${new Decimal(f.tipoCambio).toString()}`;
  const stated = `CFDI in ${f.moneda} ${rate}, and the books are kept in ${functional}`;
  return {
    stated,
    decision: {
      id: RECEIVED_FOREIGN_CURRENCY,
      severity: 'blocking',
      question: `${stated}. At which exchange rate is it recorded? The firm answers received_cfdi_exchange_rate in the panel.`,
      context:
        `${f.emisorNombre} · ${f.total.toFixed(2)} ${f.moneda}. Posting its figures as they stand would record ` +
        `${f.moneda} as ${functional}, so it is not posted until the firm chooses the rate.`,
      options: [
        { value: 'document_rate', label: "The CFDI's own TipoCambio" },
        { value: 'published_rate', label: "The published rate of fuente_tipo_cambio for the CFDI's date" },
      ],
      topic: 'received_cfdi_exchange_rate',
      basis: 'NIF B-15',
    },
  };
}

/**
 * Where the tax a CFDI would park goes on books that do not keep Mexican ones,
 * by parked role. The pairs are the ones a vendor payment and a collection
 * reclassify (iva-cash-basis.ts, ieps-cash-basis.ts), so the bill and invoice
 * doors, the credit note and this one agree on where the tax of such books
 * sits: MNE-001-742 for a purchase, MNE-001-759 for a sale, MNE-001-496 for
 * the IEPS of a purchase.
 */
function offCashBasis(): Map<AccountRole, { role: AccountRole; description: string }> {
  const received = reclassRoles('received');
  const issued = reclassRoles('issued');
  return new Map([
    [received.from, { role: received.to, description: 'Creditable tax on the purchase (books off the Mexican cash basis)' }],
    [issued.from, { role: issued.to, description: 'Tax on the sale (books off the Mexican cash basis)' }],
    [RECEIVED_IEPS_PENDING_ROLE, { role: RECEIVED_IEPS_CREDITABLE_ROLE, description: 'IEPS on the purchase (books off the Mexican cash basis)' }],
    [IEPS_UNCOLLECTED_ROLE, { role: IEPS_DUE_ROLE, description: 'IEPS on the sale (books off the Mexican cash basis)' }],
  ]);
}

export async function classifyXml(xml: string, opts: ClassifyOptions): Promise<Classification> {
  const parsed: CFDIParsed = parser.parse(xml);
  return classifyParsed(parsed, opts);
}

export async function classifyParsed(
  parsed: CFDIParsed,
  opts: ClassifyOptions
): Promise<Classification> {
  const facts = extractFacts(parsed, opts.entityRfc);
  // MNE-001-1002 · An advance answered as an expense (the service was already received) is
  // no advance: it is the expense case its payment method names, whose expense line
  // the answer lands on and whose IVA parks as any expense's. The advance case has
  // no expense line, so the door held the answer it could not follow. The question
  // stays among the case's decisions, so the answer counts as a person's (answeredRole).
  const advanceAnsweredExpense = facts.esAnticipo && opts.answers?.[ADVANCE_OR_EXPENSE] === 'gasto';
  const matched = (advanceAnsweredExpense ? matchCase({ ...facts, esAnticipo: false }) : matchCase(facts)) ?? null;
  const roleMap = opts.roleMap ?? (await loadRoleMap(opts.entityId));
  const warnings: string[] = [];

  // ── Arithmetic integrity: if the CFDI does not balance with itself, the
  // journal entry will not balance either. Better to stop it here with the reason.
  const suma = new Decimal(facts.subtotal)
    .minus(facts.descuento)
    .plus(facts.ivaTrasladado16)
    .plus(facts.ivaTrasladado8)
    .plus(facts.iepsTrasladado)
    .plus(facts.impuestosLocalesTrasladados)
    .minus(facts.isrRetenido)
    .minus(facts.ivaRetenido)
    .minus(facts.impuestosLocalesRetenidos);
  if (suma.minus(facts.total).abs().greaterThan('0.05') && facts.tipo !== 'P') {
    return blocked(
      facts, matched,
      `The CFDI does not balance: subtotal − discount + taxes = ${suma.toFixed(2)} but the total says ` +
        `${facts.total.toFixed(2)}. A tax complement may not have been read.`
    );
  }

  if (!matched) {
    return blocked(facts, null, `No rule exists for a CFDI of type "${facts.tipo}" ${facts.direction}.`);
  }
  if (matched.posting === null) {
    const isBlock = matched.priority >= 999 || facts.direction === 'ajeno';
    return {
      facts, case: matched,
      verdict: isBlock ? 'blocked' : 'no_posting',
      reason: matched.notes,
      lines: [], decisions: [], missingRoles: [], linkage: [], warnings,
    };
  }

  // ── MNE-001-999: a received invoice that substitutes a live bill, or applies an advance, is proposed no entry.
  const related = receivedRelationHold(facts, opts);
  if (related) {
    return { ...blocked(facts, matched, related.question), verdict: 'needs_input', decisions: [related] };
  }

  // ── MNE-001-894: a received CFDI in a currency other than the entity's is
  // proposed no entry; an issued one keeps its proposal with a notice that is true.
  const functional = opts.functionalCurrency ?? 'MXN';
  const foreign = facts.moneda !== 'XXX' && facts.moneda !== functional ? foreignCurrencyHold(facts, functional) : null;
  const notConverted = foreign && `${foreign.stated}: the amounts of this CFDI are in ${facts.moneda} and are NOT converted to ${functional}.`;
  if (foreign && notConverted && facts.direction === 'recibido' && !opts.foreignRate) {
    return {
      ...blocked(facts, matched, foreign.decision.context), verdict: 'needs_input',
      decisions: [foreign.decision], warnings: [notConverted],
    };
  }

  // ── MNE-001-148: professional fees that declare no ISR withheld follow the
  // firm's `fees_without_withholding`. By default nothing is proposed and the
  // CFDI waits for a substitute that declares the withholding.
  const feesPolicy = isUnwithheldProfessionalFees(facts)
    ? unwithheldFeesPolicyOf(opts.thresholds?.unwithheldFees)
    : undefined;
  if (feesPolicy) facts.feesWithoutWithholding = feesPolicy;
  if (feesPolicy === 'request_substitute_cfdi') {
    return { ...blocked(facts, matched, substituteCfdiFinding(facts)), verdict: 'needs_input' };
  }

  // ── Withholdings the entity owes by law (MNE-001-056): the rates come from
  // `legal_parameters`, and a missing rate fails closed instead of booking none.
  const readLaw: LegalParameterReader = opts.readLegalParameter ?? ((key, onDate) => legalParameterAt('MX', key, onDate));
  const law = await withholdingByLaw(
    facts,
    readLaw,
    feesPolicy === 'withhold_by_law' ? 'professional_fees' : undefined
  );
  const answers = opts.answers ?? {};
  // The firm's answer, whether or not this CFDI differs from the law: the VAT withheld moves no ISR between accounts.
  const recordedAsIssued = withholdingMismatchPolicyOf(answers.withholding_mismatch) === 'record_as_issued';
  let heldForReview: string | null = null;
  let mismatchQuestion: PendingDecision | null = null;
  if (law) {
    const settled = settleWithholding(facts, law);
    facts.withholdingDue = settled.due;
    // MNE-001-057: a CFDI whose withholding differs from the law's follows
    // `withholding_mismatch`, the firm's answer to the question below. It is
    // said by name, never as an entry that merely fails to balance, and the
    // CFDI, a third party's, is never corrected.
    const onMismatch = feesPolicy ? null : withholdingMismatchPolicyOf(answers.withholding_mismatch);
    if (settled.mismatch && onMismatch === 'record_as_issued') {
      delete facts.withholdingDue;
      facts.withholdingMismatch = onMismatch;
      warnings.push(
        `${settled.mismatch.replace(/ The law's amounts are booked and the entry is held: .*$/, '')} ` +
          'Recorded as declared by policy withholding_mismatch=record_as_issued: the payer is jointly ' +
          'liable for the difference (CFF 26-I), the expense may not be deductible (LISR 27-V), and the ' +
          `close checklist lists it. ${law.basis}.`
      );
    } else if (settled.mismatch) {
      warnings.push(settled.mismatch);
    }
    if (feesPolicy === 'withhold_by_law') {
      heldForReview =
        'Professional fees with no ISR withheld declared, held for review by policy ' +
        `fees_without_withholding=withhold_by_law. ${settled.mismatch ?? law.basis}`;
    } else if (settled.mismatch && onMismatch === 'request_substitute_cfdi') {
      return {
        ...blocked(facts, matched,
          `${settled.mismatch} Policy withholding_mismatch=request_substitute_cfdi: ask the vendor for a ` +
            'substitute CFDI; nothing was written to the ledger.'),
        verdict: 'needs_input',
      };
    } else if (settled.mismatch && onMismatch === 'withhold_by_law') {
      heldForReview = `Held for review by policy withholding_mismatch=withhold_by_law. ${settled.mismatch}`;
    } else if (settled.mismatch && onMismatch === null) {
      heldForReview = settled.mismatch;
      mismatchQuestion = withholdingMismatchQuestion(facts, settled.mismatch);
    }
  }
  const borderFreight = await borderFreightNotice(facts, readLaw);
  if (borderFreight) warnings.push(borderFreight);
  if (feesPolicy === 'record_as_issued') {
    warnings.push(
      'Professional fees from an individual (regime 612) recorded as issued, with no ISR withheld, by ' +
        'policy fees_without_withholding=record_as_issued: the expense may not be deductible (LISR 27-V) ' +
        'and the close checklist lists it.'
    );
  }

  // ── MNE-001-1030: the cash limit of LISR 27-III is in MXN. A received cash CFDI in another
  // currency is measured at the rate its door converts it at, when that rate is to MXN;
  // with none, the cash question is asked rather than judged on a total in another currency.
  if (foreign && opts.foreignRate && functional === 'MXN' && facts.direction === 'recibido' && facts.pagadoEnEfectivo) {
    facts.totalInMxn = {
      amount: convertirImporte(new Decimal(facts.total).toString(), opts.foreignRate.rate, 'MXN'),
      rate: opts.foreignRate.rate,
      basis: opts.foreignRate.basis,
    };
  }

  // ── MNE-001-1058: the panel's thresholds meet a received CFDI the door converts in the
  // books' currency, at that same rate; the door passes them in that currency.
  if (foreign && opts.foreignRate && facts.direction === 'recibido') {
    const { rate, basis } = opts.foreignRate;
    facts.subtotalInBooks = { amount: convertirImporte(new Decimal(billedSubtotal(facts)).toString(), rate, functional), currency: functional, rate, basis };
  }

  // ── MNE-001-922: VAT at 8 % exists only while the border decrees grant it, on the CFDI's date.
  if (facts.ivaTrasladado8 > 0 && facts.direction !== 'ajeno') {
    await assertBorderRateInForce(
      { direction: facts.direction, date: toCalendarDate(facts.fecha) }, opts.borderRegion, opts.readBorderRate
    );
  }

  // ── #1508: the door's read of the vendor rides on the facts, as the questions read them.
  if (opts.merchandiseVendor === true && facts.direction === 'recibido') facts.vendorSuppliesMerchandise = true;

  // ── Decisions applicable given the facts + those from external context
  const effectiveThresholds = opts.thresholds ?? DEFAULT_THRESHOLDS;
  const caseDecisions = [...(matched.decisions ?? []), ...(advanceAnsweredExpense ? [ADVANCE_OR_EXPENSE] : [])];
  const lisr = await readLawFigures(
    lawFiguresNeeded(facts, caseDecisions, answers),
    toCalendarDate(facts.fecha),
    opts.readLegalParameter ?? ((key, onDate) => legalParameterAt('MX', key, onDate))
  );
  const points: DecisionPoint[] = decisionsFor(facts, effectiveThresholds, lisr, caseDecisions);
  if (opts.vendorExists === false && facts.direction === 'recibido') {
    const d = getDecision('proveedor_nuevo');
    if (d) points.push(d);
  }
  if (opts.periodOpen === false) {
    const d = getDecision('periodo_cerrado');
    if (d) points.push(d);
  }
  if (opts.satStatus === 'cancelado') {
    const d = getDecision('cfdi_cancelado');
    if (d) points.push(d);
  }
  if (opts.satStatus === 'sin_validar' || opts.satStatus === undefined) {
    warnings.push('The CFDI has not been validated against the SAT: its current status is unknown.');
  }

  const pending: PendingDecision[] = points
    .filter((d) => !(d.id in answers))
    .map((d) => ({
      id: d.id,
      severity: d.severity,
      question: d.question,
      // Los umbrales efectivos viajan al contexto y no sólo a `applies`: la
      // cifra que decide si la pregunta se hace es parte de la pregunta.
      context: d.context(facts, effectiveThresholds, lisr),
      // F02 · lleva_inventarios (E1.3): solo el literal 'perpetuos' habilita
      // la opción de inventario — un despacho a costo directo no puede
      // acabar con compras capitalizadas en 1140 por un click distraído.
      options: d.options
        .filter(
          (o) =>
            !(d.id === 'gasto_vs_activo' && o.value === 'inventario' &&
              effectiveThresholds.inventoryPolicy !== 'perpetuos')
        )
        .map((o) => ({ value: o.value, label: o.label, ...(o.labelKey ? { labelKey: o.labelKey } : {}) })),
      default: d.default,
      topic: d.topic(facts),
      basis: d.basis,
    }));

  if (mismatchQuestion) pending.push(mismatchQuestion);

  // ── An answer can change the role of the expense line. MNE-001-1004: every answer a
  // person gave for this CFDI counts, whatever the order of the questions; the firm's
  // panel answers apply, first one first, only when none of them names a role. A
  // combination no entry follows moves nothing: the door holds it (decision-answers.ts).
  const roleOf = (answered: DecisionPoint[]) => answeredRole(
    Object.fromEntries(answered.filter((d) => d.id in answers).map((d) => [d.id, answers[d.id]])),
    effectiveThresholds.capitalizedNotDeductible
  );
  // MNE-001-1435 · «Non-deductible», the firm's for restaurant meals or a person's for the rest of the food, moves
  // the concepts its question is about and not the hotel night billed beside them: those are cut to nothing below.
  // Every concept answered so is the whole CFDI, and the answer names the role of the expense as any other.
  // A question whose only concepts were given away moves nothing, whatever its answer: it is left out of all that follows.
  const asked = ([RESTAURANT_MEAL, FOOD_TO_CONFIRM] as const)
    .filter((id) => points.some((d) => d.id === id))
    .map((id) => ({ id, lines: mealLinesBesideOthers(facts, id) }));
  const meals = asked.filter((m) => m.lines?.length !== 0);
  const aboutNothing = new Set<string>(asked.filter((m) => m.lines?.length === 0).map((m) => m.id));
  const moving = points.filter((d) => !aboutNothing.has(d.id));
  const refusedMeals = meals.filter((m) => answers[m.id] === 'no_deducible');
  const refusedWhole =
    refusedMeals.some((m) => m.lines === null) ||
    refusedMeals.reduce((n, m) => n + (m.lines?.length ?? 0), 0) === billedConcepts(facts.concepts ?? []).length;
  const mealsApart = new Set<string>(refusedWhole ? [] : refusedMeals.map((m) => m.id));
  const beside = moving.filter((d) => !mealsApart.has(d.id));
  const together = roleOf(moving);
  const besideRole = roleOf(beside);
  // An asset, an advance or a third party's answered beside it keeps judging both answers together.
  const byDocument =
    'combination' in together || 'combination' in besideRole || (besideRole.role !== null && besideRole.role !== 'gasto') ? together : besideRole;
  // CONTRACT (MNE-001-1435): «an expense, and not an asset» says what the purchase is, not that it is deducted: a CFDI
  // that is all of it a meal answered non-deductible stays so, with its VAT and no credit, whoever kept it as an expense.
  const answeredOverride =
    'combination' in byDocument ? null
      : refusedMeals.length > 0 && refusedWhole && byDocument.role === 'gasto' ? 'gasto_no_deducible'
        : ((byDocument.role as AccountRole | null) ?? resolveRoleOverride(beside, answers));
  // Decision review #1507 · A bar is never deductible (LISR art. 28 fr. XX): its expense,
  // with its VAT, goes to the non-deductible role whatever answer kept it as an expense.
  // An answer that makes it something else (an asset, an advance, a third party's) keeps
  // its road, and a combination no entry follows is still held by the door.
  const barBill = isBarBill(facts) && !('combination' in byDocument) && (answeredOverride === null || answeredOverride === 'gasto');
  // #1508 · On periodic or direct-cost books (the inventory key) a purchase from a vendor that
  // supplies merchandise for resale is cost of sales (LISR art. 39; Anexo 24, 501), not 6100. Only
  // while no answer names a role: what a person answered for this CFDI is what posts. A meal
  // is never merchandise, and keeps its split; a bar bill goes to the non-deductible role.
  const directCost =
    answeredOverride === null && !('combination' in byDocument) && facts.vendorSuppliesMerchandise === true &&
    purchasesToCostOfSales(effectiveThresholds.inventoryPolicy) && !points.some((d) => d.id === RESTAURANT_MEAL) && mealsApart.size === 0 && !barBill;
  const roleOverride: AccountRole | null = barBill ? 'gasto_no_deducible' : directCost ? 'costo_ventas' : answeredOverride;
  if (barBill) {
    warnings.push(
      'Bar consumption (c_ClaveProdServ 90101502) is never deductible (LISR art. 28 fr. XX: «En ningún caso los consumos ' +
        'en bares serán deducibles»): the CFDI, with its VAT, which is not creditable (LIVA art. 5o. fr. I), posts to the ' +
        'non-deductible expense. If it also bills a restaurant meal, ask the vendor for a separate CFDI for the meal.'
    );
  }
  // An asset or an inventory answered non-deductible, under `vat_to_non_deductible_expense`:
  // the purchase keeps its price and its IVA, not creditable (LIVA art. 5o. fr. I), is one
  // debit to the non-deductible expense, as the split meal's below.
  // MNE-001-1056: on an entity whose purchase tax is cost the VAT is cost of the purchase, whatever the answer.
  const vatIntoCost = opts.purchaseTaxIsCost === true && facts.direction === 'recibido';
  const vatApart = 'vatToNonDeductible' in byDocument && !vatIntoCost;

  // MNE-001-906 · The IVA of an expense that is not deductible is not creditable
  // (LIVA art. 5o. fr. I). When an answer sends the expense line to the
  // non-deductible role, the IVA the CFDI transfers joins that line and no line
  // reaches an IVA role: one debit, as the AP door's draft moves both
  // (cash-deductibility.ts). Withholdings, IEPS and local taxes keep their lines.
  // MNE-001-1056: the same on an entity whose purchase tax is cost, where the
  // VAT is no credit at all: it joins the expense line, whichever role an answer
  // gives that line, and a meal under split_85 splits it with the line.
  // MNE-001-1003: the same when the third-party question is answered with the
  // receivable, the only answer that gives the expense line the receivable role.
  // The expense is the third party's, not the entity's deduction, so its IVA is
  // not the entity's to credit (LIVA art. 5o. fr. I, quoted in payables.md: only
  // the outlays the taxpayer may deduct for income tax are strictly indispensable):
  // the third party owes the whole CFDI.
  const thirdPartyReceivable = roleOverride === 'cxc_terceros';
  const receivedVat = reclassRoles('received');
  const isReceivedVat = (t: (typeof matched.posting)[number]): boolean =>
    t.side === 'debit' && (t.role === receivedVat.from || t.role === receivedVat.to);
  const vatWithExpense =
    (roleOverride === 'gasto_no_deducible' || thirdPartyReceivable || vatIntoCost) && matched.posting.some((t) => t.role === 'gasto')
      ? matched.posting.filter(isReceivedVat).reduce((sum, t) => sum.plus(t.amount(facts)), new Decimal(0))
      : null;

  // MNE-001-494 · A received IEPS is creditable only to a taxpayer of the tax, once paid (LIEPS art. 4,
  // fr. I and V); whether the entity is one is the panel's IEPS treatment key, cost by default. Answered
  // cost, or unanswered, the IEPS is cost of the purchase: it joins the expense line, whatever role an
  // answer gives that line, and the plan opens it by concept with each concept's IEPS. Answered
  // creditable, its own line keeps the pending IEPS role. Books off the Mexican ones keep a line of its
  // own on the creditable role (`offCashBasis`): no payment releases an IEPS there.
  const isReceivedIeps = (t: (typeof matched.posting)[number]): boolean => t.side === 'debit' && t.role === RECEIVED_IEPS_PENDING_ROLE;
  const iepsWithExpense =
    facts.direction === 'recibido' && opts.cashBasisVat !== false && answers[IEPS_TREATMENT] !== 'acreditable' &&
    matched.posting.some((t) => t.role === 'gasto')
      ? matched.posting.filter(isReceivedIeps).reduce((sum, t) => sum.plus(t.amount(facts)), new Decimal(0))
      : null;

  // MNE-001-908 · A restaurant meal under split_85 (the firm's answer, or the
  // panel's default while unanswered) keeps on the expense and on the IVA only the
  // deductible share of LISR art. 28 fr. XX, the row of the CFDI's date; the rest
  // of both goes to the non-deductible expense in one debit, since the IVA of the
  // non-deductible share is not creditable (LIVA art. 5o. fr. I: IVA is creditable
  // in the proportion in which the expense is deductible). Each share is cut at the
  // cent and the rest is the difference, so the parts add up to the CFDI exactly.
  // Another answer that moves the expense wins: no split. Decision review #1507: food
  // that is not a restaurant meal by its key is split only on a person's split_85.
  // CONTRACT (MNE-001-1435): only the meal's concepts are cut, each question's by its own answer, with their own discount
  // and taxes; what is billed beside them stays whole. Answered non-deductible, a meal keeps nothing.
  const mealAnswer = (id: string): string | undefined =>
    answers[id] ?? (id === RESTAURANT_MEAL ? effectiveThresholds.restaurantPolicy : undefined);
  const cuts = roleOverride === null || roleOverride === 'gasto'
    ? meals.flatMap(({ id, lines: of }) =>
        mealAnswer(id) === RESTAURANT_SPLIT
          ? [{ id, share: lawFigure(lisr, 'restaurantRate').value, lines: of }]
          : mealsApart.has(id) ? [{ id, share: '0', lines: of }] : [])
    : [];
  // What the meal of each question takes out of the entry's lines.
  const takenByMeal = new Map(cuts.map((cut) => [cut.id, new Decimal(0)]));
  const mealRates = [...new Set(cuts.map((c) => c.share))].join(' and ');
  // The non-deductible debit apart from the expense line: the split meal's, or the IVA under `vatApart`.
  let notDeductibleApart = new Decimal(0);

  const lines: ProposedLine[] = [];
  const missingRoles: AccountRole[] = [];
  const unparked = opts.cashBasisVat === false ? offCashBasis() : null;
  for (const t of matched.posting) {
    if (vatWithExpense && isReceivedVat(t)) continue;
    if (iepsWithExpense && isReceivedIeps(t)) continue;
    if (vatApart && isReceivedVat(t)) {
      notDeductibleApart = notDeductibleApart.plus(t.amount(facts));
      continue;
    }
    const withItsVat = vatWithExpense !== null && t.role === 'gasto';
    const withItsIeps = iepsWithExpense !== null && iepsWithExpense.greaterThan(0) && t.role === 'gasto';
    let amount = new Decimal(t.amount(facts))
      .plus(withItsVat ? vatWithExpense : 0)
      .plus(withItsIeps ? iepsWithExpense : 0)
      .toNumber();
    const split = cuts.length > 0 && (t.role === 'gasto' || isReceivedVat(t));
    const keptOf: string[] = [];
    if (split) {
      // At the cent before it is cut, so the shares of every amount add up to the CFDI.
      amount = round2(amount);
      let whole = new Decimal(amount);
      let kept = new Decimal(0);
      const taken: number[] = [];
      for (const cut of cuts) {
        taken.push(...(cut.lines ?? []));
        const ofLine = (part: ReturnType<typeof partOutside>) => (t.role !== 'gasto'
          ? part.vat
          : part.net.plus(withItsVat ? part.vat : 0).plus(withItsIeps ? part.ieps : 0));
        const meal = cut.lines === null
          ? whole
          : mealTakes(whole, ofLine(partInside(facts, cut.lines)), ofLine(partOutside(facts, taken)));
        whole = whole.minus(meal);
        takenByMeal.set(cut.id, (takenByMeal.get(cut.id) as Decimal).plus(meal));
        keptOf.push(restaurantShare(meal, cut.share).toFixed(2));
        kept = kept.plus(keptOf[keptOf.length - 1]);
      }
      const deductible = whole.plus(kept);
      notDeductibleApart = notDeductibleApart.plus(new Decimal(amount).minus(deductible));
      amount = deductible.toNumber();
    }
    if (t.omitIfZero && Math.abs(amount) < 0.005) continue;
    const released = unparked?.get(t.role);
    const role = t.role === 'gasto' && roleOverride ? roleOverride : released ? released.role : t.role;
    // MNE-001-147: ISR withheld on a lease has its own mapping when the
    // withholding layout splits it (withholding-accounts.ts); otherwise the
    // default one.
    const isIsr = role === 'isr_retenido_por_pagar';
    const mixedIsr = isIsr ? law?.mixedIsr : undefined;
    const withheldOn = mixedIsr ? 'lease' : isIsr ? withholdingQualifierOf(facts) : null;
    const accountOn = (qualifier: string | null) => (qualifier ? roleMap.get(qualifiedRole(role, qualifier)) : undefined) ?? roleMap.get(role);
    let acct = accountOn(withheldOn);
    // CONTRACT (MNE-001-1397): rent billed beside something else credits each account its own ISR, or the CFDI waits.
    const ofTheRest = mixedIsr && accountOn(mixedIsr.rest);
    if (mixedIsr && acct?.code !== ofTheRest?.code) {
      const ofRent = isrOfRent(facts, mixedIsr, amount, recordedAsIssued);
      if (ofRent === null) {
        heldForReview ??= inseparableIsrFinding(mixedIsr, amount);
      } else if (ofRent < amount) {
        if (ofRent > 0) {
          lines.push({
            role, accountCode: acct?.code ?? null, accountName: acct?.name ?? null, debit: null, credit: round2(ofRent),
            description: `${t.description}, on the rent of real estate`,
          });
        }
        acct = ofTheRest;
        amount = new Decimal(amount).minus(ofRent).toNumber();
      }
    }
    if (!acct) missingRoles.push(role);
    lines.push({
      role,
      accountCode: acct?.code ?? null,
      accountName: acct?.name ?? null,
      debit: t.side === 'debit' ? round2(amount) : null,
      credit: t.side === 'credit' ? round2(amount) : null,
      description: (split && t.role === 'gasto'
        ? cuts[0].lines === null
          ? `Deductible share of the meal, ${mealRates} (LISR art. 28 fr. XX)`
          : `${t.description}, with only the deductible share of its meal, ${mealRates} (LISR art. 28 fr. XX)`
        : withItsVat
          ? vatIntoCost
            ? 'Purchase with its VAT, which this entity does not recover: it is cost of the purchase'
            : thirdPartyReceivable
              ? 'Owed by the third party it was billed on behalf of, with its VAT, which is not this entity\'s to credit (LIVA art. 5-I)'
              : 'Non-deductible expense with its VAT, which is not creditable (LIVA art. 5-I)'
          : directCost && t.role === 'gasto'
            ? `Merchandise purchase to cost of sales (lleva_inventarios = ${effectiveThresholds.inventoryPolicy})`
            : released ? released.description : t.description) +
        (withItsIeps ? '; its IEPS is cost (tratamiento_ieps, LIEPS art. 4)' : ''),
      ...(split && t.role === 'gasto' ? { conceptShares: cuts.map(({ share, lines: of }, k) => ({ share, lines: of, amount: keptOf[k] })) } : {}),
      ...(withItsVat && vatIntoCost ? { vatInCost: vatWithExpense.toFixed(2) } : {}),
      ...(withItsIeps ? { iepsInCost: iepsWithExpense.toFixed(2) } : {}),
    });
  }
  if ((cuts.length > 0 || vatApart) && notDeductibleApart.greaterThan(0)) {
    const acct = roleMap.get('gasto_no_deducible');
    if (!acct) missingRoles.push('gasto_no_deducible');
    const firstCredit = lines.findIndex((l) => l.credit !== null);
    lines.splice(firstCredit < 0 ? lines.length : firstCredit, 0, {
      role: 'gasto_no_deducible',
      accountCode: acct?.code ?? null,
      accountName: acct?.name ?? null,
      debit: round2(notDeductibleApart.toNumber()),
      credit: null,
      description: vatApart
        ? 'VAT of a purchase answered non-deductible, which is not creditable (LIVA art. 5o. fr. I)'
        : 'Non-deductible share of the meal with its VAT, which is not creditable (LISR art. 28 fr. XX; LIVA art. 5o. fr. I)',
    });
  }
  if (vatApart) {
    warnings.push(
      `Answered ${roleOverride} and non-deductible: its VAT, ${notDeductibleApart.toFixed(2)}, is not creditable (LIVA art. 5o. fr. I) ` +
        'and posts to the non-deductible expense by policy capitalized_purchase_not_deductible=vat_to_non_deductible_expense. ' +
        'The purchase itself is not deductible either (LISR art. 27 fr. III), and nothing records that on the asset card or the ' +
        'inventory yet: its tax depreciation, or its cost when sold, must not be deducted.'
    );
  }

  // ── The proposed entry must balance
  const debits = lines.reduce((s, l) => s.plus(l.debit ?? 0), new Decimal(0));
  const credits = lines.reduce((s, l) => s.plus(l.credit ?? 0), new Decimal(0));
  if (!debits.equals(credits)) {
    warnings.push(
      `The proposed entry does not balance: debits ${debits.toFixed(2)} vs credits ${credits.toFixed(2)}.`
    );
  }
  if (foreign && notConverted) {
    warnings.push(
      facts.direction === 'recibido' && opts.foreignRate
        ? `${foreign.stated}: its entry is posted converted to ${functional} at ${opts.foreignRate.rate} ` +
          `(received_cfdi_exchange_rate = ${opts.foreignRate.basis}), each line with its amount in ${facts.moneda}.`
        : notConverted
    );
  }
  // Capitalizar sin depreciar sobrevalúa el activo y deja sin tomar una deducción, mes a mes. El
  // asiento no da de alta el activo: el aviso viaja con el documento y nombra el paso que falta.
  if (lines.some((l) => l.role === 'activo_fijo')) {
    warnings.push(
      'Capitalized as a fixed asset: the amount is booked to the fixed-asset account, but the asset ' +
        'is NOT registered on its own. Register it with `mnemosine asset create --capitalized yes ' +
        '--source-entry <this entry>`; `mnemosine depreciation run` then takes it every month. ' +
        'Without the asset there is no depreciation and no deduction.'
    );
  }
  // Diferir sin calendario deja el gasto fuera del resultado y el importe
  // parado en un activo para siempre: es el mismo defecto que el de arriba,
  // sin el consuelo de que al menos el bien exista. Hasta D1a NADA devengaba
  // la 1160, así que este aviso no se podía dar; ahora el paso que falta tiene
  // nombre y se dice con el documento delante, cuando el asiento de origen
  // todavía se sabe cuál es.
  if (lines.some((l) => l.role === 'gasto_anticipado')) {
    warnings.push(
      'Deferred to prepaid expenses: the amount is booked to the prepaid-expenses account (1160), ' +
        'but NO schedule accrues it on its own. Register it with `mnemosine prepaid create ' +
        '--origin cfdi --source-entry <this entry> --start <date> --end <date>` and post it month ' +
        'by month with `mnemosine prepaid run`. Without the schedule the expense never reaches ' +
        'the income statement and the asset stays on the balance sheet for good.'
    );
  }
  if (facts.importeExento > 0) {
    warnings.push(
      `Includes ${facts.importeExento.toFixed(2)} of EXEMPT items: that amount generates no ` +
        `creditable VAT (different from the 0% rate).`
    );
  }

  // At the cent, as the entry is.
  const answeredOnNothing = [
    ...cuts.map((cut) => cut.id).filter((id) => mealsApart.has(id) && takenByMeal.get(id)?.toDecimalPlaces(2).isZero()),
    ...[...aboutNothing].filter((id) => id in answers),
  ];

  const hasBlocking = pending.some((p) => p.severity === 'blocking');
  const verdict: Verdict =
    hasBlocking || missingRoles.length > 0 || !debits.equals(credits) || heldForReview !== null
      ? 'needs_input'
      : 'ready';

  return {
    facts,
    case: matched,
    verdict,
    reason:
      verdict === 'ready'
        ? matched.label
        : missingRoles.length > 0
          ? `Missing accounts for roles: ${[...new Set(missingRoles)].join(', ')}`
          : (heldForReview ??
            `Requires a decision: ${pending.filter((p) => p.severity === 'blocking').map((p) => p.id).join(', ')}`),
    lines,
    decisions: pending,
    missingRoles: [...new Set(missingRoles)],
    ...(answeredOnNothing.length > 0 ? { answeredOnNothing } : {}),
    linkage: matched.requiresLinkage
      ? facts.docsRelacionados.length > 0
        ? facts.docsRelacionados.map((d) => ({ uuid: d.uuid, amount: d.impPagado }))
        : relatedUuids(facts).map((u) => ({ uuid: u, amount: facts.total }))
      : [],
    warnings,
  };
}

const MISMATCH_LABELS: Readonly<Record<(typeof WITHHOLDING_MISMATCH_POLICIES)[number], string>> = {
  request_substitute_cfdi: 'Hold it and ask the vendor for a substitute CFDI',
  withhold_by_law: "Book the law's withholding and hold the entry for review",
  record_as_issued: 'Record it as declared, with a warning in the close checklist',
};

/**
 * MNE-001-057: the question a withholding discrepancy leaves to the accountant.
 * Its options are the panel key's, and the firm's answer to
 * `withholding_mismatch` answers it (pre-registration-service.ts).
 */
function withholdingMismatchQuestion(f: CfdiFacts, mismatch: string): PendingDecision {
  return {
    id: 'withholding_mismatch',
    severity: 'blocking',
    question:
      `The withholdings declared by ${f.emisorRfc} differ from the ones the law requires. ` +
      'What happens to this CFDI? The answer of the panel key withholding_mismatch applies to every such CFDI.',
    context: mismatch,
    options: WITHHOLDING_MISMATCH_POLICIES.map((value) => ({ value, label: MISMATCH_LABELS[value] })),
    default: 'request_substitute_cfdi',
    topic: `withholding_mismatch:${f.emisorRfc}`,
    basis: 'LISR 106, 113-J, 116; LIVA 1-A; RLIVA 3; CFF 26-I (the payer is jointly liable)',
  };
}

/** If a decision's answer implies another account role, that one wins. */
function resolveRoleOverride(
  points: DecisionPoint[],
  answers: Record<string, string>
): AccountRole | null {
  for (const d of points) {
    // MNE-001-494: the IEPS answer places the IEPS line, never the expense line.
    if (d.id === IEPS_TREATMENT) continue;
    const answer = answers[d.id];
    if (!answer) continue;
    const opt = d.options.find((o) => o.value === answer);
    if (opt?.role && !opt.keepsRoute) return opt.role as AccountRole;
  }
  return null;
}

function blocked(facts: CfdiFacts, matched: CfdiCase | null, reason: string): Classification {
  return {
    facts, case: matched, verdict: 'blocked', reason,
    lines: [], decisions: [], missingRoles: [], linkage: [], warnings: [],
  };
}

function round2(n: number): number {
  return new Decimal(n).toDecimalPlaces(2).toNumber();
}

export { extractFacts } from './cfdi-facts.js';
export { CASES, matchCase } from './cfdi-taxonomy.js';
export { DECISIONS } from './cfdi-decisions.js';
