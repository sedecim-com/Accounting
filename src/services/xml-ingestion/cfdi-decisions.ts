import Decimal from 'decimal.js';
import { billedConcepts, isAdvance, partOfConcepts, type CfdiFacts, type ConceptFacts } from './cfdi-facts.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import type { TranslationKey } from '../../i18n/index.js';
import { getPolicySpec } from '../policy/pending-catalog.js';

// ============================================================
// DECISION POINTS
// Scenarios where the SAME XML admits several valid records
// depending on information that is NOT in the document. The
// system must not choose on its own: it asks with concrete
// options. Each answer is stored as a precedent (ai_questions).
// ============================================================

export type DecisionSeverity =
  /** Blocks the record: without an answer it cannot be posted. */
  | 'blocking'
  /** Can be recorded with the default, but confirming is advisable. */
  | 'advisory';

export interface DecisionOption {
  value: string;
  label: string;
  /** Account role implied by this option, if applicable. */
  role?: string;
  /**
   * The catalog key of `label`, which holds the same English text and its
   * Spanish twin, for the edge to render in the reader's language. A service
   * does not resolve the language itself (plan criterion
   * report-labels-come-from-the-catalog), so `label` stays the English text.
   */
  labelKey?: TranslationKey;
  /**
   * The answer asserts no deductibility of its own: it keeps the plain expense
   * only while no other answer of the same CFDI moves it, and never contradicts
   * one that does (decision-answers.ts, `answeredRole`).
   */
  defers?: true;
  /**
   * MNE-001-1435: the answer says the question does not apply. While no other answer moves the expense, it keeps
   * the role it would have had without the question: cost of sales, for a vendor of merchandise on periodic books.
   */
  keepsRoute?: true;
  /** MNE-001-1435: the answer is not to post the CFDI as it stands, so its entry waits. */
  waits?: true;
}

export interface DecisionPoint {
  id: string;
  severity: DecisionSeverity;
  question: string;
  /**
   * Context shown to the human so they can decide. It takes the effective
   * thresholds for the same reason `applies` does: a floor or a rate that
   * decides whether the question is asked has to be visible in the text of
   * the question, or the human is deciding against a number they cannot see.
   * The figures of the law come the same way, read on the CFDI's date.
   */
  context: (f: CfdiFacts, thresholds?: PolicyThresholds, law?: LawFigures) => string;
  options: DecisionOption[];
  /** Default option when the decision is advisory. */
  default?: string;
  /** Slug for precedent lookup: if already resolved, do not ask again. */
  topic: (f: CfdiFacts) => string;
  /** When this decision applies, given the effective policy thresholds and the figures of the law. */
  applies: (f: CfdiFacts, thresholds?: PolicyThresholds, law?: LawFigures) => boolean;
  /** Legal or accounting basis. */
  basis?: string;
}

const money = (n: number, moneda = 'MXN') =>
  `${n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${moneda}`;

/**
 * DEFAULT capitalization threshold. The effective value comes from the
 * 'umbral_capitalizacion_mxn' policy (see `mnemosine pending`): this
 * constant only applies when evaluating without tenant context.
 */
export const CAPITALIZATION_THRESHOLD_MXN = 20_000;

/**
 * DEFAULT floor for deferring a multi-period expense. The effective value
 * comes from the 'umbral_anticipado_mxn' policy (see `mnemosine pending`);
 * this constant only applies when evaluating without tenant context.
 *
 * It exists because the deferral used to be offered on ANY amount whose
 * description matched a pattern: a 900-peso annual subscription got the same
 * question as a 60,000-peso insurance policy, and answering it the wrong way
 * bought twelve entries of 75 pesos each. Materiality is NIF A-4, and the
 * firm sets the line.
 */
export const PREPAID_THRESHOLD_MXN = 5_000;

/**
 * Policy-resolved thresholds injected by the classifier. Without them the
 * defaults are used, and the decision stays visible as pending.
 */
export interface PolicyThresholds {
  capitalizationThreshold: number;
  restaurantPolicy: string;
  iepsTreatment: string;
  inventoryPolicy: string;
  /**
   * Floor below which a multi-period expense is NOT deferred. Pre-registration
   * reads it from the policy panel for each entity; when a caller leaves it
   * out the declared default applies, which is the same number the panel
   * defaults to.
   */
  prepaidThreshold?: number;
  /**
   * The `fees_without_withholding` answer (MNE-001-148). Left out, or a value
   * the panel does not know, the CFDI is held for a substitute (withholding-law.ts).
   */
  unwithheldFees?: string;
  /**
   * The `capitalized_purchase_not_deductible` answer (MNE-001-1004): an asset or
   * an inventory answered non-deductible. Left out, or any value but
   * `vat_to_non_deductible_expense`, no answer moves the expense and the door holds it.
   */
  capitalizedNotDeductible?: string;
}

/**
 * #1508: the inventory-method answers that send a purchase from a vendor of merchandise to cost
 * of sales (5100) instead of asking for inventory: the periodic method (RLISR art. 83) books it as
 * a purchase of the year, and no inventory control at all does the same; the year-end adjustment
 * to the count is `annual inventory close`'s for both (MNE-001-884). Any other value, the perpetual one included, does not.
 */
export const purchasesToCostOfSales = (inventoryPolicy: string): boolean =>
  inventoryPolicy === 'periodico' || inventoryPolicy === 'directo';

export const DEFAULT_THRESHOLDS: PolicyThresholds = {
  capitalizationThreshold: CAPITALIZATION_THRESHOLD_MXN,
  restaurantPolicy: 'split_85',
  iepsTreatment: 'costo',
  // #1508: the panel's own default (perpetual, LISR art. 76 fr. XIV), never a second copy of it.
  inventoryPolicy: getPolicySpec('lleva_inventarios')?.defaultValue ?? 'perpetuos',
  prepaidThreshold: PREPAID_THRESHOLD_MXN,
};

// ── MNE-001-326 · THE TWO FIGURES OF THE LISR ARE THE LAW OF THE CFDI'S DATE ──
//
// The cash limit of LISR art. 27 fr. III and the deductible share of a restaurant
// meal of art. 28 fr. XX were constants here. They are rows of `legal_parameters`
// with a date of entry and an official source, and a CFDI is judged by the row in
// force on ITS date: a reform changes the answer on its own day, and a date with no
// row in force is refused (LEGAL_PARAMETER_NOT_IN_FORCE), never answered with a
// figure nobody loaded. The classifier reads a figure only where a question uses it
// (`lawFiguresNeeded`), so a missing row stops only the CFDIs that need it.

