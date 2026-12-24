import Decimal from 'decimal.js';
import type { LegalParameterInForce } from '../jurisdiction/legal-parameters.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import type { CfdiFacts, ConceptVat } from './cfdi-facts.js';
import { isServiceKey, keyedOperationOf, type KeyedOperation } from './withholding-families.js';

// ============================================================
// WITHHOLDINGS ON FEES AND LEASES, FROM THE LAW (#309, MNE-001-056)
//
// A legal entity that pays an individual for professional services (LISR 106)
// or for the use of real estate (LISR 116) withholds 10 % of ISR, and two
// thirds of the VAT transferred to it (LIVA 1-A, RLIVA 3-I). The rates live in
// `legal_parameters` (migration 129) and are read on the CFDI date.
//
// WHICH CASE, FROM THE CFDI ITSELF: the receiver is a legal entity (a
// 12-character RFC), the issuer an individual (13). Regime 606 is a lease.
// Regime 612 covers both business and professional activity, and only the
// professional one is withheld on; the CFDI says which by declaring an ISR
// withholding. A 612 invoice for professional services that declares none is
// MNE-001-148's case, below: the firm's `fees_without_withholding` policy
// decides what happens to it.
//
// FREIGHT AND RESICO (MNE-001-057). A legal entity that receives land freight
// of goods withholds 4 % of the consideration as VAT, whoever the carrier is
// (LIVA 1-A II c, RLIVA 3-II). A legal entity that pays an individual in the
// simplified regime (RESICO, 626) withholds 1.25 % of ISR on whatever it pays
// for, goods, services or rent (LISR 113-J), and two thirds of the VAT when it
// is an independent personal service or the use of goods (LIVA 1-A II a). A
// CFDI whose declared withholdings differ from these follows the firm's
// `withholding_mismatch` policy, below; the CFDI is a third party's and is
// never corrected.
//
// Freight VAT is withheld only on VAT actually transferred: zero-rated
// international freight (LIVA 29-V) has none to withhold, and the withholding
// never exceeds what the carrier charged. Freight at the 8 % border rate is
// not computed, because the texts do not settle it (#1465, MNE-001-1201):
// RLIVA 3-II sets 4 % of the consideration, and RMF 2026 rule 11.9.3 fr. IV
// sends a CFDI at that rate to the withholding rate left after the 50 %
// credit, with no figure for freight (both quoted in
// src/ai/docs/mexico-cfdi.md). Its declared figures stand, and
// `borderFreightNotice` names both rules and what each would give.
//
// THE OTHER OPERATIONS OF LIVA 1-A II (#1524, MNE-001-1313). The VAT is
// withheld concept by concept, each told by its product key
// (withholding-families.ts):
//   - the lease of movable goods (a) and the commission (d) of an individual,
//     in RESICO or not: two thirds (RLIVA 3-I). A commission is withheld on
//     although it is an act of commerce: the SAT's answer 20 in the minutes of
//     its third joint meeting of 2022 says so in terms;
//   - waste bought for the payer's industry or trade (b), whoever sells it: the
//     whole VAT, since RLIVA 3 does not reduce it. What it is bought for is not
//     in the CFDI, so the classifier asks (`SCRAP_USE`);
//   - freight billed next to other services (loading): 4 % of the freight alone.
//     RLIVA 3-II has the carrier document apart what it charges besides the
//     freight. Next to goods it is not computed: what a seller charges besides
//     the price is part of the value of the sale (LIVA 12), and the CFDI does
//     not say whether its issuer sells or carries. `freightWithGoodsNotice`
//     says so and the declared figures stand.
// None of the three adds ISR: LISR 106 speaks of professional services and
// LISR 116 of real estate, so only RESICO's 1.25 % reaches them (LISR 113-J).
// Goods of a foreign resident (LIVA 1-A III) come with no CFDI: not told here.
// ============================================================

export const WITHHOLDING_KEYS = {
  professionalFeesIsr: 'income_tax.withholding.professional_fees_rate',
  leaseIsr: 'income_tax.withholding.lease_rate',
  vatThirds: 'vat.withholding.individual_thirds',
  freightVat: 'vat.withholding.freight_rate',
  resicoIsr: 'income_tax.withholding.resico_rate',
} as const;

export type WithholdingCase =
  | 'professional_fees' | 'lease' | 'freight' | 'resico' | 'movable_lease' | 'commission' | 'scrap';

const RESICO_REGIME = '626';

