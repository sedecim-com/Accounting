import Decimal from 'decimal.js';
import type { LegalParameterInForce } from '../jurisdiction/legal-parameters.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { billedConcepts, partOfConcepts, type CfdiFacts, type ConceptFacts } from './cfdi-facts.js';

// ============================================================
// WITHHOLDINGS ON FEES AND LEASES, FROM THE LAW (#309, MNE-001-056)
//
// A legal entity that pays an individual for professional services (LISR 106)
// or for the use of real estate (LISR 116) withholds 10 % of ISR, and two
// thirds of the VAT transferred to it (LIVA 1-A, RLIVA 3-I). The rates live in
// `legal_parameters` (migration 129) and are read on the CFDI date.
//
// WHICH CASE, FROM THE CFDI ITSELF: the receiver is a legal entity (a
// 12-character RFC), the issuer an individual (13). Regime 606 is a lease, and
// so is a CFDI with a concept that leases something, whatever regime it states
// (MNE-001-1397): LISR 116 and LIVA 1-A II a) ask who pays, who
// collects and for what, never the regime. Each article reads its own concepts
// (`leasedPart`): the ISR those of real estate, the VAT every lease, of movable
// goods too. So one leased concept among others is enough: the CFDI is held when
// it withholds less than the leased concepts alone owe, whatever is billed beside
// them. Two regimes keep their own ISR: RESICO (626), its 1.25 %, and a resident
// abroad (610), whose rent is LISR 158's and is not computed here.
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
// ============================================================

export const WITHHOLDING_KEYS = {
  professionalFeesIsr: 'income_tax.withholding.professional_fees_rate',
  leaseIsr: 'income_tax.withholding.lease_rate',
  vatThirds: 'vat.withholding.individual_thirds',
  freightVat: 'vat.withholding.freight_rate',
  resicoIsr: 'income_tax.withholding.resico_rate',
} as const;

export type WithholdingCase = 'professional_fees' | 'lease' | 'freight' | 'resico';

/** c_ClaveProdServ family of land freight of goods ("transporte de carga por carretera"). */
const LAND_FREIGHT_PREFIX = '781018';
/** c_ClaveProdServ family of leases: real estate and, in its last keys, movable goods. The VAT of LIVA 1-A II a) reaches them all. */
const LEASE_PREFIX = '801315';
/**
 * The keys of that family that say real estate (generic, dwelling, commercial or industrial, land): the ISR of
 * LISR 116 is on «inmuebles» alone. 80131505 and 80131506 lease movable goods, and 80131504 does not say which.
 */
const REAL_ESTATE_LEASE_KEYS = ['80131500', '80131501', '80131502', '80131503'];
const RESICO_REGIME = '626';
/** Residents abroad with no permanent establishment: Title V of the LISR (art. 158), not art. 116. */
const RESIDENT_ABROAD_REGIME = '610';

const allConceptsIn = (f: CfdiFacts, prefixes: readonly string[]): boolean =>
  f.clavesProdServ.length > 0 && f.clavesProdServ.every((k) => prefixes.some((p) => k.startsWith(p)));

/** An individual in RESICO: its ISR is withheld 1.25 % by a legal entity that pays it (LISR 113-J). */
const isResicoIndividual = (f: CfdiFacts): boolean =>
  f.emisorRfc.length === 13 && f.issuerRegime === RESICO_REGIME;

/** Reads one Mexican legal parameter on a date; fails closed like `legalParameterAt`. */
export type LegalParameterReader = (key: string, onDate: string) => Promise<LegalParameterInForce>;

export interface WithholdingByLaw {
  case: WithholdingCase;
  isr: number;
  iva: number;
  /** The rows the figures came from, to be quoted next to them. */
  basis: string;
  /**
   * MNE-001-1397: set when the CFDI bills the rent of real estate beside something else: the ISR of the
   * rent alone, all the ISR the law asks of the CFDI's concepts, and the account qualifier of what is not rent.
   * `lessor`: the issuer states regime 606, so what the CFDI does not tell apart is the rent's.
   */
  mixedIsr?: { rent: number; owed: number; rest: WithholdingCase | null; lessor?: true };
}