/** The `legal_parameters` key (jurisdiction MX) of each figure. */
export const LAW_KEYS = {
  /** LISR art. 27 fr. III: a payment above it is deductible only through the banking system. MXN. */
  cashLimit: 'income_tax.cash_payment_deduction_limit',
  /** LISR art. 28 fr. XX: the deductible share of a restaurant meal. A rate. */
  restaurantRate: 'income_tax.restaurant_deductible_rate',
} as const;
export type LawFigureName = keyof typeof LAW_KEYS;

/** A figure as read on the CFDI's date: the value and where it came from, to be quoted beside it. */
export interface LawFigure {
  value: string;
  key: string;
  effectiveFrom: string;
  sourceUrl: string;
}
export type LawFigures = Partial<Record<LawFigureName, LawFigure>>;

/**
 * The figure a question needs. Absent, the classifier did not read it, which is a
 * defect of the caller and not an answer: it throws instead of judging without it.
 */
export function lawFigure(law: LawFigures | undefined, name: LawFigureName): LawFigure {
  const figure = law?.[name];
  if (!figure) throw new Error(`The legal parameter ${LAW_KEYS[name]} was not read for this CFDI: the decision cannot be judged without it.`);
  return figure;
}

/** «2,000.00 MXN (income_tax…, in force since 2014-01-01: https://…)». */
const quoted = (figure: LawFigure, text: string): string =>
  `${text} (${figure.key}, in force since ${figure.effectiveFrom}: ${figure.sourceUrl})`;

/**
 * MNE-001-1030 · The total the cash limit of LISR 27-III is measured against, which
 * is in MXN (CFF art. 20: contributions are computed in national currency). A CFDI
 * in MXN as it states it (and one in XXX, whose total Anexo 20 sets at zero); one in
 * another currency at the rate its door converts it at (`totalInMxn`); null when no
 * rate to MXN is known, and then the question is asked rather than skipped.
 */
function cashTotalInMxn(f: CfdiFacts): Decimal | null {
  if (f.moneda === 'MXN' || f.moneda === 'XXX') return new Decimal(f.total);
  return f.totalInMxn ? new Decimal(f.totalInMxn.amount) : null;
}

/** «1,500.00 USD = 27,750.00 MXN at 18.5 (received_cfdi_exchange_rate = document_rate)», or the CFDI's own total. */
const cashAmountText = (f: CfdiFacts): string =>
  f.totalInMxn
    ? `${money(f.total, f.moneda)} = ${money(Number(f.totalInMxn.amount))} at ${f.totalInMxn.rate} ` +
      `(received_cfdi_exchange_rate = ${f.totalInMxn.basis})`
    : money(f.total, f.moneda);

/**
 * MNE-001-1058 · The subtotal the panel's thresholds are measured against: in the
 * books' currency at the rate the door converts the CFDI at (`subtotalInBooks`), as
 * the CFDI states it otherwise. The door passes the thresholds in that same currency.
 * What the CFDI gives away is no part of it: a gift does not make an expense an asset (MNE-001-1435).
 */
const thresholdSubtotal = (f: CfdiFacts): number => (f.subtotalInBooks ? Number(f.subtotalInBooks.amount) : billedSubtotal(f));

/** The subtotal, before any discount, of the concepts that bill something. */
export const billedSubtotal = (f: CfdiFacts): number =>
  f.givenAway === undefined ? f.subtotal : new Decimal(f.subtotal).minus(f.givenAway).toDecimalPlaces(2).toNumber();

/** «1,500.00 USD = 27,750.00 MXN at 18.5 (received_cfdi_exchange_rate = document_rate)», or the CFDI's own subtotal. */
const subtotalText = (f: CfdiFacts): string =>
  f.subtotalInBooks
    ? `${money(billedSubtotal(f), f.moneda)} = ${money(Number(f.subtotalInBooks.amount), f.subtotalInBooks.currency)} ` +
      `at ${f.subtotalInBooks.rate} (received_cfdi_exchange_rate = ${f.subtotalInBooks.basis})`
    : money(billedSubtotal(f), f.moneda);

const receivedInvoice = (f: CfdiFacts): boolean => f.direction === 'recibido' && f.tipo === 'I';

/**
 * Decision review #1507 · A received CFDI with a bar concept, c_ClaveProdServ 90101502
 * (Bares). LISR art. 28 fr. XX: consumption in bars is in no case deductible.
 * That is the norm and not a choice, so no question and no panel key:
 * the classifier takes the bar's concepts, with their VAT (LIVA art. 5o. fr. I), to the
 * non-deductible expense. The norm names the consumption in the bar and nothing else, so what is
 * billed beside it keeps its own rule (MNE-001-1435).
 */
export const hasBar = (f: CfdiFacts): boolean => receivedInvoice(f) && f.clavesProdServ.includes(BAR_KEY);

/** A catering or work-site cafeteria key: a canteen of LISR art. 28 fr. XXI or an event, not a restaurant by its key. */
const isAskedFoodKey = (key: string): boolean => ASKED_FOOD_PREFIXES.some((p) => key.startsWith(p));
const hasAskedFoodKey = (f: CfdiFacts): boolean => f.clavesProdServ.some(isAskedFoodKey);

/** A restaurant meal by its product key: the class 9010 with no bar, catering or cafeteria key. */
const isRestaurantKey = (key: string): boolean => RESTAURANTE_PREFIXES.some((p) => key.startsWith(p)) && key !== BAR_KEY && !isAskedFoodKey(key);

/** A received CFDI with a restaurant meal by its key. Only this one is split under the panel's `split_85` unanswered. */
const isRestaurantMeal = (f: CfdiFacts): boolean => receivedInvoice(f) && f.clavesProdServ.some(isRestaurantKey);

// Matches Spanish wording in real invoice descriptions — do not translate.
const MEAL_WORDS = /\b(restaurante|consumo de alimentos|comida)\b/i;
/** c_ClaveProdServ 01010101, for what is not in the catalogue: the one key that says nothing of what was sold. */
const GENERIC_KEY = '01010101';
const namesMealOnGenericKey = (c: ConceptFacts): boolean => c.key === GENERIC_KEY && MEAL_WORDS.test(c.description);

/** The two questions on a meal. Each one asks of its own concepts, and its answer reaches no others. */
export const RESTAURANT_MEAL = 'consumo_restaurante';
/** Decision review #1507 · The question on food that is not a restaurant meal by its key. */
export const FOOD_TO_CONFIRM = 'food_service_kind';