/** The operations of LIVA 1-A II on which no article read withholds ISR, but for RESICO's. */
const NO_ISR_OPERATIONS: readonly (KeyedOperation | null)[] = ['land_freight', 'movable_lease', 'commission', 'scrap'];

const everyConceptIs = (f: CfdiFacts, operations: readonly (KeyedOperation | null)[]): boolean =>
  f.clavesProdServ.length > 0 && f.clavesProdServ.every((k) => operations.includes(keyedOperationOf(k)));
const someConceptIs = (f: CfdiFacts, operation: KeyedOperation): boolean =>
  f.clavesProdServ.some((k) => keyedOperationOf(k) === operation);

/** A CFDI on which its receiver, a legal entity, may have to withhold. */
const legalEntityReceives = (f: CfdiFacts): boolean =>
  f.direction === 'recibido' && f.tipo === 'I' && f.receptorRfc.length === 12;
const fromIndividual = (f: CfdiFacts): boolean => f.emisorRfc.length === 13;

/** An individual in RESICO: its ISR is withheld 1.25 % by a legal entity that pays it (LISR 113-J). */
const isResicoIndividual = (f: CfdiFacts): boolean => fromIndividual(f) && f.issuerRegime === RESICO_REGIME;

/** Land freight with nothing but services beside it. Next to a good, or a key that says nothing, it is not told. */
const hasFreightService = (f: CfdiFacts): boolean =>
  someConceptIs(f, 'land_freight') && f.clavesProdServ.every(isServiceKey);

const freightConceptsOf = (f: CfdiFacts): ConceptVat[] =>
  (f.concepts ?? []).filter((c) => keyedOperationOf(c.key) === 'land_freight');

/** Reads one Mexican legal parameter on a date; fails closed like `legalParameterAt`. */
export type LegalParameterReader = (key: string, onDate: string) => Promise<LegalParameterInForce>;

export interface WithholdingByLaw {
  case: WithholdingCase;
  isr: number;
  iva: number;
  /** The rows the figures came from, to be quoted next to them. */
  basis: string;
}

/** Land freight at the 8 % border rate: the texts do not settle its withholding (see above). */
export function isBorderRateFreight(f: CfdiFacts): boolean {
  return hasFreightService(f) && freightConceptsOf(f).some((c) => c.vat8 > 0);
}

/** The consideration of the concepts that carry VAT: zero-rated and exempt ones are not in the base of the freight withholding. */
const taxedConsideration = (concepts: readonly ConceptVat[]): Decimal =>
  concepts.filter((c) => c.vat16 + c.vat8 > 0).reduce((sum, c) => sum.plus(c.amount), new Decimal(0));

/**
 * MNE-001-1201 · What a legal entity is told of received land freight at the 8 % border rate: what the carrier
 * declares, the two rules and the amount each reading gives. Null for any other CFDI. The rate is the law's row.
 */
export async function borderFreightNotice(f: CfdiFacts, read: LegalParameterReader): Promise<string | null> {
  if (!isBorderRateFreight(f) || !legalEntityReceives(f)) return null;
  const law = await read(WITHHOLDING_KEYS.freightVat, toCalendarDate(f.fecha));
  const freight = freightConceptsOf(f);
  const taxed = taxedConsideration(freight);
  const full = taxed.times(law.value);
  // Only the consideration at 8 % takes the halved reading; a leg at 16 % keeps the whole rate.
  const at8 = Decimal.min(taxed, freight.reduce((sum, c) => sum.plus(c.vat8), new Decimal(0)).div('0.08'));
  const halved = full.minus(at8.times(law.value).div(2));
  const percent = new Decimal(law.value).times(100).toString();
  return (
    `Land freight at the 8 % border VAT rate: the VAT withheld the carrier declares (${f.ivaRetenido.toFixed(2)}) is booked unchecked, ` +
    `because the texts do not settle it. RLIVA art. 3 fr. II sets ${percent} % of the consideration, ${full.toFixed(2)} on ${taxed.toFixed(2)}; ` +
    'RMF 2026 rule 11.9.3 fr. IV has a CFDI at this rate state the withholding rate that corresponds once the 50 % credit is applied, ' +
    `with no figure for freight: halved it would be ${halved.toFixed(2)}. Settle it with the carrier before paying. ` +
    `${law.key} = ${law.value} (${law.sourceUrl}).`
  );
}

/**
 * MNE-001-1313 · What a legal entity is told of land freight billed next to goods: whether it is part of the sale
 * or a carrier's service is not in the CFDI, so nothing is computed. Null for any other CFDI.
 */