/** The keys of the concepts an ISR can be withheld on: those with a net amount. One given away decides no account. */
const keysWithNet = (f: CfdiFacts): string[] =>
  f.concepts ? billedConcepts(f.concepts, 'net').map((c) => c.key).filter(Boolean) : f.clavesProdServ;

/** Land freight at the 8 % border rate: the texts do not settle its withholding (see above). */
export function isBorderRateFreight(f: CfdiFacts): boolean {
  return allConceptsIn(f, [LAND_FREIGHT_PREFIX]) && f.ivaTrasladado8 > 0;
}

/** The consideration that carries VAT: zero-rated and exempt concepts are not in the base of the freight withholding. */
const taxedConsideration = (f: CfdiFacts): Decimal =>
  Decimal.max(0, new Decimal(f.subtotal).minus(f.descuento).minus(f.ivaTasaCero).minus(f.importeExento));

/**
 * MNE-001-1201 · What a legal entity is told of received land freight at the 8 % border rate: what the carrier
 * declares, the two rules and the amount each reading gives. Null for any other CFDI. The rate is the law's row.
 */
export async function borderFreightNotice(f: CfdiFacts, read: LegalParameterReader): Promise<string | null> {
  if (!isBorderRateFreight(f) || f.direction !== 'recibido' || f.tipo !== 'I' || f.receptorRfc.length !== 12) return null;
  const law = await read(WITHHOLDING_KEYS.freightVat, toCalendarDate(f.fecha));
  const taxed = taxedConsideration(f);
  const full = taxed.times(law.value);
  // Only the consideration at 8 % takes the halved reading; a leg at 16 % keeps the whole rate.
  const at8 = Decimal.min(taxed, new Decimal(f.ivaTrasladado8).div('0.08'));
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
 * The account qualifier of the ISR withheld (withholding-accounts.ts) on a
 * CFDI that is all one thing; `isrOfRent` parts the one that is not. A
 * RESICO individual's real-estate lease is a lease (grouping code 216.03)
 * even though its rate is 113-J's; anything else RESICO withholds falls back
 * to the default mapping, as the layout declares.
 */
export function withholdingQualifierOf(f: CfdiFacts): WithholdingCase | null {
  const which = withholdingCaseOf(f);
  const keys = keysWithNet(f);
  // The ISR an individual declares on the lease of movable goods is not that of a lease of real estate; of the fees beside it, it is.
  if (which === 'lease' && f.issuerRegime !== '606' && !keys.some(isRealEstateLease)) {
    return f.issuerRegime === '612' && keys.some(isProfessionalService) ? 'professional_fees' : null;
  }
  return which === 'resico' && keys.length > 0 && keys.every(isRealEstateLease) ? 'lease' : which;
}

const isRealEstateLease = (key: string): boolean => REAL_ESTATE_LEASE_KEYS.includes(key);
const isLease = (key: string): boolean => key.startsWith(LEASE_PREFIX);
const isProfessionalService = (key: string): boolean => PROFESSIONAL_SERVICE_PREFIXES.some((p) => key.startsWith(p));

/** An issuer rounds each concept to the cent, so a total may be off by a cent a concept. */
const withinRounding = (f: CfdiFacts, a: Decimal.Value, b: Decimal.Value): boolean =>
  new Decimal(a).minus(b).abs().lessThanOrEqualTo(new Decimal('0.01').times(Math.max(1, f.clavesProdServ.length)));

/**
 * MNE-001-1397 · How much of the ISR booked is the rent's, on a CFDI that bills real estate beside something
 * else (`law.mixedIsr`); the rest is the other concepts'. What each concept declares, when it adds up to the
 * ISR booked and the rent's is the law's; else the law's figures, when they are the ISR booked. `asIssued`: the
 * firm records the CFDI as declared, so figures declared on both stand whenever they add up, whatever the law says
 * of the rent; declared on one of the two alone they part nothing, unless they are short of the law. Null when
 * none tells the two apart: the CFDI is held and nobody guesses the account.
 *
 * How much is withheld and where each amount goes are two rules. An issuer of regime 606 is withheld on the whole CFDI
 * (`withholdingByLaw`), and what it states on each concept still goes to the account of that concept, as under any other
 * regime: LISR 114 and 116 are on the use of real estate granted for a price, and ask no regime. What it states on one
 * concept alone, or on none, is a lessor's withholding and is not parted.
 */
export function isrOfRent(
  f: CfdiFacts, mixed: NonNullable<WithholdingByLaw['mixedIsr']>, booked: number, asIssued = false
): number | null {
  const concepts = f.concepts ?? [];
  const stated = (cs: ConceptFacts[]) => cs.reduce((s, c) => s.plus(c.isrWithheld), new Decimal(0));
  const onRent = stated(concepts.filter((c) => isRealEstateLease(c.key)));
  const addsUp = withinRounding(f, stated(concepts), booked);
  const onBoth = onRent.greaterThan(0) && onRent.lessThan(stated(concepts));
  if (mixed.lessor && !(addsUp && onBoth)) return booked;
  if (!mixed.lessor && !(addsUp && (withinRounding(f, onRent, mixed.rent) || (asIssued && onBoth)))) {
    if (withinRounding(f, mixed.owed, booked)) return mixed.owed === mixed.rent ? booked : Math.min(mixed.rent, booked);
    // On one of the two alone, wherever it is: short of what the rent owes it is that one's; over it, some of it may be the other's.
    if (!(addsUp && asIssued && stated(concepts).lessThan(mixed.rent))) return null;
  }
  // A cent the concepts round apart from the total stays with the ones that are not the rent, if any withholds.
  return stated(concepts).equals(onRent) ? booked : Decimal.min(onRent, booked).toDecimalPlaces(2).toNumber();
}

/** Why a CFDI whose ISR `isrOfRent` cannot part is held. */
export const inseparableIsrFinding = (mixed: NonNullable<WithholdingByLaw['mixedIsr']>, booked: number): string =>
  `The ISR withheld, ${booked.toFixed(2)}, is of the rent of real estate and of something else billed beside it, the entity books the two on ` +
  `different accounts (withholding_accounts_layout), and the CFDI does not tell them apart: the rent owes ${mixed.rent.toFixed(2)} by law. ` +
  'Nothing was posted. Ask the vendor for a CFDI that states the withholding of each concept, or draft the entry with each account.';

/**
 * MNE-001-1397 · The part of an individual's CFDI that a lease withholding is computed on, by the concepts:
 * the ISR of LISR 116 on real estate alone, the VAT of LIVA 1-A II a) on every lease. Under regime 612 the
 * professional services billed beside them are withheld on too (LISR 106), at their own rate. `exact` when
 * the concepts of a tax are the whole CFDI; otherwise the figure is a floor, since the CFDI may withhold on
 * the rest as well.
 * Null for a CFDI taken whole: regime 606, or every concept a lease of real estate. A concept given away is none of them.
 */
function leasedPart(f: CfdiFacts): {
  isr: { rent: Decimal; fees: Decimal; exact: boolean };
  iva: { base: Decimal; exact: boolean };
} | null {
  const paid = billedConcepts(f.concepts ?? [], 'net');
  if (f.issuerRegime === '606' || keysWithNet(f).every(isRealEstateLease)) return null;
  const fees = (c: ConceptFacts) => f.issuerRegime === '612' && isProfessionalService(c.key);
  const rent = (c: ConceptFacts) => isRealEstateLease(c.key);
  const iva = (c: ConceptFacts) => isLease(c.key) || fees(c);
  return {
    isr: { rent: partOfConcepts(f, rent).net, fees: partOfConcepts(f, fees).net, exact: paid.every((c) => rent(c) || fees(c)) },
    iva: { base: partOfConcepts(f, iva).vat, exact: billedConcepts(f.concepts ?? []).every(iva) },
  };
}

/** What the figures of a leased part were taken on, when it is not the whole CFDI. */
function leasedBasis(part: NonNullable<ReturnType<typeof leasedPart>>, base: Decimal, vat: Decimal): string {
  const withheldOn = part.isr.rent.plus(part.isr.fees);
  const noIsr = withheldOn.toDecimalPlaces(2).isZero();
  return (noIsr ? 'a lease of movable goods owes the VAT alone, since LISR 116 is on real estate; ' : '')
    + (!noIsr && !part.isr.exact ? `the least it owes, on the concepts of rent ${withheldOn.toFixed(2)} of ${base.toFixed(2)}; ` : '')
    + (part.iva.exact ? '' : `the VAT, on the ${part.iva.base.toFixed(2)} the leased concepts transfer of ${vat.toFixed(2)}; `);
}

export function withholdingCaseOf(f: CfdiFacts): WithholdingCase | null {
  if (f.direction !== 'recibido' || f.tipo !== 'I') return null;
  if (f.receptorRfc.length !== 12) return null;
  // Freight first: it is withheld whoever the carrier is, individual or not.
  if (allConceptsIn(f, [LAND_FREIGHT_PREFIX])) return isBorderRateFreight(f) ? null : 'freight';
  if (f.emisorRfc.length !== 13) return null;
  if (f.issuerRegime === RESICO_REGIME) return 'resico';
  if (f.issuerRegime === '606') return 'lease';
  // CONTRACT: the inbox and its API refuse such a CFDI when it declares other figures (MNE-001-1397).
  // One leased concept that bills something is enough: beside another one its own withholding is a floor (`leasedPart`).
  if (f.issuerRegime !== RESIDENT_ABROAD_REGIME && f.clavesProdServ.some(isLease)) return 'lease';
  if (f.issuerRegime === '612' && f.isrRetenido > 0) return 'professional_fees';
  return null;
}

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

export async function withholdingByLaw(
  f: CfdiFacts,
  read: LegalParameterReader,
  /** Forced by the fees policy when the CFDI itself does not say it is fees. */
  which: WithholdingCase | null = withholdingCaseOf(f)
): Promise<WithholdingByLaw | null> {
  if (which === null) return null;
  const onDate = toCalendarDate(f.fecha);
  // ISR on the payment without any deduction and without VAT; VAT on the VAT
  // transferred, or on the consideration for freight. Rounded once, to the
  // cent, as the CFDI states amounts.
  const base = new Decimal(f.subtotal).minus(f.descuento);
  const vat = new Decimal(f.ivaTrasladado16).plus(f.ivaTrasladado8);
  const cents = (d: Decimal) => d.toDecimalPlaces(2).toNumber();
  const used: LegalParameterInForce[] = [];
  const rate = async (key: string) => {
    const p = await read(key, onDate);
    used.push(p);
    return p.value;
  };
  const part = which === 'lease' ? leasedPart(f) : null;
  const isCent = (d: Decimal) => !d.toDecimalPlaces(2).isZero();
  let mixedIsr: WithholdingByLaw['mixedIsr'];
  let isr = 0;
  let iva = 0;
  if (which === 'freight') {
    // Only on the concepts that carry VAT (zero-rated and exempt ones are
    // left out of the base), and never more than the VAT transferred.
    const taxed = Decimal.max(0, base.minus(f.ivaTasaCero).minus(f.importeExento));
    if (vat.greaterThan(0) && taxed.greaterThan(0)) {
      iva = cents(Decimal.min(taxed.times(await rate(WITHHOLDING_KEYS.freightVat)), vat));
    }
    // A RESICO carrier is an individual paid by a legal entity: 113-J applies too.
    if (isResicoIndividual(f)) isr = cents(base.times(await rate(WITHHOLDING_KEYS.resicoIsr)));
  } else if (which === 'resico') {
    const resico = await rate(WITHHOLDING_KEYS.resicoIsr);
    isr = cents(base.times(resico));
    const rent = partOfConcepts(f, (c) => isRealEstateLease(c.key)).net;
    if (!rent.toDecimalPlaces(2).isZero() && !keysWithNet(f).every(isRealEstateLease)) mixedIsr = { rent: cents(rent.times(resico)), owed: isr, rest: which };
    // Two thirds of the VAT only on an independent personal service or the use
    // of goods, not on a sale, told from the concepts alone: professional
    // services or a real-estate lease. What the CFDI declares is what gets
    // checked, never the proof: a sale that declares VAT withheld is a
    // discrepancy, and so asked.
    // A lease beside something else owes it on its own VAT, and that is the least: LIVA 1-A II a) asks no regime.
    const personal = (key: string) => isLease(key) || isProfessionalService(key);
    const all = allConceptsIn(f, [...PROFESSIONAL_SERVICE_PREFIXES, LEASE_PREFIX]);
    if (all || f.clavesProdServ.some(isLease)) {
      const thirds = (all ? vat : partOfConcepts(f, (c) => personal(c.key)).vat).times(await rate(WITHHOLDING_KEYS.vatThirds)).div(3);
      iva = all ? cents(thirds) : Math.max(cents(thirds), f.ivaRetenido);
    }
  } else if (part) {
    // Over the floor the CFDI's own figure stands; under it, the floor is what the law asks.
    const owed = (tax: { exact: boolean }, figure: Decimal, declared: number) =>
      tax.exact ? cents(figure) : Math.max(cents(figure), declared);
    // No concept of real estate: LISR 116 asks nothing, and with no fees either the ISR stands as declared.
    const onRent = isCent(part.isr.rent) ? part.isr.rent.times(await rate(WITHHOLDING_KEYS.leaseIsr)) : null;
    const onFees = isCent(part.isr.fees) ? part.isr.fees.times(await rate(WITHHOLDING_KEYS.professionalFeesIsr)) : null;
    const asked = (onRent ?? new Decimal(0)).plus(onFees ?? 0);
    isr = onRent === null && onFees === null ? f.isrRetenido : owed(part.isr, asked, f.isrRetenido);
    if (onRent !== null) mixedIsr = { rent: cents(onRent), owed: cents(asked), rest: part.isr.exact ? 'professional_fees' : null };
    iva = owed(part.iva, part.iva.base.times(await rate(WITHHOLDING_KEYS.vatThirds)).div(3), f.ivaRetenido);
  } else {
    const isrRate = await rate(which === 'lease' ? WITHHOLDING_KEYS.leaseIsr : WITHHOLDING_KEYS.professionalFeesIsr);
    isr = cents(base.times(isrRate));
    const keys = keysWithNet(f);
    if (which === 'lease' && keys.some(isRealEstateLease) && !keys.every(isRealEstateLease)) {
      const others = keys.filter((k) => !isRealEstateLease(k));
      mixedIsr = {
        rent: cents(partOfConcepts(f, (c) => isRealEstateLease(c.key)).net.times(isrRate)), owed: isr,
        rest: others.every(isProfessionalService) ? 'professional_fees' : null, lessor: true,
      };
    }
    iva = cents(vat.times(await rate(WITHHOLDING_KEYS.vatThirds)).div(3));
  }
  return {
    case: which,
    isr,
    iva,
    basis:
      (part === null ? '' : leasedBasis(part, base, vat)) +
      `${used.map((p) => `${p.key} = ${p.value}`).join(' and ')} ` +
      `(in force on ${onDate}; ${used.map((p) => p.sourceUrl).join(', ')})`,
    ...(mixedIsr ? { mixedIsr } : {}),
  };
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
  const isrOk = withinRounding(f, law.isr, f.isrRetenido);
  const ivaOk = withinRounding(f, law.iva, f.ivaRetenido);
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