/**
 * MNE-001-1435 · Which concepts each question is about, by position from 1 (a document's line number). LISR
 * art. 28 fr. XX limits the consumption in the restaurant, not the hotel night on the same CFDI. The panel's
 * question takes the restaurant keys; the person's, catering, a cafeteria and the generic key whose description
 * names a meal, also beside a restaurant key: what that concept was is still unknown. An oven for a restaurant
 * or food for a dog states by its own key what it is: only a PUE with no other meal reads the word on it.
 * `among` are the concepts read: the ones that bill something, since a meal given away is no part of any amount.
 */
function mealLines(
  f: CfdiFacts, among: readonly ConceptFacts[] = billedConcepts(f.concepts ?? [])
): Record<typeof RESTAURANT_MEAL | typeof FOOD_TO_CONFIRM, number[]> {
  const read = new Set(among);
  const linesOf = (is: (c: ConceptFacts) => boolean) => (f.concepts ?? []).flatMap((c, i) => (read.has(c) && is(c) ? [i + 1] : []));
  const restaurant = linesOf((c) => isRestaurantKey(c.key));
  const toConfirm = linesOf((c) => isAskedFoodKey(c.key) || namesMealOnGenericKey(c));
  return {
    [RESTAURANT_MEAL]: restaurant,
    [FOOD_TO_CONFIRM]: restaurant.length + toConfirm.length > 0 || f.metodoPago === 'PPD'
      ? toConfirm : linesOf((c) => c.key !== BAR_KEY && MEAL_WORDS.test(c.description)),
  };
}

/**
 * Decision review #1507 · Food that is not a restaurant meal by its key: catering or a
 * cafeteria, or a meal only its description names. The panel's answer on restaurant
 * meals does not reach it and it is not split until a person answers for the CFDI.
 * MNE-001-1435: on credit the description is read only of a concept on the generic key. Food given away is asked too,
 * and its answer moves nothing (`mealLinesBesideOthers`).
 */
const isFoodToConfirm = (f: CfdiFacts): boolean =>
  receivedInvoice(f) &&
  (hasAskedFoodKey(f) ||
    foodAsked(f).length > 0 ||
    (f.metodoPago !== 'PPD' && !isRestaurantMeal(f) && !hasBar(f) && MEAL_WORDS.test(f.conceptosDescripcion)));

/** The lines the question on food names: the ones that bill something, or the ones given away when none does. */
const foodAsked = (f: CfdiFacts): number[] => {
  const billed = mealLines(f)[FOOD_TO_CONFIRM];
  return billed.length > 0 ? billed : mealLines(f, f.concepts ?? [])[FOOD_TO_CONFIRM];
};

/**
 * The concepts of a question that bill something: null when they are all the CFDI bills, and none when the only ones it
 * asks about were given away. An answer on none of them moves no amount and no account.
 */
export function mealLinesBesideOthers(f: CfdiFacts, question: typeof RESTAURANT_MEAL | typeof FOOD_TO_CONFIRM): number[] | null {
  const lines = mealLines(f)[question];
  if (lines.length === 0 && question === FOOD_TO_CONFIRM && foodAsked(f).length > 0) return [];
  return lines.length === 0 || lines.length === billedConcepts(f.concepts ?? []).length ? null : lines;
}

/** The purchase itself, an asset or an expense. */
export const EXPENSE_OR_ASSET = 'gasto_vs_activo';
/** The bar's norm, which asks nothing: its place among the questions that are about some concepts. */
export const BAR = 'bar';

/** What is decided about some concepts of a CFDI and not about the others: `share` of them stays deductible. */
export interface ConceptRule {
  id: string;
  /** Line numbers, from 1. */
  lines: number[];
  /** `null`: the answer keeps them whole. `route`: on the account they would have had without the question. */
  share: string | null;
  role: 'route' | 'gasto';
  /** The concepts have a fixed-asset key, and only a word on them made them food: an asset answer is about them too. */
  assetKey?: true;
}

/** The question on an advance, whose answer «an expense» says that the service was already received (MNE-001-1002). */
export const ADVANCE_OR_EXPENSE = 'anticipo_o_gasto';
/** The question on an expense of several months. */
export const PREPAID_OR_EXPENSE = 'gasto_vs_anticipado';
/** The question on whose expense the CFDI is. */
export const ON_BEHALF_OF_THIRD_PARTY = 'por_cuenta_terceros';
/** The question on fuel paid in cash. */
export const FUEL_IN_CASH = 'combustible_efectivo';

/**
 * MNE-001-1435 · The questions whose answer says what some concepts are, or how much of them is deducted, and nothing of
 * the others: `conceptRules` carries it to their own concepts. Every other question is about the whole CFDI, and none of
 * those asks what was bought: they ask how it was paid, whose expense it is, over which months it runs, where its excise
 * tax goes, which expense account its lines have, and whether its vendor, its period and its status at the SAT are in
 * order. So «an expense» answered to one of those names no account: merchandise stays at cost of sales.
 */
export const ABOUT_CONCEPTS: ReadonlySet<string> = new Set([
  EXPENSE_OR_ASSET, ADVANCE_OR_EXPENSE, FUEL_IN_CASH, RESTAURANT_MEAL, FOOD_TO_CONFIRM,
]);

/** MNE-001-1435 · The concepts that bill something, by line, of each question a person answers about fuel or food: they can share some. */
export const linesAsked = (f: CfdiFacts): Record<typeof FUEL_IN_CASH | typeof FOOD_TO_CONFIRM, number[]> => {
  const read = new Set(billedConcepts(f.concepts ?? []));
  return {
    [FUEL_IN_CASH]: (f.concepts ?? []).flatMap((c, i) => (read.has(c) && isFuelKey(c.key) ? [i + 1] : [])),
    [FOOD_TO_CONFIRM]: mealLines(f)[FOOD_TO_CONFIRM],
  };
};