export function freightWithGoodsNotice(f: CfdiFacts): string | null {
  if (!legalEntityReceives(f) || !someConceptIs(f, 'land_freight') || hasFreightService(f)) return null;
  const taxed = taxedConsideration(freightConceptsOf(f));
  if (taxed.isZero()) return null;
  return (
    `Land freight of ${taxed.toFixed(2)} billed next to goods: no withholding is computed on it and what the CFDI declares ` +
    `(VAT withheld ${f.ivaRetenido.toFixed(2)}) is booked. Charged by the seller, it is part of the value of the sale (LIVA art. 12); ` +
    'if the issuer carries the goods for you as a service, the VAT is withheld on the freight (LIVA art. 1o.-A fr. II c), RLIVA art. 3 fr. II).'
  );
}

/**
 * The account qualifier of the ISR withheld (withholding-accounts.ts): a
 * RESICO individual's real-estate lease is a lease (grouping code 216.03)
 * even though its rate is 113-J's; anything else RESICO withholds falls back
 * to the default mapping, as the layout declares.
 */
export function withholdingQualifierOf(f: CfdiFacts): WithholdingCase | null {
  const which = withholdingCaseOf(f);
  return which === 'resico' && everyConceptIs(f, ['real_estate_lease']) ? 'lease' : which;
}

/**
 * The case that names a CFDI's withholding: what its ISR follows, or, with no
 * ISR to withhold, the first operation whose VAT is. The VAT itself is told
 * concept by concept in `withholdingByLaw`.
 */
export function withholdingCaseOf(f: CfdiFacts, scrapForBusiness = true): WithholdingCase | null {
  if (!legalEntityReceives(f)) return null;
  // Freight first: it is withheld whoever the carrier is, individual or not.
  if (isBorderRateFreight(f)) return null;
  if (everyConceptIs(f, ['land_freight'])) return 'freight';
  if (fromIndividual(f)) {
    if (f.issuerRegime === RESICO_REGIME) return 'resico';
    if (!everyConceptIs(f, NO_ISR_OPERATIONS)) {
      if (f.issuerRegime === '606') return 'lease';
      if (f.issuerRegime === '612' && f.isrRetenido > 0) return 'professional_fees';
    }
  }
  if (hasFreightService(f)) return 'freight';
  if (scrapForBusiness && someConceptIs(f, 'scrap')) return 'scrap';
  if (fromIndividual(f) && someConceptIs(f, 'movable_lease')) return 'movable_lease';
  if (fromIndividual(f) && someConceptIs(f, 'commission')) return 'commission';
  return null;
}

/** A purchase of waste that carries VAT: whether it is withheld depends on what it is bought for (LIVA 1-A II b). */
export const isScrapPurchase = (f: CfdiFacts): boolean =>
  (f.concepts ?? []).some((c) => keyedOperationOf(c.key) === 'scrap' && c.vat16 + c.vat8 > 0) && legalEntityReceives(f);

// ── MNE-001-148 · PROFESSIONAL FEES THAT DECLARE NO ISR WITHHELD ──
//
// Regime 612 also sells goods, and a purchase of goods is never withheld on,
// so the case is told from the c_ClaveProdServ of EVERY concept, and
// conservatively: only families of the catalog that are liberal professions
// count, and a CFDI with one concept outside them (a good, a lease, freight,
// construction, a software licence) is not flagged. Missing a real fee leaves
// the CFDI booked as declared, as before this task; flagging a purchase of
// goods would hold a legitimate invoice. The advance key 84111506 sits in the
// accounting family and is excluded: an advance may be for goods.
//
// The full c_ClaveProdServ catalog is not in the repo yet: these are family
// prefixes, the same device as the fixed-asset and restaurant prefixes of
// cfdi-decisions.ts.
const PROFESSIONAL_SERVICE_PREFIXES = [
  '8010', // management advisory (consulting)
  '8012', // legal services
  '8110', // professional engineering
  '811115', // software or hardware engineering
  '811116', // computer programmers
  '8411', // accounting, audit and tax
  '8512', // medical practice
];

export const UNWITHHELD_FEES_POLICIES = ['request_substitute_cfdi', 'withhold_by_law', 'record_as_issued'] as const;
export type UnwithheldFeesPolicy = (typeof UNWITHHELD_FEES_POLICIES)[number];