/**
 * MNE-001-1435 · The rules of this CFDI that are about some of its concepts, each with those concepts and what its
 * answer leaves deductible of them; what no rule names follows the questions about the CFDI. `asked` are the questions
 * raised, `answers` theirs and the panel's.
 *
 * A concept is in one rule at most, and two questions can ask about it (LP gas for a restaurant, paid in cash): it is in
 * the first one whose answer cuts it. One that keeps it whole has nothing to do to it, so it yields to a cut, and to a rule
 * that says what the purchase is. What the entry then does not show of an answer, the classifier names.
 *
 * - A bar and a meal, by LISR art. 28 fr. XX and XXI; fuel paid in cash, by art. 27 fr. III second paragraph.
 * - An asset, and an advance for a service already received, only where the vendor's other concepts are merchandise by the
 *   inventory key: there the product key alone raises the first. Elsewhere the asset is of the disbursement, since what is
 *   billed with a good (its freight, its installation) may be part of its cost (NIF C-6), and no key says so.
 */
export function conceptRules(
  f: CfdiFacts, asked: ReadonlySet<string>, answers: Readonly<Record<string, string>>, t: PolicyThresholds, restaurantRate: () => string
): ConceptRule[] {
  const read = new Set(billedConcepts(f.concepts ?? []));
  const linesOf = (is: (c: ConceptFacts) => boolean) => (f.concepts ?? []).flatMap((c, i) => (read.has(c) && is(c) ? [i + 1] : []));
  const meals = mealLines(f);
  const assets = linesOf((c) => isAssetKey(c.key));
  const toCostOfSales = f.vendorSuppliesMerchandise === true && purchasesToCostOfSales(t.inventoryPolicy);
  const shareOf = (answer: string | undefined) => (answer === RESTAURANT_SPLIT ? restaurantRate() : answer === 'no_deducible' ? '0' : null);
  const concepts = f.concepts ?? [];
  const food = meals[FOOD_TO_CONFIRM].length === 0 ? null : shareOf(answers[FOOD_TO_CONFIRM]);
  // Kept whole, what only a word called a meal is whatever the purchase is, unless the asset is another concept by its key.
  const stillFood = (line: number) => isAskedFoodKey(concepts[line - 1].key) || (concepts[line - 1].key === GENERIC_KEY && assets.length > 0);
  const rules: ConceptRule[] = [
    ...(hasBar(f) ? [{ id: BAR, lines: linesOf((c) => c.key === BAR_KEY), share: '0', role: 'gasto' as const }] : []),
    ...(asked.has(FUEL_IN_CASH) ? [{ id: FUEL_IN_CASH, lines: linesAsked(f)[FUEL_IN_CASH], share: shareOf(answers[FUEL_IN_CASH]), role: 'route' as const }] : []),
    ...(asked.has(RESTAURANT_MEAL) ? [{ id: RESTAURANT_MEAL, lines: meals[RESTAURANT_MEAL], share: shareOf(answers[RESTAURANT_MEAL] ?? t.restaurantPolicy), role: 'gasto' as const }] : []),
    ...(asked.has(FOOD_TO_CONFIRM) ? [{
      id: FOOD_TO_CONFIRM, share: food, role: food === null ? 'route' as const : 'gasto' as const,
      lines: food === null ? meals[FOOD_TO_CONFIRM].filter(stillFood) : meals[FOOD_TO_CONFIRM],
    }] : []),
    ...(toCostOfSales && asked.has(EXPENSE_OR_ASSET)
      ? [{ id: EXPENSE_OR_ASSET, lines: assets, share: null, role: answers[EXPENSE_OR_ASSET] === 'gasto' ? 'gasto' as const : 'route' as const }] : []),
    ...(toCostOfSales && asked.has(ADVANCE_OR_EXPENSE) ? [{ id: ADVANCE_OR_EXPENSE, lines: linesOf(isAdvance), share: null, role: 'gasto' as const }] : []),
  ];
  const onlyKeeps = (rule: ConceptRule) => rule.share === null && (rule.id === FUEL_IN_CASH || rule.id === FOOD_TO_CONFIRM);
  const byClaim = [rules.filter((rule) => rule.share !== null), rules.filter((rule) => rule.share === null && !onlyKeeps(rule)), rules.filter(onlyKeeps)].flat();
  return rules.flatMap((rule) => {
    const lines = rule.lines.filter((n) => byClaim.find((claim) => claim.lines.includes(n)) === rule);
    if (rule.id !== FOOD_TO_CONFIRM) return [{ ...rule, lines }];
    return [{ ...rule, lines: lines.filter((n) => !assets.includes(n)) }, { ...rule, lines: lines.filter((n) => assets.includes(n)), assetKey: true as const }];
  }).filter((rule) => rule.lines.length > 0);
}

/**
 * MNE-001-1435 · An amount of the CFDI shared by parts of its concepts, each part's own exact amount given in the order
 * they settle: each takes what the parts after it, at the cent, leave. So the cent by which the CFDI rounded an amount is
 * of the first part that has some of it, however little: two meals whose VAT is 0.0032 each are the 0.01 of that VAT, and
 * what is billed beside them with none credits none. A part with exactly nothing of the amount takes nothing.
 */
export function shareAmount(amount: Decimal.Value, parts: readonly Decimal[]): Decimal[] {
  let left = new Decimal(amount);
  const shared = parts.map((part, i) => {
    const taken = mealTakes(left, part, parts.slice(i + 1).reduce((s, p) => s.plus(p), new Decimal(0)));
    left = left.minus(taken);
    return taken;
  });
  if (shared.length > 0) shared[shared.length - 1] = shared[shared.length - 1].plus(left);
  return shared;
}

/** The net amount, VAT and IEPS of the concepts of those lines, and of the concepts outside them. */
export const partInside = (f: CfdiFacts, lines: readonly number[]) => {
  const inside = new Set(lines.map((n) => (f.concepts ?? [])[n - 1]));
  return partOfConcepts(f, (c) => inside.has(c));
};
export const partOutside = (f: CfdiFacts, lines: readonly number[]) => {
  const inside = new Set(lines.map((n) => (f.concepts ?? [])[n - 1]));
  return partOfConcepts(f, (c) => !inside.has(c));
};

/**
 * MNE-001-1435 · What `lines` take of an amount of the CFDI: the amount less what stands outside them, at the
 * cent. The cent the CFDI's own rounding leaves falls on the meal and never on a VAT credit or an expense
 * nothing else on the CFDI states. Lines with exactly nothing of that amount, `inside`, take none of it, that cent
 * included: a meal that was given away has no residue of its own, and one of a fraction of a cent has.
 */
export const mealTakes = (amount: Decimal.Value, inside: Decimal, outside: Decimal): Decimal =>
  inside.isZero() ? new Decimal(0) : Decimal.max(0, new Decimal(amount).minus(outside.toDecimalPlaces(2)));

/** What the CFDI's concepts cost, less its discount: the amount its expense posts, so the one a question quotes. */
const netOfDiscount = (f: CfdiFacts): number => new Decimal(f.subtotal).minus(f.descuento).toNumber();

/** The answer that splits the meal, of the meal question and of its panel key (MNE-001-908). */
export const RESTAURANT_SPLIT = 'split_85';

/**
 * MNE-001-908 · The deductible share of an amount at the rate of LISR art. 28
 * fr. XX, at the cent (half up). The rest is the non-deductible share, so the two
 * add up to the amount exactly; the question and the entry take the same figure.
 */
export const restaurantShare = (amount: Decimal.Value, rate: string): Decimal =>
  new Decimal(amount).times(rate).toDecimalPlaces(2);

/**
 * Which figures a CFDI needs, given the decisions its case can ask and the answers
 * already given. The cash limit decides whether the cash question applies, so
 * every received cash CFDI reads it; the restaurant rate is shown in the question
 * and splits the meal under `split_85` (MNE-001-908), so only a meal answered
 * otherwise reads nothing.
 */
export function lawFiguresNeeded(
  f: CfdiFacts,
  decisionIds: readonly string[],
  answers: Readonly<Record<string, string>>
): LawFigureName[] {
  const needed: LawFigureName[] = [];
  if (decisionIds.includes('efectivo_no_deducible') && f.direction === 'recibido' && f.pagadoEnEfectivo) {
    needed.push('cashLimit');
  }
  const meal = answers[RESTAURANT_MEAL];
  // Decision review #1507: food asked per document reads the rate only once a person answered split_85.
  if (
    (decisionIds.includes(RESTAURANT_MEAL) && (meal === undefined || meal === RESTAURANT_SPLIT) && isRestaurantMeal(f)) ||
    (decisionIds.includes(FOOD_TO_CONFIRM) && answers[FOOD_TO_CONFIRM] === RESTAURANT_SPLIT && isFoodToConfirm(f) &&
      mealLinesBesideOthers(f, FOOD_TO_CONFIRM)?.length !== 0)
  ) {
    needed.push('restaurantRate');
  }
  return needed;
}

/**
 * #1508 · A received CFDI of a vendor marked as a supplier of merchandise for resale, on
 * an entity that keeps perpetual inventories (LISR art. 76 fr. XIV): the purchase may be
 * inventory at any amount, so the threshold does not decide whether it is asked.
 */
const merchandiseOnPerpetual = (f: CfdiFacts, t: PolicyThresholds): boolean =>
  f.vendorSuppliesMerchandise === true && t.inventoryPolicy === 'perpetuos';

/** c_ClaveProdServ keys that usually indicate a fixed asset (SAT chapters). */
const ACTIVO_FIJO_PREFIXES = ['4321', '5611', '5612', '2411', '2513', '4610', '3910'];
/**
 * Food/restaurant keys: the class 9010 of c_ClaveProdServ, places to eat and drink,
 * banquets, cafeterias and take-away (SAT catalogue catCFDI_V_4_20261120.xls, read
 * 2026-12-01). MNE-001-908: the list named 9011 (hotels), 9012 (travel agents) and
 * 5010 (dried fruit), which the split of a meal would have cut to 8.5 %.
 * Decision review #1507: a bar and catering or cafeteria keys are carved out below.
 */
const RESTAURANTE_PREFIXES = ['9010'];
/** 90101502 Bares (c_ClaveProdServ, class 9010): never deductible, LISR art. 28 fr. XX. */
const BAR_KEY = '90101502';
/** 90101600-90101604 banquets and catering, 90101700-90101701 cafeterias: asked, not split. */
const ASKED_FOOD_PREFIXES = ['901016', '901017'];
/**
 * Fuel keys: the class 1510 of c_ClaveProdServ, and, decision review #1511, the
 * three gaseous fuels of the class 1511 a vehicle can burn: 15111510 LP gas,
 * 15111511 liquefied natural gas and 15111512 natural gas. The rest of 1511
 * (gaseous additives) is not fuel.
 */
const COMBUSTIBLE_PREFIXES = ['1510', '15111510', '15111511', '15111512'];
const isFuelKey = (key: string): boolean => COMBUSTIBLE_PREFIXES.some((p) => key.startsWith(p));
const isAssetKey = (key: string): boolean => ACTIVO_FIJO_PREFIXES.some((p) => key.startsWith(p));
/** Decision review #1511 · The answer that sends a fuel back to the general cash limit. */
export const NOT_VEHICLE_FUEL = 'not_vehicle_fuel';