/** A 612 CFDI to a legal entity, all professional services, with no ISR withheld declared. */
export function isUnwithheldProfessionalFees(f: CfdiFacts): boolean {
  if (f.direction !== 'recibido' || f.tipo !== 'I' || f.esAnticipo) return false;
  if (f.receptorRfc.length !== 12 || f.emisorRfc.length !== 13 || f.issuerRegime !== '612') return false;
  if (f.isrRetenido > 0) return false;
  return (
    f.clavesProdServ.length > 0 &&
    f.clavesProdServ.every((k) => PROFESSIONAL_SERVICE_PREFIXES.some((p) => k.startsWith(p)))
  );
}

/** The panel's answer; anything it does not know holds the CFDI, which never posts by mistake. */
export function unwithheldFeesPolicyOf(value: string | undefined): UnwithheldFeesPolicy {
  return UNWITHHELD_FEES_POLICIES.find((p) => p === value) ?? 'request_substitute_cfdi';
}

/** The finding of the default: nothing is proposed, the vendor is asked for a substitute. */
export function substituteCfdiFinding(f: CfdiFacts): string {
  return (
    `Professional fees from an individual (${f.emisorRfc}, regime 612) with no ISR withheld declared: ` +
    'a legal entity withholds ISR and VAT on them (LISR 106, LIVA 1-A). ' +
    'Ask the vendor for a substitute CFDI that declares the withholding; nothing was written to the ledger. ' +
    'Policy fees_without_withholding=request_substitute_cfdi.'
  );
}

/**
 * Two thirds of the VAT of this concept, told from its key alone: what the CFDI
 * declares is what gets checked, never the proof. The use of movable goods and
 * the commission of any individual; of one in RESICO, also an independent
 * personal service or a real-estate lease. Not a sale of goods, which declares
 * VAT withheld as a discrepancy, and so is asked. A regime 612 professional
 * service that declares no ISR is `isUnwithheldProfessionalFees`'s.
 */
function owesTwoThirds(f: CfdiFacts, key: string): boolean {
  if (!fromIndividual(f)) return false;
  const operation = keyedOperationOf(key);
  if (operation === 'movable_lease' || operation === 'commission') return true;
  return f.issuerRegime === RESICO_REGIME && (operation === 'real_estate_lease' || PROFESSIONAL_SERVICE_PREFIXES.some((p) => key.startsWith(p)));
}

/** The concepts with their VAT; one that states VAT only in the global node gives each concept its share by amount. */
function conceptsWithVat(f: CfdiFacts): Array<{ key: string; amount: Decimal; vat: Decimal }> {
  const concepts = (f.concepts ?? []).map((c) => ({
    key: c.key, amount: new Decimal(c.amount), vat: new Decimal(c.vat16).plus(c.vat8),
  }));
  const documentVat = new Decimal(f.ivaTrasladado16).plus(f.ivaTrasladado8);
  const amount = concepts.reduce((sum, c) => sum.plus(c.amount), new Decimal(0));
  if (documentVat.isZero() || amount.isZero() || concepts.some((c) => !c.vat.isZero())) return concepts;
  return concepts.map((c) => ({ ...c, vat: documentVat.times(c.amount).div(amount) }));
}