export const DECISIONS: DecisionPoint[] = [
  // ── Classification of the disbursement ──
  {
    id: EXPENSE_OR_ASSET,
    severity: 'blocking',
    question: 'Is this disbursement capitalized as a fixed asset or recorded as a period expense?',
    context: (f, t = DEFAULT_THRESHOLDS) =>
      `${f.emisorNombre} · ${subtotalText(f)} · "${f.conceptosDescripcion.slice(0, 160)}"\n` +
      (merchandiseOnPerpetual(f, t)
        ? `The vendor is marked as a supplier of merchandise for resale and lleva_inventarios is perpetuos: ` +
          `inventory is offered whatever the amount (LISR art. 76 fr. XIV).\n`
        : `The amount exceeds the effective capitalization threshold ` +
          `or the product key suggests a fixed-asset good.\n`) +
      `Note: capitalizing books the amount to the fixed-asset account. To depreciate it, ` +
      `register the asset card afterwards (mnemosine asset create --capitalized yes) ` +
      `and the monthly run will pick it up: the deduction does not appear without the card.`,
    options: [
      // HISTORIA DE ESTA ETIQUETA, porque cambió dos veces y las dos por
      // honestidad. Decía «capitalized and depreciated» cuando nada depreciaba
      // —runMonthlyDepreciation sin llamador y ni un INSERT INTO fixed_assets
      // en todo src—, así que se degradó a «depreciation NOT computed yet»:
      // prometer una deducción que nadie calcula es peor que no ofrecerla.
      // F06a entregó el alta y la corrida, y la etiqueta vuelve a subir — pero
      // sólo hasta donde es verdad: capitalizar NO da de alta la ficha. El
      // paso que falta se nombra, porque la deducción sigue sin aparecer sola.
      {
        value: 'activo_fijo',
        label: 'Fixed asset (capitalized; register the card with `asset create` so the monthly run depreciates it)',
        role: 'activo_fijo',
      },
      { value: 'gasto', label: 'Period expense (immediate deduction)', role: 'gasto' },
      { value: 'inventario', label: 'Inventory (good for resale)', role: 'inventario' },
    ],
    topic: (f) => `clasificacion_desembolso:${f.emisorRfc}`,
    // #1508: a vendor of merchandise raises it whatever the amount on perpetual inventories, and
    // on periodic or direct-cost books the amount alone no longer does: its purchase is cost of
    // sales (cfdi-classifier.ts).
    applies: (f, t = DEFAULT_THRESHOLDS) =>
      f.direction === 'recibido' &&
      f.tipo === 'I' &&
      (merchandiseOnPerpetual(f, t) ||
        (thresholdSubtotal(f) >= t.capitalizationThreshold &&
          !(f.vendorSuppliesMerchandise === true && purchasesToCostOfSales(t.inventoryPolicy))) ||
        f.clavesProdServ.some(isAssetKey)),
    basis:
      'LISR arts. 31-38 (investments and depreciation); LISR art. 76 fr. XIV (perpetual inventory control). ' +
      'The threshold is company policy. ' +
      'The depreciation engine exists (services/assets/depreciation.ts) but has no caller and ' +
      'no way to register an asset, so capitalizing here is a posting, not a schedule.',
  },
  {
    id: PREPAID_OR_EXPENSE,
    severity: 'advisory',
    question: 'Does the expense cover several periods? Is it accrued, or recorded in full this month?',
    context: (f, t = DEFAULT_THRESHOLDS) =>
      `${f.emisorNombre} · ${subtotalText(f)} · "${f.conceptosDescripcion.slice(0, 160)}"\n` +
      `The description suggests a service with annual or multi-year coverage (insurance, subscription, prepaid rent), ` +
      `and the amount reaches the effective deferral floor of ` +
      `${money(t.prepaidThreshold ?? PREPAID_THRESHOLD_MXN, f.subtotalInBooks?.currency ?? f.moneda)}.\n` +
      `Note: deferring books the amount to the prepaid-expenses account (1160) and nothing takes it ` +
      `out of there on its own. To accrue it, register the schedule afterwards ` +
      `(mnemosine prepaid create --origin cfdi --source-entry <id> --start <date> --end <date>) and ` +
      `the monthly run (mnemosine prepaid run) will do the rest: the expense does not reach the ` +
      `income statement without the schedule.`,
    options: [
      { value: 'gasto', label: 'Full period expense', role: 'gasto' },
      // HISTORIA DE ESTA ETIQUETA, y es la peor variante del defecto que la
      // hermana de arriba ya corrigió dos veces. Decía «Prepaid expenses
      // (accrued month by month)» y su fundamento citaba el devengo cuando en
      // el sistema NADA devengaba: ni tabla, ni migración, ni motor, ni
      // comando — cero menciones de prepaid/accrual en todo `src` fuera de la
      // descripción sembrada de la 1160. El importe entraba al activo y se
      // quedaba ahí para siempre: el gasto no llegaba nunca al resultado, el
      // balance cuadraba todos los meses y sólo lo delataba un saldo que
      // crecía. Citar la norma como respaldo de un acto que no ocurre es peor
      // que no ofrecer la opción, porque el usuario elige contando con un
      // devengo que nadie iba a calcular. D1a entregó la 059, el alta y la
      // corrida, y la etiqueta vuelve a subir — pero sólo hasta donde es
      // verdad: elegir esto NO da de alta el calendario. El paso que falta se
      // nombra, aquí y en el contexto, porque sin él el devengo no aparece.
      {
        value: 'gasto_anticipado',
        label:
          'Prepaid expenses (booked to 1160; register the schedule with `prepaid create` so the monthly run accrues it)',
        role: 'gasto_anticipado',
      },
    ],
    default: 'gasto',
    topic: (f) => `devengo:${f.emisorRfc}`,
    // EL PISO DE IMPORTE, QUE NO EXISTÍA. La opción se ofrecía por la sola
    // expresión regular, así que una suscripción de 900 pesos recibía la misma
    // pregunta que una póliza de 60.000 y podía acabar partida en doce
    // asientos de 75. El piso es materialidad (NIF A-4) y lo fija el despacho
    // en `umbral_anticipado_mxn`; el servicio del devengo lee esa misma
    // política en el alta (prepaid-service.ts), de modo que ofrecer aquí lo
    // que allí se rechazaría era además una pregunta sin salida.
    applies: (f, t = DEFAULT_THRESHOLDS) =>
      f.direction === 'recibido' &&
      f.tipo === 'I' &&
      thresholdSubtotal(f) >= (t.prepaidThreshold ?? PREPAID_THRESHOLD_MXN) &&
      // Matches Spanish wording in real invoice descriptions — do not translate.
      /\b(seguro|p[oó]liza|anual|suscripci[oó]n|licencia|mantenimiento anual|renta anticipada|prima)\b/i.test(
        f.conceptosDescripcion
      ),
    basis:
      'NIF A-1, chapter 20 (accrual postulate), and it is now an act and not only a norm: the schedule is ' +
      'registered with `mnemosine prepaid create` and posted month by month by `mnemosine prepaid ' +
      'run` (services/accruals, migration 059). Choosing this option only books the amount to ' +
      '1160; without the schedule nothing accrues it. The floor comes from the ' +
      '`umbral_anticipado_mxn` policy.',
  },

  // ── Deductibility ──
  {
    id: 'efectivo_no_deducible',
    severity: 'blocking',
    question:
      'The payment was made in cash above the limit of LISR art. 27 fr. III. How should the expense be recorded?',
    context: (f, _t, law) =>
      `${f.emisorNombre} · ${cashAmountText(f)} · payment method 01 (cash)\n` +
      (cashTotalInMxn(f) === null
        ? `No exchange rate from ${f.moneda} to MXN is known for this CFDI, so its total cannot be measured against the limit in pesos. `
        : '') +
      `The LISR does not allow deducting cash payments exceeding ` +
      `${quoted(lawFigure(law, 'cashLimit'), money(Number(lawFigure(law, 'cashLimit').value)))}. ` +
      `The VAT would not be creditable either.`,
    options: [
      { value: 'no_deducible', label: 'Non-deductible expense (and no VAT crediting)', role: 'gasto_no_deducible' },
      { value: 'gasto', label: 'Deductible — the CFDI payment method is wrong and will be corrected', role: 'gasto' },
    ],
    topic: (f) => `efectivo_no_deducible:${f.emisorRfc}`,
    // MNE-001-1030: measured in MXN; a total with no rate to MXN is asked, never judged as if it were MXN.
    applies: (f, _t, law) => {
      if (f.direction !== 'recibido' || !f.pagadoEnEfectivo) return false;
      const inMxn = cashTotalInMxn(f);
      return inMxn === null || inMxn.greaterThan(lawFigure(law, 'cashLimit').value);
    },
    basis: 'LISR art. 27 sec. III; LIVA art. 5 sec. I.',
  },
  {
    id: RESTAURANT_MEAL,
    severity: 'advisory',
    question: 'Restaurant meal: only a share of it is deductible (LISR art. 28 fr. XX). How should I record it?',
    context: (f, _t, law) => {
      const rate = lawFigure(law, 'restaurantRate');
      const beside = mealLinesBesideOthers(f, RESTAURANT_MEAL);
      const net = netOfDiscount(f);
      const meal = beside ? mealTakes(net, partInside(f, beside).net, partOutside(f, beside).net).toNumber() : net;
      const deductible = restaurantShare(meal, rate.value);
      return (
        `${f.emisorNombre} · ${money(meal, f.moneda)}` +
        `${beside ? ` of ${money(net, f.moneda)}: only its restaurant concepts` : ''}\n` +
        `Deductible (${new Decimal(rate.value).times(100).toString()}%): ${money(deductible.toNumber(), f.moneda)} · ` +
        `Non-deductible: ${money(new Decimal(meal).minus(deductible).toNumber(), f.moneda)}\n` +
        quoted(rate, 'The share is LISR art. 28 fr. XX')
      );
    },
    options: [
      { value: 'split_85', label: 'Split into the deductible share and the non-deductible share' },
      { value: 'no_deducible', label: 'Entirely non-deductible', role: 'gasto_no_deducible' },
      { value: 'gasto', label: 'Entirely deductible (per diem or travel expense meeting requirements)', role: 'gasto' },
    ],
    default: 'split_85',
    topic: (f) => `restaurante:${f.emisorRfc}`,
    applies: isRestaurantMeal,
    basis: 'LISR art. 28 sec. XX.',
  },
  {
    // Decision review #1507: blocking, and every option names its role, so a person
    // answers it per document (decision-answers.ts) and the panel's answer on
    // restaurant meals never does.
    id: FOOD_TO_CONFIRM,
    severity: 'blocking',
    question: 'Food that is not a restaurant meal by its product key. How should I record it?',
    context: (f) => {
      const beside = mealLinesBesideOthers(f, FOOD_TO_CONFIRM);
      const net = netOfDiscount(f);
      const concepts = f.concepts ?? [];
      return `${f.emisorNombre} · ` +
      (beside
        ? `${money(mealTakes(net, partInside(f, beside).net, partOutside(f, beside).net).toNumber(), f.moneda)} of ${money(net, f.moneda)}, only line ${foodAsked(f).join(', ')}`
        : money(net, f.moneda)) +
      ` · product keys ${concepts.map((c) => c.key).join(', ')} · "${concepts.map((c) => c.description).join(' | ').slice(0, 160)}"\n` +
      (concepts.some((c) => isAskedFoodKey(c.key))
        ? 'Its product key is catering or a cafeteria (c_ClaveProdServ 901016xx, 901017xx). A canteen for the ' +
          'workers is deductible only within LISR art. 28 fr. XXI; a meal in a restaurant only at the share of fr. XX.'
        : 'Only its description names a meal: its product key does not.') +
      '\nIt is not split until this is answered.';
    },
    options: [
      { value: RESTAURANT_SPLIT, label: 'A restaurant meal: split into the deductible share and the non-deductible share', role: 'gasto' },
      {
        value: 'no_deducible',
        label: 'Entirely non-deductible (a canteen outside the limits of LISR art. 28 fr. XXI, or not a business expense)',
        role: 'gasto_no_deducible',
      },
      { value: 'gasto', label: 'Entirely deductible (a canteen within LISR art. 28 fr. XXI, or not a meal)', role: 'gasto', keepsRoute: true },
    ],
    topic: (f) => `${FOOD_TO_CONFIRM}:${f.emisorRfc}`,
    applies: isFoodToConfirm,
    basis: 'LISR art. 28 secs. XX and XXI.',
  },
  {
    id: FUEL_IN_CASH,
    severity: 'blocking',
    question: 'Fuel paid in cash: not deductible regardless of the amount. How should I record it?',
    context: (f) => `${f.emisorNombre} · ${money(f.total, f.moneda)} · payment method 01 (cash)`,
    options: [
      { value: 'no_deducible', label: 'Non-deductible expense', role: 'gasto_no_deducible' },
      { value: 'gasto', label: 'Deductible — the payment method will be corrected', role: 'gasto' },
      // Decision review #1511: LP gas for a kitchen, heating oil or coal is not the fuel of
      // LISR art. 27 fr. III second paragraph; its cash payment answers to the general limit,
      // which the cash question asks on its own when the total passes it.
      {
        value: NOT_VEHICLE_FUEL,
        label: 'Not fuel for vehicles: the general cash limit applies',
        labelKey: 'inbox.decision.combustible_efectivo.not_vehicle_fuel',
        role: 'gasto',
        defers: true,
      },
    ],
    topic: (f) => `combustible_efectivo:${f.emisorRfc}`,
    applies: (f) =>
      f.direction === 'recibido' &&
      f.pagadoEnEfectivo &&
      f.clavesProdServ.some(isFuelKey),
    basis: 'LISR art. 27 sec. III, second paragraph (fuel for vehicles: always through banking channels); LIVA art. 5 sec. I.',
  },

  // ── Account and dimensions ──
  {
    id: 'cuenta_ambigua',
    severity: 'advisory',
    question: 'Which expense account does this belong to? The CFDI description is generic.',
    context: (f) =>
      `${f.emisorNombre} · ${money(f.subtotal, f.moneda)} · "${f.conceptosDescripcion.slice(0, 160)}"\n` +
      `No precedent for this vendor and the description does not identify the nature of the expense.`,
    options: [], // filled at runtime with candidate accounts from the chart of accounts
    topic: (f) => `cuenta_gasto:${f.emisorRfc}`,
    applies: (f) =>
      f.direction === 'recibido' &&
      f.tipo === 'I' &&
      // Matches Spanish wording in real invoice descriptions — do not translate.
      /\b(servicios? profesionales?|honorarios?|servicios? varios|asesor[íi]a|consultor[íi]a)\b/i.test(
        f.conceptosDescripcion
      ),
    basis: 'Firm criteria.',
  },

  // ── Advance payments ──
  {
    id: ADVANCE_OR_EXPENSE,
    severity: 'blocking',
    question: 'Is it an advance payment to the vendor, or an expense already accrued?',
    context: (f) =>
      `${f.emisorNombre} · ${money(f.total, f.moneda)}\n` +
      `The CFDI uses the advance-payment key (84111506) or its description indicates one. An advance is ` +
      `an ASSET (a right to receive the good/service), not an expense; it is cancelled when the final CFDI arrives.`,
    options: [
      { value: 'anticipo', label: 'Advance to vendor (asset)', role: 'anticipo_proveedores' },
      { value: 'gasto', label: 'Accrued expense (the service was already received)', role: 'gasto' },
    ],
    topic: (f) => `anticipo:${f.emisorRfc}`,
    applies: (f) => f.direction === 'recibido' && f.esAnticipo,
    basis: 'Anexo 20 filling guide, appendix 6 (advance payments).',
  },

  // ── IEPS ──
  // NOTE(#694): the roles of these options name where the IEPS line goes (MNE-001-494), not the
  // expense line: the classifier skips this answer when it re-roles the expense line.
  {
    id: 'ieps_acreditable',
    severity: 'advisory',
    question: 'The CFDI carries transferred IEPS. Is it creditable, or part of the cost?',
    context: (f) =>
      `${f.emisorNombre} · IEPS: ${money(f.iepsTrasladado, f.moneda)}\n` +
      `IEPS is only creditable if the company is a taxpayer of that tax and will pass it on; ` +
      `otherwise it is part of the cost of the good.`,
    options: [
      { value: 'costo', label: 'Part of the cost (not creditable)', role: 'gasto' },
      { value: 'acreditable', label: 'Creditable IEPS', role: 'ieps_pendiente_acreditar' },
    ],
    default: 'costo',
    topic: () => 'ieps_tratamiento',
    applies: (f) => f.direction === 'recibido' && f.iepsTrasladado > 0,
    basis: 'LIEPS art. 4 (crediting limited to taxpayers of the tax).',
  },

  // ── Third parties ──
  {
    id: ON_BEHALF_OF_THIRD_PARTY,
    severity: 'blocking',
    question: 'The CFDI has the "On behalf of third parties" complement. Whose expense is it?',
    context: (f) =>
      `${f.emisorNombre} · ${money(f.total, f.moneda)}\n` +
      // MNE-001-1003: the third party the file names, so the person answering knows whose it would be.
      (f.thirdParties?.length ? `On behalf of: ${f.thirdParties.map((t) => `${t.rfc} ${t.name ?? ''}`.trim()).join(', ')}\n` : '') +
      `An expense on behalf of a third party is NOT the company's own expense: it is a receivable from that third party.`,
    options: [
      { value: 'cxc_tercero', label: 'Receivable from the third party (not our own expense)', role: 'cxc_terceros' },
      { value: 'gasto', label: 'Own expense (the complement does not apply here)', role: 'gasto' },
    ],
    topic: () => 'por_cuenta_terceros',
    applies: (f) => f.direction === 'recibido' && f.complementos.includes('Terceros'),
    basis: 'RMF rule 2.7.1.13 (expenses on behalf of third parties).',
  },

  // ── Vendor / customer ──
  {
    id: 'proveedor_nuevo',
    severity: 'blocking',
    question: 'Should I register this issuer as a new vendor?',
    context: (f) =>
      `${f.emisorNombre} (${f.emisorRfc}) is not in the vendor catalog.\n` +
      `Before creating it: verify it is not the same vendor under another RFC (change of legal name).`,
    options: [
      { value: 'crear', label: 'Create the vendor with the CFDI data' },
      { value: 'existente', label: 'Already exists under another name/RFC — I will point to it', waits: true },
      { value: 'sin_proveedor', label: 'Record without a vendor (direct expense)', waits: true },
    ],
    topic: (f) => `proveedor_nuevo:${f.emisorRfc}`,
    applies: () => false, // activated by the classifier when there is no match
    basis: 'Internal control.',
  },

  // ── Period ──
  {
    id: 'periodo_cerrado',
    severity: 'blocking',
    question: 'The CFDI belongs to an already-closed period. Which period should I record it in?',
    context: (f) =>
      `CFDI date: ${toCalendarDate(f.fecha)} · ${f.emisorNombre} · ${money(f.total, f.moneda)}\n` +
      `The period for that date is closed; recording it there would require reopening it.`,
    options: [
      { value: 'periodo_actual', label: 'Record in the currently open period' },
      { value: 'reabrir', label: 'Reopen the original period (requires authorization)', waits: true },
      { value: 'rechazar', label: 'Do not record for now', waits: true },
    ],
    topic: () => 'cfdi_periodo_cerrado',
    applies: () => false, // activated by the classifier when validating the period
    basis: 'NIF B-1 / closing policy.',
  },

  // ── SAT status ──
  {
    id: 'cfdi_cancelado',
    severity: 'blocking',
    question: 'The SAT reports this CFDI as cancelled or not in force. Should I record it?',
    context: (f) => `UUID ${f.uuid} · ${f.emisorNombre} · ${money(f.total, f.moneda)}`,
    options: [
      { value: 'rechazar', label: 'Do not record (the right call in most cases)', waits: true },
      { value: 'registrar', label: 'Record anyway (a substitution is pending)' },
    ],
    default: 'rechazar',
    topic: () => 'cfdi_cancelado',
    applies: () => false, // activated by the SAT validation
    basis: 'CFF art. 29-A (a cancelled CFDI does not support a deduction).',
  },
];

/**
 * The decisions that apply to the facts. `only` narrows them to the ids a case
 * can ask BEFORE they are judged, so a decision whose figure was not read for
 * this CFDI (`lawFiguresNeeded`) is never evaluated.
 */
export function decisionsFor(
  facts: CfdiFacts,
  thresholds: PolicyThresholds = DEFAULT_THRESHOLDS,
  law: LawFigures = {},
  only?: readonly string[]
): DecisionPoint[] {
  return DECISIONS.filter((d) => (only ? only.includes(d.id) : true) && d.applies(facts, thresholds, law));
}

export function getDecision(id: string): DecisionPoint | undefined {
  return DECISIONS.find((d) => d.id === id);
}