export async function withholdingByLaw(
  f: CfdiFacts,
  read: LegalParameterReader,
  options: {
    /** Forced by the fees policy when the CFDI itself does not say it is fees. */
    which?: WithholdingCase;
    /** False once a person answered that the waste is not for the entity's industry or trade. */
    scrapForBusiness?: boolean;
  } = {}
): Promise<WithholdingByLaw | null> {
  const scrapForBusiness = options.scrapForBusiness ?? true;
  const which = options.which ?? withholdingCaseOf(f, scrapForBusiness);
  if (which === null) return null;
  const onDate = toCalendarDate(f.fecha);
  const cents = (d: Decimal) => d.toDecimalPlaces(2).toNumber();
  const used: LegalParameterInForce[] = [];
  const rate = async (key: string) => {
    const p = await read(key, onDate);
    used.push(p);
    return p.value;
  };
  const concepts = conceptsWithVat(f);

  // ISR on the payment without any deduction and without VAT, less the concepts
  // no article withholds it on. Rounded once, to the cent, as the CFDI states amounts.
  const base = new Decimal(f.subtotal).minus(f.descuento);
  const byRegime = which === 'lease' || which === 'professional_fees';
  let isr = 0;
  if (isResicoIndividual(f)) {
    isr = cents(base.times(await rate(WITHHOLDING_KEYS.resicoIsr)));
  } else if (byRegime) {
    const free = concepts
      .filter((c) => NO_ISR_OPERATIONS.includes(keyedOperationOf(c.key)))
      .reduce((sum, c) => sum.plus(c.amount), new Decimal(0));
    isr = cents(base.minus(free).times(
      await rate(which === 'lease' ? WITHHOLDING_KEYS.leaseIsr : WITHHOLDING_KEYS.professionalFeesIsr)
    ));
  }

  // VAT concept by concept: on the consideration for freight, never more than
  // the VAT transferred on it; the whole VAT of waste; two thirds of the rest.
  const freightService = hasFreightService(f);
  let freight = new Decimal(0);
  let freightVat = new Decimal(0);
  let scrapVat = new Decimal(0);
  let thirdsVat = new Decimal(0);
  for (const c of concepts) {
    if (c.vat.isZero()) continue;
    const operation = keyedOperationOf(c.key);
    if (operation === 'land_freight' && freightService) {
      freight = freight.plus(c.amount);
      freightVat = freightVat.plus(c.vat);
    } else if (operation === 'scrap' && scrapForBusiness) {
      scrapVat = scrapVat.plus(c.vat);
    } else if (byRegime || owesTwoThirds(f, c.key)) {
      thirdsVat = thirdsVat.plus(c.vat);
    }
  }
  let vat = scrapVat;
  if (freightVat.greaterThan(0)) {
    vat = vat.plus(Decimal.min(freight.times(await rate(WITHHOLDING_KEYS.freightVat)), freightVat));
  }
  if (thirdsVat.greaterThan(0)) {
    vat = vat.plus(thirdsVat.times(await rate(WITHHOLDING_KEYS.vatThirds)).div(3));
  }

  const basis = [
    used.length > 0 &&
      `${used.map((p) => `${p.key} = ${p.value}`).join(' and ')} ` +
        `(in force on ${onDate}; ${used.map((p) => p.sourceUrl).join(', ')})`,
    scrapVat.greaterThan(0) &&
      'the whole VAT transferred on waste bought for the industry or trade of the payer ' +
        '(LIVA art. 1o.-A fr. II b), which RLIVA art. 3 does not reduce)',
  ].filter((part) => part !== false);
  return { case: which, isr, iva: cents(vat), basis: basis.join('; ') || 'no concept carries VAT to withhold' };
}

// ── MNE-001-057 · A DECLARED WITHHOLDING THAT DIFFERS FROM THE LAW'S ──
//
// The panel key `withholding_mismatch` (pending-catalog.ts) says what happens
// to it; pre-registration passes the firm's answer as the answer to the
// classifier's question of the same name. Unanswered, the CFDI is held and
// the question is asked; an unknown value is taken as unanswered.
export const WITHHOLDING_MISMATCH_POLICIES = ['request_substitute_cfdi', 'withhold_by_law', 'record_as_issued'] as const;
export type WithholdingMismatchPolicy = (typeof WITHHOLDING_MISMATCH_POLICIES)[number];

export function withholdingMismatchPolicyOf(value: string | undefined): WithholdingMismatchPolicy | null {
  return WITHHOLDING_MISMATCH_POLICIES.find((p) => p === value) ?? null;
}

/**
 * What gets booked: the law's amount. Within rounding, the CFDI's own cents
 * stand, since the issuer rounds per concept and the entry must match the
 * document. Beyond it the law's amount is booked anyway, so the entry stops
 * balancing against the CFDI total and is held for the accountant, never
 * posted with the issuer's figure. The CFDI is a third party's and is not
 * corrected.
 */
export function settleWithholding(
  f: CfdiFacts,
  law: WithholdingByLaw
): { due: { isr: number; iva: number }; mismatch: string | null } {
  const tolerance = new Decimal('0.01').times(Math.max(1, f.clavesProdServ.length));
  const close = (a: number, b: number) => new Decimal(a).minus(b).abs().lessThanOrEqualTo(tolerance);
  const isrOk = close(law.isr, f.isrRetenido);
  const ivaOk = close(law.iva, f.ivaRetenido);
  const due = { isr: isrOk ? f.isrRetenido : law.isr, iva: ivaOk ? f.ivaRetenido : law.iva };
  if (isrOk && ivaOk) return { due, mismatch: null };
  return {
    due,
    mismatch:
      `Withholding by law on a ${law.case.replace('_', ' ')} CFDI: ISR ${law.isr.toFixed(2)} and ` +
      `VAT ${law.iva.toFixed(2)}, but the CFDI declares ISR ${f.isrRetenido.toFixed(2)} and VAT ` +
      `${f.ivaRetenido.toFixed(2)}. The law's amounts are booked and the entry is held: ${law.basis}.`,
  };
}
