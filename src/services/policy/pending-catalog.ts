// ============================================================
// POLICY DECISION CATALOG
// Everything the system can NOT decide on its own because it
// depends on the firm's judgment, company policy, or business
// information. Each one declares the default used while it is
// undefined, so the system never stops waiting for a definition.
// ============================================================

import type { KeyedText } from '../../utils/errors.js';
import type { TranslationKey } from '../../i18n/index.js';
import type { JurisdictionCode } from '../jurisdiction/jurisdiction.js';

export interface PolicyOption {
  value: string;
  label: string;
}

/**
 * QUÉ ES ESTE NÚMERO (T6 · #93).
 *
 * El panel aceptaba cualquier cadena y sólo anotaba «[value outside the
 * catalog]». Medido: `prima_vacacional_pct = '25'` —un contador leyendo la
 * etiqueta «25 %» y tecleando 25— pagaba 275.000,00 donde tocaban 2.750,00.
 * El catálogo dice `'0.25'`; la etiqueta dice «25 %»; y entre las dos no había
 * nada que dijera que el número es una FRACCIÓN.
 *
 * Las cotas son CADENAS y se comparan con decimal.js, no con `Number`: el
 * dinero de esta casa es cadena a cuatro decimales, y comparar con flotantes
 * mete el error de redondeo dentro de la propia guarda.
 *
 * Y la cota de arriba NO es la ley. El art. 80 LFT fija un mínimo de prima
 * vacacional y NINGÚN techo: un despacho que paga 120 % está dentro de la ley.
 * Por eso `porQueElTope` es obligatorio cuando hay `max` — es el texto que se
 * imprime, y tiene que decir que el techo es nuestro y cómo se ensancha, o la
 * reparación que ataja el ×100 bloquea de paso una prestación legítima.
 *
 * El MÍNIMO LEGAL no vive aquí: vive en `legal_parameters`, con su fecha de
 * entrada y su fuente, porque una constante en TypeScript no sabe desde cuándo
 * rige. Este archivo lo dice de sí mismo en su cabecera.
 */
export interface PolicyDomain {
  tipo: 'numero';
  /** `legal_currency`: an amount in the entity's legal currency (`denomination`). */
  unidad: 'MXN' | 'dias' | 'fraccion' | 'conteo' | 'legal_currency';
  /** Cota inferior de FORMA, no de ley. Cadena: se compara con decimal.js. */
  min?: string;
  max?: string;
  decimales?: number;
  /** Obligatorio si hay `max`: qué lo pone ahí, y cómo se ensancha. */
  porQueElTope?: string | KeyedText;
}

/** La clave de `legal_parameters` que fija el piso de esta política. */
export interface PolicyLegalFloor {
  jurisdiccion: 'MX' | 'US';
  key: string;
}

export interface PolicySpec {
  /** The persisted key in `policy_decisions`. Never translated here (I23, #166, renames it). */
  key: string;
  /**
   * The segment under which the panel's texts live in the i18n catalog:
   * `policy.<textKey>.{question,impact,...}` (#152, owner decision 2026-09-26).
   * It is the English name the I4 vocabulary registry already decided for
   * `key` (`en ?? es`), so the text keys are born with their final name and
   * I23 does not drag them along. The criterion
   * `policy-text-key-matches-vocabulary-registry` holds the two together.
   */
  textKey: string;
  category: 'contable' | 'fiscal' | 'seguridad' | 'operativa' | 'comercial';
  question: string;
  /** What changes in the system depending on the answer. */
  impact: string;
  /**
   * THE THREE CLASSES OF A KEY (MNE-001-1276, #1520), told apart by what it
   * declares, and read in one place, `assertAnswer` (answer-check.ts):
   *
   *  · a CLOSED LIST, when it declares neither of the two fields below. An
   *    answer is one of these options, those of the jurisdiction that decides;
   *  · a NUMBER, when it declares its bounds (`PolicyDomain`). Any figure
   *    inside them is an answer, and the options are the usual ones;
   *  · `typedAs`: another value a person types, with a parser of its own.
   *
   * A new key is a closed list unless it says otherwise.
   */
  options: PolicyOption[];
  /** Qué es el número y entre qué cotas de forma cae. Sólo claves numéricas. */
  dominio?: PolicyDomain;
  /** `time_zone`: any IANA zone; `vacation_schedule`: an option with its days after a colon. */
  typedAs?: 'time_zone' | 'vacation_schedule';
  /** Dónde vive el mínimo que la LEY fija, si lo hay. Ver `PolicyDomain`. */
  pisoLegal?: PolicyLegalFloor;
  /**
   * Options the panel no longer offers, each with the option a stored answer
   * of it is read as (decision review #1514). The row keeps what the firm
   * wrote; `getPolicy` returns the current option, so no reader meets a
   * retired value, and `resolvePolicy` files the current one. With `refusal`,
   * a new answer of it is refused with that text instead: the norm took the
   * option away, so the person who asks for it is told which article did
   * (MNE-001-1307).
   */
  retiredOptions?: readonly { retired: string; readAs: string; refusal?: TranslationKey }[];
  /** Value in use while undefined. */
  defaultValue: string;
  defaultRationale: string;
  /** 1 = decide first. */
  priority: number;

  // ── Onboarding: the wizard explains before asking ──
  /**
   * Why the system needs the datum, from the user's point of view: what
   * it cannot decide on its own and why. Written for an accountant, not
   * for an operator.
   */
  whyAsking?: string;
  /** Exactly what the system will do with the answer. */
  whatIDo?: string;
  /** What happens if they skip it (beyond "the default is used"). */
  ifSkipped?: string;

  /**
   * What differs for the entities of one fiscal authority (MNE-001-324, #123;
   * design in docs/jurisdicciones.md §3.3). Without it the key is universal.
   * The jurisdiction is the entity's `jurisdictionOf(...).fiscal`.
   */
  jurisdictions?: Partial<Record<JurisdictionCode, PolicyKeyOverride>>;

  /**
   * 'legal_currency': the value is an amount in the legal currency of the
   * entity's fiscal jurisdiction (`JURISDICTIONS[j].legalCurrency`), whatever
   * the key's name says (MNE-001-325, docs/jurisdicciones.md §3.3). `getPolicy`
   * returns that currency with the value; a reader that compares it with an
   * amount in another currency converts one of the two first.
   */
  denomination?: 'legal_currency';
}

/**
 * One key, as one jurisdiction sees it. Every field is optional: what is not
 * declared is the universal spec's.
 */
export interface PolicyKeyOverride {
  /** false = the key does not exist for this jurisdiction. Read by `policyAppliesIn`. */
  applies?: boolean;
  /**
   * The value in use while nobody answered, for this jurisdiction. It wins
   * over the universal default AND over the copy of it that the seed left on
   * the row; an answer of the firm, at any scope, wins over it.
   */
  defaultValue?: string;
  // The texts live in the i18n catalog under `policy.<textKey>.<mx|us>.<field>`.
  defaultRationale?: string;
  question?: string;
  impact?: string;
  whyAsking?: string;
  whatIDo?: string;
  ifSkipped?: string;
  /**
   * The options offered instead of the universal ones (MNE-001-325). Their
   * labels live under `policy.<textKey>.<mx|us>.option.<value>`.
   */
  options?: PolicyOption[];
}

/** Whether a key exists for a jurisdiction. Without a jurisdiction (a tenant read) every key does. */
export function policyAppliesIn(spec: PolicySpec, jurisdiction: JurisdictionCode | null | undefined): boolean {
  return (jurisdiction ? spec.jurisdictions?.[jurisdiction]?.applies : undefined) ?? true;
}

/**
 * The spec as one jurisdiction reads it: the universal one with that
 * jurisdiction's override on top. The same object when nothing is overridden.
 */
export function specIn(spec: PolicySpec, jurisdiction: string | null | undefined): PolicySpec {
  const override = jurisdiction ? spec.jurisdictions?.[jurisdiction as JurisdictionCode] : undefined;
  if (!override) return spec;
  const { applies: _applies, ...fields } = override;
  return { ...spec, ...fields };
}

/**
 * The key of the time-zone policy (#242). Exported because it has more than
 * one reader: `todayFor` answers with it and `resolvePolicy` refuses a zone the
 * runtime does not know before it is filed as the firm's answer.
 */
export const TIME_ZONE_POLICY_KEY = 'zona_horaria';

/**
 * A key of Mexican law or of a Mexican document (payment receipts, the
 * DIOT, the SAT e-accounting files, VAT, IEPS, income tax, social security,
 * payroll tax, profit sharing, labour-law benefits, the SAT signing key): it is not
 * seeded, listed or asked for an entity of the United
 * States (MNE-001-325, docs/jurisdicciones.md §3.3). Its readers still get its
 * default there: `applies` hides a question, it decides no value.
 *
 * When in doubt a key stays universal: a question hidden from an entity that
 * needs it costs more than one it can dismiss. The keys of how a received
 * CFDI is booked stay universal for that reason: an entity off Mexican books
 * still gets CFDIs from its Mexican vendors (MNE-001-742).
 */
const MEXICO_ONLY: PolicySpec['jurisdictions'] = { US: { applies: false } };

/** A key of United States law: it is not seeded, listed or asked for a Mexican entity (MNE-001-979). */
const UNITED_STATES_ONLY: PolicySpec['jurisdictions'] = { MX: { applies: false } };

export const POLICY_CATALOG: PolicySpec[] = [
  // ── Accounting ──
  {
    // El catálogo base se sembraba en TODA entidad sin mirar el país, así que
    // una sociedad estadounidense nacía con IVA, ISR y una cuenta de banco en
    // pesos. Que NO reciba el estrato fiscal mexicano es un hecho, no una
    // opinión: no hay despacho para el que eso sea correcto, y se arregló en
    // el código. Lo que sí es criterio del despacho es lo otro — si a esa
    // entidad se le siembra el catálogo de la casa o se le deja sin él para
    // traer el suyo—, y por eso vive aquí y no en un `if`.
    key: 'catalogo_entidad_no_mexicana',
    textKey: 'non_mexican_entity_chart',
    category: 'contable',
    question: 'What chart of accounts does an entity that does not keep Mexican books receive?',
    impact:
      'Decides what a foreign entity is born with. The house chart keeps it posting from day one; ' +
      'no base chart leaves it with the CFDI role accounts and the payroll mapping rows and nothing ' +
      'else, and until its own is imported every invoice fails with MISSING_ROLE_ACCOUNT and the ' +
      'first pay run fails too, because the roles and buckets that want bank, receivables, payables ' +
      'or revenue have no account to point at.',
    options: [
      {
        value: 'base_neutro',
        label: 'The house chart without the Mexican tax layer (generic bank and sales tax instead)',
      },
      {
        // El texto decía «No chart» y la entidad nacía con dieciséis cuentas:
        // el interruptor llega al catálogo base y NO a las otras dos semillas
        // —ver ensureEntityAccounting, donde está el porqué—. Una opción que
        // describe mal lo que hace es peor que no ofrecerla: el despacho la
        // escoge esperando una entidad vacía y luego no entiende el `doctor`.
        value: 'ninguno',
        label: 'No base chart: the entity imports its own (role and payroll accounts are still created)',
      },
    ],
    defaultValue: 'base_neutro',
    defaultRationale:
      'An entity that can post on its first day beats one that cannot. The universal scaffolding is ' +
      'double-entry, not Mexican, so it fits any country; importing a chart later still works and ' +
      'never overwrites what the firm chose.',
    whyAsking:
      'Your foreign subsidiary can start with the same chart your Mexican entities use — minus the ' +
      'IVA, ISR and withholding accounts, which it will never use — or it can start without that ' +
      'chart because you plan to bring its existing one over from another system. Both are ' +
      'defensible; which one is right depends on whether that entity already has books elsewhere.',
    whatIDo:
      'On the house chart I seed the universal accounts plus a generic bank and sales-tax account, so ' +
      'invoices, bills and payments post immediately. On no base chart I skip THAT chart and nothing ' +
      'else: the entity is still born with the CFDI role accounts and the payroll mapping rows, so ' +
      '"no chart" does not mean an empty entity — expect roughly sixteen accounts. What it does not ' +
      'get is everything the base chart carries: bank, receivables, payables, revenue. Every invoice ' +
      'fails with MISSING_ROLE_ACCOUNT until the import lands, and so does the first pay run — the ' +
      'cash_payroll bucket is mandatory and points at a bank account (1111 in Mexico, 1115 on the ' +
      'neutral chart) that only the base chart creates, which is why `entity create` warns about it ' +
      'by name. `mnemosine doctor` lists the unmapped roles, so you know what the import still owes.',
    ifSkipped:
      'Foreign entities get the house chart. If you were going to import their real chart, you will ' +
      'have a handful of unused accounts to deactivate.',
    priority: 35,
  },
  {
    // F06a · Qué depreciación rige el gasto que se postea. El esquema ya tenía
    // la dualidad desde la 003 —`book_depreciation_method` y
    // `tax_depreciation_method`— y nadie la leía: el motor usaba la columna
    // única y clavaba `schedule_type: 'book'`.
    key: 'base_depreciacion',
    textKey: 'depreciation_basis',
    category: 'contable',
    question: 'Which depreciation drives the expense you post: book life or the tax rate?',
    impact:
      'Governs `depreciation run`. With "vida_util_nif" the monthly expense follows the useful ' +
      'life you set per asset (NIF C-6). With "tasa_lisr" it follows the tax rate stored on each ' +
      'asset, at most the maximum of its class (arts. 34-35 LISR), applied to the original investment ' +
      'with no salvage value subtracted (art. 31 LISR), which is what most Mexican SMEs ' +
      'book so that the accounting and the deduction do not diverge; "vida_util_nif" spreads the ' +
      'cost less the salvage value. Only this schedule is posted; each run also writes the row of the ' +
      'other basis for the month without posting it (it never reaches the ledger), so the two can be ' +
      'compared. An asset without a stored ' +
      'tax rate (registered before the rates existed) keeps running on its useful life, on cost less the ' +
      'salvage value, under either ' +
      'answer. An asset that already posted rows never switches basis: if you change this answer, ' +
      'the run refuses that asset with the reason instead of depreciating it on the other basis.',
    options: [
      { value: 'vida_util_nif', label: 'Book: the useful life you assigned to the asset (NIF C-6)' },
      { value: 'tasa_lisr', label: 'Tax: the LISR rate stored on the asset, at most its class maximum, so books and deduction agree' },
    ],
    defaultValue: 'vida_util_nif',
    defaultRationale:
      'It is what the financial statements are supposed to show, and it is the column the engine ' +
      'already used. Choosing the tax rate is a legitimate simplification, but it has to be chosen.',
    whyAsking:
      'A machine you expect to use for ten years can be deducted faster than that, or slower, depending on which rule you follow. Both answers are defensible and they post different amounts every month — so this is your firm\'s criterion, not something I can look up.',
    whatIDo:
      'I compute the monthly expense on the basis you pick and record which one I used on every schedule row, so a later run can prove it kept the same criterion. If you ever switch, the rows already posted keep saying what they were.',
    ifSkipped:
      'I use the book useful life. Your deduction may then differ from your booked expense, which is normal but means a reconciliation at year end.',
    priority: 25,
    // MNE-001-325 part 2c: the same two answers, worded for a United States
    // entity, whose tax method is MACRS (IRS Pub. 946, quoted in
    // src/ai/docs/us-tax.md). The values are persisted names and stay.
    jurisdictions: {
      US: {
        question: 'Which depreciation drives the expense you post: the book useful life or the asset\'s tax method (MACRS)?',
        impact:
          'Governs `depreciation run`. With "vida_util_nif" the monthly expense follows the useful life and the book ' +
          'method you set per asset. With "tasa_lisr" it follows the tax method stored on the asset: a MACRS asset runs ' +
          'Table A-1 of IRS Pub. 946 by tax year, on its whole cost, with its class written. The values keep their ' +
          'persisted names. Only this schedule is posted; each run also writes the row of the other basis for the month ' +
          'without posting it (it never reaches the ledger), so the two can be compared. An asset that ' +
          'already posted rows never switches basis: if you change this answer, the run refuses that asset with the reason.',
        defaultRationale:
          'The financial statements show the useful life you estimate for each asset; MACRS (IRS Pub. 946) is the ' +
          'schedule of the tax return, and the two differ. Booking the tax schedule keeps books and return together, a ' +
          'legitimate simplification that has to be chosen, so the book life is the default.',
        options: [
          { value: 'vida_util_nif', label: 'Book: the useful life and book method you assigned to the asset' },
          { value: 'tasa_lisr', label: 'Tax: the asset\'s tax method, MACRS by tax year with its class written (IRS Pub. 946)' },
        ],
      },
    },
  },
  {
    // F06a · El primer y el último mes de cada activo. El motor no tenía
    // convención: indexaba filas de un calendario.
    key: 'convencion_primer_mes',
    textKey: 'first_month_convention',
    category: 'contable',
    question: 'An asset bought mid-month: does it depreciate that whole month, or only the days it was owned?',
    impact:
      'Governs the first and last amount of every asset in the books. "mes_completo" charges the full month of ' +
      'the in-service date; "proporcional_dias" charges only the days owned and pushes the ' +
      'remainder to the final month. Over the life of the asset the total is identical — what ' +
      'changes is which period carries it, and therefore every monthly result in between. ' +
      'The tax schedule on Mexican books does not read it: LISR art. 31 deducts by the complete months of use, ' +
      'so a first month used in part is not deducted.',
    options: [
      { value: 'mes_completo', label: 'Whole month from the month it entered service' },
      { value: 'proporcional_dias', label: 'Pro rata by days owned in the first and last month' },
    ],
    defaultValue: 'mes_completo',
    defaultRationale:
      'It rules the books only. It is simpler to audit, and it avoids a partial amount that no one can ' +
      'reproduce a year later without knowing the exact purchase day. The income tax law does not decide it: ' +
      'LISR art. 31 deducts by «el número de meses completos del ejercicio en los que el bien haya sido utilizado», ' +
      'and the tax schedule counts those whatever you answer here.',
    whyAsking:
      'You buy a machine on the 20th. Charging the whole month overstates that month slightly; charging eleven days understates it and leaves a stub at the end. Neither is wrong — your firm picks one and stays with it.',
    whatIDo:
      'I apply the convention you pick to the first and last month of every asset in the books, and I record it on the schedule row so the amount can be reproduced.',
    ifSkipped:
      'I charge the whole month in the books, the easier of the two to reproduce.',
    priority: 26,
    // MNE-001-325 part 2c: a MACRS asset keeps its own half-year convention
    // (IRS Pub. 946; MNE-001-989), so for a United States entity this key
    // decides the book schedules only, and no LISR rule backs the default.
    jurisdictions: {
      US: {
        impact:
          'Governs the first and last amount of every asset on a book schedule. "mes_completo" charges the full month of ' +
          'the in-service date; "proporcional_dias" charges only the days owned and pushes the remainder to the final ' +
          'month. Over the life of the asset the total is identical. A MACRS asset ignores this key: the half-year ' +
          'convention of IRS Pub. 946 is its own first-month rule.',
        defaultRationale:
          'No US rule I can cite sets the first month of a book schedule, and MACRS keeps its own half-year convention ' +
          '(IRS Pub. 946), which this key does not change. The whole month can be reproduced from the in-service month ' +
          'alone, without the exact purchase day, so it is the default.',
        ifSkipped: 'I charge the whole month on book schedules; a MACRS asset keeps its half-year convention.',
        options: [
          { value: 'mes_completo', label: 'Whole month from the month it entered service (MACRS keeps its half-year convention)' },
          { value: 'proporcional_dias', label: 'Pro rata by days owned in the first and last month (MACRS keeps its half-year convention)' },
        ],
      },
    },
  },
  {
    // F06a · ¿La casilla del cierre bloquea? Precedente exacto en este mismo
    // archivo: `rep_faltante_recibido` y `rep_faltante_emitido` preguntan lo
    // mismo y las lee `getPeriodCloseStatus`.
    key: 'depreciacion_faltante_al_cierre',
    textKey: 'depreciation_missing_at_close',
    category: 'operativa',
    question: 'Closing a month with assets whose depreciation was never run: warn, or refuse?',
    impact:
      'Governs the "Depreciation calculated and posted" item on the close checklist. With ' +
      '"avisar" the month closes and the checklist says what is missing; with "bloquear" it ' +
      'refuses until the run happens. A month closed without depreciation overstates profit and ' +
      'the asset, and the error compounds because next month starts from the wrong book value.',
    options: [
      { value: 'avisar', label: 'Warn: the month closes and the checklist names what is missing' },
      { value: 'bloquear', label: 'Refuse: no month closes with depreciation pending' },
    ],
    defaultValue: 'avisar',
    defaultRationale:
      'Same default as the other two close gates in this panel, and for the same reason: a hard ' +
      'block on a control that has just started producing data would stall the first close after ' +
      'this feature ships. Turn it on once the run is part of your routine.',
    whyAsking:
      'Forgetting the depreciation run is the easiest way to close a month that looks better than it was — and unlike most mistakes it does not correct itself: next month starts from a book value that is too high.',
    whatIDo:
      'I count the active assets with no posted depreciation for the period and either warn you or refuse to close, as you choose. Either way the checklist names them.',
    ifSkipped:
      'I warn but let the month close, so the first month after this ships does not get stuck.',
    priority: 27,
  },
  {
    key: 'umbral_capitalizacion_mxn',
    textKey: 'capitalization_threshold_mxn',
    // MNE-001-325: an amount in the entity's legal currency; `_mxn` is a
    // persisted name and stays (docs/jurisdicciones.md §3.3).
    denomination: 'legal_currency',
    category: 'contable',
    question: 'From what amount is an item capitalized as a fixed asset instead of expensed?',
    impact:
      'Determines when the system asks "expense or fixed asset" when loading a CFDI. A low threshold ' +
      'interrupts often; a high one capitalizes less than it should. Also affects future depreciation.',
    options: [
      { value: '5000', label: '5,000 MXN — conservative, capitalizes almost all equipment' },
      { value: '20000', label: '20,000 MXN — common in Mexican SMEs' },
      { value: '50000', label: '50,000 MXN — only significant investments' },
    ],
    dominio: { tipo: 'numero', unidad: 'legal_currency', min: '0' },
    defaultValue: '20000',
    defaultRationale: 'Most common threshold in Mexican practice. Not a legal rule: it is internal policy.',
    whyAsking:
      "When an equipment invoice arrives I must decide whether it is this month's expense or an asset that depreciates over years. That line is your company's policy, not a SAT rule — the law sets depreciation rates, not the threshold for capitalizing.",
    whatIDo:
      'Above that amount I stop and ask you case by case instead of deciding alone. Below it, I book it as an expense without interrupting you.',
    ifSkipped:
      'I keep asking at 20,000 MXN, which may interrupt you more (or less) than you want.',
    priority: 10,
    // MNE-001-325: the line federal law draws, in dollars. The two figures are
    // quoted with their sources in src/ai/docs/us-tax.md.
    jurisdictions: {
      US: {
        defaultValue: '2500',
        defaultRationale:
          'The de minimis safe harbor of Treas. Reg. 1.263(a)-1(f)(1)(ii)(D), raised by IRS Notice 2015-82 ' +
          'for taxable years beginning on or after 1 January 2016: a taxpayer without an applicable financial ' +
          'statement may expense up to 2,500 USD per invoice or item. The 5,000 USD line of (f)(1)(i)(D) needs ' +
          'an applicable financial statement, which I cannot see, so the lower line is the default.',
        whyAsking:
          'When an equipment invoice arrives I must decide whether it is an expense or an asset that depreciates. ' +
          'Federal law lets you expense small purchases under an annual de minimis election: up to 2,500 USD per ' +
          'invoice, or 5,000 USD with an applicable financial statement. Where your line sits is your policy.',
        ifSkipped: 'I keep asking at 2,500 USD, the line for a taxpayer without an applicable financial statement.',
        options: [
          { value: '2500', label: '2,500 USD — the de minimis line without an applicable financial statement' },
          { value: '5000', label: '5,000 USD — the de minimis line with an applicable financial statement' },
        ],
      },
    },
  },
  {
    key: 'politica_restaurantes',
    textKey: 'restaurant_meal_treatment',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'Restaurant meals (8.5% deductible): how are they recorded?',
    impact:
      'Defines whether the system splits each meal into two lines (deductible / non-deductible) or sends ' +
      'everything to non-deductible with the adjustment made in the return. Affects the tax-book reconciliation.',
    options: [
      { value: 'split_85', label: 'Split 8.5% deductible / 91.5% non-deductible in the entry' },
      { value: 'no_deducible', label: 'All to non-deductible; adjust in the return' },
    ],
    defaultValue: 'split_85',
    defaultRationale: 'Keeps the books aligned with the actual deduction without extra work at close.',
    whyAsking:
      'The income tax law lets you deduct only 8.5% of restaurant meals. The other 91.5% is a real expense but not deductible, and mixing them makes the tax reconciliation harder at year-end.',
    whatIDo:
      'I split each restaurant invoice into two lines — deductible and non-deductible — or send it whole to non-deductible, whichever you choose.',
    ifSkipped:
      'I split 8.5/91.5, which keeps the books aligned but adds a line to each meal.',
    priority: 20,
  },
  {
    key: 'tratamiento_ieps',
    textKey: 'ieps_treatment',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'Is the company an IEPS taxpayer that passes it on?',
    impact:
      'If it is not, the IEPS passed on to it becomes part of the cost. If it is, it is creditable. ' +
      'Determines the account for every purchase with IEPS (fuel, beverages, tobacco).',
    options: [
      { value: 'costo', label: 'Not a taxpayer: IEPS is part of the cost' },
      { value: 'acreditable', label: 'Is a taxpayer: IEPS is creditable' },
    ],
    defaultValue: 'costo',
    defaultRationale: 'Most companies are not IEPS taxpayers (LIEPS art. 4).',
    whyAsking:
      'IEPS is only creditable if your company is a taxpayer of that tax and passes it on. For everyone else it is part of the cost of the goods. I cannot tell which case you are from the invoice.',
    whatIDo:
      'It decides the account for every purchase carrying IEPS: fuel, beverages, tobacco.',
    ifSkipped:
      'I treat it as cost, which is right for most companies but understates your creditable tax if you are an IEPS taxpayer.',
    priority: 30,
  },
  {
    // MNE-001-148 (#309) · Fees that should carry a withholding and do not.
    // Reader: pre-registration-service.ts, passed to the classifier; the
    // case and the options live in withholding-law.ts, and the close checklist
    // lists what was recorded as issued (period-close.ts).
    key: 'fees_without_withholding',
    textKey: 'fees_without_withholding',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'An individual (regime 612) bills your company for professional services and the CFDI declares no ISR withheld. What happens?',
    impact:
      'Governs received CFDIs from an individual under regime 612 whose concepts are all professional services ' +
      '(legal, consulting, accounting, engineering, software development, medical): a purchase of goods, or a ' +
      'CFDI with any concept that is not one of those services, is never taken for fees. "request_substitute_cfdi" ' +
      'holds the CFDI in the inbox, writes nothing to the ledger and says to ask the vendor for a substitute CFDI ' +
      'with the withholding. "withhold_by_law" computes 10 % of ISR and two thirds of the VAT from legal_parameters ' +
      'and holds that entry for review. "record_as_issued" posts the CFDI as it comes, with no withholding, and ' +
      'the close checklist lists it under fees-without-withholding.',
    options: [
      { value: 'request_substitute_cfdi', label: 'Hold it and ask the vendor for a substitute CFDI with the withholding' },
      { value: 'withhold_by_law', label: "Compute the law's withholding and hold the entry for review" },
      { value: 'record_as_issued', label: 'Record it as issued, with a warning in the close checklist' },
    ],
    defaultValue: 'request_substitute_cfdi',
    defaultRationale:
      'A legal entity that pays fees without withholding is jointly liable for the tax (CFF 26-I) and the ' +
      'expense may not be deductible (LISR 27-V). The CFDI belongs to a third party: the clean remedy is a ' +
      'substitute from the vendor, and nothing is booked on a figure that will change.',
    whyAsking:
      'When your company pays an individual for professional services it has to withhold part of the ISR and ' +
      'the VAT. If the invoice does not show the withholding, either the vendor made a mistake or the payment ' +
      'will be made in full. Whether to wait for a corrected invoice, withhold anyway or book it as it came is ' +
      'a call for your firm.',
    whatIDo:
      'By default I hold the invoice and tell you to ask the vendor for a substitute. With "withhold_by_law" I ' +
      'propose the entry with the withholding the law requires and leave it for you to review. With ' +
      '"record_as_issued" I post it as it came and list it in the close checklist.',
    ifSkipped:
      'I hold those invoices until a substitute CFDI with the withholding arrives: nothing reaches your books.',
    priority: 31,
  },
  {
    // MNE-001-057 (#309) · A declared withholding that differs from the law's.
    // Reader: pre-registration-service.ts, which passes the answer to the
    // classifier's `withholding_mismatch` question; the close checklist lists
    // what was recorded as issued (period-close.ts).
    key: 'withholding_mismatch',
    textKey: 'withholding_mismatch',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      "A received CFDI declares a withholding (ISR or VAT) other than the one the law requires of your company as payer. What happens?",
    impact:
      "Governs received CFDIs on which a legal entity withholds by law (an individual's fees, commission or lease of real estate or movable goods, land freight, scrap bought for the industry or trade, an individual in RESICO) and whose declared withholding differs from the law's beyond rounding; professional fees under regime 612 that declare no ISR withheld follow fees_without_withholding instead. \"request_substitute_cfdi\" holds the CFDI in the inbox, writes nothing to the ledger and says to ask the vendor for a substitute CFDI. \"withhold_by_law\" proposes the entry with the law's withholding and holds it for review. \"record_as_issued\" posts the CFDI with its declared withholding, and the close checklist lists it under fees-without-withholding.",
    options: [
      { value: 'request_substitute_cfdi', label: "Hold it and ask the vendor for a substitute CFDI" },
      { value: 'withhold_by_law', label: "Book the law's withholding and hold the entry for review" },
      { value: 'record_as_issued', label: "Record it as declared, with a warning in the close checklist" },
    ],
    defaultValue: 'request_substitute_cfdi',
    defaultRationale:
      "The payer is jointly liable for the tax it should have withheld (CFF 26-I) and the expense is deductible only if the withholding was made and paid (LISR 27-V). The CFDI belongs to a third party: the clean remedy is a substitute from the vendor, and nothing is booked on a figure that will change.",
    whyAsking:
      "When your company withholds by law, the invoice has to show the same withholding the law requires. If it shows another, either the vendor made a mistake or the case is not the one the law describes. Whether to wait for a corrected invoice, withhold the law's amount anyway or book it as it came is a call for your firm.",
    whatIDo:
      "By default I hold the invoice and tell you to ask the vendor for a substitute. With \"withhold_by_law\" I propose the entry with the law's withholding and leave it for you to review. With \"record_as_issued\" I post it as it came and list it in the close checklist.",
    ifSkipped:
      "I hold those invoices and ask you about each one: nothing reaches your books until a substitute arrives or you answer.",
    priority: 32,
  },
  {
    // Decision review #1508: three options, each saying what the code does today. The
    // default is the norm's: LISR art. 76 fr. XIV. Read by the CFDI classifier (the
    // expense-or-asset question and the cost-of-sales road), through DEFAULT_THRESHOLDS
    // when there is no panel to read.
    key: 'lleva_inventarios',
    textKey: 'inventory_method',
    category: 'contable',
    question: 'Which inventory system does the company keep for its merchandise?',
    impact:
      'Governs received CFDIs of merchandise. Perpetual: a CFDI from a vendor marked as a merchandise supplier, ' +
      'whatever its amount, and any CFDI at or above the capitalization threshold are held with inventory (1140) ' +
      'among the answers; nothing reaches 1140 without a person; an invoice line that names an item posts its cost of sales when the invoice is issued, and a sale that arrives as an issued CFDI posts it once `inventory sale assign` names its item. ' +
      'Periodic or no inventory control: a purchase from a vendor marked as a merchandise supplier posts to ' +
      'cost of sales (5100) with no question, and inventory is not offered. An entity that keeps no items posts no cost for a sale under any of ' +
      'the three: `annual inventory close` drafts the year-end adjustment to the counted inventory. A vendor not marked keeps its expense account under all three. ' +
      '`inventory item create` gives an entity an item only under perpetual inventories (item-service.ts).',
    options: [
      // #1508: no option promises what nothing posts. The cost of a sale is #1464's; the
      // year-end adjustment to the count is a draft of `annual inventory close` (MNE-001-884).
      {
        value: 'perpetuos',
        label: 'Perpetual (LISR art. 76 fr. XIV): merchandise purchases are offered to inventory (1140); an invoice line that names an item posts its cost of sales at issue',
      },
      {
        value: 'periodico',
        label:
          'Periodic (RLISR art. 83, only for the activities of RMF rule 3.3.3.2): a purchase from a vendor marked as a ' +
          'merchandise supplier goes to cost of sales (5100) as a purchase of the year; `annual inventory close` drafts the year-end adjustment to the count',
      },
      {
        value: 'directo',
        label: 'No inventory control: a purchase from a vendor marked as a merchandise supplier goes to cost of sales (5100); any other, to its expense account',
      },
    ],
    defaultValue: 'perpetuos',
    defaultRationale:
      'LISR art. 76 fr. XIV requires a company to keep its inventory control under the perpetual system, and CFF ' +
      'art. 55 fr. IV allows a presumptive assessment when the control is not kept. The default posts nothing ' +
      'without a person: it only adds inventory to the answers of a held merchandise CFDI.',
    whyAsking:
      'The law asks for perpetual inventories (LISR art. 76 fr. XIV). The periodic variation of RLISR art. 83 is open ' +
      'only to the activities RMF rule 3.3.3.2 lists: lodging, beauty salons and barbershops that provide goods, and ' +
      'bread, cakes and canapés. The invoice looks identical either way: only you know which one the company keeps.',
    whatIDo:
      'On perpetual inventories I hold each invoice from a vendor marked as a merchandise supplier, and each one at ' +
      'or above the capitalization threshold, with inventory among its answers. On periodic inventories or none, a ' +
      'purchase from a vendor marked as a merchandise supplier goes to cost of sales (5100). When an invoice whose line ' +
      'names an item is issued, I post its cost of sales; a sale that arrives as an issued CFDI posts it once ' +
      '`inventory sale assign` names its item. A count of an item that differs from its books waits as a draft for a ' +
      'person to approve. For an entity that keeps no items, `annual inventory close` leaves the year-end adjustment to ' +
      'the count as a draft.',
    ifSkipped:
      'I run on perpetual inventories: an invoice from a vendor marked as a merchandise supplier, or one at or above ' +
      'the capitalization threshold, is held with inventory among its answers, and nothing reaches inventory until ' +
      'someone answers it.',
    priority: 25,
  },
  {
    // MNE-001-1204 (#1464, part 3 of 14) · The cost formula of an
    // interchangeable item. Reader: `readInventoryCostFormula`
    // (inventory/cost-formula.ts), once for each `inventory item create`; the
    // item keeps the formula it was born with. LIFO is refused by key in
    // `resolvePolicy` and in the reader.
    key: 'inventory_cost_formula',
    textKey: 'inventory_cost_formula',
    category: 'contable',
    question: 'Which cost formula do the entity\'s interchangeable inventory items use?',
    impact:
      'Governs the formula an interchangeable item is born with; cost-formula.ts reads it once for each `inventory item create` without --specific, and the item keeps that formula afterwards. ' +
      'With "weighted_average" a sale will be costed at the average cost of what is on hand. With "fifo" the units bought first leave first. ' +
      'LIFO is refused by key: NIF C-4 and IAS 2 do not admit it, and on US GAAP books it waits for the United States work of release 1.2. ' +
      'Items are created only under lleva_inventarios = perpetuos, and an invoice line that names an item posts its cost of sales by that formula when the invoice is issued.',
    options: [
      { value: 'weighted_average', label: 'Weighted average: a sale at the average cost of what is on hand' },
      { value: 'fifo', label: 'First in, first out: the units bought first leave first' },
    ],
    defaultValue: 'weighted_average',
    defaultRationale:
      'NIF C-4, as the registry manual of this system summarises it, accepts identified cost, average and FIFO and does not permit UEPS (LIFO); IAS 2, as the IFRS manual of this system carries it, admits FIFO or weighted average for interchangeable items, prohibits LIFO and asks for the same formula for inventories of similar nature and use. ' +
      'When prices rise, the weighted average carries the lower inventory and the higher cost of sales of the two, the conservative option of ADR-0006. ' +
      'FIFO is also admitted, and stays for the firm that decides it.',
    whyAsking:
      'Both formulas are admitted for goods that can be exchanged for one another, and they give a different cost of sales and a different inventory when prices move. Which one the books keep is the firm\'s choice.',
    whatIDo:
      'Each item you create takes the formula answered here and keeps it, unless you create it with --specific, for goods that are not interchangeable: that one is costed by the lot each sale names. A LIFO answer I refuse, naming the norm.',
    ifSkipped: 'Each item is created under the weighted average.',
    priority: 26,
  },
  {
    // MNE-001-1212 (#1464, part 11 of 14) · Where the write-down of an item to
    // its net realizable value is credited. Reader: `readNrvWritedownCredit`
    // (inventory/nrv-record.ts), once for each `inventory nrv record`; an
    // answer outside the options is refused there, never read as the default.
    key: 'inventory_nrv_writedown_credit',
    textKey: 'inventory_nrv_writedown_credit',
    category: 'contable',
    question: 'When an inventory item is worth less than its cost, is the write-down credited to an allowance or to the inventory itself?',
    impact:
      'Governs which account `inventory nrv record` credits when the net realizable value a person captures is below cost; nrv-record.ts reads it once for each capture. With "allowance" the write-down goes to the account of the estimacion_inventario role (1149): the item keeps its cost, a later sale leaves at that cost, and the next capture releases what the units sold no longer need. With "direct" it goes to the inventory account of the item (1140), and a later sale leaves at the written-down cost. Either way it waits as a draft for a person to approve, and a recovery never exceeds what was written down.',
    options: [
      { value: 'allowance', label: 'An allowance (1149): the item keeps its cost' },
      { value: 'direct', label: 'The inventory itself (1140): the item takes the lower cost' },
    ],
    defaultValue: 'allowance',
    defaultRationale:
      'NIF C-4, as the registry manual of this system summarises it, carries inventory at the lower of cost and net realizable value; IAS 2, as the IFRS manual of this system carries it, admits crediting the write-down to an allowance or directly to the inventory, and makes the recovery mandatory up to the original cost. Between the two, the allowance is the conservative option of ADR-0006 by the reading of this system, not by the norm: it keeps the cost of each item in sight, so the recovery is capped without rebuilding it. Crediting the inventory is also admitted, and stays for the firm that decides it.',
    whyAsking:
      'Both credits are admitted and leave the same total on the balance sheet. They differ in where the write-down is seen and in the cost at which the units leave when they are sold.',
    whatIDo:
      'When you capture the net realizable value of an item with its source, I compare it with its cost and leave the write-down, or its recovery, as a draft. I never estimate the figure.',
    ifSkipped: 'Each write-down is proposed against the allowance (1149).',
    priority: 27,
  },
  {
    // MNE-001-1214 (#1464, part 13 of 14) · What a close does when the inventory
    // account and the items disagree. Reader: `getPeriodCloseStatus`'s
    // box 8b (accounting/period-close.ts), only for an entity that keeps items;
    // any answer but `warn` blocks, as `severityOfMissingCloseStep` says.
    key: 'inventory_subledger_difference_at_close',
    textKey: 'inventory_subledger_difference_at_close',
    category: 'contable',
    question: 'When the inventory account and the items disagree at the end of a period, does the close stop or only warn?',
    impact:
      'Governs the close box `inventory-subledger-delta`; period-close.ts reads it once for each close check of an entity that keeps items under perpetual inventories. The box compares what the inventory accounts of the items (1140) hold on the last day of the period with the value of the movements of those items, as `inventory reconcile --as-of` prints it. With "block" a difference stops the close; with "warn" the checklist says it and the close goes on. An entity with no items never sees the box.',
    options: [
      { value: 'block', label: 'Block the close until both sides agree' },
      { value: 'warn', label: 'Warn in the checklist, and let the close go on' },
    ],
    defaultValue: 'block',
    defaultRationale:
      'NIF C-4, as the registry manual of this system summarises it, and IAS 2, as the IFRS manual of this system carries it, carry inventory at the lower of cost and net realizable value; neither says what a close does when the account and the items disagree. Blocking is the conservative option of ADR-0006 by the reading of this system, not by the norm: a month sealed over the difference leaves on the balance sheet an inventory that no item explains, and correcting it afterwards takes a reopening. The receivables and payables boxes of the same checklist always block.',
    whyAsking:
      'The difference is usually an entry posted by hand to the inventory account, or a purchase sent to it that no item received. Only your firm knows whether it seals a month with that pending.',
    whatIDo:
      'At each close check I compare both sides and name the entries that explain the difference, the re-costing drafts nobody reviewed and the sales that still have no cost. I correct nothing by myself.',
    ifSkipped: 'A difference between the inventory account and the items blocks the close.',
    priority: 28,
  },
  {
    // MNE-001-884 (#1464) · What the year end does with the inventory counted
    // when no item keeps it. Reader: `proposeYearEndCount`
    // (inventory/year-end-count.ts), once for each `annual inventory close`.
    key: 'inventory_period_end_method',
    textKey: 'inventory_period_end_method',
    category: 'contable',
    question: 'At year end, does the inventory account go to the counted inventory, for an entity that does not keep its inventory by item?',
    impact:
      'Governs `annual inventory close`, which year-end-count.ts serves; it reads this key once for each run. With "counted_adjustment_draft" the command takes the inventory counted at year end, with its source, and leaves one draft for `mnemosine review` that brings the inventory account (1140) to the count against cost of sales (5100), in either direction, under every answer to lleva_inventarios; approved, it posts into period 13. With "no_adjustment" the command refuses and leaves nothing. Under both, the checklist of the last period of the year warns when 1140 was charged in the year and credited nothing. An entity whose items have movements is refused under both: its count is per item.',
    options: [
      { value: 'counted_adjustment_draft', label: 'A draft that brings inventory to the count against cost of sales, for a person to approve' },
      { value: 'no_adjustment', label: 'No adjustment from this system: the firm books the count by hand' },
    ],
    defaultValue: 'counted_adjustment_draft',
    defaultRationale:
      'NIF C-4, as the registry manual of this system summarises it, charges cost of sales and credits the inventory for what is sold, and IAS 2, as the IFRS manual of this system carries it, takes the carrying amount of what is sold to cost of sales in the period of its revenue. Without items no sale posts that cost, so the year ends with purchases that are all inventory or all cost; the count at year end gives the cost as a whole. A draft that a person approves states it without posting anything unreviewed, the conservative option of ADR-0006. "no_adjustment" is for a firm that books the count by hand.',
    whyAsking:
      'Without an inventory kept by item I cannot know what was sold at cost: only the count at year end says it. Some firms give me the count and review my draft; others book that adjustment themselves.',
    whatIDo:
      'With "counted_adjustment_draft" I turn the count you give me into one draft and post nothing. With "no_adjustment" I refuse the command and the adjustment is yours.',
    ifSkipped:
      'When you give me the year-end count I leave its adjustment as a draft for review; nothing posts without a person.',
    priority: 27,
  },
  {
    key: 'cfdi_periodo_cerrado',
    textKey: 'cfdi_from_closed_period',
    category: 'contable',
    question: 'A CFDI from an already-closed period: in which period is it recorded?',
    impact:
      'Defines whether the system proposes the current open period or flags the document to reopen the ' +
      'original period. Affects the comparability of the financial statements.',
    options: [
      { value: 'periodo_actual', label: 'Record in the current open period' },
      { value: 'preguntar', label: 'Ask case by case' },
      { value: 'reabrir', label: 'Reopen the original period (requires authorization)' },
    ],
    defaultValue: 'preguntar',
    defaultRationale: 'With no policy defined, each case is escalated instead of assumed.',
    whyAsking:
      'A December invoice that arrives in February has no obvious home: booking it in the closed period breaks comparability, booking it today distorts the current month. Firms handle this differently.',
    whatIDo:
      'It decides whether I propose the current open period, flag the document to reopen the original one, or ask you each time.',
    ifSkipped:
      'I ask you each time, which is the safest default but the most interruptive.',
    priority: 40,
  },
  {
    // MNE-001-096 (#312): the census keeps every type the SAT lists; this key
    // decides which of them count toward completeness. Read by
    // `completenessTypes` (src/services/sat-census/census.ts), which the census
    // load prints and MNE-001-119 reconciles with.
    key: 'census_cfdi_types',
    textKey: 'census_cfdi_types',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Which CFDI types in the SAT census count toward completeness at close?',
    impact:
      'The SAT census lists every CFDI issued and received: income (I), credit notes (E), payment ' +
      'receipts (P), payroll (N) and transfers (T). Every type is kept; this decides which of them the ' +
      'completeness check reports as missing when they are not posted. Adding N checks the payroll the ' +
      'entity stamped against the payroll it posted.',
    options: [
      { value: 'invoices_and_payments', label: 'Income, credit notes and payment receipts (I, E, P)' },
      { value: 'plus_payroll', label: 'Also payroll (I, E, P, N)' },
      { value: 'all_types', label: 'Every type, transfers included (I, E, P, N, T)' },
    ],
    defaultValue: 'invoices_and_payments',
    defaultRationale:
      'Owner decision of 2026-09-26 on issue 312: payroll and transfers do not show as missing by default. ' +
      'I, E and P are the CFDI that support the entries of revenue, purchases and their collection or ' +
      'payment (CFF art. 29 and 29-A; LISR art. 27 fr. III; LIVA art. 5 fr. II). A payroll CFDI (N, ' +
      'LISR art. 99 fr. III) supports an expense the payroll module posts as a whole, not one entry per ' +
      'receipt, and a transfer CFDI (T) records goods in transit with no consideration, so neither maps ' +
      'to a posted document one by one. A firm that also reconciles its stamped payroll chooses N.',
    whyAsking:
      'The SAT lists payroll receipts and transfer documents too. Some firms check those against the books, others do not.',
    whatIDo:
      'I count the CFDI of the types you choose when I tell you what is missing from the books; the rest stay in the census.',
    ifSkipped: 'I count income, credit notes and payment receipts, and leave payroll and transfers out.',
    priority: 40,
  },

  {
    // MNE-001-119 (#312): how a CFDI the SAT lists and the books do not carry
    // weighs at close. Read by `severityOfCensusGap`
    // (src/services/sat-census/reconcile.ts) for the `sat-census-missing` box.
    key: 'census_missing_at_close',
    textKey: 'census_missing_at_close',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'A CFDI the SAT lists is missing from the books at close: which direction stops the close?',
    impact:
      'The SAT census is read against what was posted. A CFDI you issued that is not posted understates ' +
      'income and the IVA you owe; a CFDI you received that is not posted understates a deduction and the ' +
      'IVA you can credit. This decides whether each direction stops the close or only warns.',
    options: [
      { value: 'issued_blocks', label: 'Issued stops the close; received warns' },
      { value: 'both_block', label: 'Both directions stop the close' },
      { value: 'both_warn', label: 'Both directions only warn' },
    ],
    defaultValue: 'issued_blocks',
    defaultRationale:
      'An issued CFDI is income the entity already stamped and the SAT already holds: leaving it unposted ' +
      'understates the ISR base and the IVA trasladado of the month (LISR art. 17; LIVA arts. 1-B and 17), ' +
      'and the books must record every operation (CFF art. 28 fr. I). A received CFDI that is not posted ' +
      'is a right not yet exercised: the deduction and the IVA acreditable can still be claimed in a later ' +
      'period (LISR art. 27 fr. III; LIVA art. 5), so it warns. A firm that wants the books to match the SAT ' +
      'both ways before any close chooses both_block.',
    whyAsking:
      'Missing an issued CFDI and missing a received one do not cost the same, and firms differ on how much of that they accept at close.',
    whatIDo:
      'I list what the SAT has and the books lack in the close checklist, and stop the close only for the directions you choose.',
    ifSkipped: 'A missing issued CFDI stops the close and a missing received one warns.',
    priority: 40,
  },

  // ── Received CFDI → vendor bill, when a person approves the AI draft (#318) ──
  //
  // The CFDI rules the amounts (the liability and the creditable taxes come
  // from it); the account distribution is the firm's own coding. Both keys are
  // read by registrarFacturaDeBorradorAprobado (pre-registration-service.ts).
  {
    key: 'cfdi_tolerancia_cuadre',
    textKey: 'cfdi_reconciliation_tolerance',
    category: 'contable',
    question:
      'When an approved draft is checked against its CFDI, how much difference per figure still counts as rounding?',
    impact:
      'Approving the draft of a received CFDI creates the vendor bill, and the approved entry must match the ' +
      'XML figure by figure: total, transferred VAT, each withholding, and subtotal minus discount. A difference ' +
      'within the tolerance passes; anything larger rolls the whole approval back and names the figure. The ' +
      'difference is never absorbed by moving cents to another account.',
    options: [
      { value: '0.01', label: 'One cent per figure — only true rounding' },
      { value: '0', label: 'Exact match or nothing' },
    ],
    dominio: {
      tipo: 'numero',
      unidad: 'MXN',
      min: '0',
      max: '1',
      decimales: 2,
      porQueElTope:
        'The ceiling of one peso is ours, not the law\'s. A larger difference between the entry and the CFDI ' +
        'is not rounding: it is a different amount, and accepting it would register a liability or a ' +
        'creditable tax the document does not support. A firm that truly needs more has to widen this ' +
        'ceiling in the catalog, so the change is written down with its author and date.',
    },
    defaultValue: '0.01',
    defaultRationale:
      'The SAT accepts rounding differences in per-line taxes (Anexo 20), and a cent per figure is what that ' +
      'rounding produces. More than a cent is not rounding: it is another amount than the one the CFDI ' +
      'supports (CFF 29 and 29-A; LIVA art. 5 fracc. II and III).',
    whyAsking:
      'When you approve the entry for a supplier invoice I check it against the XML. I need to know how much ' +
      'rounding you accept before I refuse it.',
    whatIDo:
      'Within the tolerance I create the bill and post the entry. Beyond it I refuse the approval and tell you ' +
      'which figure is off and by how much.',
    ifSkipped: 'I allow one cent per figure.',
    priority: 45,
  },
  {
    key: 'lineas_factura_desde',
    textKey: 'bill_lines_source',
    category: 'contable',
    question: 'When an approved draft creates the vendor bill, where do the bill lines come from?',
    impact:
      'The bill header (subtotal, taxes, total) always comes from the CFDI. This decides the lines: either your ' +
      'own coding in the approved entry, or one line per CFDI concept. Concepts only take an account when the ' +
      'entry splits one to one with them; otherwise the approval is refused, never prorated.',
    options: [
      { value: 'poliza', label: 'One line per non-tax debit of the approved entry, with its account and amount' },
      {
        value: 'conceptos_cfdi',
        label: 'One line per CFDI concept (description, quantity, SAT key); refused if the entry does not split one to one',
      },
    ],
    defaultValue: 'poliza',
    defaultRationale:
      'Which accounts an expense goes to is an internal decision of whoever books it: several concepts can go ' +
      'to one account, or one concept can be split. The approved entry already records that decision, and ' +
      'the bill should reflect it rather than force the vendor\'s wording onto the ledger.',
    whyAsking:
      'Some firms want the bill to read like the supplier\'s invoice, concept by concept; others want it to ' +
      'follow how they coded the expense.',
    whatIDo:
      'By default each non-tax debit of the entry you approved becomes a bill line. With "conceptos_cfdi" I copy ' +
      'the concepts and refuse when your entry does not split the same way.',
    ifSkipped: 'The bill lines follow the entry you approved.',
    priority: 50,
  },
  {
    // Read by registrarFacturaDeBorradorAprobado (#318, PR1b). Whatever the
    // answer, an unattended approval (threshold auto-post, approval policy,
    // REST) cannot ask anyone, so for it 'preguntar' behaves as 'rechazar'.
    key: 'proveedor_desconocido_al_aprobar',
    textKey: 'unknown_vendor_on_approval',
    category: 'contable',
    question:
      'When you approve the draft of a received CFDI whose issuer is not in the vendor catalog, what happens?',
    impact:
      'Approving creates the vendor bill, and a bill needs a registered vendor. Registering one creates a ' +
      'counterparty from the name and RFC written inside a third party\'s XML. Either the approval is refused ' +
      'until someone registers the vendor, or `mnemosine review` asks you, and your yes registers the vendor, ' +
      'the bill and the entry in one transaction.',
    options: [
      { value: 'rechazar', label: 'Refuse the approval and name the command that registers the vendor' },
      { value: 'preguntar', label: 'Ask in `mnemosine review` whether to register the vendor; no means refuse' },
    ],
    defaultValue: 'rechazar',
    defaultRationale:
      'It is the rule `bill inbox run` already follows: no vendor is created without an explicit act by a ' +
      'person, and the approval of an entry is not, by itself, the approval of new master data.',
    whyAsking:
      'Some firms register every supplier on purpose before booking anything; others prefer to confirm a new ' +
      'supplier while they review its first invoice.',
    whatIDo:
      'By default I refuse the approval, nothing is posted, and I tell you the command that registers the ' +
      'vendor. With "preguntar", the review asks you, and only your yes creates the vendor.',
    ifSkipped: 'I refuse the approval until the vendor is registered.',
    priority: 55,
  },

  // ── Payment receipts (REP) ──
  //
  // A REP —CFDI type P, the payment-receipt complement— is the document that
  // proves a PPD invoice was actually paid. Under LIVA art. 5 fracc. III the
  // input VAT is creditable only once paid, so the REP is what moves VAT from
  // "pending" to "creditable". Every decision below changes which month a
  // peso of tax lands in, so none of them can be hard-coded: they are the
  // firm's criteria, not the system's.
  {
    key: 'rep_pago_no_registrado',
    textKey: 'rep_payment_not_recorded',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'A payment receipt (REP) arrives and no matching payment is on file: what happens?',
    impact:
      'Decides whether ingesting a REP can move money on its own. Creating the payment is what releases ' +
      'the parked VAT, because the release hangs off the payment applications — but it also means the ' +
      'system moves the bank without a human having recorded it.',
    options: [
      { value: 'crear_pago', label: 'Create the payment and apply it to each related document' },
      { value: 'revision', label: 'Register the receipt and leave the link for a person to confirm' },
    ],
    defaultValue: 'crear_pago',
    defaultRationale:
      'The REP is documentary proof that the money already moved: it carries the payment date and method. ' +
      'Creating the payment routes it through the single door that also releases the VAT. ' +
      'A third option — posting the cash directly, with no payment record — is deliberately NOT offered: ' +
      'it is what double-credits the bank when the payment was also captured by hand, and it leaves the ' +
      'VAT parked forever. There is no legacy behaviour to stay compatible with, because this door never ' +
      'worked: a type-P CFDI died with UNSUPPORTED_TYPE before reaching any posting.',
    whyAsking:
      'When your supplier sends the receipt for an invoice you paid, I can either take it as the record of that payment, or wait until someone confirms it. Firms that capture bank movements daily want to confirm; firms that book straight from CFDIs want me to take it.',
    whatIDo:
      'With "crear_pago" I record the payment and apply it to the invoices the receipt names, which is what lets me credit the VAT that was waiting, but only when its payment form moved money: 02, 03, 04 or 28 against the bank, except that a supplier receipt paid by credit card moves your credit card, and 01 against your one cash box. With any other form, or when you have several bank accounts or cards (or no card for a receipt paid by card) and the receipt does not name which one moved, the receipt waits for a person. With "revision" I file the receipt and ask you.',
    ifSkipped:
      'I create the payment. If you also capture payments by hand, tell me — otherwise we could end up with the same payment twice.',
    priority: 20,
  },
  {
    key: 'rep_tolerancia_importe',
    textKey: 'rep_amount_tolerance',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'How much difference between the receipt and the recorded payment still counts as rounding?',
    impact:
      'Used twice: to decide whether a hand-captured payment is the same event as the receipt, and to ' +
      'compare the VAT the receipt declares (ImpuestosDR) against the proration over the invoice. ' +
      'Beyond it, the receipt goes to review: matching a payment that is not the same one credits VAT ' +
      'for an amount different from what was actually paid.',
    options: [
      { value: '0.01', label: 'One cent — only true rounding' },
      { value: '1.00', label: 'One peso' },
      { value: '0', label: 'Exact match or nothing' },
    ],
    dominio: { tipo: 'numero', unidad: 'MXN', min: '0' },
    defaultValue: '0.01',
    defaultRationale:
      'The comparison runs per related document, not receipt-against-payment, and the VAT proration ' +
      'already settles its remainder on the last instalment. A difference larger than a cent is not ' +
      'rounding: it is another instalment, another exchange rate, or a different payment.',
    whyAsking:
      'Receipts and your own records rarely differ, but when they do it matters whether it is a cent of rounding or a different payment altogether.',
    whatIDo: 'Within the tolerance I match them. Outside it I leave the receipt for you to look at.',
    ifSkipped: 'I allow one cent.',
    priority: 45,
  },
  {
    key: 'rep_documento_desconocido',
    textKey: 'rep_unknown_document',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'The receipt names an invoice the system does not have: what happens to that VAT?',
    impact:
      'Without the original invoice there is no base to prorate the VAT of that instalment. Decides ' +
      'whether the receipt waits in review until a person runs mnemosine rep reconcile once its invoice ' +
      'is in the system, or the documents it knows go on as usual and the unknown one\'s share and VAT ' +
      'are never recorded from this receipt.',
    options: [
      {
        value: 'esperar',
        label:
          'Wait: the whole payment in the receipt waits in review, the known invoices it pays included, ' +
          'and none of its VAT is transferred',
      },
      { value: 'postear_sin_iva', label: 'Match the cash and leave the VAT untransferred, with a warning' },
      {
        value: 'preguntar',
        label: 'Same as "Wait": the receipt waits in review and no VAT amount is asked for. Kept for firms that already chose it.',
      },
    ],
    defaultValue: 'esperar',
    defaultRationale:
      'SAT bulk downloads arrive out of order, so a receipt reaching us before its invoice is normal, not ' +
      'exceptional. The VAT is not lost: it stays parked, which is exactly where LIVA art. 5 fracc. III ' +
      'wants it until a document supports it. When the receipt DOES carry ImpuestosDR, that figure is ' +
      'checked against the proration over the original invoice: if they diverge beyond the tolerance, ' +
      'the receipt goes to review instead of releasing either figure silently.',
    whyAsking:
      'Receipts often arrive before the invoice they refer to. I can hold the tax until the invoice shows up, or move on without it.',
    whatIDo:
      'By default I leave the receipt in review. Nothing retries it on its own: once its invoice is in the ' +
      'system, running mnemosine rep reconcile links it.',
    ifSkipped: 'I wait. Nothing is lost — the tax stays where it was.',
    priority: 45,
  },
  {
    // MNE-001-524 (#672). A payment node that pays only annulled invoices always goes to review;
    // the fork is the node that also pays a live one. Reader: ligarPagoREP, issued side only.
    key: 'rep_voided_document',
    textKey: 'rep_voided_document',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'A payment in a receipt (REP) covers a live invoice and one the books annulled: what happens?',
    impact:
      'Applies to a receipt the entity issued or received; a received invoice also counts as annulled when the SAT reports its CFDI cancelled. With "review" the whole payment waits for a person, so the VAT of the live invoice stays as not yet collected or paid until then. With "post_live_documents" the payment is recorded for the live invoices only and their VAT is released; the share of the annulled invoice stays unbooked, with a warning saved on the receipt.',
    options: [
      { value: 'review', label: 'Review: hold the whole payment and name the annulled invoice' },
      { value: 'post_live_documents', label: 'Post the live invoices and leave the annulled one unbooked, with a warning' },
    ],
    defaultValue: 'review',
    defaultRationale:
      'A receipt is issued only when the money is actually received (SAT, Guía de llenado del complemento para recepción de pagos, Apéndice 6, question 11), so one that names an invoice the books voided contradicts them, and only a person can say which is wrong; ADR-0006 picks the option that does not post without review, as `rep_documento_desconocido` does by waiting. A firm that books straight from CFDIs may post the live documents, whose VAT is caused when collected (LIVA arts. 1o.-B, 11 and 17) and credited when paid (LIVA art. 5o. fr. III); the VAT of the annulled one has no CFDI that states it (LIVA art. 5o. fr. II).',
    whyAsking:
      'When one bank movement pays several invoices and one of them is void or cancelled in the books, either the receipt or the books are wrong. Some firms want to settle that before anything is recorded; others want the invoices that do stand collected or paid at once.',
    whatIDo:
      'By default I send the whole payment to review and name the annulled invoice. With "post_live_documents" I collect or pay the live invoices, apply nothing to the annulled one and save a warning that names it.',
    ifSkipped: 'The whole payment goes to review, naming the annulled invoice.',
    priority: 45,
  },
  {
    key: 'rep_ventana_dias',
    textKey: 'rep_match_window_days',
    jurisdictions: MEXICO_ONLY,
    category: 'operativa',
    question: 'How many days apart can the receipt date and the recorded payment be and still be the same event?',
    impact:
      'A window that is too narrow produces false negatives, and a false negative ends in a duplicated ' +
      'payment — which is the exact harm the matching exists to prevent.',
    options: [
      { value: '0', label: 'Same day exactly' },
      { value: '3', label: 'Three calendar days' },
      { value: '15', label: 'Fifteen days, for monthly capture' },
    ],
    dominio: { tipo: 'numero', unidad: 'dias', min: '0' },
    defaultValue: '3',
    defaultRationale:
      'The date is a matching heuristic, not a tax fact: what the SAT checks are the amounts and the ' +
      'chain of instalments. Payments captured by hand usually carry the statement date rather than the ' +
      'value date, and three days covers that gap without spanning two instalments of the same document.',
    whyAsking:
      'Your records and the receipt rarely carry the exact same date. How far apart can they be before I stop assuming they are the same payment?',
    whatIDo: 'Within the window I consider them the same event and link them instead of creating a second payment.',
    ifSkipped: 'I allow three days.',
    priority: 50,
  },
  {
    key: 'amortizacion_anticipados_convencion',
    textKey: 'prepaid_amortization_convention',
    category: 'contable',
    question: 'A prepayment that starts mid-month: does the first month accrue in full, or only for the days it covers?',
    impact:
      'Sets every month of the schedule. An insurance policy running 20 March to 19 March accrues over 12 ' +
      'months by one convention and 13 by the other, and the last month of the fiscal year differs.',
    options: [
      { value: 'proporcional_dias', label: 'By days: the first and last months accrue only the days covered' },
      { value: 'meses_completos', label: 'Whole months: the starting month accrues in full and the last one does not' },
    ],
    defaultValue: 'proporcional_dias',
    defaultRationale:
      'It is what the accrual postulate (NIF A-1, chapter 20) actually says — the expense belongs to the period that ' +
      'consumed the service — and it is the only convention that keeps the schedule tied to the ' +
      'contract dates rather than to the calendar. Firms that prefer whole months for simplicity can ' +
      'say so here, but the default should be the one that is right rather than the one that is easy.',
    whyAsking:
      'Your insurance starts on the 20th, not on the 1st. By days it spreads over thirteen calendar '
      + 'months and by whole months over twelve, so the choice changes which month carries the '
      + 'expense and what the last month of the year shows.',
    whatIDo: 'I accrue the days each month actually covers.',
    ifSkipped: 'I accrue by days.',
    priority: 35,
  },
  {
    key: 'amortizacion_faltante_al_cierre',
    textKey: 'prepaid_amortization_missing_at_close',
    category: 'contable',
    question: 'Closing a month with prepayment schedules whose amortisation was never run: warn, or refuse?',
    impact:
      'An unrun schedule means the expense of that month is missing and the asset is overstated by the ' +
      'same amount. It is the exact shape of the defect this system already fixed for depreciation. ' +
      'The same answer governs deferred-revenue schedules, whose unrun month leaves revenue in the liability.',
    options: [
      { value: 'avisar', label: 'Warn: the checklist item goes red and the close continues' },
      { value: 'bloquear', label: 'Refuse: the period does not close until every schedule is run' },
    ],
    defaultValue: 'avisar',
    defaultRationale:
      'It is the same answer the firm already gets for depreciation, and consistency between two ' +
      'identical situations matters more here than the choice itself: a checklist where one accrual ' +
      'blocks and the other warns teaches nobody anything.',
    whyAsking:
      'If a schedule was never run, the month you are closing is missing that expense and the '
      + 'prepaid asset is overstated by the same amount — and you would be signing it either way.',
    whatIDo: 'I flag it in the close checklist and let you decide.',
    ifSkipped: 'I warn.',
    priority: 35,
  },
  {
    key: 'umbral_anticipado_mxn',
    textKey: 'prepaid_threshold_mxn',
    // MNE-001-325 part 2b: an amount in the entity's legal currency.
    denomination: 'legal_currency',
    category: 'contable',
    question: 'Above what amount is a multi-period expense deferred to prepayments instead of expensed at once?',
    impact:
      'Below the threshold the whole amount hits the month it was paid; above it, a schedule is created ' +
      'and the expense spreads. `prepaid create` reads your answer and stops below it unless you pass ' +
      '--force with a reason. At ingestion, the CFDI classifier compares against your answer too: it ' +
      'only offers the deferral on amounts at or above it (5,000 MXN until you answer).',
    options: [
      { value: '0', label: 'No threshold: defer every multi-period expense' },
      { value: '5000', label: '5,000 MXN' },
      { value: '20000', label: '20,000 MXN' },
    ],
    dominio: { tipo: 'numero', unidad: 'legal_currency', min: '0' },
    defaultValue: '5000',
    defaultRationale:
      'Materiality (NIF A-4): a 900-peso annual subscription split into twelve entries of 75 costs more ' +
      'in bookkeeping than the precision it buys, and clutters the schedule with rows nobody will ' +
      'check. Five thousand is the order of magnitude where the split starts paying for itself.',
    whyAsking: 'Not every yearly subscription is worth spreading over twelve months; you decide where the line is.',
    whatIDo: 'I offer to defer multi-period expenses at or above your threshold (5,000 MXN by default) and expense the rest as they come.',
    ifSkipped: 'I use 5,000 MXN.',
    priority: 40,
    // MNE-001-325 part 2b: no US rule states this line, so no dollar figure
    // is offered: until the firm types one, the deferral is offered on every
    // multi-period expense and a person decides it (ADR-0006).
    jurisdictions: {
      US: {
        defaultValue: '0',
        defaultRationale:
          'Materiality is the firm\'s judgment, and I have no official US figure for this line, so I do not invent ' +
          'one: until you type yours in USD, I offer the deferral on every multi-period expense and you decide it.',
        impact:
          'Below the threshold the whole amount hits the month it was paid; above it, a schedule is created ' +
          'and the expense spreads. `prepaid create` reads your answer and stops below it unless you pass ' +
          '--force with a reason. At ingestion, the CFDI classifier offers the deferral on amounts at or above ' +
          'it, turning a USD line into the CFDI\'s currency at the rate of its day (on every amount until you answer).',
        whatIDo: 'I offer to defer multi-period expenses at or above your threshold (on all of them until you answer) and expense the rest as they come.',
        ifSkipped: 'I offer the deferral on every multi-period expense, whatever its amount.',
        options: [{ value: '0', label: 'No threshold yet: offer the deferral on every multi-period expense (type your own line in USD)' }],
      },
    },
  },
  {
    // MNE-001-299 (#111). The revenue twin of the prepaid convention key:
    // same cut, a fact of its own, since a firm may cut its prepaid insurance
    // by whole months and still has to recognize revenue as it is rendered.
    // The values are the literals the frozen column's CHECK holds (059:136-137).
    key: 'deferred_revenue_recognition_convention',
    textKey: 'deferred_revenue_recognition_convention',
    category: 'contable',
    question:
      'Revenue collected in advance for a service that starts mid-month: is the first month recognized in full, or only for the days it covers?',
    impact:
      'Sets every month of a deferred-revenue schedule. An annual contract from 20 March recognizes over 13 months by days ' +
      'and over 12 by whole months, and the revenue of the fiscal year differs.',
    options: [
      { value: 'proporcional_dias', label: 'By days: the first and last months recognize only the days covered' },
      { value: 'meses_completos', label: 'Whole months: the starting month is recognized in full and the last one is not' },
    ],
    defaultValue: 'proporcional_dias',
    defaultRationale:
      'Revenue belongs to the period in which the service is rendered (NIF D-1; IFRS 15 para 39). By days, the first ' +
      'and the last month carry only the days the contract covers; whole months would recognize the first month in ' +
      'full before it is rendered, which is the less prudent side for revenue.',
    whyAsking:
      'Your contract starts on the 20th, not on the 1st. By days the revenue spreads over thirteen calendar months and ' +
      'by whole months over twelve, so the choice changes how much revenue the year shows.',
    whatIDo: 'I recognize the days each month actually covers.',
    ifSkipped: 'I recognize by days.',
    priority: 35,
  },
  // ── LAS TRES BIFURCACIONES QUE EL DEVENGO ABRE (D1) ─────────────────
  //
  // Ninguna se elige en el código ni se le pregunta al usuario a mitad de una
  // corrida: se declaran aquí, con su valor por omisión razonado, porque son
  // criterio del despacho y no hechos de la ley. La ley fija los mínimos —y
  // ésos viven en la tabla de parámetros legales, no aquí—; lo que varía de
  // despacho a despacho es CÓMO se reconoce.
  {
    key: 'provision_base_salarial',
    textKey: 'benefit_accrual_wage_base',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Which daily wage does the monthly benefit provision use as its base?',
    impact:
      'Sets the amount of every aguinaldo, vacation and vacation-premium accrual. The integrated wage is ' +
      'larger than the nominal one, so the choice moves the provision — and the reported profit — every month.',
    options: [
      { value: 'nominal', label: 'Nominal daily wage — what the contract states' },
      { value: 'integrado', label: 'Integrated daily wage (SDI) — includes the benefits LFT art. 84 folds in' },
    ],
    defaultValue: 'nominal',
    defaultRationale:
      'The nominal wage is the number the firm actually agreed to and the one the payroll already holds. ' +
      'The SDI is a SOCIAL-SECURITY base (LSS art. 27) built to compute contributions, and borrowing it for ' +
      'a NIF D-3 accrual imports a fiscal convention into a financial-reporting figure. A firm that wants it ' +
      'declares it; the system does not inflate a liability on its own.',
    whyAsking:
      'The nominal and the integrated wage give different provisions, and both are defensible. Only your firm ' +
      'knows which convention it follows.',
    whatIDo: 'I accrue benefits on the nominal daily wage.',
    ifSkipped: 'I use the nominal daily wage.',
    priority: 40,
  },
  {
    key: 'devengo_vacaciones',
    textKey: 'vacation_accrual_timing',
    category: 'contable',
    question: 'When does the vacation liability get recognised?',
    impact:
      'Decides whether the vacation provision grows month by month or appears whole on each employee\'s ' +
      'work anniversary. The annual total is the same; the shape of eleven of the twelve monthly statements is not.',
    options: [
      { value: 'proporcional', label: 'Month by month, in proportion to time served' },
      { value: 'aniversario', label: 'In full on the anniversary, when the right vests' },
    ],
    defaultValue: 'proporcional',
    defaultRationale:
      'NIF D-3 recognises a short-term benefit as the employee RENDERS the service, not when the right becomes ' +
      'enforceable. Accruing on the anniversary concentrates twelve months of cost in one, which is the very ' +
      'distortion the accrual basis exists to remove. The alternative stays available because LFT art. 76 does ' +
      'make the right vest on that date, and some firms report on that reading.',
    whyAsking:
      'The law vests the right on the anniversary; the accounting standard recognises it as it is earned. Both ' +
      'readings exist in practice.',
    whatIDo: 'I accrue vacations in proportion to time served, month by month.',
    ifSkipped: 'I accrue proportionally.',
    priority: 40,
  },
  {
    // MNE-001-849 (#111) · Reader: `readPtuMonthly` (ptu.ts), once per `ptu accrue`; with no (the default)
    // the leaf refuses, and any value it does not know fails closed. `declararPtu` (provisions-run.ts)
    // points the benefit run to that leaf.
    key: 'provision_ptu_mensual',
    textKey: 'monthly_ptu_accrual',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Does the firm provision PTU monthly, or only at year end?',
    impact:
      'A monthly PTU provision needs an ESTIMATE of the year\'s taxable profit, and so of its PTU, which is a ' +
      'judgement: with si, `ptu accrue` drafts each month 1/12 of the firm\'s estimate and `ptu close` books the ' +
      'difference at year end. Provisioning only at close leaves eleven months without the charge, and a twelfth ' +
      'carrying all of it.',
    options: [
      { value: 'no', label: 'Only at year end, once taxable profit is known' },
      { value: 'si', label: 'Monthly, over estimated taxable profit' },
    ],
    defaultValue: 'no',
    defaultRationale:
      'A monthly PTU accrual rests on an estimate of a figure that will not exist until the annual return, and a ' +
      'provision built on a guess is worse than a disclosed absence: it looks like a measurement. The firm that ' +
      'has a reliable forecast turns it on and owns the estimate.',
    whyAsking:
      'PTU is 10 % of taxable profit (LFT art. 120) and that profit is not known until the year closes. Whether to ' +
      'estimate it monthly is your firm\'s call, not mine.',
    whatIDo: 'I record PTU at year end, when the taxable profit is known.',
    ifSkipped: 'I record it only at year end.',
    priority: 40,
  },
  {
    // MNE-001-889 (#1419) · Whether the year-end PTU may be drafted gross of the per-worker caps of
    // LFT art. 127 fr. VIII. Reader: `readPtuProvisionCap` (ptu.ts), once per `ptu close` that comes
    // without --capped-amount; any value it does not know fails closed.
    key: 'ptu_provision_cap',
    textKey: 'ptu_provision_cap',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'At year end, may `ptu close` draft the gross PTU, or only the figure after the per-worker caps of LFT art. 127 fr. VIII?',
    impact:
      'ptu.ts reads it only when `ptu close` comes without --capped-amount. With "gross" the draft is the PTU of the year before the caps of LFT art. 127 fr. VIII (three months of the worker\'s salary or the average of what they received in the last three years, whichever favours the worker), less what the year already provisioned, and it carries the finding PTU-CAP-NOT-APPLIED. With "capped_amount_required" the close is refused, and nothing is written, until the capped figure is given with --capped-amount and its source with --cap-source. A capped figure, when given, is used under either answer: the draft books it less what the year provisioned, never above the gross PTU, and keeps the gross PTU, the capped figure and its source. The caps are per worker, so the capped figure is the distributed total of the distribution sheet, `ptu allocate` or the firm\'s own.',
    options: [
      { value: 'gross', label: 'Draft the gross PTU when no capped figure is given, and say the caps were not applied' },
      { value: 'capped_amount_required', label: 'Refuse the close until the figure capped by LFT art. 127 fr. VIII is given with its source' },
    ],
    defaultValue: 'gross',
    defaultRationale:
      'NIF D-3, as the corpus summarises it, provisions the PTU caused in the year against that year\'s results. The caps of LFT art. 127 fr. VIII can only lower that PTU, so the gross figure is the larger liability: drafting it never understates what the year owes, and it is what every PTU draft said before this key. Once the distribution gives the capped figure, --capped-amount brings it in under either answer. Refusing the close without it leaves the year with no PTU at all until the distribution is made, so the conservative option of ADR-0006 is the gross one, said out loud by its finding.',
    whyAsking:
      'The caps of LFT art. 127 fr. VIII are per worker, so the capped PTU is known only once the distribution is made, and many firms make it after the close. Some provision the gross PTU and correct it then; others close only with the distribution in hand.',
    whatIDo:
      'With "gross" I draft the gross PTU when no capped figure is given, and say the caps were not applied. With "capped_amount_required" I refuse to draft it without the capped figure and its source.',
    ifSkipped: 'I draft the gross PTU when no capped figure is given, and say so.',
    priority: 40,
  },
  {
    key: 'dias_aguinaldo',
    textKey: 'aguinaldo_days_per_year',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'How many days of aguinaldo does the firm grant per year of service?',
    impact:
      'Read by two calculations. The settlement (finiquito-calculator.ts) prorates these days per year ' +
      'over the days worked in the year of termination. The monthly benefit provision ' +
      '(provisions-run.ts, `payroll accrue` and the close) accrues aguinaldo on them every month. ' +
      'Both check the value against the legal minimum in force on their date (LFT art. 87) and refuse ' +
      'to compute below it.',
    options: [
      { value: '15', label: '15 days — the legal minimum (LFT art. 87)' },
      { value: '20', label: '20 days' },
      { value: '30', label: '30 days (one month)' },
    ],
    dominio: { tipo: 'numero', unidad: 'dias', min: '0', decimales: 0 },
    // El techo lo pone la ley al revés que de costumbre: no hay. Un despacho
    // que da noventa días de aguinaldo está dando una prestación, y una
    // prestación no tiene máximo legal. El piso sí, y vive en la tabla de la ley.
    pisoLegal: { jurisdiccion: 'MX', key: 'aguinaldo.minimum_days' },
    defaultValue: '15',
    defaultRationale:
      'LFT art. 87 sets fifteen days as the floor, and a floor is the only number the system can assume ' +
      'without knowing the contract. Anything above it is a benefit the employer granted and must be ' +
      'declared, never guessed.',
    whyAsking: 'The law sets a minimum of fifteen days; many firms pay more, and I cannot know which yours is.',
    whatIDo: 'I compute aguinaldo on the days you set per year, in proportion to time served.',
    ifSkipped: 'I use the legal minimum of fifteen days.',
    priority: 40,
  },
  {
    key: 'prima_vacacional_pct',
    textKey: 'vacation_premium_pct',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'What vacation premium does the firm pay over the vacation days earned?',
    impact: 'Applies to the settlement and to the monthly vacation provision alike.',
    options: [
      { value: '0.25', label: '25 % — the legal minimum (LFT art. 80)' },
      { value: '0.50', label: '50 %' },
      { value: '1.00', label: '100 %' },
    ],
    dominio: {
      tipo: 'numero',
      unidad: 'fraccion',
      min: '0',
      max: '1',
      decimales: 4,
      porQueElTope: { key: 'pending.ceiling.prima_vacacional_pct' },
    },
    pisoLegal: { jurisdiccion: 'MX', key: 'vacation_premium.minimum_rate' },
    defaultValue: '0.25',
    defaultRationale:
      'Same reasoning as the aguinaldo: LFT art. 80 sets 25 % as the floor, and the floor is the only ' +
      'figure that is safe to assume. A firm paying more is granting a benefit, and a benefit is ' +
      'declared, not inferred.',
    whyAsking: 'The law sets 25 % as the minimum vacation premium; yours may be higher.',
    whatIDo: 'I apply 25 % over the vacation days earned.',
    ifSkipped: 'I use the legal minimum of 25 %.',
    priority: 40,
  },
  {
    // Decision review #1509: LFT art. 76 is a floor. Read by `readVacationDaysSchedule`
    // (payroll/mx/benefit-policies.ts) for the settlement and the monthly provision.
    key: 'vacation_days_schedule',
    textKey: 'vacation_days_schedule',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'How many vacation days does the firm grant per year of service?',
    impact:
      'Read by two calculations. The settlement (finiquito-calculator.ts) pays the proportional vacation days and their premium of the current service year on these days, and integrates them into the SBC it de-integrates. The monthly benefit provision (provisions-run.ts, `payroll accrue` and the close) accrues vacations and their premium on them. ' +
      'Answer "lft_art_76" for the table of LFT art. 76; "lft_art_76_plus_days:2" for that table plus 2 days every year; or "firm_table:14,16,18,20,22" for the days of service years 1, 2, 3 and on, the last row carrying on past the table and never below art. 76. ' +
      'With "lft_art_76_plus_days:2", a worker in the third service year gets 18 days instead of 16. A table row below art. 76 for its year is refused.',
    options: [
      { value: 'lft_art_76', label: 'The table of LFT art. 76 (12 days the first year, the legal minimum)' },
      { value: 'lft_art_76_plus_days', label: 'The art. 76 table plus a fixed number of days every year, e.g. lft_art_76_plus_days:2' },
      { value: 'firm_table', label: 'The firm\'s own days per service year, e.g. firm_table:14,16,18,20,22' },
    ],
    typedAs: 'vacation_schedule',
    defaultValue: 'lft_art_76',
    defaultRationale:
      'LFT art. 76 sets the vacation days as a floor: «en ningún caso podrá ser inferior a doce días laborables», rising two days a year to twenty and then two every five years. The floor is the only figure the system can assume without knowing the contract, as with the aguinaldo and the premium. A firm that grants more declares it. The decree of DOF 27-12-2022 that set this table applies it to the contracts in force «siempre que resulten más favorables a los derechos de las personas trabajadoras» (Transitorio Segundo): a contract that grants more keeps granting more, and none grants less, so a firm table below the law is refused.',
    whyAsking:
      'The law sets the minimum vacation days per year of service; many contracts grant more, and I cannot know yours.',
    whatIDo:
      'I take the vacation days of each service year from your answer, for the settlement and for the monthly provision alike.',
    ifSkipped: 'I use the table of LFT art. 76.',
    priority: 40,
  },
  {
    // Decision review #1509: LFT art. 89 divides a monthly salary by thirty. Read by
    // `readDailySalaryDivisor` (payroll/mx/benefit-policies.ts) for the settlement and the provision.
    key: 'daily_salary_divisor',
    textKey: 'daily_salary_divisor',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'To get the daily wage from the annual salary, does the firm divide it by 360 or by 365?',
    impact:
      'Read by two calculations. The settlement (finiquito-calculator.ts) pays the pending salary, the aguinaldo, the vacation days and their premium on the daily wage it gives, and builds the USMO of the separation ISR on it. The monthly benefit provision (provisions-run.ts, `payroll accrue` and the close) accrues aguinaldo, vacations and premium on it. ' +
      'An annual salary of 120,000.00 is 333.3333 a day with "360" and 328.7671 with "365": 15 days of aguinaldo are 5,000.00 or 4,931.51. ' +
      'It does not move the seniority premium\'s base, which divides by thirty, or by seven for a worker paid by week, whatever the answer (LFT art. 89), nor the minimum-wage test of the ISR and IMSS (minimum-wage-worker.ts), which still divides by 365 and is reviewed apart.',
    options: [
      { value: '360', label: 'The annual salary ÷ 360: twelve months of thirty days (LFT art. 89)' },
      { value: '365', label: 'The annual salary ÷ 365: the calendar year' },
    ],
    defaultValue: '360',
    defaultRationale:
      'LFT art. 89, third paragraph: «Cuando el salario se fije por semana o por mes, se dividirá entre siete o entre treinta, según el caso, para determinar el salario diario.» An annual salary is twelve monthly salaries, so the daily wage of the law is the annual salary ÷ 12 ÷ 30, that is ÷ 360. Dividing by 365 gives a daily wage 1.37 % lower, and every benefit paid on it is short by as much; the firm that pays on the calendar year keeps that answer.',
    whyAsking:
      'The law divides a monthly salary by thirty; some payrolls divide the annual salary by the 365 days of the year. The two give different benefits.',
    whatIDo:
      'I divide the annual salary by 360 to get the daily wage of the settlement and of the monthly provision.',
    ifSkipped: 'I divide by 360, as LFT art. 89 does.',
    priority: 40,
  },
  {
    // MNE-001-374 · #194: read by `calculateFiniquito` (payroll/mx/finiquito-calculator.ts),
    // decided by the owner in MNE-001-373. The separation ISR withholds with it (MNE-001-579).
    key: 'usmo_isr_subsidy',
    textKey: 'usmo_isr_subsidy',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'For the separation ISR, is the ISR of the last ordinary monthly salary (USMO) taken gross of the tariff, or net of the employment subsidy?',
    impact:
      'LISR art. 96, in its paragraph on the payments of art. 95, withholds the ISR of a seniority premium or an indemnity at a rate: the ISR of the last ordinary monthly salary divided by that salary. Read by the settlement (finiquito-calculator.ts), whose separation ISR withholds the taxable part at that rate. Net of the subsidy lowers the rate, so less is withheld.',
    options: [
      { value: 'gross_of_tariff', label: 'The ISR of the USMO by the monthly tariff, without subtracting the employment subsidy' },
      { value: 'net_of_subsidy', label: 'The ISR of the USMO by the monthly tariff, minus the employment subsidy that salary would get' },
    ],
    defaultValue: 'gross_of_tariff',
    defaultRationale:
      'LISR art. 96, in its paragraph on the payments of art. 95 (third from the end; RLISR art. 172 nets the exemption out of those payments), divides «el impuesto correspondiente al último sueldo mensual ordinario» by that salary. The employment subsidy is a credit against the ISR withheld, not tax caused, so the tax that corresponds is the one of the tariff. Gross is the reading the owner chose in MNE-001-373 (ADR-0006, decision 1); net of the subsidy is the other reading, and it withholds less.',
    whyAsking:
      'The law builds the separation rate on the ISR of the last monthly salary, and does not say whether that ISR subtracts the employment subsidy. Your firm decides.',
    whatIDo:
      'I take the ISR of the last ordinary monthly salary by the monthly tariff, without subtracting the subsidy, and the settlement withholds the taxable separation pay at that ISR divided by the salary.',
    ifSkipped: 'I take it gross of the tariff, without subtracting the subsidy.',
    priority: 40,
  },
  {
    // MNE-001-374 · #194: read by `calculateFiniquito` (payroll/mx/finiquito-calculator.ts),
    // decided by the owner in MNE-001-373. The separation ISR withholds with it (MNE-001-579).
    key: 'usmo_days_per_month',
    textKey: 'usmo_days_per_month',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'How many days make the last ordinary monthly salary (USMO) of a settlement: 30 or 30.4?',
    impact:
      'The USMO is the daily wage times these days, and the separation ISR of LISR art. 96, in its paragraph on the payments of art. 95, is built on it. Read by the settlement (finiquito-calculator.ts), which reports the USMO in its basis, compares the separation pay with it and divides by it. On a daily wage of 300.00 the USMO is 9,000.00 at 30 days and 9,120.00 at 30.4.',
    options: [
      { value: '30', label: 'Daily wage × 30 (LFT art. 89 divides a monthly salary by thirty)' },
      { value: '30.4', label: 'Daily wage × 30.4 (the month of the monthly tariff)' },
    ],
    defaultValue: '30',
    defaultRationale:
      'LFT art. 89 divides a monthly salary by thirty to get the daily wage, so the ordinary monthly salary of a daily wage is the daily wage × 30; LISR art. 96, in its paragraph on the payments of art. 95, builds the separation rate on that salary. 30 is the reading the owner chose in MNE-001-373 (ADR-0006, decision 1); 30.4 is the other reading, the month the monthly tariff and the subsidy decree prorate.',
    whyAsking:
      'The law names the last ordinary monthly salary but not how many days a month has. Your firm decides.',
    whatIDo:
      'I compute the USMO as the daily wage × 30; the settlement compares the separation pay with it and builds the withholding rate on it.',
    ifSkipped: 'I use 30 days.',
    priority: 40,
  },
  {
    // MNE-001-579 · #194: read by `calculateSeparationIsr` (payroll/mx/separation-isr.ts).
    // A builder's ADR-0006 key with the conservative default, under the plan
    // approved on #194 (comment 7023856765).
    key: 'separation_isr_usmo_comparison',
    textKey: 'separation_isr_usmo_comparison',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'For the separation ISR, what is compared with the last ordinary monthly salary (USMO) to choose between the monthly tariff and the USMO rate: the total paid for separation, or only its taxable part?',
    impact:
      'LISR art. 96, in its paragraph on the payments of art. 95, withholds a seniority premium or an indemnity at the ISR of the USMO divided by the USMO, and applies the monthly tariff instead when «los pagos» are below the USMO. Read by the separation ISR of the settlement (separation-isr.ts). When the taxable part is below the USMO and the total paid is not, comparing the total withholds at the rate, more than the tariff on the small taxable part alone.',
    options: [
      { value: 'total_payments', label: 'The total paid for separation, its exempt part included (the literal «pagos» of LISR art. 96)' },
      { value: 'taxable_payments', label: 'Only the taxable part, after the 90 UMA exemption (RLISR art. 172)' },
    ],
    defaultValue: 'total_payments',
    defaultRationale:
      'LISR art. 96 applies the rate to «el ingreso total por este concepto» and switches to the tariff «Cuando los pagos por estos conceptos sean inferiores al último sueldo mensual ordinario»: the word is the payments, so the total paid is the literal reading, and, gross of the tariff, it never withholds less, because the average rate of the tariff rises with the income. Comparing only the taxable part follows RLISR art. 172, which nets the exemption of LISR art. 93 fr. XIII out of the art. 95 total, as the payroll CFDI builds IngresoAcumulable; it is the other common practice. The conservative default, under ADR-0006; an excess is credited in the annual calculation.',
    whyAsking:
      'The law compares «los pagos» with the last monthly salary without saying whether their exempt part counts. Comparing the total withholds at the USMO rate more often; comparing only the taxable part applies the monthly tariff more often. Your firm decides.',
    whatIDo:
      'I compare the total paid for separation with the USMO: below it, the monthly tariff on the taxable part; otherwise the USMO rate on the taxable part.',
    ifSkipped: 'I compare the total paid.',
    priority: 40,
  },
  {
    // MNE-001-934 · #1402: read by `readAnnualIsr` (payroll/mx/annual-isr.ts).
    key: 'annual_isr_income_limit_basis',
    textKey: 'annual_isr_income_limit_basis',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'In the annual ISR of the workers, which income is compared with the 400,000 limit of LISR art. 97: everything they were paid as wages, or only its taxable part?',
    impact:
      'LISR art. 97, last paragraph, b), has the employer compute no annual tax for workers with «ingresos anuales por los conceptos a que se refiere este Capítulo que excedan de $400,000.00». Read by the annual ISR sheet (`isr annual-adjustment calculate`). A worker with 410,000 of income, 20,000 of it exempt, is left out with the total and calculated with the taxable part.',
    options: [
      { value: 'total_income', label: 'The total income of wages, its exempt part included (arts. 97 b and 98 fr. III e)' },
      { value: 'taxable_income', label: 'Only its taxable part (the «ingresos acumulables» of art. 150)' },
    ],
    defaultValue: 'total_income',
    defaultRationale:
      'Arts. 97 b) and 98 fr. III e) say «ingresos anuales por los conceptos a que se refiere este Capítulo», with no word that leaves out the exempt ones, so the total is the literal reading. It is also the conservative one: a worker near the limit files their own return instead of the employer settling a tax it was not to compute. Art. 150, second paragraph, which excuses from filing who earned «ingresos acumulables» up to 400,000, is the reading for the taxable part. The conservative default, under ADR-0006.',
    whyAsking:
      'The law puts the limit in «ingresos» in arts. 97 and 98 and in «ingresos acumulables» in art. 150. Near 400,000 the two give different workers. Your firm decides.',
    whatIDo:
      'I add the wages of the year, the exempt part included and the discounted leave excluded; above 400,000 the worker is listed as excluded, with the reason.',
    ifSkipped: 'I compare the total income.',
    priority: 40,
  },
  {
    key: 'flujo_efectivo_metodo',
    textKey: 'cash_flow_method',
    category: 'contable',
    question: 'Is the statement of cash flows presented by the indirect or the direct method?',
    impact:
      'Decides the whole face of the statement. Before G1b the engine accepted a `method` parameter, ' +
      'echoed it back in the response and NEVER changed a number — every caller that asked for the ' +
      'direct method got the indirect one, labelled as direct.',
    options: [
      {
        value: 'indirecto',
        label: 'Indirect: start from net income and adjust for non-cash items and working-capital movements',
      },
      {
        value: 'directo',
        label: 'Direct: gross collections and payments by concept (customers, suppliers, employees, taxes)',
      },
    ],
    defaultValue: 'indirecto',
    defaultRationale:
      'NIF B-2 allows both and Mexican practice overwhelmingly files the indirect one: it derives from ' +
      'the same balances the trial balance already has, while the direct method needs every cash ' +
      'movement classified by concept at the moment it is recorded. Offering «direct» over data that ' +
      'was never classified for it would produce a statement that looks right and is not.',
    whyAsking: 'The two methods present the same cash differently, and the presentation is a firm decision, not a calculation.',
    whatIDo: 'I build the statement by the indirect method and label it as such.',
    ifSkipped: 'I use the indirect method.',
    priority: 30,
  },
  {
    key: 'flujo_efectivo_cuentas_de_efectivo',
    textKey: 'cash_flow_cash_accounts',
    category: 'contable',
    question: 'Which accounts count as «cash and cash equivalents» when the statement of cash flows is squared?',
    impact:
      'The statement only means anything if its net movement equals the real change in cash, and that ' +
      'requires knowing which accounts ARE cash. Before G1b classification ran on account names ' +
      'matched with ILIKE «%receivable%» and «%payable%» — in English, against a chart of accounts ' +
      'this product itself seeds in Spanish, so it matched nothing and working capital came out zero.',
    options: [
      { value: 'rol', label: 'By role: the accounts account_roles marks as bank and cash' },
      { value: 'subtipo', label: 'By subtype: current-asset accounts explicitly flagged as cash' },
      { value: 'lista', label: 'A list of account codes the firm declares' },
    ],
    defaultValue: 'rol',
    defaultRationale:
      'The role map is the semantic layer this system already uses everywhere else to answer «which ' +
      'account is this» — it survives renamings, translations and imported charts, which is exactly ' +
      'what account names do not. Matching by name is how that defect got here.',
    whyAsking: 'To square the cash flow statement I have to know which accounts hold the cash it is talking about.',
    whatIDo: 'I take the accounts mapped to the bank and cash roles.',
    ifSkipped: 'I use the role map.',
    priority: 30,
  },
  {
    key: 'flujo_efectivo_descuadre',
    textKey: 'cash_flow_mismatch',
    category: 'contable',
    question: 'When the cash flow statement does not equal the real movement of cash, do I publish it, name it, or refuse?',
    impact:
      'A statement of cash flows that does not tie to cash is the one financial statement whose error ' +
      'is provable from the outside — anyone can compare it against the bank. Absorbing the residue ' +
      'into a line item hides exactly what the reader would have caught.',
    options: [
      { value: 'avisar', label: 'Publish it with the difference stated and quantified' },
      { value: 'bloquear', label: 'Refuse to emit the statement until it ties' },
      { value: 'silencio', label: 'Publish the computed net with no warning' },
    ],
    defaultValue: 'avisar',
    defaultRationale:
      'Refusing would leave the firm without a statement it may need for a filing deadline, and ' +
      'silence is how a wrong statement gets signed. Naming the residue keeps the document usable ' +
      'and puts the discrepancy where the preparer — and the auditor — will see it.',
    whyAsking:
      'The derived statement and the real movement of cash can disagree. This is the one financial '
      + 'statement anybody can check against your bank, so whether the difference is stated or '
      + 'buried is your call, not mine.',
    whatIDo: 'I publish the statement and state the difference against real cash, with its amount.',
    ifSkipped: 'I publish it and name the difference.',
    priority: 30,
  },
  {
    key: 'diot_tipo_operacion_por_omision',
    textKey: 'diot_default_operation_type',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'A national supplier with no operation type declared: which one does the DIOT report?',
    impact:
      'The DIOT reports each supplier under an operation type. For a national supplier the 2025 ' +
      'catalogue offers 02 transfer of goods, 03 professional services, 06 temporary use of goods, ' +
      '08 import by virtual transfer and 85 other. It is per SUPPLIER, not per invoice, so a wrong ' +
      'default is wrong for every month until someone corrects it. Foreign suppliers have their ' +
      'own key, diot_default_operation_type_foreign.',
    options: [
      { value: '85', label: 'Other (85) — the residual key the catalogue provides' },
      { value: '02', label: 'Transfer of goods (02)' },
      { value: '03', label: 'Professional services (03)' },
      { value: '06', label: 'Temporary use or enjoyment of goods (06)' },
      { value: 'bloquear', label: 'None: refuse to build the DIOT until every supplier declares one' },
    ],
    defaultValue: '85',
    defaultRationale:
      'SAT, Instructivo para el armado del archivo de carga masiva DIOT (Enero 2025), §3.1: 85 ' +
      '"Otros" is the residual key for a national supplier whose operation is not one of the ' +
      'specific ones (02 goods, 03 professional services, 06 use of goods, 08 virtual-transfer ' +
      'import). The ledger does not know whether an undeclared supplier sold goods or services, so ' +
      'asserting 02, 03 or 06 by default would put a specific claim in your name; 85 claims only ' +
      'that no specific key was captured, and every supplier that takes it is listed so the ones ' +
      'that matter can be refined. 08 is not offered as a default: it requires a customs pedimento ' +
      'and cannot be a blanket answer. Refusing would block a monthly filing over a classification ' +
      'that does not change the tax.',
    whyAsking:
      'The form classifies each supplier by the kind of operation you have with them; the ones with a specific key you have to tell me.',
    whatIDo: 'I report national suppliers with no declared type under 85, and list them so you can refine the ones that matter.',
    ifSkipped: 'I use 85 and tell you which suppliers took it.',
    priority: 35,
  },
  {
    key: 'diot_default_operation_type_foreign',
    textKey: 'diot_default_operation_type_foreign',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'A foreign supplier with no operation type declared: which one does the DIOT report?',
    impact:
      'For a foreign supplier (third-party type 05) the 2025 DIOT catalogue accepts only 02 ' +
      'transfer of goods, 03 professional services and 07 import of goods or services. 85 and 06 ' +
      'are not accepted, so the national default cannot be reused for them.',
    options: [
      { value: '07', label: 'Import of goods or services (07)' },
      { value: '03', label: 'Professional services (03)' },
      { value: '02', label: 'Transfer of goods (02)' },
      { value: 'block', label: 'None: refuse to build the DIOT until every foreign supplier declares one' },
    ],
    defaultValue: '07',
    defaultRationale:
      'SAT, Instructivo para el armado del archivo de carga masiva DIOT (Enero 2025), §3.1 limits a ' +
      'foreign supplier to 02, 03 and 07. Under LIVA art. 24 (frac. I–V) bringing in goods, or acquiring ' +
      'or using in Mexico intangibles or services supplied by a non-resident, is an IMPORT, so 07 is ' +
      'the key that describes what the entity did in the usual case, and it matches the import ' +
      'boxes where the file already puts that IVA. 02 and 03 remain available for a firm whose ' +
      'foreign suppliers are better described that way; a supplier that differs declares its own key.',
    whyAsking:
      'Foreign suppliers cannot use the national "other" key, and the file is rejected if they carry it.',
    whatIDo: 'I report foreign suppliers with no declared type under 07, and list them.',
    ifSkipped: 'I use 07 and tell you which suppliers took it.',
    priority: 35,
  },
  {
    key: 'diot_tercero_sin_rfc',
    textKey: 'diot_third_party_without_rfc',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'A supplier with a missing, invalid or generic RFC when the DIOT is built: refuse, or report it as global?',
    impact:
      'The DIOT identifies each national supplier by RFC. Today the system detects an EMPTY tax id ' +
      'and nothing else: neither a malformed one nor the generic XAXX010101000, which is precisely ' +
      'the value that turns a real supplier into an anonymous one on the filing.',
    options: [
      { value: 'bloquear', label: 'Refuse to build it and name the suppliers' },
      { value: 'declarar_global', label: 'Report them under type 15 (global, general public)' },
    ],
    defaultValue: 'bloquear',
    defaultRationale:
      'Type 15 exists for genuine sales to the general public, not as a bin for suppliers whose RFC ' +
      'nobody captured. Using it that way files a declaration saying those operations had no ' +
      'identifiable counterparty, which is a statement about your books rather than a formatting ' +
      'choice — and it is the kind of thing the authority cross-checks against the suppliers own ' +
      'filings.',
    whyAsking:
      'A supplier without a valid RFC cannot be identified on the filing, and the alternative to stopping is declaring that those purchases had no known counterparty.',
    whatIDo: 'I refuse to build the DIOT and name the suppliers whose RFC is missing, malformed or generic.',
    ifSkipped: 'I refuse and name them.',
    priority: 30,
  },
  {
    key: 'diot_iva_exento_y_base',
    textKey: 'diot_exempt_vat_and_base',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'How is exempt activity reported when the source document did not carry its base?',
    impact:
      'The DIOT declares the VALUE of the acts, not only the tax. An exempt line carries no tax ' +
      'amount and, until now, the parser dropped it entirely: a CFDI 4.0 exempt node has ' +
      'TipoFactor="Exento" and no Importe, so it was discarded in silence.',
    options: [
      { value: 'exigir_base', label: 'Require the base: refuse to report a period with exempt lines whose value is unknown' },
      { value: 'derivar_del_subtotal', label: 'Derive it from the line subtotal' },
      { value: 'omitir_y_avisar', label: 'Leave those lines out and list them' },
    ],
    defaultValue: 'exigir_base',
    defaultRationale:
      'Exempt activity is not the absence of an operation: it is an operation the DIOT wants counted, ' +
      'and understating it understates the total the authority reconciles against your VAT return. ' +
      'Deriving from the subtotal is right often enough to be dangerous — it silently breaks wherever ' +
      'a line mixes exempt and taxed concepts. The base is captured at ingestion: each bill line keeps ' +
      'the Base its CFDI declared on the VAT transfer as its value of the acts, so requiring it means ' +
      'requiring something the document already said. A Base the CFDI omitted stays unknown — it is ' +
      'never filled in from an amount — and so does the base of every line built from the approved ' +
      'entry when any concept of that CFDI omitted it; bills recorded before the capture existed lack it too.',
    whyAsking:
      'Exempt purchases still count on the filing, and they are the ones whose amount the system used to throw away without telling anyone.',
    whatIDo: 'I stop and name the documents whose exempt base is unknown instead of guessing it.',
    ifSkipped: 'I require the base and name what is missing.',
    priority: 35,
  },
  {
    // Decision review #1511 · A bill line captured by hand with no tax and no
    // regime stated (factor type 'unstated', migration 388). Read by the DIOT
    // (diot-service.ts) and by the IVA workpaper, which hand it to the shared
    // rate breakdown.
    key: 'diot_untaxed_line_without_regime',
    textKey: 'diot_untaxed_line_without_regime',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'How does the DIOT report a bill line captured with no VAT and no regime stated?',
    impact:
      'A line typed by hand with no tax does not say whether the purchase was at 0 %, exempt or not subject to VAT, ' +
      'and the DIOT declares each in its own field. The line states its regime at capture (`bill create` vat=, ' +
      'REST vat_regime); this answer governs the lines that did not.',
    options: [
      { value: 'block', label: 'Refuse the DIOT of the month and name each such line' },
      { value: 'leave_out', label: 'Leave those lines out and list them' },
    ],
    defaultValue: 'block',
    defaultRationale:
      'LIVA art. 32 fr. VIII asks the DIOT to break the value of the acts down by the rate of the tax, including the ' +
      'activities for which the taxpayer pays none, and the SAT batch layout (Instructivo DIOT, Enero 2025, §3.5) ' +
      'gives exempt acts, acts at 0 % and acts not subject to the tax their own fields. Zero tax is common to the three, ' +
      'so putting the line in any of them states a fact nobody captured. Stopping names the line; leaving it out ' +
      'understates the total the authority reconciles against the VAT return.',
    whyAsking:
      'A purchase captured without tax may be at 0 %, exempt or not subject, and the DIOT asks which; the 0 % box used to take it by default.',
    whatIDo: 'I stop and name the bill lines with no regime instead of choosing a box for them.',
    ifSkipped: 'I stop and name each line with no regime.',
    priority: 35,
  },
  {
    key: 'diot_creditable_iva_proportion',
    textKey: 'diot_creditable_iva_proportion',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Does this entity credit its IVA through the LIVA art. 5 frac. V proportion?',
    impact:
      'The 2025 DIOT batch layout splits the creditable IVA of each supplier into two boxes: IVA ' +
      'tied EXCLUSIVELY to taxed activities, and IVA to which a proportion was applied because the ' +
      'entity also has exempt or non-taxed activities. The ledger debits every peso of IVA paid to ' +
      'iva_acreditable; the IVA workpaper computes that proportion (iva_creditable_proration) and ' +
      'credits only its share (MNE-001-1167).',
    options: [
      { value: 'taxed_only', label: 'No: every activity is taxed, so all IVA paid goes to the exclusively-taxed box' },
      // MNE-001-1167 · Read by `serializeSatBatch` (sat-batch.ts) and `proportionFindings` (diot-service.ts).
      { value: 'workpaper_proration', label: 'Yes: declare the IVA paid at the IVA workpaper\'s proportion, in the proportion boxes (§3.3 and §3.4)' },
      { value: 'block', label: 'Yes, but refuse the SAT batch file: the IVA is allocated by hand in the portal' },
    ],
    defaultValue: 'taxed_only',
    defaultRationale:
      'LIVA art. 5 frac. V only requires the proportion when the taxpayer also performs exempt or ' +
      'non-taxed activities; a firm whose activities are all taxed credits the IVA in full, and that ' +
      'is exactly what the ledger already records in iva_acreditable. Declaring it in the ' +
      'exclusively-taxed box (SAT DIOT instructivo, Enero 2025, §3.3) keeps the file equal to the ' +
      'books and to the monthly VAT return. The DIOT refuses this default when the ledger shows ' +
      'exempt revenue in the fiscal year (accounts mapped to agrupador 401.07–401.09) or the IVA ' +
      'workpaper prorates the month. An entity with exempt acts answers "workpaper_proration": the ' +
      'file declares in the proportion boxes (§3.3 and §3.4) what the workpaper credits. It is not ' +
      'the default because the workpaper applies the proportion to all the IVA paid, which ' +
      'overstates the credit of an expense tied only to exempt acts and understates that of one ' +
      'tied only to taxed acts (art. 5 frac. V inc. a and b): a person confirms that before the SAT ' +
      'receives it. "block" refuses the file and the IVA is allocated in the portal.',
    whyAsking:
      'Only you know whether the entity also has exempt activities, and that decides which box of the DIOT its creditable IVA belongs in.',
    whatIDo: 'I declare all IVA paid as tied exclusively to taxed activities, and stop if the ledger shows exempt revenue or the IVA workpaper prorates the month.',
    ifSkipped: 'I declare it as exclusively taxed and remind you on every DIOT; answer "workpaper_proration" if the entity applies the proportion.',
    priority: 35,
  },
  {
    // MNE-001-1003 (#1318) · The owner's decision of 21 Dec 2026: a bill paid on behalf of a third
    // party (the third-party receivable role) is left out of the DIOT by default. Reader: `thirdPartyVatTreatment`
    // and `leaveOutThirdPartyBills` (diot-service.ts), once per DIOT; any value they do not know blocks it.
    key: 'diot_third_party_vat',
    textKey: 'diot_third_party_vat',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'A vendor bill was paid on behalf of a third party (a CFDI with ACuentaTerceros, answered cxc_tercero): does the entity\'s DIOT declare it?',
    impact:
      'Governs `diot generate` and `diot export`; diot-service.ts reads it once for each DIOT and applies it to the bills whose own entry debits the account of the role cxc_terceros (MNE-001-1003). Either way such a bill credits none of its IVA: its entry took the whole CFDI, IVA included, to what the third party owes, and its payments release nothing. With "exclude" the DIOT leaves the bill out, its acts and its IVA, and names it with DIOT-THIRD-PARTY-LEFT-OUT. With "declare_not_creditable" the DIOT declares its acts with no creditable IVA, and the SAT file puts its IVA in field 37 of the 2025 layout (§3.4; field 45 for a foreign supplier), as for a non-deductible expense. The figures of the IVA workpaper are the same under both: what was withheld on such a bill is still remitted (LIVA art. 1o.-A), and with "exclude" the paper says by how much its IVA withheld is above the DIOT\'s (MNE-001-1370).',
    options: [
      { value: 'exclude', label: 'Leave it out: its IVA is the third party\'s, not the entity\'s' },
      { value: 'declare_not_creditable', label: 'Declare it, with its IVA as not creditable (field 37)' },
    ],
    defaultValue: 'exclude',
    defaultRationale:
      'The IVA of a bill paid on behalf of a third party is the third party\'s: the entity paid it for that third party, who owes it back in full, so the outlay is not the entity\'s to deduct, and LIVA art. 5o. fr. I, as the payables manual of this system quotes it, makes IVA creditable only on outlays the taxpayer itself deducts. Leaving the bill out keeps the entity\'s DIOT to its own operations, the conservative option of ADR-0006 and the owner\'s decision of 21 Dec 2026. The corpus carries no rule of the RMF or its annexes for this case, so none is cited; a firm that declares every payment it made answers "declare_not_creditable".',
    whyAsking:
      'Some firms declare in their DIOT every payment they made to a supplier, those made on behalf of a third party included, with the IVA as not creditable; others leave them to the third party. Until you choose, I leave them out.',
    whatIDo: 'With "exclude" I leave the bill out of the DIOT and name it. With "declare_not_creditable" I declare its acts and put its IVA in field 37 as not creditable.',
    ifSkipped: 'I leave out of the DIOT the bills paid on behalf of a third party, and name each one.',
    priority: 35,
  },
  {
    key: 'efirma_sellado_contabilidad_electronica',
    textKey: 'efirma_sealing_e_accounting',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Does the system seal the Anexo 24 files with your e.firma, or do you seal them yourself?',
    impact:
      'Sealing means the private key of the taxpayer is loaded and used by this software. The files ' +
      'it produces are a declaration to the tax authority signed in your name.',
    options: [
      {
        value: 'nunca_sellar_en_el_sistema',
        label: 'Never: the system produces the unsealed XML and you seal and transmit it yourself',
      },
      {
        value: 'sellar_con_custodia',
        label: 'Seal here, with the key held in the credential vault and every use logged',
      },
    ],
    defaultValue: 'nunca_sellar_en_el_sistema',
    defaultRationale:
      'The e.firma is the taxpayer signing, not the software. Producing the file and signing it are ' +
      'different acts and belong to different hands: this system builds the XML, shows you what it ' +
      'contains, and stops. The vault exists for the credentials the system genuinely needs; the ' +
      'signature on a declaration is not one of them. Firms that decide otherwise can say so here, ' +
      'and then every decryption is logged — but the default is that your key never enters this ' +
      'process.',
    whyAsking:
      'Sealing an Anexo 24 file means your private key is used by this software to sign a declaration in your name. That is not a technical detail I get to assume for you: it is your signature.',
    whatIDo: 'I build the XML unsealed and hand it to you; the sealing and the transmission are yours.',
    ifSkipped: 'I never seal: your key does not enter this process.',
    priority: 15,
  },
  {
    key: 'anexo24_cuenta_sin_agrupador',
    textKey: 'anexo24_account_without_grouping_code',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Generating the Anexo 24 catalogue with accounts that have no grouping code: refuse, or emit them?',
    impact:
      'The CtaCatalogo node requires CodigoAgrupador on every account. RMF rule 2.8.1.5 fr. I ' +
      'wants the account number to be the same in the catalogue and in the balance of the period. So ' +
      'an account with a balance or movement in the month, or with a filed account under it, always ' +
      'stops the file until it has its code. This choice is about the ones at zero: stop for them ' +
      'too, or leave them out of the catalogue and of the balance.',
    options: [
      { value: 'bloquear', label: 'Refuse to generate until every account carries its grouping code' },
      { value: 'omitir_y_avisar', label: 'Leave out, and list, the ones with no balance and no movement in the month; refuse for the others (RMF rule 2.8.1.5 fr. I)' },
    ],
    defaultValue: 'bloquear',
    defaultRationale:
      'An account at zero this month can move the next one, and then its missing code stops the file ' +
      'with the deadline running. Stopping now costs a mapping session, done once for every month ' +
      'that follows.',
    whyAsking:
      'Every account in the file needs its SAT grouping code. For the ones at zero I can either stop and tell you which they are, or leave them out of the month and list them.',
    whatIDo: 'I refuse to generate and name the accounts that are missing their grouping code.',
    ifSkipped: 'I refuse and name them.',
    priority: 25,
  },
  {
    key: 'catalogo_coherencia_padre_hijo',
    textKey: 'chart_parent_child_coherence',
    category: 'contable',
    question: 'May a subaccount sit in a different section of the statements than its parent?',
    impact:
      'Nothing ties a child account to its parent today, so an expense account can hang under an ' +
      'asset and every statement still foots — the amount simply appears in the wrong section of a ' +
      'document somebody signs. Measured over the 80 parent-child pairs this product seeds, ' +
      'requiring the SAME CATEGORY would be wrong eleven times (1200 «Activo Fijo» is ' +
      'non_current_assets under 1000 «Activo», which is current_assets, and that is correct ' +
      'accounting); requiring the same SECTION holds for all 80. That is why equality is not on ' +
      'offer: it would refuse the catalogue the product itself ships.',
    options: [
      { value: 'exigir_misma_seccion', label: 'Refuse the account: a subaccount stays in its parent section' },
      { value: 'advertir_misma_seccion', label: 'Name it and let it through' },
      { value: 'sin_regla', label: 'No rule: the chart is the firm’s business' },
    ],
    defaultValue: 'exigir_misma_seccion',
    defaultRationale:
      'A figure in the wrong section of a signed statement is not caught downstream: the statement ' +
      'balances either way. Refusing costs one corrected account at the moment somebody is already ' +
      'looking at the chart; letting it through costs finding it in a filing. An account with no ' +
      'fs_category on either side is NOT judged — the SAT import leaves it empty on both sides of ' +
      'every edge it creates, and a rule that read absence as a breach would stop a firm migrating ' +
      'its own chart.',
    whyAsking:
      'Your chart already has parents and children, and I can either keep a subaccount inside its parent section or let you place it wherever the chart needs it.',
    whatIDo: 'I refuse a subaccount whose category lands in a different section than its parent, and I name both.',
    ifSkipped: 'I refuse it and name both sides.',
    priority: 28,
  },
  {
    // MNE-001-054 (#328). Read by polizas-service.ts (`untracedMoneyOf`) and
    // applied by `polizaConDineroSinRastro`. Only for money with NO registered
    // payment behind it; a payment that exists and lacks data always blocks.
    key: 'anexo24_voucher_money_without_trace',
    textKey: 'anexo24_voucher_money_without_trace',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'A voucher moves bank money with no registered payment behind it (a bank fee, interest, a pay run, a transfer between own accounts): what do the Anexo 24 vouchers do?',
    impact:
      'Decides whether `e-accounting voucher generate` delivers a month with such entries. "block" ' +
      'refuses the file (exit 4) and names each voucher until it has its trace: a payment\'s, or its ' +
      'own from `entry trace record`. "warn" delivers it without the payment node and names each ' +
      'voucher. Neither changes the ledger. Declaring an OtrMetodoPago node on its own is not ' +
      'offered: the XSD requires its Benef and RFC and the ledger has neither, so they would be ' +
      'invented; `entry trace record` takes them from the person.',
    options: [
      { value: 'block', label: 'Refuse the file until each one has its payment trace' },
      { value: 'warn', label: 'Deliver the file without the payment node and list the vouchers' },
    ],
    defaultValue: 'block',
    defaultRationale:
      'In PolizasPeriodo 1.3 (Anexo 24 RMF) the Cheque, Transferencia and OtrMetodoPago nodes are ' +
      'optional, and each "becomes required" when resources go out or come in by that method; ' +
      'Transferencia is also required for every transaction between the taxpayer\'s own accounts ' +
      '(the XSD documentation of each node). With no payment record the system cannot tell which of ' +
      'those cases an entry is, and a file that lacks a required node is incomplete books (CFF 28-IV). ' +
      'So the default refuses and names the voucher. A firm whose untraced entries are bank charges ' +
      'no instrument moved can answer "warn".',
    whyAsking:
      'Bank fees and interest move money that no cheque or transfer of yours moved. Whether your firm files those vouchers without a payment node or captures a payment first is your criterion.',
    whatIDo: 'I apply your answer to every voucher that moves bank money with no registered payment, and I always name each one.',
    ifSkipped: 'I refuse the file and name each voucher.',
    priority: 26,
  },
  {
    // MNE-001-1165 (#1297), from the parents of MNE-001-1026: the owner's decision of 9 Dec 2026
    // makes it a key that only warns by default. Reader: `asksForOneSide` (subcent-census.ts), once
    // per draft and only when its month would break a parent; any other value fails closed.
    key: 'subcent_adjustment_side',
    textKey: 'subcent_adjustment_side',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'The draft of `ledger subcent correct` can leave a parent account a cent off in the trial balance: is it only named, or do the fractions below it go to one side?',
    impact:
      'Governs the lines of `ledger subcent correct`; subcent-census.ts reads it only when the draft\'s own month would leave a parent account unsquared. The SAT rounds the debits and the credits of a parent apart, so subaccounts that square one by one can leave their parent a cent off. With "nearest_cent" each account goes to its nearest cent and `ledger subcent list` names the parent and the month. With "one_side" the fractions below that parent are all debited or all credited, whichever squares it, so some of those accounts end one cent past their nearest cent; what the lines do not cancel goes where fx_conversion_cent_difference says. A month already closed is not rewritten under either.',
    options: [
      { value: 'nearest_cent', label: 'Each account to its nearest cent; the parent that does not square is named' },
      { value: 'one_side', label: 'The fractions below that parent on one side, so that it squares' },
    ],
    defaultValue: 'nearest_cent',
    defaultRationale:
      'RMF 2026 rule 2.8.1.5 fr. II asks for the trial balance with opening balances, movements and ending balances of each account, and does not say on which side a rounding cent goes. The nearest cent moves each balance the least and changes no account beyond its own fraction, and the census names the parent that does not square, so nothing moves without somebody asking: the conservative option of ADR-0006.',
    whyAsking:
      'Both are accepted practice: some firms keep each balance at its nearest cent and explain the parent\'s cent, others want every parent of the file to square with its subaccounts.',
    whatIDo:
      'With "nearest_cent" I draft each account to its nearest cent and name the parent that does not square. With "one_side" I put the fractions below that parent on the side that squares it. Either way it is a draft a person posts.',
    ifSkipped: 'I draft each account to its nearest cent and name the parent account and the month that do not square.',
    priority: 26,
  },
  {
    // MNE-001-959 (#1394), from finding G20 of the review of 27 Nov 2026.
    // Section H of the Anexo 24 lists no debit card, so which code describes
    // one is the firm's call. Reader: `debitCardCodeOf`, once per file.
    key: 'anexo24_debit_card_method',
    textKey: 'anexo24_debit_card_method',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'A payment to a vendor or a collection from a customer by debit card goes into the Anexo 24 vouchers file: which c_MetPagos code does it declare?',
    impact:
      'Decides the MetPagoPol of the OtrMetodoPago node of each debit-card payment and collection in `e-accounting voucher generate`; ' +
      'polizas-service.ts reads it once per file. Only the code changes: the node, its beneficiary, RFC and amount stay ' +
      'the same, and every other method keeps its code (credit card 04, cash 01). Nothing is posted.',
    options: [
      { value: '99', label: 'Otros (99): the residual code, which names no instrument' },
      { value: '03', label: 'Transferencia (03): the card moves the funds out of the account' },
      { value: '07', label: 'Digital cards, Tarjetas digitales (07)' },
    ],
    defaultValue: '99',
    defaultRationale:
      'Section H of the Anexo 24 RMF 2026 ("Catálogo de métodos de pago") has no code for a debit card: 03 is ' +
      '"Transferencia", 04 "Tarjetas de crédito", 07 "Tarjetas digitales" and 99 "Otros". 99 claims nothing about ' +
      'the instrument, so it is the conservative answer (ADR-0006) and what the file declared before this key. 04 is ' +
      'not offered: it would declare a credit card. LISR art. 27 fr. III names the debit card among the ways to pay ' +
      'above 2,000.00; the code does not change that, it only describes the payment to the authority.',
    whyAsking:
      'The SAT catalogue of the vouchers file has no debit card. Some firms declare it as a transfer, because the money leaves the account; others as a digital card; "Otros" claims neither.',
    whatIDo: 'I put your code in the MetPagoPol of every debit-card payment and collection in the vouchers file, and leave every other method as it is.',
    ifSkipped: 'I declare 99 (Otros).',
    priority: 26,
  },
  {
    key: 'anexo24_niveles_a_presentar',
    textKey: 'anexo24_levels_to_report',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Which accounts of the chart go into the Anexo 24 catalogue, trial balance and accounts auxiliary?',
    impact:
      'The file declares the hierarchy through SubCtaDe and Nivel. The legal minimum is each cuenta de ' +
      'mayor with its first-level subaccounts, deeper levels rolled up into them; rubros such as Activo ' +
      'or Activo Circulante are not cuentas de mayor. Filing everything exposes a chart that may carry ' +
      'internal analytical accounts.',
    options: [
      { value: 'jerarquia_completa', label: 'Every account, with its parent and level' },
      {
        value: 'hasta_subcuenta_primer_nivel',
        label: 'The legal minimum: cuentas de mayor and their first-level subaccounts, deeper levels rolled up',
      },
      { value: 'las_que_se_mueven', label: 'Only accounts with posted movement, plus their parents' },
    ],
    // The retired option cut at depth 2, which on the seeded chart is 1000 and
    // 1100, statement headings: a firm that asked for the minimum filed
    // headings only. Its answer meant the minimum, and reads as it.
    retiredOptions: [{ retired: 'hasta_nivel_2', readAs: 'hasta_subcuenta_primer_nivel' }],
    defaultValue: 'jerarquia_completa',
    defaultRationale:
      'RMF 2026 rule 2.8.1.5 fr. I sends the catalogue at least at the level of cuenta de mayor and ' +
      'first-level subaccount, and says rubros such as activo or activo a corto plazo are not cuentas de ' +
      'mayor; fr. II asks the trial balance for every account, and the SAT FAQ on electronic accounting ' +
      'gives both files that two-level floor (q. 2) and names the accounts with balances or movements in ' +
      'the period (q. 10). The full hierarchy is always at or above the floor, and the catalogue is the ' +
      'map the authority reads the balance and the entries against: every account either names is in it, ' +
      'with the SubCtaDe that carries its hierarchy.',
    whyAsking:
      'The SAT asks at least for your cuentas de mayor and their first subaccounts, and rubros like Activo or Activo Circulante do not count. Whether you file that minimum or more is your criterion.',
    whatIDo:
      'I file the accounts your answer names in the catalogue, the trial balance and the accounts auxiliary, and roll what is left out into the account it hangs from.',
    ifSkipped: 'I include every account with its hierarchy.',
    priority: 30,
  },
  {
    key: 'agrupador_alcance_de_la_compuerta',
    textKey: 'grouping_code_gate_scope',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Which accounts must carry a SAT grouping code before the books can be filed?',
    impact:
      'Decides who the gate accuses. It currently filters by account_level <= 2, which on a real ' +
      'chart reported 43 gaps of which 42 were accounts with no movement at all — while the one ' +
      'account that HAD moved without a grouping code was not reported. It fails in both directions.',
    options: [
      { value: 'cuentas_con_movimientos', label: 'Only accounts with posted movement in the period' },
      { value: 'todas_las_de_detalle', label: 'Every detail account, moved or not' },
      { value: 'todas', label: 'Every account in the chart' },
    ],
    defaultValue: 'cuentas_con_movimientos',
    defaultRationale:
      'What the SAT reads is the balance and the entries, so an account that never moved cannot ' +
      'misgroup anything. Accusing the whole chart buries the one account that matters under dozens ' +
      'that do not, which is exactly how a gate stops being read.',
    whyAsking:
      'A chart of accounts always has rows nobody ever posts to. Telling you about those is noise, and noise is how a warning stops being read — but the account that DID move and has no grouping code is a filing you cannot make.',
    whatIDo: 'I only flag accounts that actually moved in the period being filed.',
    ifSkipped: 'I flag accounts with movement.',
    priority: 30,
  },
  {
    key: 'agrupador_faltante_al_cierre',
    textKey: 'grouping_code_missing_at_close',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Closing a month with accounts that moved and have no SAT grouping code: warn, or refuse?',
    impact:
      'Without a grouping code those accounts cannot go into the Anexo 24 catalogue, so the filing ' +
      'for that month is impossible until someone maps them.',
    options: [
      { value: 'avisar', label: 'Warn: the checklist item goes red and the close continues' },
      { value: 'bloquear', label: 'Refuse to close until every moved account is mapped' },
    ],
    defaultValue: 'avisar',
    defaultRationale:
      'The close is an accounting act and the grouping code is a filing requirement: blocking the ' +
      'books because of a tax catalogue confuses two obligations with different deadlines. The ' +
      'warning is what gives you the days between closing and filing to fix it.',
    whyAsking:
      'Closing the month and filing it with the SAT are two different deadlines, and an unmapped account only breaks the second one — so you may reasonably want to close anyway and map before you file.',
    whatIDo: 'I put the item in red on the close checklist, naming the accounts, and let the close proceed.',
    ifSkipped: 'I warn and name them.',
    priority: 30,
  },
  {
    key: 'agrupador_valor_fuera_de_catalogo',
    textKey: 'grouping_code_outside_catalog',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'A grouping code that is not in the official SAT catalogue for that year: accept or reject?',
    impact:
      'The c_CodAgrup catalogue is revised by the authority, so a code valid in 2022 may not be in ' +
      '2026, and a filing is validated against the catalogue in force for its fiscal year.',
    options: [
      { value: 'rechazar', label: 'Reject: the code must exist in the catalogue in force' },
      { value: 'avisar', label: 'Accept it and warn' },
    ],
    defaultValue: 'rechazar',
    defaultRationale:
      'An invalid grouping code does not fail here: it fails at the SAT, after the file was sealed ' +
      'with the e.firma and transmitted, when the deadline has already run. Catching it at capture ' +
      'costs one message; catching it at the tax authority costs a rejected filing.',
    whyAsking:
      'The SAT publishes and revises this catalogue, so a code that was right two years ago can be wrong today — and the file only gets rejected after you have already sealed and sent it.',
    whatIDo: 'I refuse a grouping code that is not in the catalogue in force for that year, and say which one it is.',
    ifSkipped: 'I reject codes outside the catalogue.',
    priority: 35,
  },
  {
    key: 'anexo24_balanza_saldo_inicial',
    textKey: 'anexo24_trial_balance_opening_balance',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Where does the opening balance of the Anexo 24 trial balance come from?',
    impact:
      'The SAT recomputes SaldoIni + Debe − Haber = SaldoFin on the filed balance. Today the opening ' +
      'balance is only seeded by the HARD close, so an entity that only soft-closes would file zeros ' +
      'in every account — a sealed declaration that the company opened the month at nothing.',
    options: [
      {
        value: 'derivar_del_mayor',
        label: 'Derive it from the ledger: sum everything posted before the period starts',
      },
      {
        value: 'exigir_cierre_duro',
        label: 'Require a hard close: refuse to build the balance without a seeded opening balance',
      },
    ],
    defaultValue: 'derivar_del_mayor',
    defaultRationale:
      'The ledger already holds the answer and the reporting layer already knows how to ask for it, ' +
      'so deriving costs one query and is true whatever the period status. Requiring a hard close ' +
      'would make a filing obligation depend on an internal bookkeeping ceremony that the law does ' +
      'not mention.',
    whyAsking:
      'Your opening balance is only stored when a period is closed hard, and the filing needs it every month — so I either take it from the ledger or refuse to build the balance at all.',
    whatIDo: 'I derive the opening balance from everything posted before the period, whatever its close status.',
    ifSkipped: 'I derive it from the ledger.',
    priority: 30,
  },
  {
    // MNE-001-099 · #220: the owner's decision of 2026-09-26. The reader is
    // `importOpeningBalance` (opening-balance.ts); the guard that keeps the
    // draft's lines and date still is `updateDraftEntry`.
    key: 'apertura_modo_de_carga',
    textKey: 'opening_balance_load_mode',
    category: 'contable',
    question: 'When the Anexo 24 opening balance is loaded, is it posted or left as a draft?',
    impact:
      'Posting puts the opening in the ledger in the same act, after the --dry-run and --yes. ' +
      'A draft keeps it out of the ledger until someone runs `entry post` on it, so a second person ' +
      'can review it first; its lines and its date cannot be edited, because moving the date would ' +
      'let a second load double every balance.',
    options: [
      { value: 'contabilizar', label: 'Post it: the opening is in the ledger once the load is confirmed' },
      { value: 'borrador', label: 'Leave a draft: `entry post` applies it after a review' },
    ],
    defaultValue: 'contabilizar',
    defaultRationale:
      'The load already shows the whole report with --dry-run and asks before writing, and the ' +
      'penny check compares it to the source afterwards. A draft adds a second step that only pays ' +
      'off when someone else reviews the opening before it is applied.',
    whyAsking:
      'Some firms want a second person to look at the migrated opening before it reaches the ledger; others load it themselves.',
    whatIDo: 'I post the opening when the load is confirmed, or leave a locked draft for `entry post`.',
    ifSkipped: 'I post it.',
    priority: 40,
  },
  {
    // MNE-001-023 · #310: the reader is `importOpeningBalance`
    // (opening-balance.ts), and `planOpeningBills` (ap/opening-bills.ts)
    // applies it to each payable document that does not carry `ivaRate`.
    key: 'opening_payable_iva',
    textKey: 'opening_payable_iva',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When a migrated vendor invoice does not say the IVA rate inside its open balance, what does the opening load do?',
    impact:
      'A migrated vendor invoice becomes a bill. With its IVA rate, the bill carries the base and the ' +
      'IVA pending to credit, so paying it moves that IVA to creditable and the DIOT of that month ' +
      'declares it by rate. Without the rate, "require_rate" stops the load and names the documents; ' +
      '"assume_zero_rate" loads them at 0 %: paying them credits no IVA and the DIOT declares them as ' +
      '0 % acts. The IVA of the documents must also be in the pending-IVA account of the opening.',
    options: [
      { value: 'require_rate', label: 'Stop the load until each vendor document says its IVA rate' },
      { value: 'assume_zero_rate', label: 'Load them at 0 % and warn: no IVA is credited when they are paid' },
    ],
    defaultValue: 'require_rate',
    defaultRationale:
      'Under cash-basis IVA the tax of an unpaid purchase becomes creditable when it is paid (LIVA ' +
      'art. 1-B and art. 5 fr. III), and the DIOT reports what was paid by rate (LIVA art. 32 fr. VIII). ' +
      'Assuming 0 % loses the credit and declares acts at a rate they did not have; asking for the ' +
      'rate costs one column in the file.',
    whyAsking:
      'The old system gives me what is still owed to each vendor, not always how much of it is IVA. I either wait until you tell me, or I load it as having no IVA.',
    whatIDo:
      'By default I stop the load and list the vendor documents without a rate. With "assume_zero_rate" I load them at 0 % and tell you which ones.',
    ifSkipped: 'I stop the load until each vendor document says its IVA rate.',
    priority: 41,
  },
  {
    // MNE-001-946 · #1078: the twin of `opening_payable_iva`. The reader is
    // `importOpeningBalance` (opening-balance.ts), and `planOpeningInvoices`
    // (ar/opening-invoices.ts) applies it to each receivable document that
    // does not carry `ivaRate`.
    key: 'opening_receivable_iva',
    textKey: 'opening_receivable_iva',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When a migrated customer invoice does not say the IVA rate inside its open balance, what does the opening load do?',
    impact:
      'A migrated customer invoice becomes an invoice to collect. With its IVA rate, the invoice carries its ' +
      'base and the IVA not yet collected, on one line with that rate: the IVA that is caused when it is ' +
      'collected and the rate the monthly IVA workpaper reads. Without the rate, "require_rate" stops the load ' +
      'and names the documents; "assume_zero_rate" loads them at 0 %: they carry no IVA to cause and count as ' +
      '0 % acts. The IVA of the documents must also be in the uncollected-IVA account of the opening.',
    options: [
      { value: 'require_rate', label: 'Stop the load until each customer document says its IVA rate' },
      { value: 'assume_zero_rate', label: 'Load them at 0 % and warn: they carry no IVA to cause when they are collected' },
    ],
    defaultValue: 'require_rate',
    defaultRationale:
      'Under cash-basis IVA the tax of a credit sale is caused when it is collected (LIVA art. 1-B). An ' +
      'invoice loaded at 0 % carries no IVA to cause, so what the previous system left as not yet collected ' +
      'would never become due; asking for the rate costs one column in the file.',
    whyAsking:
      'The old system gives me what each customer still owes, not always how much of it is IVA. I either wait until you tell me, or I load it as having no IVA.',
    whatIDo:
      'By default I stop the load and list the customer documents without a rate. With "assume_zero_rate" I load them at 0 % and tell you which ones.',
    ifSkipped: 'I stop the load until each customer document says its IVA rate.',
    priority: 41,
  },
  {
    // MNE-001-865 · #1078: the reader is `importOpeningBalance`
    // (opening-balance.ts), and `applyAccountOrigins`
    // (accounting/opening-fx-origin.ts) applies it to each balance of
    // `--foreign-balances`. Read only when the load states an origin.
    key: 'opening_fx_rate',
    textKey: 'opening_fx_rate',
    category: 'contable',
    question: 'When the opening loads a balance in another currency, at what rate does it book its origin?',
    impact:
      'A bank (or another account) that the previous system kept in dollars enters the opening with its pesos ' +
      'and, from --foreign-balances, its dollars, so the closing revaluation sees the whole balance. With ' +
      '"implied_by_book_value" the rate is the pesos of the trial balance divided by the dollars, and the opening ' +
      'equals the trial balance the client presented to the cent. With "closing_rate_at_cutoff" the rate is the ' +
      'one closing_exchange_rate_source gives for the cut day, and a balance whose pesos are not dollars × that ' +
      'rate stops the load and names the gap. An open customer or vendor document of --subledger in dollars ' +
      'says its dollars too (currency and foreignAmount), and the same rate applies to it.',
    options: [
      {
        value: 'implied_by_book_value',
        label: 'The rate the pesos and the foreign amount imply: the opening equals the trial balance to the cent',
      },
      {
        value: 'closing_rate_at_cutoff',
        label: 'The published closing rate of the cut day: a balance that does not match it stops the load',
      },
    ],
    defaultValue: 'implied_by_book_value',
    defaultRationale:
      'NIF B-15 revalues a monetary item at the closing rate, so the trial balance of the cut already holds the ' +
      'balance at the rate of that close; the opening carries the books of the previous system as they were ' +
      'filed (CFF art. 28), and a rate implied by its own pesos reproduces them to the cent without a plug. ' +
      'Reading the published rate instead is a check on the source, and stops the load when it fails.',
    whyAsking:
      'The old trial balance gives me the pesos of a dollar account, and your file gives me its dollars. I either take the rate those two figures imply, or check them against the rate published for the cut day.',
    whatIDo:
      'By default I book the rate the pesos and the dollars imply, so the opening equals the trial balance. With "closing_rate_at_cutoff" I book the cut day\'s closing rate, and stop if the pesos are not dollars × that rate.',
    ifSkipped: 'I book the rate the pesos and the dollars of each balance imply.',
    priority: 42,
  },
  {
    // MNE-001-553 · #684: read by `createBillFromPreReg`
    // (xml-ingestion/pre-registration-service.ts), only when a line is left
    // with no account of its own, none for the document and no eligible suggestion.
    key: 'received_line_without_account',
    textKey: 'received_line_without_account',
    category: 'contable',
    question: 'When a line of a vendor CFDI reaches posting with no expense account, what do I do with it?',
    impact:
      'A received line posts to its own account, then to the one given for the whole document, then to a suggestion that is not a control account. This governs the line that has none of the three when the CFDI is posted from the inbox (`bill inbox run`). With "refuse" nothing is posted: the CFDI stays in the inbox and says which line has no account, until someone codes it. With "role_generic_account" the line goes to the account your chart gives the expense role the CFDI was classified under (general expenses for an ordinary purchase), and the bill is posted without anyone choosing the account; when the classification has no single expense role with an account, it is refused all the same and says why.',
    options: [
      { value: 'refuse', label: 'Post nothing until someone gives the line an account' },
      { value: 'role_generic_account', label: 'Post the line to the generic account of its expense role' },
    ],
    defaultValue: 'refuse',
    defaultRationale:
      'A deduction has to be duly recorded in the books (LISR art. 27 fr. IV): an expense booked to a generic account nobody chose is recorded, but not as what it is. Refusing is the conservative option of ADR-0006, decision 1: nothing is posted without review, and coding the line takes one command.',
    whyAsking:
      'A vendor CFDI sometimes reaches posting with a line nobody gave an account and nothing in its history suggests one. I either wait for you to code it, or I book it to the generic expense account so the payable is not held up.',
    whatIDo:
      'By default I leave the CFDI in the inbox and tell you which line has no account. With "role_generic_account" I post that line to the account of the expense role I classified the CFDI under.',
    ifSkipped: 'I post nothing until every line has an account.',
    priority: 42,
  },
  {
    // MNE-001-562 · #725: read by `correctVatOvercredit`
    // (accounting/vat-overcredit.ts), once per entity, before anything posts.
    key: 'vat_overcredit_correction_period',
    textKey: 'vat_overcredit_correction_period',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Payments that released a CFDI\'s IEPS from 1135 to 1130 as VAT: in which period does the correction go?',
    impact:
      'Until MNE-001-488 a vendor CFDI with IEPS kept VAT plus IEPS in its bill\'s header, and each payment credited its share of that sum as VAT. `npm run correct:vat-overcredit` lists each bill, payment and month, and with `--apply` posts DR 1135 / CR 1130 for the excess. This key decides the date of that entry. With "ask" nothing is posted and each bill is named with both options. With "current_period" one entry per bill is dated today, in the open period. With "payment_month" one entry per bill and month is dated in the month of each payment; a closed month is reopened only when the run says `--reopen`, and a locked month never is. Either way the complementary return of each month (CFF art. 32) is a person\'s to file, with the figures the census gives.',
    options: [
      { value: 'ask', label: 'Post nothing until someone chooses' },
      { value: 'current_period', label: 'Post one correction per bill, dated today in the open period' },
      { value: 'payment_month', label: 'Post one correction per bill and month, in each payment\'s month' },
    ],
    defaultValue: 'ask',
    defaultRationale:
      'The VAT is creditable in the month it is paid (LIVA art. 5 fr. III), so the excess is an error of those months: NIF B-1 corrects it retrospectively and CFF art. 32 by a complementary return, while firms that do not reopen their books post it in the current period. The norm leaves room, so the default is the conservative option of ADR-0006, decision 1: nothing is posted and no closed month is reopened until a person chooses.',
    whyAsking:
      'Payments of vendor CFDIs with IEPS credited part of the IEPS as VAT before the bill\'s header held VAT alone. The correction can be dated in each payment\'s month, reopening it if it is closed, or in the period open today.',
    whatIDo:
      'By default I post nothing and name each bill with the two options. With "current_period" I post one correction per bill today; with "payment_month" one per bill and month, in that month.',
    ifSkipped: 'I post no correction until you choose.',
    priority: 43,
  },
  {
    // MNE-001-599 · #831: read by `correctDiscountVat`
    // (accounting/discount-vat-correction.ts), once per entity, before anything posts.
    key: 'discount_vat_correction_period',
    textKey: 'discount_vat_correction_period',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'Early-payment discounts posted before migration 341, whose VAT stayed in 1135: in which period does the correction go?',
    impact:
      'Before migration 341 an early-payment discount went whole to 5200 and its share of the bill\'s VAT stayed in 1135, never creditable. `npm run correct:discount-vat` lists each bill, payment and month, and with `--apply` posts DR 5200 / CR 1135 for that share. This key decides the date of that entry. With "ask" nothing is posted and each bill is named with both options. With "current_period" one entry per bill and payment is dated today, in the open period. With "payment_month" one entry per bill, payment and month is dated on the day the discount was posted; a closed month is reopened only when the run says `--reopen`, and a locked month never is. The VAT declared does not change; the ISR deductions of the month the entry is dated in rise by the share.',
    options: [
      { value: 'ask', label: 'Post nothing until someone chooses' },
      { value: 'current_period', label: 'Post one correction per bill and payment, dated today in the open period' },
      { value: 'payment_month', label: 'Post one correction per bill and payment, in the month the discount was posted' },
    ],
    defaultValue: 'ask',
    defaultRationale:
      'A discount lowers the price and its VAT (LIVA art. 7), so its share is not creditable and not a cost: 5200 holds it in excess and the purchase cost, a deduction (LISR art. 27), is understated in the month of the discount. NIF B-1 corrects that error retrospectively, while immaterial errors and firms that do not reopen their books post it in the current period. The norm leaves room, so the default is the conservative option of ADR-0006, decision 1: nothing is posted and no closed month is reopened until a person chooses.',
    whyAsking:
      'Discounts taken when paying a vendor, before migration 341, left their VAT in 1135 and counted it as a lower cost. The correction can be dated in the month of each discount, reopening it if it is closed, or in the period open today.',
    whatIDo:
      'By default I post nothing and name each bill with the two options. With "current_period" I post one correction per bill and payment today; with "payment_month" one per bill, payment and month, in that month.',
    ifSkipped: 'I post no correction until you choose.',
    priority: 43,
  },
  {
    key: 'informes_asientos_de_cierre',
    textKey: 'closing_entries_in_reports',
    category: 'contable',
    question:
      'When a report covers the date the year was closed, do its closing entries count as activity?',
    impact:
      'The closing entry is dated at the END of the period it closes — inside the range the income ' +
      'statement queries. Counting it zeroes the year out: a company with 10,000 in sales prints ' +
      '«Net income 0.0000». Excluding it from the statement while keeping it in the trial balance is ' +
      'the only combination where both documents are true at once.',
    options: [
      {
        value: 'estado_sin_cierre_balanza_con_cierre',
        label: 'Income statement excludes them; the trial balance includes them and says so',
      },
      { value: 'excluir_siempre', label: 'No report ever counts them' },
      { value: 'incluir_siempre_y_advertir', label: 'Every report but the cash flow statement counts them and warns the range contains a close' },
    ],
    defaultValue: 'estado_sin_cierre_balanza_con_cierre',
    defaultRationale:
      'The income statement answers «what did the business earn», and the closing entry is not ' +
      'earnings: it is the act of putting earnings away. The trial balance answers «what do the ' +
      'books say», and there the entry IS part of the books — hiding it would break the tie with ' +
      'the general ledger that the Anexo 24 is checked against.',
    whyAsking:
      'The entry that closes your year falls inside the range your year-end reports ask for, so I have to know whether to count it.',
    whatIDo: 'I leave closing entries out of the income statement and keep them in the trial balance.',
    ifSkipped: 'I exclude them from the statement and include them in the trial balance.',
    priority: 20,
  },
  {
    // MNE-001-870 (#1067): read by `readIncomeStatementClassification`
    // (reporting/income-statement-levels.ts) for the income statement's levels.
    key: 'income_statement_classification',
    textKey: 'income_statement_classification',
    category: 'contable',
    question: 'Does the income statement present its costs and expenses by function or by nature?',
    impact:
      'Read by the income statement (`report income-statement show`, GET /v1/reports/income-statement). With ' +
      '"by_function" the cost of sales prints apart from the operating expenses and the gross profit closes it; with "by_nature" the cost of sales is one more cost among the costs and expenses, and there is no gross profit. ' +
      'Sales of 10,000.00, cost of sales 6,000.00 and operating expenses 1,500.00 give a gross profit of 4,000.00 and an operating profit of 2,500.00 by function, and the same 2,500.00 by nature with no gross profit. ' +
      'The operating profit, the financing result, the profit before income taxes and the net do not change with the answer.',
    options: [
      { value: 'by_function', label: 'By function: cost of sales apart from the operating expenses, with the gross profit' },
      { value: 'by_nature', label: 'By nature: every cost and expense by what was consumed, with no cost of sales line' },
    ],
    defaultValue: 'by_function',
    defaultRationale:
      'NIF B-3 lets the entity present its costs and expenses by function or by nature, as an accounting policy it keeps (project of the new NIF B-3, par. 52.2.8 and 52.2.11; corpus nif-registro.md, «B-3»). By function presents the cost of sales apart from the other costs and expenses (52.2.15), with the gross profit as its subtotal (52.2.16). It is the default because it needs no account to be reclassified: the chart already keeps the cost of sales (category cogs) apart from the operating expenses, so each account prints where its category puts it. By nature lists the cost of sales among the costs and expenses (52.2.12-52.2.13, 52.2.16).',
    whyAsking:
      'The standard lets each entity present its costs by function or by nature, and the choice is yours to keep from one year to the next.',
    whatIDo:
      'I print the cost of sales apart from the operating expenses and close it with the gross profit.',
    ifSkipped: 'I present by function, with the gross profit.',
    priority: 45,
  },
  {
    // MNE-001-870 (#1067): read by `readComprehensiveIncomePresentation`
    // (reporting/comprehensive-income.ts), which asks it only of an entity with
    // NIF books. So it is not asked in the United States, where nothing would
    // read the answer; the US GAAP statement (MNE-001-343) opens it if it uses it.
    key: 'comprehensive_income_presentation',
    textKey: 'comprehensive_income_presentation',
    category: 'contable',
    question: 'Does the comprehensive income go in one statement or in two?',
    impact:
      'Read by the income statement of an entity with NIF books (`report income-statement show`, GET /v1/reports/income-statement). With "single_statement" the other comprehensive income of the period and the comprehensive income print below the net profit, at 0.00 when there is none. With "two_statements" the income statement ends at the net profit, and a second statement starts from it and closes with the comprehensive income; with no other comprehensive income in the periods shown, only the first prints and a note says so. A net profit of 1,700.00 and a revaluation of 900.00 give a comprehensive income of 2,600.00 either way: no figure changes with the answer. An entity with US GAAP or IFRS books does not read this key.',
    options: [
      { value: 'single_statement', label: 'One statement: the other comprehensive income below the net profit, always shown' },
      { value: 'two_statements', label: 'Two statements: the income statement, and the statement of other comprehensive income that starts from its net' },
    ],
    defaultValue: 'single_statement',
    defaultRationale:
      'The entity presents its comprehensive income in one statement or in two, as an accounting policy it keeps: the corpus reads it in the project of the new NIF B-3 (par. 51.6 and 51.8), and for the B-3 in force only as a summary (nif-registro.md, «B-3»). One statement is the default because the other comprehensive income is always in view, at zero too; with two, the project lets the second be left out when the period has none (51.7).',
    whyAsking:
      'The standard lets each entity present its comprehensive income in one statement or in two, and the choice is yours to keep from one year to the next.',
    whatIDo:
      'I print the other comprehensive income and the comprehensive income below the net profit, in the same statement.',
    ifSkipped: 'I present a single statement of comprehensive income.',
    priority: 45,
    jurisdictions: MEXICO_ONLY,
  },
  {
    key: 'destino_del_resultado_del_ejercicio',
    textKey: 'year_result_destination',
    category: 'contable',
    question: 'At year-end close, where does the result go: straight to retained earnings, or through «Result of the Period» first?',
    impact:
      'Decides whether the balance sheet can still show what THIS year earned after the close. Sweeping ' +
      'straight to 3200 merges it with every prior year on the day of the close, before the shareholders ' +
      'have approved anything.',
    options: [
      {
        value: 'dos_pasos_hasta_asamblea',
        label: 'Close to «Result of the Period» (3300); a later audited reclassification moves it to Retained Earnings (3200)',
      },
      { value: 'directo_a_acumulados', label: 'Close straight to Retained Earnings (3200)' },
    ],
    defaultValue: 'dos_pasos_hasta_asamblea',
    defaultRationale:
      'Mexican practice keeps the year result separate until the asamblea resolves what to do with it ' +
      '(dividends, reserva legal, capitalisation) — LGSM art. 19 forbids distributing profits until ' +
      'losses are absorbed, and that argument needs the year to still be identifiable. The account ' +
      '3300 already exists in the seeded chart and nothing writes to it.',
    whyAsking:
      'After closing December, your balance sheet either still shows what this year earned or folds it into the accumulated total. That is a presentation decision, and it is yours.',
    whatIDo:
      'I close the year into the account of the role resultado_del_ejercicio (3300 in the seeded chart) and ' +
      'leave the move to retained earnings as a separate, audited act.',
    ifSkipped: 'I use the two-step route through «Result of the Period».',
    priority: 25,
    // MNE-001-324: the first key with a default by jurisdiction. A corporation
    // of the United States has no asamblea to wait for and no «Result of the
    // Period» line on its balance sheet: net income closes to Retained
    // Earnings. A firm that answered the key keeps its answer.
    jurisdictions: {
      US: {
        defaultValue: 'directo_a_acumulados',
        defaultRationale:
          'A United States entity closes net income straight to Retained Earnings: its balance sheet ' +
          'has no separate line for the result of the year, and the Mexican rule that keeps it apart ' +
          'until the shareholders meet does not govern it. Account 3300 stays in the chart, at zero.',
        whatIDo: 'I close the year straight into Retained Earnings (3200).',
        ifSkipped: 'I close the year straight into Retained Earnings (3200).',
      },
    },
  },
  {
    key: 'cierre_recierre_de_periodo_reabierto',
    textKey: 'reclose_of_reopened_period',
    category: 'contable',
    question: 'If a year-end period that already emitted its closing entry is reopened and closed again, what happens to the first one?',
    impact:
      'Today the second close emits a COMPLETE second set of closing entries and nothing removes the ' +
      'first: retained earnings takes the result twice. `period reopen` made this reachable from the ' +
      'terminal, so the answer stopped being hypothetical.',
    options: [
      {
        value: 'reversar_y_reemitir',
        label: 'Reverse the previous closing entry (own folio, audited reason) and emit the close again in full',
      },
      { value: 'incremental', label: 'Leave the first close standing; the new one sweeps only what is left' },
      { value: 'prohibir', label: 'Refuse: a period whose close was emitted is corrected by explicit reclassification, not by closing again' },
    ],
    defaultValue: 'reversar_y_reemitir',
    defaultRationale:
      'It is the only option that leaves the books stating one truth and shows how they got there: ' +
      'NIF B-1 corrects by reversal, never by edit, and the reversal is the evidence that the first ' +
      'close was undone on purpose. «Incremental» would depend on the first close having been right, ' +
      'which is precisely what a reopening puts in doubt.',
    whyAsking:
      'Reopening a closed year means its closing entry is already sitting in the books, and closing again will write a second one. I need to know whether to undo the first or leave it standing.',
    whatIDo: 'I reverse the previous closing entry with its reason recorded, then close again from scratch.',
    ifSkipped: 'I reverse and re-emit.',
    priority: 25,
  },
  {
    key: 'severidad_resultado_sin_barrer',
    textKey: 'unswept_pl_accounts_severity',
    category: 'contable',
    question: 'If the year-end close finishes and some revenue or expense account still carries a balance, is that a warning or a failure?',
    impact:
      'A close that leaves accounts unswept has not closed the year, and the very defect this check ' +
      'exists to catch —the abs() that doubled returns instead of sweeping them— produced exactly ' +
      'that: accounts left at twice their balance while the entry itself balanced and every other ' +
      'indicator read green.',
    options: [
      { value: 'bloquear_cierre', label: 'Fail: the hard close rolls back and the period stays open' },
      { value: 'avisar', label: 'Warn: the close completes and the residue is reported with its remedy' },
      // MNE-001-1023 (#1066): a third option, «accept up to the entity's
      // closing tolerance», left the panel: that figure never existed and the
      // option blocked like the first one. A stored answer still blocks and is
      // named by its reader in period-close.ts.
    ],
    // MNE-001-1023 withdrew it: it always blocked, so it reads as the option that does.
    retiredOptions: [{ retired: 'tolerancia', readAs: 'bloquear_cierre' }],
    defaultValue: 'bloquear_cierre',
    defaultRationale:
      'The close is what makes the year final; a close that half-worked leaves the next year seeded ' +
      'from wrong opening balances, and by the time anyone notices the statements are signed. ' +
      'Stopping is recoverable — a wrong opening balance carried forward is not.',
    whyAsking:
      'When the close cannot sweep an account to zero, either it stops and tells you or it finishes and hopes you read the warning.',
    whatIDo: 'I roll the close back and name the accounts that would not sweep.',
    ifSkipped: 'I refuse to complete a close that leaves results unswept.',
    priority: 20,
  },
  {
    // MNE-001-661 (#602). The annual seal swept a year whose months could
    // still take entries. Whether it waits for them is the firm's answer.
    // Reader: `yearSealNeedsSealedMonths`, through `getPeriodCloseStatus`
    // (period-close.ts), which the seal re-reads.
    key: 'year_seal_with_unsealed_months',
    textKey: 'year_seal_with_unsealed_months',
    category: 'contable',
    question: 'Can a fiscal year be sealed while another of its periods is not hard-closed?',
    impact:
      'Governs the hard close of the last period of a fiscal year (period 13, or December in a year that kept twelve periods), the act that sweeps income and expenses into equity with what is posted at that moment. With "require_hard_close" that seal is refused while another period of the year is in soft close, open or future, and the refusal names each one; the soft close of the last period is not stopped. With "accept_unsealed" the year is sealed over them, and the close checklist warns and names them (box year-months-sealed). A period that is not hard-closed still takes entries, and none posted to it after the seal is swept.',
    options: [
      { value: 'require_hard_close', label: 'Refuse the annual seal until every other period of the year is hard-closed' },
      { value: 'accept_unsealed', label: 'Seal the year over them: the checklist warns and names them' },
    ],
    defaultValue: 'require_hard_close',
    defaultRationale:
      'The seal sweeps the result with what is posted at that moment, and a period that is not hard-closed still takes entries: an income or an expense posted to it afterwards stays outside the result already swept, while costs and expenses belong to the period of the revenue they produce (NIF A-1, chapter 20). NIF B-1 corrects an error of a closed fiscal year with an adjusting entry in the current period against retained earnings, without reopening it, which presupposes that a closed year takes no more entries. No paragraph of the standards this system carries rules on the order between the monthly closes and the annual one, so none is cited for it: the default is the conservative option of ADR-0006, decision 1, the one that does not sweep a year that can still change.',
    whyAsking:
      'Some firms keep their months in soft close so that late adjustments still fit, and seal everything at year end; others hard-close every month first. The annual close sweeps the result on the day it is sealed, so I need to know whether it waits for the months.',
    whatIDo:
      'By default I refuse to seal the last period of the year while another period of that year is not hard-closed, and I name each one. With "accept_unsealed" I seal it, and the checklist warns which ones stayed unsealed.',
    ifSkipped: 'I refuse the annual seal until every other period of the year is hard-closed.',
    priority: 21,
  },
  {
    // MNE-001-869 (#1068). The seal of a fiscal year asked nobody about going
    // concern, subsequent events or the inflationary environment. Reader:
    // `yearSealNeedsAttestations`, through `getPeriodCloseStatus`
    // (period-close.ts), box year-attestations-signed, which the seal re-reads.
    key: 'year_seal_attestations',
    textKey: 'year_seal_attestations',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'Can a fiscal year be sealed before its going concern, subsequent events and inflationary environment attestations are signed?',
    impact:
      'Governs the box year-attestations-signed of the close checklist, on the last period of a fiscal year (period 13, or December in a year that kept twelve periods). The box is red while the year has no signature of one of the three kinds that closing attestation record writes: going_concern (NIF A-2, going concern uncertainties), subsequent_events (NIF B-13) and inflationary_environment (NIF B-10). With "require" the hard close of that period, the seal that sweeps the result, is refused naming each kind not signed; its soft close only warns. With "warn" the year is sealed and the checklist warns. The system evaluates none of the three: a person signs each.',
    options: [
      { value: 'require', label: 'Require: refuse the seal of the year until the three are signed' },
      { value: 'warn', label: 'Warn: seal it and name the attestations not signed' },
    ],
    defaultValue: 'require',
    defaultRationale:
      'NIF A-2 (going concern uncertainties), as the corpus of this system carries it, has management evaluate at the closing date whether the entity goes on as a going concern; NIF B-13 separates the events after the close that adjust the figures from those only disclosed; and under NIF B-10 the verification of the economic environment is documented at each annual close. The seal sweeps the result into equity and is undone only by reopening, so refusing it until a person has signed the three, unless the firm answers otherwise, is the conservative option of ADR-0006; warning is for a firm that keeps those signatures elsewhere.',
    whyAsking:
      'Some firms keep the going concern, subsequent events and inflation memos in their own working papers; others want the books not to be sealed until they are signed here. I need to know whether the seal of the year waits for them.',
    whatIDo:
      'With "require" I refuse to seal the fiscal year and name each attestation not signed. With "warn" I seal it and the checklist names them.',
    ifSkipped: 'I refuse to seal a fiscal year until its three attestations are signed.',
    priority: 21,
  },
  {
    key: 'fuente_tipo_cambio',
    textKey: 'exchange_rate_source',
    category: 'contable',
    question: 'When I need an exchange rate for a date, which published source do I use?',
    impact:
      'Every foreign-currency conversion reads the rate of this source for the operation date. If that ' +
      'source has no rate for that date, the conversion STOPS and says so — it never silently borrows a ' +
      'rate from another source, because that would be choosing tax criteria for you.',
    options: [
      { value: 'dof', label: 'DOF (Diario Oficial; the tax rate under art. 20 CFF)' },
      { value: 'fix_banxico', label: 'Banxico FIX (the reference rate, published as banco_mexico)' },
      { value: 'manual', label: 'Rates I set by hand with `fx rate set`' },
    ],
    defaultValue: 'dof',
    defaultRationale:
      'In Mexico the rate with legal effect is the one published in the Diario Oficial (art. 20 CFF): VAT ' +
      'creditable on a foreign-currency payment converts at the DOF rate, and the FIX is a different ' +
      'number for the same day. A Mexican books-first system defaults to the source the SAT will measure ' +
      'it against; firms with treasury reasons to prefer the FIX can say so here.',
    whyAsking:
      'DOF and FIX for the same day are different numbers, and which one your books use is a criterion, not a preference.',
    whatIDo: 'I convert with the rate of the chosen source for the operation date, and stop if it is missing.',
    ifSkipped: 'I use the DOF rate.',
    priority: 55,
    // MNE-001-325 part 2c: the IRS names no single source (quoted in
    // src/ai/docs/us-tax.md), so until the firm picks one a United States
    // entity converts only with the rates a person set by hand (ADR-0006).
    jurisdictions: {
      US: {
        defaultValue: 'manual',
        defaultRationale:
          'The IRS names no single source: «Use the exchange rate prevailing when you receive, pay, or accrue the item. ' +
          'If there is more than one exchange rate, use the one that most properly reflects your income.» Which source ' +
          'is your criterion, so until you pick one I convert only with the rates a person set by hand, and stop when ' +
          'the day has none.',
        whyAsking:
          'Several publishers print a different rate for the same day, and the IRS asks for the one that most properly ' +
          'reflects your income. Which one your books use is your criterion, not something I can look up.',
        ifSkipped: 'I use only the rates a person set by hand with `fx rate set --source manual`, and stop when the day has none.',
        options: [
          { value: 'manual', label: 'Rates a person sets by hand with `fx rate set`, from the bank or publisher you use' },
          { value: 'fed', label: 'Federal Reserve (stored as fed), a government source the IRS lists; set with `fx rate set --source fed`' },
        ],
      },
    },
  },
  {
    // MNE-001-083 · #305: the owner's decision of 2026-09-26 (MNE-001-006).
    // Read by fx-revaluation.ts, the only engine that needs a closing rate.
    key: 'closing_exchange_rate_source',
    textKey: 'closing_exchange_rate_source',
    category: 'contable',
    question: 'At the close, which published rate revalues the open foreign-currency balances?',
    impact:
      'closing fx revalue revalues the foreign-currency receivables, payables and bank balances at the rate ' +
      "of this source for the period's last calendar day, exactly that day. If the source published no rate " +
      'for it, the run stops and says so: it never takes the previous business day or another source.',
    options: [
      { value: 'operations_source', label: 'The same source as the operations (fuente_tipo_cambio; DOF unless changed)' },
      { value: 'dof', label: 'DOF (Diario Oficial; the tax rate under art. 20 CFF), whatever the operations use' },
      { value: 'fix_banxico', label: 'Banxico FIX (published as banco_mexico)' },
    ],
    defaultValue: 'operations_source',
    defaultRationale:
      'NIF B-15 revalues monetary items at the closing rate, and the realised difference of a later payment ' +
      'is measured with the source of the operations: closing with the same source keeps the unrealised and ' +
      'the realised halves of one difference on the same scale. For a Mexican firm that source is the DOF by ' +
      'default, the rate art. 20 CFF gives legal effect and the one the exchange gain or loss of LISR art. 8 ' +
      'is measured with.',
    whyAsking:
      'DOF and FIX for the same day are different numbers, and the revaluation posts the gap between the book rate and this one.',
    whatIDo: "I revalue at the chosen source's rate for the period's last day, and stop if it is missing.",
    ifSkipped: 'I use the same source as the operations: the DOF unless you changed it.',
    priority: 56,
  },
  {
    // MNE-001-083 · #305: the owner's decision of 2026-09-26 named it
    // revaluacion_cambiaria_reversion = revertir_al_inicio; new keys are born
    // English. Read by fx-revaluation.ts, which fails closed on any other value.
    // TODO(#305): offer no_reversal once payments measure the realised difference against the book rate.
    key: 'fx_revaluation_reversal',
    textKey: 'fx_revaluation_reversal',
    category: 'contable',
    question: 'Is the closing revaluation of foreign balances reversed on day 1 of the next period?',
    impact:
      'closing fx revalue posts the unrealised exchange difference on the last day of the period and its mirror ' +
      'on day 1 of the next one, which must exist and be open. The balance goes back to its historical rate, ' +
      'the one the realised difference of a later payment or collection is measured against.',
    options: [
      { value: 'reverse_on_day_one', label: 'Reverse it on day 1 of the next period' },
    ],
    defaultValue: 'reverse_on_day_one',
    defaultRationale:
      'NIF B-15 revalues monetary items at the closing rate for the balance sheet. Payments and collections ' +
      'measure the realised difference against the document’s historical rate (ar-ap-posting.ts), so the ' +
      'revaluation must be reversed on day 1: otherwise the same difference would be recognised twice, once ' +
      'unrealised at the close and again when paid. Keeping the revaluation (no reversal) is not offered until ' +
      'payments read the book rate instead.',
    whyAsking:
      'Reversing or keeping the revaluation are both legitimate under NIF B-15; which one is right depends on how payments measure the realised difference.',
    whatIDo: 'I post the mirror of the revaluation on day 1 of the next period.',
    ifSkipped: 'I reverse it on day 1 of the next period.',
    priority: 57,
  },
  {
    // MNE-001-866 (#1066) · What the close does with a foreign balance on a
    // balance-sheet account nobody marked (accounts.fx_monetary NULL, migration
    // 369). Reader: `unmarkedAccounts` (fx-revaluation.ts), only when such a
    // balance exists; any other value fails closed.
    key: 'fx_revaluation_unmarked_account',
    textKey: 'fx_revaluation_unmarked_account',
    category: 'contable',
    question:
      'A balance-sheet account holds a balance in a foreign currency and nobody marked it as monetary or not: what does the closing revaluation do?',
    impact:
      'Governs closing fx revalue and the revaluation step of the close; fx-revaluation.ts reads it only when such a balance exists. The revaluation takes to the closing rate the receivable, payable and bank accounts and every account marked with account set <code> monetary=true, in its currency; an account declared with monetary=false keeps its historical rate. With "warn" the run lists each unmarked account apart and revalues the rest. With "block" the run, its dry run included, is refused naming each one until someone marks it.',
    options: [
      { value: 'warn', label: 'Warn: list each unmarked account and revalue the rest' },
      { value: 'block', label: 'Block: refuse the revaluation until each one is marked' },
    ],
    defaultValue: 'warn',
    defaultRationale:
      'NIF B-15, as the accounting manual of this system carries it, takes monetary items to the closing rate and leaves non-monetary ones, such as an advance paid in dollars, at their historical rate. Whether an account is monetary is a fact only the firm knows. Warning moves no figure for an account nobody declared monetary and still names it, the conservative option of ADR-0006; stopping the close until every foreign balance is declared is the stricter practice.',
    whyAsking:
      'Firms differ: some want the close to go on and review the list of accounts nobody declared, others want no close at all while a balance in a foreign currency is not declared monetary or not.',
    whatIDo:
      'With "warn" I list each unmarked account apart and revalue the rest. With "block" I refuse the revaluation and name each one.',
    ifSkipped: 'I list them and revalue the rest.',
    priority: 57,
  },
  {
    // MNE-001-957 (#1068) · A month closed with `close` with a foreign balance
    // nobody revalued. Reader: `getPeriodCloseStatus` (period-close.ts), box
    // fx-revalued, through `severityOfMissingCloseStep`.
    key: 'fx_revaluation_missing_at_close',
    textKey: 'fx_revaluation_missing_at_close',
    category: 'contable',
    question:
      'A month ends with a balance in a foreign currency and no closing revaluation was run for it: can it be closed?',
    impact:
      'Governs the box fx-revalued of the close checklist; period-close.ts reads it for every regular month that is not sealed, and close and close --hard both read the checklist. The box is red while a receivable, payable or bank account, or an account marked monetary, holds a balance in a foreign currency at the month\'s last day and no run of closing fx revalue (or of the revalue-fx step of closing run) is live for that month; a balance already at the closing rate does not count. With "block" the soft close and the hard close are refused naming each balance. With "warn" they go through and the checklist warns. An entity with nothing in a foreign currency sees the box green under either answer.',
    options: [
      { value: 'block', label: 'Block: refuse the close until the revaluation is run' },
      { value: 'warn', label: 'Warn: close it and name the balances not revalued' },
    ],
    defaultValue: 'block',
    defaultRationale:
      'NIF B-15, as the accounting manual of this system carries it, revalues monetary items (banks, customers and suppliers in a foreign currency) at the closing rate, with the difference to results as exchange gain or loss. A month sealed without that run states them at their historical rates, and the seal is undone only by reopening the month. Refusing the close until the revaluation is run, unless the firm answers otherwise, is the conservative option of ADR-0006; warning is for a firm that runs the revaluation apart and reviews what the checklist names.',
    whyAsking:
      'closing run revalues every month before it closes it; a firm that closes with close alone may run the revaluation apart, or not at every close. I need to know whether a month with foreign balances and no revaluation can be closed.',
    whatIDo:
      'With "block" I refuse the close of such a month and name each balance with its closing rate. With "warn" I close it and the checklist names them.',
    ifSkipped: 'I refuse to close a month whose foreign balances were not revalued.',
    priority: 57,
  },
  {
    // MNE-001-950 (#1068) · A period closed while an earlier one is still
    // open. Reader: `getPeriodCloseStatus` (period-close.ts), box
    // previous-period-closed, through `previousPeriodClosedBox`.
    key: 'previous_period_open_at_close',
    textKey: 'previous_period_open_at_close',
    category: 'contable',
    question:
      'A period is being closed while an earlier one is still open, or was reopened: can it be closed?',
    impact:
      'Governs the box previous-period-closed of the close checklist; period-close.ts reads it for every period it checks, and close, close --hard and the verify-checklist step of closing run all read the checklist. The box is red while a period of the entity that starts before this one is not soft_close, hard_close or locked (an open, future or reopened one), and it names the oldest. With "block" the soft close, the hard close and closing run are refused naming that period. With "warn" they go through and the checklist warns.',
    options: [
      { value: 'block', label: 'Block: refuse the close until the earlier period is closed' },
      { value: 'warn', label: 'Warn: close it out of order and name the earlier period' },
    ],
    defaultValue: 'block',
    defaultRationale:
      'The close carries a period\'s balances into the next one: closing a later period while an earlier one still takes entries seals figures the earlier one can still change, and the earlier checklist is then judged after the later one sealed its own. Invariant 6 of AGENTS.md makes this fork the firm\'s (some firms close strictly in order, some close a month ahead and adjust the earlier one later), and refusing the out-of-order close, unless the firm answers otherwise, is the conservative option of ADR-0006; warning is for a firm that closes ahead and adjusts the earlier period afterwards.',
    whyAsking:
      'Some firms close strictly in order, and others close a month ahead and adjust the earlier one later. I need to know whether a period can be closed while an earlier one is still open.',
    whatIDo:
      'With "block" I refuse the close and name the oldest earlier period still open. With "warn" I close it and the checklist names that period.',
    ifSkipped: 'I refuse to close a period while an earlier one is still open.',
    priority: 57,
  },
  {
    // MNE-001-950 (#1068) · A period closed with a bank account no
    // reconciliation session covers. Reader: `getPeriodCloseStatus`
    // (period-close.ts), box bank-reconciled, through `bankReconciledBox`.
    key: 'bank_reconciliation_missing_at_close',
    textKey: 'bank_reconciliation_missing_at_close',
    category: 'contable',
    question:
      'A period ends with a bank account that no reconciliation session covers: can it be closed?',
    impact:
      'Governs the box bank-reconciled of the close checklist; period-close.ts reads it for every period it checks, and close, close --hard and the verify-checklist step of closing run all read the checklist. The box is red while an active bank account of the entity has no reconciliation session in balanced, approved or posted that starts on or before the period\'s first day and ends on or after its last. With "block" the soft close, the hard close and closing run are refused naming each such account. With "warn" they go through and the checklist warns. An entity with no bank account is not blocked under either answer: the box says it could not verify.',
    options: [
      { value: 'block', label: 'Block: refuse the close until each bank account is reconciled for the period' },
      { value: 'warn', label: 'Warn: close it and name the accounts not reconciled' },
    ],
    defaultValue: 'block',
    defaultRationale:
      'A reconciliation session closed as balanced, then approved or posted, is, as the banking manual of this system carries it, the evidence that a bank account was checked against the bank for the period the session covers. A period sealed with an account nobody checked keeps cash figures nobody verified, and the seal is undone only by reopening the period. Invariant 6 of AGENTS.md makes this fork the firm\'s, and refusing the close until each account is reconciled, unless the firm answers otherwise, is the conservative option of ADR-0006; warning is for a firm that reconciles apart from the close and reviews what the checklist names.',
    whyAsking:
      'Some firms reconcile every bank account before they close a month, and others close first and reconcile when the statement arrives. I need to know whether a period with a bank account not reconciled can be closed.',
    whatIDo:
      'With "block" I refuse the close and name each bank account with no session that covers the period. With "warn" I close it and the checklist names them.',
    ifSkipped: 'I refuse to close a period with a bank account that no reconciliation session covers.',
    priority: 57,
  },
  {
    // MNE-001-868 (#1068) · What a soft-closed period still takes. Readers:
    // `readSoftClosePosting` (soft-close-posting.ts), through
    // `judgeSoftClosedPosting`, which posting.ts calls on both doors to the
    // ledger and validation.ts calls for entry check.
    key: 'soft_close_posting',
    textKey: 'soft_close_posting',
    category: 'contable',
    question:
      'A soft-closed period has passed its checklist: what can still be posted into it?',
    impact:
      'Governs what posting takes into a period in soft_close; posting.ts reads it on entry post, on every entry an engine creates and posts, and validation.ts reads it for entry check. With "adjustments_and_engines" an entry typed adjusting or closing posts, and so does an entry an engine of the system computed (a document, the closing revaluation, the accruals, depreciation, the mirror of a reversal); any other entry a person wrote, an imported batch or an approved AI draft among them, is refused naming the period, this key and the remedy. With "anything_with_warning" every entry posts and the validator warns, as before this key. With "nothing" no entry posts until the period is reopened. The year-end entries the hard close itself posts are never refused. hard_close and locked refuse everything and a future period warns, whatever the answer.',
    options: [
      { value: 'adjustments_and_engines', label: 'Adjustments and engines: adjusting and closing entries and the engines\' entries post; the rest is refused' },
      { value: 'anything_with_warning', label: 'Anything, with a warning: every entry posts and the validator warns' },
      { value: 'nothing', label: 'Nothing: no entry posts until the period is reopened' },
    ],
    defaultValue: 'adjustments_and_engines',
    defaultRationale:
      'NIF A-1, chapter 20 (accrual), as the validation manual of this system carries it for the period rule, books each effect in the period where it belongs, and the close is the internal control that says a period was reviewed. A soft close is that review: an entry a person writes into the month afterwards changes figures the checklist already passed, and the stored checklist no longer describes the month. Taking only adjusting and closing entries and the entries an engine computes, unless the firm answers otherwise, is the conservative option of ADR-0006; "anything_with_warning" is for a firm that keeps the month open to every entry until the hard close, and "nothing" for one that reopens the month for any change.',
    whyAsking:
      'A soft close says the month passed its checklist, but the month can still take entries until the hard close. Firms differ on what may still enter: only the adjustments, everything, or nothing. I need to know what a soft-closed month takes.',
    whatIDo:
      'With "adjustments_and_engines" I post adjusting and closing entries and the entries an engine computes, and refuse the rest naming the period. With "anything_with_warning" I post everything and warn. With "nothing" I refuse every entry until the period is reopened.',
    ifSkipped: 'I take only adjusting and closing entries and the entries an engine computes into a soft-closed period.',
    priority: 57,
  },
  {
    // MNE-001-862 (#1066) · The cent between a foreign document's converted
    // lines and its converted total. Readers: `conversionCentLine`
    // (ar-ap-posting.ts), only when there is a cent; and, for what the fractions of
    // the sub-cent adjustment leave (MNE-001-863), `counterAccount`
    // (subcent-census.ts). Any other value fails closed.
    key: 'fx_conversion_cent_difference',
    textKey: 'fx_conversion_cent_difference',
    category: 'contable',
    question:
      'A foreign-currency document is converted line by line and its lines miss its converted total by a cent: where does that cent go?',
    impact:
      'Governs the entry of a foreign-currency invoice or bill; ar-ap-posting.ts reads it only when there is a cent. Each line, the tax and the total are converted at the document\'s rate and rounded to the cent, and the receivable or payable is always the total, with its amount in the document\'s currency. With "exchange_difference_line" the cent is one more line on the exchange gain or loss account, so no line and no tax changes. With "largest_line" the cent is one more line on the account of the document\'s largest line, and nothing reaches the exchange difference accounts. The sub-cent adjustment (subcent-census.ts, ledger subcent correct) reads it too, once, when the fractions it takes out of the ledger leave whole cents: on the exchange gain or loss account, or on the account of the largest fraction.',
    options: [
      { value: 'exchange_difference_line', label: 'A line on the exchange gain or loss account' },
      { value: 'largest_line', label: 'A line on the account of the document\'s largest line' },
    ],
    defaultValue: 'exchange_difference_line',
    defaultRationale:
      'NIF B-15, as the accounting manual of this system carries it, recognises a foreign-currency transaction at the rate of its date and revalues receivables and payables at the close, so the control account must hold the document\'s total in its currency. The cent is a difference of the conversion, not revenue, expense or tax: on its own line it is visible and every other figure is the document\'s figure at its rate, the conservative option of ADR-0006. Carrying it to the largest line is also accepted practice and leaves the exchange difference accounts for differences of rate.',
    whyAsking:
      'Both are accepted practice: some firms show the rounding of a conversion as an exchange difference, others absorb it in the largest line.',
    whatIDo:
      'With "exchange_difference_line" I post the cent on the exchange gain or loss account. With "largest_line" I post it on the account of the document\'s largest line.',
    ifSkipped: 'I post the cent on the exchange gain or loss account.',
    priority: 57,
  },
  {
    // MNE-001-955 (#1066), part 1 · A foreign-currency payment through a bank account kept in
    // another currency; MNE-001-1150, a customer receipt deposited into one. Reader:
    // `declaredBankAmount` (ar-ap-posting.ts), once per vendor payment or customer receipt, only
    // on that mismatch; any value it does not know fails closed.
    key: 'fx_payment_through_other_currency_account',
    textKey: 'fx_payment_through_other_currency_account',
    category: 'contable',
    question:
      'A foreign-currency payment or collection goes through a bank account kept in another currency, and the bank converted it at its own rate: is it recorded, and at what figure?',
    impact:
      'Governs `payment create` for a vendor bill and `receipt record` for a customer invoice in a foreign currency, when the money goes through a bank account kept in another currency; ar-ap-posting.ts reads it only when the bank account is kept in a currency other than the payment\'s. With "refuse" nothing is recorded and the message says why. With "bank_amount" the person states with --bank-amount what the bank took or credited, in the currency the books are kept in: the bank line is that amount, with no amount in the foreign currency, so the closing revaluation does not revalue that account; each bill or invoice is settled at its own rate, and the gap is realized exchange gain or loss. An account kept in a third currency is refused under both. Linking such an account afterwards with `payment trace record --bank` is still refused.',
    options: [
      { value: 'refuse', label: 'Refuse it: the money goes through an account in its own currency' },
      { value: 'bank_amount', label: 'Record what the bank took or credited, stated with --bank-amount; the gap is realized exchange difference' },
    ],
    defaultValue: 'refuse',
    defaultRationale:
      'NIF B-15, as the accounting manual of this system carries it, makes the difference between a document\'s historical rate and the rate at which it is paid or collected a realized exchange difference. When the money goes through an account in another currency that rate is the bank\'s, and only the person holding the bank statement knows it. Refusing records nothing at a figure the firm did not state: the conservative option of ADR-0006, and what the system did before this key.',
    whyAsking:
      'Firms differ: some pay foreign bills and collect foreign invoices only through an account in that currency, others use their peso account and book what the bank charged or credited. Until you choose, I refuse such a payment or collection, as before this key.',
    whatIDo:
      'With "refuse" I refuse the payment or collection and name the account. With "bank_amount" I book the amount the bank took or credited, and the realized difference against each document\'s rate.',
    ifSkipped: 'I refuse a foreign-currency payment or collection through a bank account kept in another currency.',
    priority: 57,
  },
  {
    // MNE-001-1164 (#1295) · The owner's answer to decision MNE-001-1152 (#1066, comment
    // 7558447163): option (C), the bank's rate by default. Reader: `vatFxOf` (ar-ap-posting.ts),
    // once per vendor payment or customer receipt, only when fx_payment_through_other_currency_account
    // took a bank amount; any value it does not know fails closed.
    key: 'fx_bank_amount_vat_rate',
    textKey: 'fx_bank_amount_vat_rate',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'A foreign-currency payment or collection went through a peso bank account and was booked at what the bank moved (--bank-amount): at what rate is the IVA of a PPD that becomes creditable or due converted?',
    impact:
      'Governs the IVA line of `payment create` for a PPD vendor bill and of `receipt record` for a PPD customer invoice in a foreign currency, when fx_payment_through_other_currency_account is "bank_amount" and a bank amount was given; ar-ap-posting.ts reads it only then. The pending IVA always leaves at the document\'s rate. With "bank_rate" the IVA that becomes creditable (1130) or due (2120) is converted at the rate the bank converted at, the bank amount over the foreign amount: USD 116.00 at 18.00 paid with 2,140.00 on a day the DOF published 18.30 credits 295.17 (rate 18.4482758621). With "published_rate" it is converted at the published rate of the day, as before this key: 292.80. The realized exchange difference takes the gap, so the entry foots (44.83 and 47.20 of loss). The payment keeps the published rate of its day; a payment or collection without a bank amount is not affected.',
    options: [
      { value: 'bank_rate', label: 'At the rate the bank converted at: the bank amount over the foreign amount' },
      { value: 'published_rate', label: 'At the published rate of the day, as before this key' },
    ],
    defaultValue: 'bank_rate',
    defaultRationale:
      'CFF art. 20, third paragraph, as the corpus quotes it, takes the rate at which the foreign currency was acquired, and the published rate only when there was no acquisition; the fourth sends the credit of a tax paid in a foreign currency to that rule. A payment through a peso account bought its dollars at the bank\'s rate, which the bank amount states. The owner chose it as the default of ADR-0006 for both sides (decision MNE-001-1152). The text does not say that dollars collected from a customer were acquired, which is why the published rate stays an answer the firm may give.',
    whyAsking:
      'When the bank converted the money, two rates are at hand for the IVA: the one the bank applied, which the bank amount states, and the one the DOF published for the day. Firms may differ, above all on a collection. Until you choose, I use the bank\'s, as the owner decided.',
    whatIDo:
      'With "bank_rate" I convert the IVA that becomes creditable or due at the bank amount over the foreign amount. With "published_rate" I convert it at the published rate of the day. Either way the realized exchange difference takes the gap.',
    ifSkipped: 'I convert that IVA at the rate the bank converted at.',
    priority: 57,
  },
  {
    // MNE-001-956 (#101) · A role repointed away from an account that still has a balance or open
    // documents. Reader: `setAccountRole` (account-roles-service.ts), once per repoint, only when the
    // account it leaves has history; any value it does not know fails closed.
    key: 'role_repoint_with_history',
    textKey: 'role_repoint_with_history',
    category: 'contable',
    question:
      'A role is repointed with `account role set` away from an account that still has a balance or open documents posted through it: is the repoint made?',
    impact:
      'Governs `account role set` when the role already points to another account; account-roles-service.ts reads it only when the account the role leaves has a posted balance other than zero or open documents (invoices and vendor bills still owed whose own entry has a line on that account). With "refuse" the repoint is not made, nothing is written, and the message gives that balance and how many documents. With "warn" the repoint is made, and the output and the audit row give the same figures. Several reads find a document\'s amounts by the role as it is mapped today, not as it was when the document posted: after such a repoint an earlier bill no longer sees its credit note on the payable, so `payment unapply` refuses it as closed short, and paying it releases no VAT from the pending account. A role mapped for the first time, a new qualified variant, and a repoint to the account the role already uses are never refused. The balance is the whole account\'s, even when another role shares it.',
    options: [
      { value: 'refuse', label: 'Refuse the repoint while the account it leaves has a balance or open documents' },
      { value: 'warn', label: 'Repoint it, and give the balance and the open documents it leaves behind' },
    ],
    defaultValue: 'refuse',
    defaultRationale:
      'No standard decides this: it is control over the mapping that steers posting. The documents already posted keep their lines on the old account, and the reads that look for them by role stop finding them there. Refusing writes nothing until the old account is settled or a person chooses to repoint over it: the conservative option of ADR-0006, and the only one that cannot leave a document unseen without someone deciding it.',
    whyAsking:
      'Some firms repoint a role only onto a clean account; others move it mid-year to a subaccount and clear the old one by hand. Until you choose, I refuse a repoint that leaves a balance or open documents behind.',
    whatIDo:
      'With "refuse" I refuse the repoint and give the balance and the open documents the old account keeps. With "warn" I repoint it, give the same figures, and keep them in the audit row.',
    ifSkipped: 'I refuse a repoint that leaves a balance or open documents behind.',
    priority: 57,
  },
  {
    // MNE-001-1004 (#1073) · An asset or an inventory a person answered non-deductible. Reader:
    // `answeredRole` (decision-answers.ts), handed the answer by pre-registration-service.ts for a
    // CFDI with two answers or more; any value but vat_to_non_deductible_expense holds the CFDI.
    key: 'capitalized_purchase_not_deductible',
    textKey: 'capitalized_purchase_not_deductible',
    category: 'contable',
    question:
      'A vendor\'s CFDI that a person answered as a fixed asset or inventory and also as non-deductible: where does its IVA, which is not creditable, go?',
    impact:
      'Governs a received CFDI that a person answered in the inbox (`bill inbox answer`) as a fixed asset or inventory (gasto_vs_activo) and as non-deductible (efectivo_no_deducible, combustible_efectivo); pre-registration-service.ts reads it once for each CFDI with two answers or more. With "hold" none is posted: the CFDI waits in the inbox naming both answers and this key. With "vat_to_non_deductible_expense" the asset or the inventory takes the price before IVA, and the IVA is one debit to the non-deductible expense (6900), which the DIOT reads as not creditable.',
    options: [
      { value: 'hold', label: 'Hold it: post none until the firm chooses' },
      { value: 'vat_to_non_deductible_expense', label: 'The asset or the inventory at its price; its IVA to the non-deductible expense' },
    ],
    defaultValue: 'hold',
    defaultRationale:
      'The IVA of a purchase that is not deductible is not creditable (LIVA art. 5o. fr. I). IAS 16 and IAS 2, as the accounting manual of this system carries them, put non-recoverable taxes in the cost of the asset or the inventory; many firms take that IVA to the non-deductible expense instead. The first is not offered yet: the DIOT reads an IVA that is not creditable from the debit to the non-deductible expense. Holding posts nothing the firm did not choose: the conservative option of ADR-0006.',
    whyAsking:
      'Firms differ on where the IVA of an asset bought in cash above the limit goes. Until you choose, I post none: before this key such a CFDI took the first answer only and waited.',
    whatIDo:
      'With "hold" I leave the CFDI in the inbox and name both answers. With "vat_to_non_deductible_expense" I post the asset or the inventory at its price and its IVA to the non-deductible expense, and warn that the purchase itself is not deductible either.',
    ifSkipped: 'I hold every CFDI answered both as an asset or inventory and as non-deductible: none is posted.',
    priority: 62,
  },
  {
    // MNE-001-894 (#1073) · The rate a received CFDI in another currency is born at. Reader:
    // `receivedFxOf` (pre-registration-service.ts), once for each such CFDI, at both doors that
    // turn one into a bill; any value it does not know holds the CFDI, as `hold` does.
    key: 'received_cfdi_exchange_rate',
    textKey: 'received_cfdi_exchange_rate',
    category: 'contable',
    question:
      'A vendor\'s CFDI arrives in a currency other than the one the books are kept in: at which exchange rate is it recorded?',
    impact:
      'Governs every received CFDI in another currency that becomes a vendor bill: `bill inbox run`, the REST routes that process the inbox, a firm rule in auto mode and the approval of a draft, and the approval of a draft bill of such a CFDI that has no rate yet; pre-registration-service.ts reads it once for each such CFDI. With "hold" none is posted: the CFDI waits in the inbox naming its currency and its rate. With "document_rate" the entry and the bill take the CFDI\'s own TipoCambio; a CFDI that states none, or 1, waits. With "published_rate" they take the rate the source of fuente_tipo_cambio published for the CFDI\'s date; with no rate for that day the CFDI waits and names `mnemosine fx rate set`. Each line of the entry keeps its amount in the CFDI\'s currency and the rate, and the payment realises the difference with the rate of its own day.',
    options: [
      { value: 'hold', label: 'Hold it: post none until the firm chooses a rate' },
      { value: 'document_rate', label: 'The CFDI\'s own TipoCambio' },
      { value: 'published_rate', label: 'The published rate of fuente_tipo_cambio for the CFDI\'s date' },
    ],
    defaultValue: 'hold',
    defaultRationale:
      'NIF B-15, as the accounting manual of this system carries it, recognises a foreign-currency transaction at the exchange rate of its date. Which figure stands for that rate, the one the vendor wrote on the CFDI or the published one, is a choice of accepted practice, and the CFDI\'s rate is the vendor\'s figure. Holding posts nothing at a rate the firm did not choose: the conservative option of ADR-0006.',
    whyAsking:
      'Firms differ: some book a vendor\'s CFDI at the rate the vendor wrote on it, others at the published rate of its day. Until you choose, I post none: before this key such a CFDI went to the ledger with its dollars read as pesos.',
    whatIDo:
      'With "hold" I leave the CFDI in the inbox. With "document_rate" I convert it at the rate the CFDI states. With "published_rate" I convert it at the published rate of its date, and wait when there is none.',
    ifSkipped: 'I hold every vendor CFDI in another currency: none is posted.',
    priority: 64,
  },
  {
    key: 'rep_moneda_extranjera',
    textKey: 'rep_foreign_currency',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'A receipt in a currency other than the functional one: register it, or leave it for review?',
    impact:
      'Decides whether a foreign-currency REP creates its payment. When it does, it goes through the same ' +
      'payment engine as a payment typed by hand (vendor payments since R4, collections since MNE-001-082): ' +
      'each document is extinguished at the rate it was born with, the cash converts at the payment day\'s ' +
      'rate from `fuente_tipo_cambio`, the IVA becomes due at that same rate, and the gap is posted to the ' +
      'exchange gain/loss accounts. The REP\'s own TipoCambioP is not read; the firm\'s source is.',
    options: [
      { value: 'no_casar', label: 'Do not match: leave it for review with a multi-currency warning' },
      {
        value: 'payment_day_rate',
        label: "Register it through the payment engine, realising the exchange difference at the payment day's rate",
      },
    ],
    defaultValue: 'no_casar',
    defaultRationale:
      'NIF B-15 wants the realised difference in the period the payment settles the document, and for VAT ' +
      'the amount caused or creditable is the one actually paid converted at the rate of the payment date ' +
      '(LIVA arts. 1-B, 5-III and 11; art. 20 CFF). The payment engine now books both, so registering is ' +
      'sound; the default still stops at review because a REP the firm did not type is created with no bank ' +
      'account and a rate nobody looked at, and a person should see the first ones before they post. There ' +
      'is no option that matches at the document\'s rate and recognises no difference: that would leave the ' +
      'VAT at the wrong rate and hide a realised result B-15 requires.',
    whyAsking:
      'A payment in dollars settles documents booked at another rate: the difference is real money and lands in the exchange gain/loss accounts.',
    whatIDo: 'I leave the receipt unmatched and tell you, or register it with its realised difference if you say so.',
    ifSkipped: 'I do not match foreign-currency receipts, and I say so each time.',
    priority: 55,
  },

  // ── Security ──
  {
    key: 'efirma_max_accesos_diarios',
    textKey: 'efirma_max_daily_accesses',
    jurisdictions: MEXICO_ONLY,
    category: 'seguridad',
    question: 'How many e.firma decryptions per day are normal?',
    impact:
      'This is the limit that triggers denial and the anomalous-access signal. Too high = the signal loses ' +
      'value; too low = it interrupts legitimate sync. It should come from the real download cadence.',
    options: [
      { value: '4', label: '4 — sync every 6 hours' },
      { value: '24', label: '24 — one per hour' },
      { value: '96', label: '96 — every 15 minutes' },
    ],
    // The gate reads no limit below one (fiscal-credentials/service.ts): a 0 would leave only the credential's own.
    dominio: { tipo: 'numero', unidad: 'conteo', min: '1' },
    defaultValue: '24',
    defaultRationale: 'One per hour: generous for any reasonable cadence, but it bounds abuse.',
    whyAsking:
      'Your e.firma is decrypted every time I authenticate with the SAT. A limit turns an abnormal access pattern into a visible signal — but only if it reflects your real sync cadence.',
    whatIDo:
      'Above that number of decryptions in 24 hours I deny access and log it as an anomaly.',
    ifSkipped:
      'I allow 24 per day (one per hour), which is generous: an abuse would have to be large before the signal fires.',
    priority: 15,
  },
  {
    key: 'efirma_accion_anomalia',
    textKey: 'efirma_anomaly_action',
    jurisdictions: MEXICO_ONLY,
    category: 'seguridad',
    question: 'When an anomalous e.firma access pattern is detected, block or only alert?',
    impact:
      'Blocking protects but can take down a client sync on a false positive. ' +
      'Alerting does not interrupt but requires someone watching. Defines whether you need on-call coverage.',
    options: [
      { value: 'bloquear', label: 'Block the credential and notify' },
      { value: 'alertar', label: 'Only alert and let it continue' },
      { value: 'bloquear_fuera_horario', label: 'Block only outside the defined time window' },
    ],
    defaultValue: 'alertar',
    defaultRationale:
      'The daily limit already denies the excess; blocking the whole credential without someone on call ' +
      'to handle it would leave the client without service until somebody notices.',
    whyAsking:
      'When the access pattern looks wrong I can block the credential or just alert. Blocking protects but a false positive takes down your sync; alerting never interrupts but needs someone watching.',
    whatIDo:
      'It decides what happens the moment an anomaly is detected. With nobody present, at the daily limit I deny the access whatever you choose here.',
    ifSkipped:
      'I only alert. If nobody is watching the alerts, an abnormal access could continue unnoticed.',
    priority: 18,
  },

  // ── Operations ──
  {
    key: 'ingest_auto_post',
    textKey: 'ingest_auto_post',
    category: 'operativa',
    question: 'Is auto-posting enabled for CFDI ingestion?',
    impact:
      'With auto-post off, everything stays in draft for review. On, the system posts without ' +
      'intervention when the confidence, amount, and known-vendor thresholds are met.',
    options: [
      { value: 'off', label: 'Off: everything goes to human review' },
      { value: 'shadow', label: 'Shadow: run every gate, record the verdict, post NOTHING — builds the track record' },
      { value: 'on', label: 'On with the configured thresholds' },
    ],
    defaultValue: 'off',
    defaultRationale:
      'Better to measure for several weeks how often it would get it right before letting it move money on its own.',
    whyAsking:
      'I can classify an invoice and post it without asking, or always leave it as a draft for you to approve. Turning it on saves work; leaving it off means nothing reaches your books unreviewed.',
    whatIDo:
      'With it off, every AI-classified invoice waits for your approval in `mnemosine review`. With it on, invoices meeting the confidence, amount and known-vendor thresholds post on their own.',
    ifSkipped:
      'It stays off: everything goes through your review, which is the safe way to start.',
    priority: 12,
  },
  {
    key: 'ingest_auto_post_max_monto',
    textKey: 'ingest_auto_post_max_amount',
    // MNE-001-325 part 2b: an amount in the entity's legal currency.
    denomination: 'legal_currency',
    category: 'operativa',
    question: 'What is the maximum amount the AI can post without human review?',
    impact: 'Hard cap for auto-posting. Above this amount it always goes through review.',
    options: [
      { value: '5000', label: '5,000 MXN — minor expenses only' },
      { value: '10000', label: '10,000 MXN' },
      { value: '50000', label: '50,000 MXN' },
    ],
    dominio: { tipo: 'numero', unidad: 'legal_currency', min: '0' },
    defaultValue: '10000',
    defaultRationale: 'Bounds the exposure while a track record is built.',
    whyAsking:
      'Even with auto-posting on, there is an amount above which you probably want to look yourself before it touches the books.',
    whatIDo:
      'It is a hard cap: above that amount an invoice always goes to review, no matter how confident the classification is.',
    ifSkipped:
      'The cap stays at 10,000 MXN.',
    priority: 13,
    // MNE-001-325 part 2b: no US rule states this cap; the conservative
    // option is that nothing posts without review until the firm sets one.
    jurisdictions: {
      US: {
        defaultValue: '0',
        defaultRationale:
          'I have no official US figure for how much may post without a person, so I do not invent one: until you ' +
          'type your cap in USD, every invoice goes to review, which is the conservative option.',
        ifSkipped: 'The cap stays at 0 USD: every invoice goes to review.',
        options: [{ value: '0', label: '0 USD — every invoice goes to review until you type your cap in USD' }],
      },
    },
  },

  // ── Business ──
    // pac_ofrece_descarga se RETIRÓ en F02: la descarga masiva está bloqueada
  // por E3.2 y no existe camino de código cuya conducta la respuesta pueda
  // cambiar — una pregunta sin efecto posible viola E1.3 («contestar una
  // política cambia el comportamiento de alguien») y entrena al despacho a
  // ignorar el panel. Vuelve CON el flujo de descarga, como su primera clave.
  {
    // F02 · REP-2: what the CLOSE does with a supplier payment on a PPD bill
    // that has no REP. The payment is what makes the IVA creditable (LIVA
    // art. 5 fr. III) and the ledger credits it then (MNE-001-125); the REP
    // is the receipt that supports that credit (CFF art. 29, RMF 2.7.1.35).
    // Whether a missing one is a close item at all, and how heavy, is the
    // firm's call, not the system's.
    key: 'rep_faltante_recibido',
    textKey: 'rep_missing_received',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'At close, a supplier payment on a PPD bill has no REP yet, though its VAT was already credited. Block the close, just warn, or not watch it at close?',
    impact:
      'With "bloquear", the soft close refuses while any period payment lacks its REP; with "avisar" it ' +
      'closes and the checklist records the unsupported credit; with "no_vigilar" the close ignores the ' +
      'supplier side and rep missing list is the only place that shows it.',
    options: [
      { value: 'avisar', label: 'Warn: close proceeds, the missing REP stays visible in the checklist' },
      { value: 'bloquear', label: 'Block: no close until every payment has its REP' },
      { value: 'no_vigilar', label: 'Do not watch at close: the credit is already booked; chase REPs from rep missing list' },
    ],
    defaultValue: 'avisar',
    defaultRationale:
      'The VAT of a PPD bill is creditable when paid (LIVA art. 5 fr. III), and the supplier must issue the ' +
      'REP that supports that credit (CFF art. 29, RMF 2.7.1.35). A late supplier should not freeze your ' +
      'close, but a credit without its receipt is an audit exposure, so the close keeps it visible; rep ' +
      'missing list names the culprits.',
    whyAsking:
      'The REP is what supports crediting PPD VAT. Some firms refuse to close a month whose VAT credits still lack their REP; others close and chase the supplier; others track it outside the close.',
    whatIDo:
      'It decides whether getPeriodCloseStatus counts missing supplier REPs as a blocking issue, a warning, or not at all.',
    ifSkipped: 'It warns: the close proceeds and the checklist shows the pending REPs.',
    priority: 22,
  },
  {
    // F02 · REP-2: el espejo del anterior, pero con OBLIGACIÓN PROPIA — el
    // REP de un cobro nuestro lo debemos EMITIR nosotros, con plazo del SAT.
    key: 'rep_faltante_emitido',
    textKey: 'rep_missing_issued',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'At close, a customer collection has no REP issued by us. Block the close or just warn?',
    impact:
      'The REP for a collected PPD invoice is OUR filing obligation, with a SAT deadline. "bloquear" ' +
      'refuses the close while any collection lacks its REP; "avisar" closes and records it.',
    options: [
      { value: 'bloquear', label: 'Block: our own REP obligation must be met before closing' },
      { value: 'avisar', label: 'Warn: close proceeds, the obligation stays on the checklist' },
    ],
    defaultValue: 'avisar',
    defaultRationale:
      'Warning keeps the close usable from day one; switch to bloquear when REP issuance (rep stamp) ' +
      'exists in the system and the obligation can be met from here.',
    whyAsking:
      'Unlike the supplier case, this REP is ours to issue and the SAT deadline is ours to miss. Whether that blocks your close is firm policy.',
    whatIDo:
      'It decides whether getPeriodCloseStatus counts our unissued REPs as a blocking issue or a warning.',
    ifSkipped: 'It warns: the close proceeds and the checklist shows the obligation.',
    priority: 21,
  },
  {
    // F01 · maker-checker humano (segregación de funciones). La decisión §5
    // del plan maestro: no se difiere tácitamente ni se decide en código —
    // vive aquí, con default que no rompe al despacho unipersonal. Aplica
    // SOLO a pólizas manuales (source_type nulo): en los flujos del sistema
    // (nómina, aprobación de borradores de IA, reversas) creador=posteador
    // es intencional y el maker real queda trazado por source_type/source_id.
    key: 'segregacion_de_funciones',
    textKey: 'segregation_of_duties',
    category: 'seguridad',
    question: 'May the person who did the work also sign it off?',
    impact:
      'Four-eyes control, on TWO acts that ask the same question. On the manual path: with "exigir", ' +
      'entry post rejects the drafter posting their own entry. On the bank path: it rejects the ' +
      'person who closed a reconciliation session also approving it. With "alertar" both go through ' +
      'and the audit row records the coincidence; off means no check. One key and not two on purpose ' +
      "— it is one decision about the firm's hands, and two keys for it would drift apart.",
    options: [
      { value: 'off', label: 'Off: anyone may post what they drafted (single-person firm)' },
      { value: 'alertar', label: 'Warn: post succeeds, the audit trail records the coincidence' },
      { value: 'exigir', label: 'Enforce: the poster must be a different user than the drafter' },
    ],
    defaultValue: 'off',
    defaultRationale:
      'A one-person firm cannot separate duties; enforcing by default would freeze every posting. ' +
      'Turn it on when there are at least two users.',
    whyAsking:
      'Separation of duties is the classic control against a single person inventing and applying an entry. Whether your firm can afford it depends on how many hands it has.',
    whatIDo:
      'With "exigir", `entry post` refuses when the poster created the draft, and `bank reconciliation approve` refuses when the approver is the one who closed the session (system flows are exempt: they are traced by source). With "alertar", both go through and leave the fact in the audit log.',
    ifSkipped:
      'It stays off: no separation check, which is the only workable default for a single-user tenant — a one-person firm that had to find a second signer would never close a month.',
    priority: 30,
  },
  {
    // F05c · Lo que «cuadra» significa. La fila 1247 del catálogo exige
    // variación EXACTAMENTE cero; la familia genérica de certificación habla
    // de tolerancia. El criterio es del despacho, no del programa.
    key: 'conciliacion_tolerancia',
    textKey: 'reconciliation_tolerance',
    category: 'contable',
    question: 'Must a bank reconciliation come to exactly zero, or may a small residual be carried?',
    impact:
      'Governs `bank reconciliation close`. With "cero_exacto" the session only reaches `balanced` ' +
      'when the two sides agree to the cent, and the close checklist can be read as proof the cash ' +
      'was verified. With a tolerance, anything under it is carried as a named reconciling item ' +
      'instead of blocking — faster to close, and the residual has to be chased later or it ages.',
    options: [
      { value: 'cero_exacto', label: 'Exactly zero: nothing closes until the two sides agree to the cent' },
      { value: 'tolerancia_con_residual', label: 'Allow a residual under the tolerance, carried as a named item' },
    ],
    defaultValue: 'cero_exacto',
    defaultRationale:
      'The close checklist reads a balanced session as evidence the cash balance was verified. A ' +
      'tolerance makes that evidence weaker than it looks, so it has to be asked for, never assumed.',
    whyAsking:
      'A bank reconciliation that "almost" agrees is the oldest place for an error to hide: the residual is small every month and never the same small thing. Whether your firm closes on an exact zero is a real policy — some do, some carry a tolerance and chase it.',
    whatIDo:
      'With "cero_exacto" I refuse to close a session whose two sides differ by a cent, and tell you what is unexplained. With a tolerance I close it and leave the residual as a reconciling item with an owner and a date, so it cannot quietly age.',
    ifSkipped:
      'I demand an exact zero. Nothing breaks; some months you will have to chase a cent before I close.',
    priority: 36,
  },
  {
    // F05c · La línea de banco que nadie explica al cerrar.
    key: 'linea_banco_sin_partida_al_cierre',
    textKey: 'unexplained_bank_line_at_close',
    category: 'contable',
    question: 'At close, what happens to a bank line with no book entry to explain it?',
    impact:
      'Governs `bank reconciliation close` when the statement shows a movement the books never ' +
      'recorded and nobody has classified. "partida_conciliatoria" carries it as a named, owned, ' +
      'dated item; "bloquear_cierre" refuses to close until a person says what it is; "suspenso" ' +
      'parks it in a suspense account, which is a real practice and also the classic place for a ' +
      'difference to go to die.',
    options: [
      { value: 'partida_conciliatoria', label: 'Carry it as a reconciling item, with owner and expected date' },
      { value: 'bloquear_cierre', label: 'Refuse to close until someone classifies it' },
      { value: 'suspenso', label: 'Post it to a suspense account and clear it later' },
    ],
    defaultValue: 'partida_conciliatoria',
    defaultRationale:
      'Keeps the movement visible and chaseable without stopping the close. Blocking is stricter ' +
      'but stalls the month on one unknown line; suspense hides it behind a balance.',
    whyAsking:
      'Sooner or later the bank shows a movement your books never recorded and nobody recognises. What you do with it on closing day is a choice between stopping the month, carrying it in the open, or parking it — and the third one is how differences disappear.',
    whatIDo:
      'By default I carry it as a reconciling item, so it appears in `bank reconciling-item list` with its age until somebody resolves it. If you choose "suspenso" I will still name it every month it stays there — a suspense account is not a place to stop looking.',
    ifSkipped:
      'I carry it in the open as a reconciling item, which is the option that keeps it visible.',
    priority: 37,
  },
  {
    // T25 (#138) · The overlapping statement. The file hash stops the same
    // file twice; it cannot see a quarterly that contains the monthly, whose
    // bytes differ. The line fingerprint can, but it is not a key (#88): two
    // identical fees on one day are two fees. What to do when a line of the
    // new file is already in another statement is the firm's call, not ours.
    // Reader: `bank-statement-service.ts`, inside the import transaction.
    key: 'bank_statement_overlap',
    textKey: 'bank_statement_overlap',
    category: 'contable',
    question: 'When a new bank statement repeats movements already imported from another one, what happens?',
    impact:
      'Governs `bank statement import`. It compares each line of the new file, by its content ' +
      'fingerprint and counting repeats, against the lines of the OTHER statements of the same ' +
      'account. "block" refuses the whole file and names every repeated line and the statement it ' +
      'is already in; "mark" imports the file and records on each repeated line which statement it ' +
      'overlaps, visible in `bank statement show --lines`; "warn" imports the file and only names the ' +
      'repeated lines in the import output. With "mark" and "warn" the repeated movements ARE in the ' +
      'books twice until someone removes one. Two identical lines inside the same file are never ' +
      'touched by this: the bank charged twice.',
    options: [
      { value: 'block', label: 'Refuse the file and name the lines that are already imported' },
      { value: 'mark', label: 'Import it and mark each repeated line with the statement it overlaps' },
      { value: 'warn', label: 'Import it and only warn which lines were already imported' },
    ],
    defaultValue: 'block',
    defaultRationale:
      'The only option where nothing enters the books twice without a person deciding it. A ' +
      'quarterly over a monthly is caught before it doubles January; the cost is that the operator ' +
      'has to cut the file or change this answer.',
    whyAsking:
      'Banks reissue statements and send quarterly files that contain the monthly ones. The same file twice I already refuse; two different files that share movements I cannot tell apart from two real movements without you deciding how careful to be.',
    whatIDo:
      'By default I refuse a statement that repeats movements of another one and tell you which lines and where they already are. If you choose "mark" I import it and leave a mark on each repeated line; with "warn" I import it and only tell you.',
    ifSkipped:
      'I refuse the overlapping statement, which is the option that never counts a movement twice.',
    priority: 38,
  },
  {
    // F05b · El cotejo automático. `confidence >= 0.85` estaba escrito a mano
    // en el motor, sin bandera y sin que nadie lo hubiera elegido.
    key: 'cotejo_umbral_confianza',
    textKey: 'match_confidence_threshold',
    category: 'operativa',
    question: 'How sure must the matching engine be before it pairs a bank line on its own?',
    impact:
      'Governs `bank match run`. Lower means fewer lines left for a human and more wrong pairs to undo; ' +
      'higher means the engine hands you more work but almost never guesses. A wrong match is not ' +
      'silent — `bank match unapply` undoes it and leaves the reason — but it costs the review it ' +
      'was meant to save.',
    options: [
      { value: '0.75', label: 'Loose: pairs more on its own, expect to undo some' },
      { value: '0.85', label: 'Balanced: only pairs when amount and date agree closely' },
      { value: '0.95', label: 'Strict: the engine barely decides anything alone' },
    ],
    dominio: { tipo: 'numero', unidad: 'fraccion', min: '0', max: '1', porQueElTope: { key: 'pending.ceiling.cotejo_umbral_confianza' } },
    defaultValue: '0.85',
    defaultRationale:
      'What the engine already used before anyone was asked. Named here so it stops being an ' +
      'accident of the code.',
    whyAsking:
      'Every bank line has to end up paired with something in your books. I can do that for you when the amount and the date line up, but "how close is close enough" is a judgement about your own tolerance for undoing my mistakes, not a fact I can look up.',
    whatIDo:
      'Above this number I pair the line and record how sure I was. Below it I leave it for you with my best candidate and the reason it fell short. Description similarity alone NEVER pairs anything, at any threshold.',
    ifSkipped:
      'I use 0.85, which pairs on a close amount-and-date agreement and leaves the rest to you.',
    priority: 40,
  },
  {
    // F05b · El techo por importe. El catálogo manda engancharse al piso
    // existente y no inventar una compuerta paralela.
    key: 'cotejo_monto_maximo_auto',
    textKey: 'match_max_auto_amount',
    // MNE-001-325 part 2b: an amount in the entity's legal currency.
    denomination: 'legal_currency',
    category: 'operativa',
    question: 'Above what amount must a human confirm a match, however sure the engine is?',
    impact:
      'A second gate on `bank match run`, independent of confidence: over this amount the line is ' +
      'left for a person even at 0.99. Combined with the unbreakable floor by Math.min, so the ' +
      'stricter of the two always wins and no setting here can raise it.',
    options: [
      { value: '10000', label: '10,000 MXN — a person sees every material movement' },
      { value: '50000', label: '50,000 MXN — same ceiling the auto-posting floor uses' },
      { value: '0', label: 'No amount gate: confidence alone decides' },
    ],
    dominio: { tipo: 'numero', unidad: 'legal_currency', min: '0' },
    defaultValue: '50000',
    defaultRationale:
      'Aligns with FLOOR_MAX_AUTO_POST so there is one number to reason about, not two. It is a ' +
      'ceiling on the engine, never a permission: the floor still clamps it.',
    whyAsking:
      'Confidence measures how well two records resemble each other, not how much it costs to be wrong. A big transfer that looks exactly like an invoice is still the one you would want to see with your own eyes.',
    whatIDo:
      'Over this amount I stop and show you the candidate instead of pairing it, no matter how sure I am. Under it, the confidence threshold decides.',
    ifSkipped:
      'I stop at 50,000 MXN, the same ceiling that governs automatic posting.',
    priority: 41,
    // MNE-001-325 part 2b: no US rule states this ceiling, and '0' already
    // means no amount gate; the ask value (ASK_EVERY_MATCH) leaves every line
    // for a person until the firm types its ceiling in USD (ADR-0006).
    jurisdictions: {
      US: {
        defaultValue: 'preguntar',
        defaultRationale:
          'I have no official US figure for how much I may pair without a person, so I do not invent one: until ' +
          'you type your ceiling in USD, a person confirms every match.',
        ifSkipped: 'A person confirms every match until you type a ceiling in USD.',
        options: [
          { value: 'preguntar', label: 'Ask: a person confirms every match until you type a ceiling in USD' },
          { value: '0', label: 'No amount gate: confidence alone decides' },
        ],
      },
    },
  },
  {
    // F04 · El pago corto. `payment apply --mode residual` cierra un gasto
    // pagando MENOS de lo que debía: la diferencia deja de deberse y tiene que
    // ir a alguna cuenta. Cuál, es criterio del despacho — no del programa —
    // y por eso se pregunta aquí en vez de decidirse en el código.
    key: 'pago_corto_residual',
    textKey: 'short_payment_residual',
    category: 'contable',
    question: 'When a bill is closed paying less than it owed, where does the shortfall go?',
    impact:
      'Governs `payment apply --mode residual`. With "descuento_compras" the shortfall lands in ' +
      '5200 (contra-cost), the same account as an early-payment discount, so the cost of the ' +
      'purchase drops. With "otros_ingresos" it is income of the period instead, leaving the cost ' +
      'untouched. With "prohibir" the mode is refused outright and the bill stays open until the ' +
      'vendor issues a credit note.',
    options: [
      {
        value: 'descuento_compras',
        label: 'Contra-cost (5200): it reduces what the purchase cost, like a discount',
      },
      {
        value: 'otros_ingresos',
        label: 'Other income: the cost stands and the shortfall is a gain of the period',
      },
      {
        value: 'prohibir',
        label: 'Refuse: no bill closes short — demand the vendor credit note',
      },
    ],
    defaultValue: 'descuento_compras',
    defaultRationale:
      'It keeps a short payment and an early-payment discount in the same account, which is what ' +
      'they economically are: less paid for the same purchase. It also avoids inflating revenue ' +
      'with something that was never a sale.',
    whyAsking:
      'Sometimes a bill is settled for less than its balance — a disputed freight charge, a few pesos of rounding, an agreed deduction — and the remainder is never going to be paid. That remainder has to stop being a liability, and where you send it changes your cost of sales and your income. It is a criterion of your firm, not a rule of the SAT.',
    whatIDo:
      'When you close a bill short with `payment apply --mode residual --short-pay-reason "..."`, I post the shortfall to the account you choose here and write your reason into the entry, so the auditor reads why the liability disappeared. If you choose "prohibir", I refuse the operation and tell you to ask the vendor for a credit note.',
    ifSkipped:
      'Shortfalls go to purchase discounts (5200). Nothing breaks, but if your criterion is to treat them as income, the cost of sales will be understated until you say so.',
    priority: 35,
  },
  {
    // MNE-001-555 (#692). The VAT of a received credit note has one treatment;
    // its cost side is a fork, so it is asked here. Reader: postReceivedCreditNote.
    key: 'received_credit_note_cost',
    textKey: 'received_credit_note_cost',
    category: 'contable',
    question: 'When a vendor sends a credit note for a bill, which account takes the cost it lowers?',
    impact:
      'Governs the entry of a received credit note posted from the inbox (`bill inbox run`). With "bill_accounts" the cost goes back to the expense accounts the bill debited, in proportion to its lines. With "purchase_returns" it goes to purchase returns and discounts (5200), whatever the bill debited. The payable and the VAT move the same either way: VAT that was not creditable leaves the account the bill put it in. A bill owed by a third party has no cost, so its note lowers what the third party owes under either answer.',
    options: [
      { value: 'bill_accounts', label: 'The accounts the bill debited: the note reverses what was booked' },
      { value: 'purchase_returns', label: 'Purchase returns and discounts (5200): what vendors give back is shown apart' },
    ],
    defaultValue: 'bill_accounts',
    defaultRationale:
      'It reverses what the bill booked, so nothing moves between cost of sales and operating expenses, two categories the chart keeps apart. In the seeded chart 5200 belongs to cost of sales, and the account an expense goes to by default (6100) to operating expenses: an operating expense lowered through 5200 would understate a cost of sales it never was part of. The reason is the chart; no paragraph of an accounting standard is cited for it.',
    whyAsking:
      'A credit note lowers what a purchase cost. Some firms want that in the same account as the expense; others keep returns and discounts in their own account to see how much vendors give back.',
    whatIDo:
      'When you run a vendor credit note from the inbox, I debit accounts payable for its total (on a bill already paid, the balance in your favour with the vendor), take its VAT out of where the VAT of its bill is, and credit the cost to the account you choose here.',
    ifSkipped: 'The cost goes back to the expense accounts of the bill.',
    priority: 36,
  },
  {
    // MNE-001-898 (#1074, part 1) · A received note that names several bills
    // does not say how much of it belongs to each (LIVA art. 7 asks it to
    // identify the original invoices, not to break itself down). Reader:
    // postReceivedCreditNote, through SPREAD_KEY (received-credit-note.ts).
    key: 'received_credit_note_spread',
    textKey: 'received_credit_note_spread',
    category: 'contable',
    question: "When a vendor's credit note names several of your bills, how is it spread over them?",
    impact:
      'Governs a received credit note posted from the inbox (`bill inbox run`) that names more than one bill of the entity. ' +
      'With "hold" it waits in the inbox naming its bills. With "pro_rata_by_total" each bill takes a share in proportion ' +
      'to its total; with "oldest_first" the oldest bill takes all it owes first. Each share lowers its bill and takes its ' +
      "VAT out of where that bill's VAT is, in one entry per bill. A note on one bill posts the same under any answer.",
    options: [
      { value: 'hold', label: 'Hold it: the note waits and names its bills until someone decides' },
      { value: 'pro_rata_by_total', label: "In proportion to each bill's total, the last bill taking the remainder cent" },
      { value: 'oldest_first', label: 'Oldest bill first: each takes all it owes before the next' },
    ],
    defaultValue: 'hold',
    defaultRationale:
      'LIVA art. 7 asks the note to state the consideration and the VAT restituted and to identify the original invoices, ' +
      'and the receiver takes that VAT off the creditable VAT of the month. A note over several invoices identifies them ' +
      "but does not say how much of it belongs to each. Spreading it by a rule nobody chose could lower the wrong bill and " +
      "move VAT out of the wrong month's credit; holding it moves nothing until the firm chooses or asks the vendor for one " +
      'note per invoice.',
    whyAsking:
      'A vendor sometimes grants one rebate over several invoices. The CFDI lists them but does not break the rebate down, so the share of each is a criterion of your firm.',
    whatIDo:
      "When you run such a note from the inbox, I spread it over its bills as you choose here, lower each one by its share and take that share's VAT out of where its bill's VAT is. Until you choose, the note waits and names its bills.",
    ifSkipped: 'A note over several bills waits in the inbox, naming them.',
    priority: 36,
  },
  // ---- F08a · Lo que el patrón paga y lo que el trabajador no recibió ----

  {
    key: 'subsidio_al_empleo_entregado_registro',
    textKey: 'employment_subsidy_paid_treatment',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'The employment subsidy over the ISR that was handed to the worker in cash (the rule before 1 May 2024): a receivable from the tax authority or an expense of the firm?',
    impact:
      'It decides whether the cash you hand over comes back as a credit against the ISR withheld from other workers, or lands in payroll expense and never comes back.',
    options: [
      {
        value: 'cuenta_por_cobrar_fisco',
        label: 'A receivable: it is creditable against the ISR withheld from other workers',
      },
      {
        value: 'gasto_del_patron',
        label: 'An expense: the firm absorbs it and does not credit it',
      },
    ],
    defaultValue: 'cuenta_por_cobrar_fisco',
    defaultRationale:
      'It is what the law allows and what the money actually is: the employer advances cash that the ' +
      'authority repays by way of credit. Expensing it is a decision to give up that credit, which ' +
      'some firms make deliberately when the amounts are small and the paperwork is not worth it — ' +
      'but it should be a decision, not the consequence of a default.',
    whyAsking:
      'Until 30 April 2024, when the subsidy was larger than the ISR of the period the employer had to hand the difference to the worker in cash. That money left the firm and comes back only if you credit it, so where you book it changes both your payroll expense and what you owe the SAT. A paycheck paid from 1 May 2024 hands over nothing (decree DOF 01-05-2024): that is law, and this decision does not apply to it. It still applies to a paycheck already calculated with that cash.',
    whatIDo:
      'For a paycheck that handed cash over, I post that cash to the account this policy names; with "cuenta_por_cobrar_fisco" I also net it against the ISR withheld that the monthly return reports. For a paycheck paid from 1 May 2024 I withhold no ISR, hand over nothing and post nothing for the excess, whatever this policy says.',
    ifSkipped:
      'It goes to a receivable from the authority. Nothing breaks; if your criterion is to absorb it, payroll expense will be understated until you say so.',
    priority: 42,
  },
  // #298 · MNE-001-064. The decree gives the percentage of the monthly UMA and
  // the 30.4 divisor, and no rounding rule. Read by `readEmploymentSubsidyRounding`
  // (payroll/mx/employment-subsidy.ts); decided by the owner in MNE-001-004.
  {
    key: 'subsidio_al_empleo_redondeo',
    textKey: 'employment_subsidy_rounding',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'How do you round the employment subsidy of a pay period shorter than a month: once, on the period amount, or first on the daily amount?',
    impact:
      'It moves the subsidy of a week or a quincena by a few cents, and with it the ISR withheld, the cash handed to the worker and the payroll CFDI. In 2026 only January changes: the quincena is 264.58 with one rounding and 264.60 rounding the daily amount first.',
    options: [
      {
        value: 'producto_al_centavo',
        label: 'Once: the monthly amount to the cent, then monthly × days / 30.4 to the cent',
      },
      {
        value: 'diario_al_centavo',
        label: 'The daily amount first: monthly / 30.4 to the cent, then × the days of the period',
      },
    ],
    defaultValue: 'producto_al_centavo',
    defaultRationale:
      'One rounding, half up, on the result is the reading that follows the decree literally — a percentage of the ' +
      'monthly UMA, divided by 30.4 and multiplied by the days — without introducing an intermediate figure the ' +
      'decree never names. From February to December 2026 it gives 535.65 a month, 264.30 a quincena and 123.34 ' +
      'a week. The 536.22 of the decree recital is not an option: no rounding of the UMA in force produces it.',
    whyAsking:
      'The decree fixes the percentage of the UMA and says to divide by 30.4 and multiply by the days, but not where to round. Payroll software and firms do it both ways, and the difference reaches the worker and the SAT.',
    whatIDo:
      'Every Mexican pay run computes the monthly subsidy to the cent and derives the period from that rounded monthly amount, in the way you choose here. The payslip note names the rounding used.',
    ifSkipped:
      'I round once, on the period amount. From February to December the two options give the same figures.',
    priority: 42,
  },
  // #430 · MNE-001-398. Decided by the owner in MNE-001-397. Read by
  // `readEmploymentSubsidySeparateRun` (payroll/mx/employment-subsidy.ts) when
  // the employee has another paycheck in the same pay period, or when this
  // paycheck is itself the separate one (a run other than the regular one, or
  // a paycheck that pays only aguinaldo).
  {
    key: 'employment_subsidy_separate_run',
    textKey: 'employment_subsidy_separate_run',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When a worker gets a second paycheck in the same pay period (an aguinaldo paid in its own run, for example), how much employment subsidy does it carry?',
    impact:
      'It decides the subsidy, the ISR withheld, the cash handed to the worker and the payroll CFDI of each paycheck of the period. ' +
      'Either way the period never receives the subsidy twice; with the recomputation it follows the income of the whole period, ' +
      'and with "none" it stays on the regular paycheck.',
    options: [
      {
        value: 'recompute_on_combined_income',
        label: 'Recompute it once on the income of both paychecks, and credit on the second only the difference',
      },
      {
        value: 'none_on_separate_paycheck',
        label:
          'None on the separate paycheck: a run other than the regular one, or a paycheck that pays only aguinaldo, carries no subsidy; the regular paycheck keeps its own',
      },
    ],
    defaultValue: 'recompute_on_combined_income',
    defaultRationale:
      'The decree that governs the subsidy (DOF 31-12-2025) grants one amount per period to whoever earns no more than a ' +
      'monthly cap, so both the amount and the cap are measured on the income of the period, not of each payslip. ' +
      'Recomputing on the combined income applies that cap to the whole period, and a later paycheck credits only what the ' +
      'earlier ones did not. When the combined income is over the cap, the subsidy an earlier paycheck already caused was not ' +
      'due: the later paycheck credits nothing more, and with either answer the last paycheck of the month settles the ' +
      'subsidy on the income of the calendar month: over the cap it takes back what was given, and within it, it gives what was ' +
      'missing, as the decree and the SAT payroll guide say.',
    whyAsking:
      'The decree measures the subsidy and its income cap per pay period, not per payslip, and paying the aguinaldo in its own ' +
      'run is common. Without a rule the second paycheck of the period received the subsidy again and handed the part over its ' +
      'ISR to the worker as cash.',
    whatIDo:
      'Before crediting the subsidy on a paycheck, I read the other calculated, approved or paid paychecks of the same worker ' +
      'and period. With "recompute_on_combined_income" I compute the subsidy on their income plus this one and credit the ' +
      'difference, never below zero. With "none_on_separate_paycheck" a paycheck of a run other than the regular one, or one ' +
      'that pays only aguinaldo, carries none, and the regular paycheck keeps its own whichever was calculated first.',
    ifSkipped:
      'I recompute on the combined income of the period and credit only the difference.',
    priority: 42,
  },
  // #1076 · MNE-001-942. The subsidy decree (DOF 31-12-2025) prorates the
  // amount of a shorter period by 30.4 but does not say how its wage becomes
  // the monthly income the cap is measured on. Asked by the subsidy engine
  // only when the two answers disagree; read by
  // `readEmploymentSubsidyEligibilityBase` (payroll/mx/employment-subsidy.ts).
  {
    key: 'employment_subsidy_eligibility_base',
    textKey: 'employment_subsidy_eligibility_base',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'For a weekly or fortnightly paycheck, which monthly income is compared with the cap of the employment subsidy?',
    impact:
      'It decides whether a weekly or fortnightly paycheck carries the employment subsidy, and with it the ISR withheld, the net pay and the payroll CFDI. Asked by isr-calculator.ts only when the two answers fall on different sides of the cap; read by readEmploymentSubsidyEligibilityBase (employment-subsidy.ts). With "period_wage_over_days_times_30_4" the wage is divided by the days of the period and multiplied by 30.4; with "period_wage_times_periods_per_month" it is multiplied by the periods of a month (2 fortnights, 52/12 weeks), the figure before this key. A fortnight of 5,700.00 is 11,552.00 a month with the first, over the cap of 11,492.66, and 11,400.00 with the second, which gives 264.30 of subsidy in 2026. Paychecks already calculated are not changed.',
    options: [
      { value: 'period_wage_over_days_times_30_4', label: 'The wage ÷ the days of the period × 30.4, the divisor the decree prorates the amount with' },
      { value: 'period_wage_times_periods_per_month', label: 'The wage × the periods of a month (2 fortnights, 52/12 weeks), as before this key' },
    ],
    defaultValue: 'period_wage_over_days_times_30_4',
    defaultRationale:
      'The subsidy decree (DOF 31-12-2025) measures the cap on the monthly income of the calendar month and prorates only the amount of a shorter period (÷ 30.4 × its days); no official text read for this key says how a weekly or fortnightly wage becomes that monthly income before the month ends. So the default takes the decree\'s own divisor, 30.4, which always gives the larger income: it credits less and withholds more (ADR-0006).',
    whyAsking:
      'The decree prorates the amount of the subsidy by 30.4 days but does not say how to measure the income against the cap before the month ends. For a wage close to the cap the two readings disagree: 5,700.00 a fortnight is under the cap counting two fortnights a month and over it counting 30.4 days.',
    whatIDo:
      'This is the estimate before the month ends: the last paycheck of the month goes by the real income of the calendar month and settles the subsidy. For a weekly or fortnightly paycheck I compute its monthly income both ways. When both are under the cap or both over it, I do not ask. When they disagree, I use your answer and name it in the note of the subsidy row. A monthly paycheck is its own monthly income either way.',
    ifSkipped: 'I take the wage over the days of the period times 30.4, the larger income: fewer paychecks carry the subsidy.',
    priority: 42,
  },
  // #601 · MNE-001-739. How the ISR of a paycheck paid apart is withheld (the
  // restriction of #601). Read by `readSeparatePaymentIsr`
  // (payroll/mx/separate-payment-isr.ts), through `calculatePaycheck`.
  {
    key: 'separate_payment_isr',
    textKey: 'separate_payment_isr',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When a worker gets a second paycheck in the same pay period (an aguinaldo paid in its own run, for example), on what base is its ISR withheld?',
    impact:
      'It decides the ISR withheld, the net pay and the payroll CFDI of a paycheck that shares its pay period with another paycheck of the worker, or that is itself separate (a run other than the regular one, or a paycheck that pays only aguinaldo). Read by separate-payment-isr.ts. With "period_accumulated_base" the period\'s tariff is applied to the ISR base of the period\'s paychecks together, and the paycheck withholds that less the ISR the others already caused, never below zero, whichever was calculated first. With "own_paycheck_base" each paycheck is taxed on its own base alone. "regulation_optional_procedure" is refused: the separate paycheck is not calculated until the text of the procedure is in this system.',
    options: [
      { value: 'period_accumulated_base', label: 'On the period\'s accumulated base: the tariff on all the paychecks of the period together, less the ISR the others caused' },
      {
        value: 'regulation_optional_procedure',
        label: 'The optional procedure of the Regulation for extraordinary payments (RLISR art. 174): not available until its text is in this system',
      },
      { value: 'own_paycheck_base', label: 'On the paycheck alone: each paycheck taxed on its own base, as the engine did before' },
    ],
    defaultValue: 'period_accumulated_base',
    defaultRationale:
      'The tariff of LISR art. 96 is the one published for the pay period, and it is applied to the income of that period. Its marginal rate rises with the income, so the tariff on the period\'s income together never withholds less than the tariffs of each paycheck alone: it is the conservative option of ADR-0006, decision 1. The optional procedure of the Regulation for extraordinary payments (RLISR art. 174) is not compared, because this system does not carry its text.',
    whyAsking:
      'Paying the aguinaldo in its own run is common, and its ISR can be computed on the income of the whole period, by the optional procedure of the Regulation, or on that paycheck alone: each gives a different withholding. Taxed on its own base, an aguinaldo of 10,000.00 paid apart from a fortnight of 10,000.00 withholds 541.53; on the period\'s base, 1,384.28.',
    whatIDo:
      'Before withholding the ISR of a paycheck, I read the other calculated, approved or paid paychecks of the same worker and period. With "period_accumulated_base" I apply the period\'s tariff to their ISR base plus this one and withhold the difference with the ISR they caused, never below zero. With "own_paycheck_base" I apply it to this paycheck\'s base alone. With "regulation_optional_procedure" I refuse to calculate the separate paycheck and say why. The paycheck records the treatment and the figures in its calculation details.',
    ifSkipped: 'I apply the period\'s tariff to the accumulated base of the period and withhold only the difference.',
    priority: 42,
  },
  // #1076 · MNE-001-923. LISR art. 96, first paragraph, spares who earns only
  // the minimum wage and is silent on that worker's other taxed earnings. Read
  // by `minimumWageIsr` (payroll/mx/minimum-wage-worker.ts), through
  // `calculatePaycheck`, only when the base is over the minimum of the period.
  {
    key: 'minimum_wage_isr_exemption',
    textKey: 'minimum_wage_isr_exemption',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When a worker who earns the minimum wage of their area also gets another taxed earning in the pay period, is ISR withheld on the whole base or only on the excess over the minimum wage?',
    impact:
      'It decides the ISR withheld, the net pay and the payroll CFDI of a worker whose contractual daily wage is at most the minimum wage of their zone, in a pay period whose ISR base is over the minimum wage of the period (the daily minimum times the days of the period). Read by minimum-wage-worker.ts, only in that case. With "only_minimum_wage_paid" the tariff is applied to the whole ISR base, as for any other worker. With "minimum_wage_part_never_taxed" the tariff is applied to the base less the minimum wage of the period. When the base is within the minimum wage of the period no ISR is withheld under either answer (LISR art. 96, first paragraph) and this key is not read. Paychecks already calculated are not changed.',
    options: [
      { value: 'only_minimum_wage_paid', label: 'Only who is paid the minimum wage and nothing else taxed is spared: with another taxed earning, the tariff on the whole base' },
      { value: 'minimum_wage_part_never_taxed', label: 'The minimum wage is never taxed: with another taxed earning, the tariff on the excess alone' },
    ],
    defaultValue: 'only_minimum_wage_paid',
    defaultRationale:
      'LISR art. 96, first paragraph, spares from withholding the persons who in the month earn only one general minimum wage of their area. A worker who earns anything else taxed no longer earns only the minimum wage, so the letter of the paragraph does not reach them and the tariff of the same article applies to all their income. Of the two readings it is the one that can only withhold more, the conservative option of ADR-0006, decision 1; and the same paragraph makes the withholding a provisional payment on account of the annual tax.',
    whyAsking:
      'The paragraph says who is spared (who earns only the minimum wage) and is silent on the worker who earns the minimum wage plus a taxed bonus, commission or premium. Some firms withhold on everything; others hold that the minimum wage itself never bears a withholding and tax only what exceeds it. In 2026 a fortnight of 4,725.60 in the general zone plus a taxed bonus of 1,100.00 withholds 456.73 on the whole base and 51.68 on the excess.',
    whatIDo:
      'For a worker whose contractual daily wage (annual salary / 365) is at most the minimum wage of their zone on the payment date, I compare the ISR base of their paychecks of the pay period with the minimum wage of the period: the daily minimum times the calendar days of the period, never fewer than the days of the tariff (7, 15, or 30.4 for a month). Within it I withhold no ISR and the paycheck says so. Over it, with "only_minimum_wage_paid" I apply the tariff to the whole base, and with "minimum_wage_part_never_taxed" to the excess. The paycheck records the measure and the treatment in its calculation details.',
    ifSkipped: 'With another taxed earning I withhold on the whole base.',
    priority: 42,
  },
  // #1778 · MNE-001-1316. LISR art. 93 fr. I exempts the legal minimum of a
  // minimum-wage worker's benefits; fr. II admits two readings of the excess.
  // Read by `exemptionOfMinimumWage` (payroll/mx/minimum-wage-benefits.ts),
  // through `calculatePaycheck`, only when a benefit is above that minimum.
  {
    key: 'minimum_wage_benefit_excess',
    textKey: 'minimum_wage_benefit_excess',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When a worker who earns the minimum wage of their zone gets an aguinaldo, a vacation premium or a Sunday premium above the legal minimum, how much of it is exempt from ISR?',
    impact:
      'It decides the ISR withheld, the net pay and the exempt part on the payroll CFDI of a worker whose contractual daily wage is at most the minimum wage of their zone, only when one of those benefits is above the legal minimum. Read by minimum-wage-benefits.ts. The legal minimum itself is always exempt whole, and then this key is not read. With "larger_of_the_two" the exempt part is the legal minimum or the general cap, whichever is larger (30 UMA of aguinaldo a year, 15 UMA of vacation premium a year, 1 UMA for each Sunday). With "general_cap_on_the_excess" it is the legal minimum plus the general cap. The other workers have the general cap under either answer. Paychecks already calculated are not changed.',
    options: [
      { value: 'larger_of_the_two', label: 'The larger of the two: the legal minimum or the general cap; the rest is taxed' },
      { value: 'general_cap_on_the_excess', label: 'Both: the legal minimum, and the general cap on what exceeds it' },
    ],
    defaultValue: 'larger_of_the_two',
    defaultRationale:
      'LISR art. 93 fr. I exempts the benefits of minimum-wage workers «cuando no excedan de los mínimos señalados por la legislación laboral», and fr. II says of what exceeds them that «se pagará el impuesto en los términos de este Título». "larger_of_the_two" takes fr. II at its word: what exceeds the minimum pays tax, and only the larger of the two exemptions counts. "general_cap_on_the_excess" reads that fr. XIV is also a term of that Title, so its general cap applies to the excess. The RMF for 2026, the SAT criteria and its payroll guide do not settle it (read 2026-12-23). Of the two readings the default is the one that can only withhold more, the conservative option of ADR-0006, decision 1, and the annual computation can return what was withheld in excess.',
    whyAsking:
      'The law exempts the legal minimum of these benefits for who earns the minimum wage, and has a general exemption for everyone; it does not say whether the two add up. In 2026, 40 days of aguinaldo at 315.04 are 12,601.60: the 15 days of law, 4,725.60, are exempt, and the ISR falls on 7,876.00 with the larger of the two or on 4,356.70 with both.',
    whatIDo:
      'I measure the legal minimum on the minimum wage of the worker\'s zone: 15 days of aguinaldo, in proportion for who has not worked the whole year; 25 % of the vacation days of the law; and 25 % of the day for a Sunday. A benefit within it is exempt whole. Above it I exempt what your answer says and withhold on the rest.',
    ifSkipped: 'Above the legal minimum I exempt only the larger of the two and withhold on the rest.',
    priority: 42,
  },
  // #661 · MNE-001-513. LSS art. 168 fr. II a) writes the bands of the employer
  // old-age quota to two decimals and gives no rounding rule. Read by
  // `readOldAgeBandEdge` (payroll/mx/old-age-band.ts); the default is the answer
  // of 17 Nov 2026 on #661, under the owner's standing rule (ADR-0006).
  {
    key: 'imss_old_age_band_edge',
    textKey: 'imss_old_age_band_edge',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When a worker\'s SBC falls just above the upper edge of a band of the employer cesantía en edad avanzada y vejez quota, which band does it pay?',
    impact:
      'It decides the rate of the employer quota for cesantía en edad avanzada y vejez of an SBC that falls between two bands of LSS art. 168 fr. II a), and with it the payslip, the payroll entry, the employer liability and the quota reconciliation sheet. In March 2026 an SBC of 352.00 (3.0006 UMA) pays 6.361 % with "above_upper_edge" (335.86 a quincena) and 6.026 % with "truncated_to_hundredths" (318.17); one of 316.00 (1.003 minimum wages) pays 6.026 % (285.63) or 3.150 % (149.31).',
    options: [
      { value: 'above_upper_edge', label: 'An SBC above a band\'s upper edge, by any amount, pays the next band' },
      { value: 'truncated_to_hundredths', label: 'SBC ÷ minimum wage and SBC ÷ UMA are cut to two decimals, then placed in the table' },
    ],
    defaultValue: 'above_upper_edge',
    defaultRationale:
      'LSS art. 168 fr. II a) charges every SBC but writes its bands to two decimals with no rounding rule; reading «1.51» as «more than 1.50» keeps every upper edge as written and never computes less than the table can require.',
    whyAsking:
      'The table writes its edges to two decimals («3.00 UMA», then «3.01 UMA») and gives no rounding rule, so the law does not say which band an SBC of 3.0006 UMA pays. If the program you determine your quotas with truncates, choose that option so both give the same figure.',
    whatIDo:
      'For each contribution day I place the SBC, capped at 25 UMA, with the UMA and the general minimum wage in force that day, and charge the rate of that band and year from the dated table. The calculation note names the band, the rate and the rule used.',
    ifSkipped: 'An SBC above an upper edge pays the next band.',
    priority: 42,
  },
  // #196 · MNE-001-578, amended by decision review #1509. The «1.00 SM» band of
  // the employer old-age quota is the general minimum of the respective
  // geographic area (LSS art. 28), which governs every worker of its area (LFT
  // art. 92), and a company holds a registration per municipality (RLSS
  // afiliación art. 13): so each worker's own area by default. Read by
  // `readOldAgeMinimumWageArea` (payroll/mx/old-age-band.ts). A tenant seeded
  // before `worker_area` keeps its seeded default until its administrator
  // answers (`default_value` is behaviour, policy-service.ts).
  {
    key: 'imss_old_age_minimum_wage_area',
    textKey: 'imss_old_age_minimum_wage_area',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'Which minimum wage measures the «1.00 SM» band of the employer cesantía en edad avanzada y vejez quota: the one of each worker\'s area, your entity\'s single declared zone, or the general zone\'s for every worker?',
    impact:
      'It decides which SBC pays the lowest rate of the employer quota for cesantía en edad avanzada y vejez (LSS art. 168 fr. II a). In March 2026, for an entity declared at the northern border, a worker declared in the general zone with an SBC of 400.00 pays 6.361 % with "worker_area" (381.66 a quincena, measured with 315.04) and 3.150 % with "employer_registration_area" (189.00, under the border minimum of 440.87); "general_zone" measures every worker with 315.04. Paychecks already calculated are not changed.',
    options: [
      { value: 'worker_area', label: 'The general minimum of each worker\'s area: the zone declared for the employee, or the entity\'s when the employee declares none' },
      { value: 'employer_registration_area', label: 'The entity\'s single declared zone for every worker, whatever area each one works in' },
      { value: 'general_zone', label: 'The general-zone minimum for every worker, whatever the registration\'s area' },
    ],
    defaultValue: 'worker_area',
    defaultRationale:
      'LSS art. 28 sets the lower limit at «el salario mínimo general del área geográfica respectiva», and LFT art. 92 makes each general minimum govern «todos los trabajadores del área»; a company holds one employer registration per municipality where it has a workplace (RLSS afiliación art. 13), so one entity can have workers in both zones. Each worker is measured with the minimum of their own area: the zone declared for the employee, or the entity\'s while the employee declares none. With no zone declared, the general minimum is used and the calculation note says so.',
    whyAsking:
      'The table names its first band in minimum wages, and Mexico has two general minimums: the general zone and the Zona Libre de la Frontera Norte. If every worker of the entity works in its one zone, or the program you determine your quotas with uses one minimum for every worker, choose that option so both give the same figure.',
    whatIDo:
      'For each contribution day I take the general minimum wage of the area this policy names, in force that day, and place the SBC in the band of the dated table. The calculation note names the minimum, its area and who declared it: the employee, the entity, or nobody.',
    ifSkipped: 'I use each worker\'s declared zone, or the entity\'s while the worker declares none, or the general minimum while neither is declared. An entity whose panel was seeded before this option existed keeps the entity\'s single zone until it answers.',
    priority: 42,
  },
  // #1076 · MNE-001-945. No official text says how the SUA takes each branch of
  // the IMSS quota to the cent (LSS art. 39 delegates the determination to the
  // SUA; its global payment manual lays out the sheet by branch, with no rule).
  // Read by `readImssQuotaRounding` (payroll/mx/imss-quota-rounding.ts); the
  // default is the figure before this key, under the owner's standing rule.
  {
    key: 'imss_quota_rounding',
    textKey: 'imss_quota_rounding',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When the IMSS quotas of a paycheck are taken to the cent, is the total of each side rounded, or each branch first?',
    impact:
      'It decides the IMSS quota withheld from the worker and the employer\'s IMSS quota of every Mexican paycheck, and with them the net pay, the payroll entry, the employer liability and the quota reconciliation sheet, by a cent or two. Read by imss-quota-rounding.ts for both IMSS engines. With "total_to_the_cent" the branches are added unrounded and each side\'s total goes half-up to the cent, the figure before this key. With "per_branch_to_the_cent" each branch goes half-up to the cent first and the total is their sum. For 1 to 15 November 2026 an SBC of 330.57 pays 117.77 and 1,007.03 with the first and 117.76 and 1,007.02 with the second. Either way the arithmetic is decimal, never binary floating point. Paychecks already calculated are not changed.',
    options: [
      { value: 'total_to_the_cent', label: 'The branches are added unrounded and each side\'s total goes half-up to the cent' },
      { value: 'per_branch_to_the_cent', label: 'Each branch goes half-up to the cent first, and the total is their sum' },
    ],
    defaultValue: 'total_to_the_cent',
    defaultRationale:
      'LSS art. 39 has the employer determine the quotas with the program the IMSS authorizes, and no official text read for this key says how that program takes each branch to the cent. CFF art. 20 counts the fractions of the peso while a contribution is determined and adjusts only the payment. So the default rounds once, on each side\'s total: it keeps every fraction until the end and is the figure the engine gave before this key, so choosing nothing changes nothing (ADR-0006).',
    whyAsking:
      'The SUA cédula shows one amount for each branch and worker and adds them, and the IMSS admits differences of cents between the cédula and the summary, but neither the law nor the SUA manual says whether a branch is rounded before it is added, nor how. If your SUA cédula shows a different cent from your payslips, choose the rule that matches it.',
    whatIDo:
      'For each Mexican paycheck I compute every branch of the worker\'s and the employer\'s IMSS quota in decimal, over the days of the period, and take them to the cent by this rule. The calculation note of each IMSS row lists the branches and the total. Each branch is settled once per paycheck; the SUA settles a month (a bimester for retirement and old age), so two fortnights can still differ from the cédula by a cent.',
    ifSkipped: 'I round each side\'s total, as before, and no figure changes.',
    priority: 42,
  },
  // MNE-001-1273 (#1769): LSS art. 31 fr. IV against art. 140 Bis. Decided by
  // the owner on 23 Dec 2026. Read by `readChildCancerLicenceQuotas`
  // (payroll/mx/disability-leave.ts), only for a certified type 04 licence.
  {
    key: 'child_cancer_licence_quotas',
    textKey: 'child_cancer_licence_quotas',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'On the days of a licence to care for a child with cancer (type 04) that the IMSS certified, are the IMSS quotas charged?',
    impact:
      'It decides the IMSS quotas of the days of a type 04 licence the Institute issued, and with them the worker\'s net pay, the payroll entry, the employer liability and the quota reconciliation sheet. Read by disability-leave.ts, only when a paycheck has such a licence. With "as_a_disability_leave" those days pay only retirement and INFONAVIT, like the leaves of types 01, 02 and 03. With "charge_every_day" they pay every branch. For 1 to 15 December 2026, an SBC of 330.00 and five days, the worker pays 78.38 and the employer 703.61 with the first, and 117.56 and 1,005.91 with the second. Paychecks already calculated are not changed.',
    options: [
      { value: 'as_a_disability_leave', label: 'Its days pay only retirement and INFONAVIT, like a disability leave' },
      { value: 'charge_every_day', label: 'Its days pay every branch of the IMSS quotas' },
    ],
    defaultValue: 'as_a_disability_leave',
    defaultRationale:
      'LSS art. 31 fr. IV excuses the quotas, except retirement, on the days of a disability leave the Institute issued. LSS art. 140 Bis gives the parent a licence, and the Institute issues it too, but neither article says whether the first reaches the second, and no official criterion was found. The SAT\'s payroll catalogue lists the licence among the types of leave, with the key 04, so the default treats it like the others, by the reading of this system and not by the norm (ADR-0006).',
    whyAsking:
      'Charging quotas the law excuses costs the worker and the employer; not charging quotas that are due leaves a debt with surcharges. The law does not say which one this licence is. If the IMSS or your adviser has told you that its days are charged, choose that.',
    whatIDo:
      'For each paycheck with a type 04 licence the IMSS certified, I take its days out of the branches other than retirement, or charge them, by this answer, and the run says which of the two it applied. A licence the IMSS did not certify is charged every day under both answers.',
    ifSkipped:
      'I treat the licence like the other leaves: its days pay only retirement and INFONAVIT, and the run says so.',
    priority: 42,
  },
  // #308 · MNE-001-058. Decided by the owner in MNE-001-004. Read by
  // `readFilingRounding` (fiscal/iva-workpaper.ts). The adjustment itself is
  // not an option: CFF art. 20 fixes it (1–50 cents down, 51–99 up).
  {
    key: 'declaracion_redondeo_a_pesos',
    textKey: 'filing_rounding_to_pesos',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'In the monthly tax workpaper, which figures do you adjust to whole pesos: each line, or only the amount payable?',
    impact:
      'It can move the IVA payable by a peso or two: adjusting every line and adding whole pesos is not the same as adding cents and adjusting the result.',
    options: [
      {
        value: 'cada_renglon',
        label: 'Each line: it is adjusted to pesos before it is added, and the arithmetic continues in whole pesos',
      },
      {
        value: 'solo_el_pago',
        label: 'Only the payment: the arithmetic runs in cents and only the result is adjusted to pesos',
      },
    ],
    defaultValue: 'cada_renglon',
    defaultRationale:
      'CFF art. 20 determines contributions including the fractions of a peso and adjusts only the amount paid to ' +
      'whole pesos (cents 1 to 50 go down, 51 to 99 go up). The default adjusts each line, after rounding the ' +
      'ledger\'s four decimals to the cent, so each line is already in whole pesos: it rests on following the ' +
      'portal, not on that article, which read literally is closer to adjusting only the payment. The SAT\'s FAQ of ' +
      'March 2024 shows that from January 2024 its «IVA personas morales» tool captures the value of the acts ' +
      '(questions 7 and 9) and determines the tax itself, at least for the border-region acts (question 11): ' +
      'neither option reproduces its figure, and the IVA workpaper\'s check line per rate shows the difference. ' +
      'Unverified: whether its fields take whole pesos, and how it rounds the tax it determines.',
    whyAsking:
      'CFF art. 20 determines contributions including the fractions of a peso and adjusts only the amount paid; ' +
      'it does not say whether the lines of a return are adjusted too. Firms do it both ways, and the IVA ' +
      'payable they declare can differ by a peso or two.',
    whatIDo:
      'The workpaper always shows two columns, the cents traceable to the ledger and the pesos to capture, and derives the IVA payable or in favor the way you choose here.',
    ifSkipped:
      'I adjust every line to pesos before adding them.',
    priority: 42,
  },
  // #308 · MNE-001-385. Decided by the owner in MNE-001-114. Read by
  // `readCreditableProration` (fiscal/iva-workpaper.ts).
  {
    key: 'iva_creditable_proration',
    textKey: 'iva_creditable_proration',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'When the entity collects exempt or non-taxed acts next to taxed ones, which proportion credits the IVA it paid: the month\'s, or the prior year\'s?',
    impact:
      'It moves the creditable IVA of every month with mixed activities, and so the IVA payable. "monthly" divides ' +
      'the taxed acts collected in the month by all the acts collected in it; "annual" uses that proportion over the ' +
      'prior calendar year. Either way the proportion multiplies all the IVA paid in the month.',
    options: [
      { value: 'monthly', label: 'The month\'s proportion, over all the IVA paid (LIVA art. 5 fr. V inc. c)' },
      { value: 'annual', label: 'The prior calendar year\'s proportion, over all the IVA paid (LIVA art. 5-B)' },
    ],
    defaultValue: 'monthly',
    defaultRationale:
      'LIVA art. 5 fr. V inc. c (inc. d num. 3 for investments) credits the IVA of what serves both taxed and exempt ' +
      'acts in the proportion the taxed acts bear to all the acts of the month: it is the rule of the law, and it ' +
      'follows the entity\'s activity as it changes. Art. 5-B, as in force since its last reform (DOF 12-11-2021), ' +
      'lets the taxpayer instead apply the prior calendar year\'s proportion, and binds it to that option for sixty ' +
      'months, so it is an election to make on purpose, not a default. The ledger does not say which expense serves ' +
      'only taxed acts (inc. a, credited whole) or only exempt ones (inc. b, not creditable), so the month\'s ' +
      'proportion is applied to all the IVA paid: that overstates the credit for an exempt-only expense and ' +
      'understates it for a taxed-only one, and the workpaper warns every time. Unverified assumption: the proportion ' +
      'is used as an exact quotient; if the Declaraciones y Pagos form captures it to a fixed number of decimals, the ' +
      'credit can differ by cents.',
    whyAsking:
      'The law gives both proportions and the choice is the taxpayer\'s. The annual one smooths the months, and once ' +
      'chosen it must be kept for sixty months.',
    whatIDo:
      'The monthly IVA workpaper credits all the IVA paid in the month times the proportion you choose here, shows ' +
      'the proportion and its acts, and subtracts only the credited share. With "annual", a prior year without any ' +
      'collected act, or one the ledger does not hold from January, stops the workpaper instead of guessing a ' +
      'proportion. I do not enforce the sixty-month lock of art. 5-B: changing this answer is on you.',
    ifSkipped: 'I use the month\'s proportion.',
    priority: 42,
  },
  // #308 · MNE-001-059. Read by `readSalesReturnsTreatment`
  // (fiscal/provisional-income-tax.ts). The nominal income of the payment has
  // to be built as the coefficient's denominator was, or the coefficient is
  // applied to a figure it was not measured against.
  {
    key: 'provisional_isr_sales_returns',
    textKey: 'provisional_isr_sales_returns',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'In the provisional ISR, do sales returns, discounts and allowances lower the nominal income, or are they left to the annual return as a deduction?',
    impact:
      'It moves the nominal income of every monthly ISR payment by the returns of the year, and the estimated profit by that amount times the coefficient.',
    options: [
      {
        value: 'deduction',
        label: 'A deduction: the nominal income is gross, and the returns wait for the annual return',
      },
      {
        value: 'net_of_income',
        label: 'Net of income: the returns of the year are subtracted from the nominal income',
      },
    ],
    defaultValue: 'deduction',
    defaultRationale:
      'LISR art. 14 fr. I takes as nominal income the accumulable income, less only the accumulable inflation ' +
      'adjustment, and LISR art. 25 fr. I makes the returns, discounts and allowances of the year a deduction, not ' +
      'a smaller income. The coefficient of the annual return divides the tax profit by that gross nominal income, ' +
      'so a monthly base built the same way is the one the coefficient was measured against. Unverified ' +
      'assumption: that the annual return the coefficient comes from declared the returns as a deduction; a firm ' +
      'whose return netted them picks the other option.',
    whyAsking:
      'The law calls the returns a deduction, but firms that net them in their annual return also net them every ' +
      'month. The coefficient and the monthly nominal income have to be built the same way.',
    whatIDo:
      'The workpaper lists the revenue accounts that carry the sales-returns role apart from the nominal income, ' +
      'and adds them to it or not as you choose here.',
    ifSkipped:
      'I leave the returns out of the nominal income, as a deduction of the annual return.',
    priority: 43,
  },
  // #308 · MNE-001-914. Read by `readCustomerAdvancesTreatment`
  // (fiscal/provisional-isr-customer-advances.ts), once per provisional ISR
  // paper. The ledger is the same under both answers; the answer decides
  // whether the paper adds the advances or warns a person to add them.
  {
    key: 'provisional_isr_customer_advances',
    textKey: 'provisional_isr_customer_advances',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'In the provisional ISR, are the customer advances collected in the year added to the nominal income, or only warned about for a person to add when declaring?',
    impact:
      'It moves the nominal income of every monthly ISR payment; provisional-isr-customer-advances.ts reads it once for each paper. ' +
      'With "add" the paper adds the net credit of the year to the customer-advance accounts (role anticipo_clientes) of the receipts recorded with an IVA treatment, at their base: ' +
      'the receipt credits it and its application to the invoice debits it, so a sale counts once, in revenue, once applied; a transfer between customers adds nothing. ' +
      'Cash on account recorded with no treatment still carries its IVA, and an advance CFDI is credited by its document: both stay in the ISR-WP-ADVANCES warning with their amount. ' +
      'With "warn_only" nothing is added and the warning lists every advance collected in the year, as before.',
    options: [
      { value: 'add', label: 'Add them: the base of each advance recorded with its IVA treatment enters the nominal income' },
      { value: 'warn_only', label: 'Only warn: a person adds them, without IVA, when declaring' },
    ],
    defaultValue: 'add',
    defaultRationale:
      'LISR art. 17 fr. I: income from a sale or a service is obtained at the first of its CFDI, its delivery, or c) the price ' +
      'collected or due, in whole or in part, even when it comes from advances. LISR art. 14 takes the accumulable income as ' +
      'the nominal income of the provisional payment, so an advance collected is income of the month it is collected. Adding ' +
      'it never leaves the payment short, the conservative option of ADR-0006; only what the ledger holds without IVA, the base ' +
      'of a receipt recorded with its treatment, is added, and the rest is left to a person with its amount.',
    whyAsking:
      'The law accumulates an advance when it is collected, but some firms add the advances by hand when they declare, from their own working papers, and want the system to warn rather than add.',
    whatIDo:
      'With "add" I add the base of each advance recorded with its IVA treatment, net of what its applications took back, and name the accounts and amounts (ISR-WP-ADVANCES-ADDED); cash on account with no treatment stays in the warning. With "warn_only" I add nothing and list every advance collected in the year (ISR-WP-ADVANCES), for you to add without IVA when declaring.',
    ifSkipped: 'I add the advances recorded with their IVA treatment, at their base.',
    priority: 43,
  },
  // #1486. Read by `readDeductionControlExclusion` (fiscal/deduction-control.ts),
  // only from the payments the LISR reform of DOF 13-11-2026 reaches (2027 on).
  {
    key: 'isr_deduction_control_exclusion',
    textKey: 'isr_deduction_control_exclusion',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'Is the company outside the deduction control of LISR Chapter X (art. 78-E), so that its provisional ISR ' +
      'keeps the coefficient of art. 14 and applies its pending losses in full?',
    impact:
      'From the January 2027 payment, a company with accumulable income above 50 million pesos multiplies its ' +
      '2027 coefficient by 1.0658 or 2.6162 (decree of DOF 13-11-2026, Artículo Segundo fr. I) and applies its ' +
      'pending losses only up to half of the provisional profit (art. 78-D). An exclusion takes both out, and ' +
      'the payment is lower.',
    options: [
      { value: 'none', label: 'None: the company is subject to the deduction control once it passes the threshold' },
      { value: 'fr_iv_bankruptcy', label: 'Art. 78-E fr. IV: declared bankrupt under the Ley de Concursos Mercantiles' },
      { value: 'fr_vi_under_five_years', label: 'Art. 78-E fr. VI: fewer than five fiscal years since its RFC registration, and not the successor of an earlier company with the same owners' },
      { value: 'fr_vii_merger_or_split', label: 'Art. 78-E fr. VII: subsists or arose from a merger or a split, within the five years of fr. VI' },
      { value: 'fr_viii_insurer', label: 'Art. 78-E fr. VIII: an insurance institution, in the operations of its object' },
      { value: 'fr_ix_fuel_retailer', label: 'Art. 78-E fr. IX: sells, distributes or markets gasoline and diesel with the permit of art. 76 fr. II b) of the Ley del Sector Hidrocarburos' },
    ],
    defaultValue: 'none',
    defaultRationale:
      'LISR art. 78-E (DOF 13-11-2026) lists who is outside Chapter X, and the decree\'s Artículo Segundo fr. I ' +
      'sends its own rule to the same list. Whether a company is in one of its fractions is a fact the books do ' +
      'not hold (a bankruptcy ruling, the RFC registration date and who owned the company it succeeds, a merger, ' +
      'an insurance licence, a fuel permit). None computes the higher payment: an exclusion that does not hold ' +
      'leaves the payment short, with update and surcharges (CFF arts. 17-A and 21), while a payment that was ' +
      'too high is on account of the year\'s tax (LISR art. 14, first paragraph; ADR-0006). Fractions I to III (the coordinated and the ' +
      'agricultural regimes, maquila) are regimes this product does not keep, and fr. V excludes only the ' +
      'benefit it names, not the company.',
    whyAsking:
      'Art. 78-E takes some companies out of the deduction control of Chapter X (the bankrupt, the recently ' +
      'registered, those born of a merger or a split, insurers, fuel retailers), and each of those facts lives ' +
      'outside the books: only the firm knows whether its company is one of them.',
    whatIDo:
      'From 2027, with none, the provisional ISR workpaper reads the accumulable income and the authorized ' +
      'deductions captured with annual figure record, and applies the coefficient factor and the loss cap when ' +
      'the company passes 50 million pesos. With an exclusion it computes with art. 14 alone and says so in a ' +
      'warning.',
    ifSkipped: 'I treat the company as subject to the deduction control once it passes the threshold.',
    priority: 44,
  },
  // #297 · MNE-001-110. Decided by the owner in MNE-001-109: the exemption of
  // the law, configurable. Reader: `overtimeLaw` in payroll/mx/isr-exemption.ts,
  // only when a paycheck carries an `overtime` earning.
  {
    key: 'overtime_isr_exemption',
    textKey: 'overtime_isr_exemption',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'Do you apply the ISR exemption of LISR art. 93 fr. I to the overtime you pay?',
    impact:
      'It moves the ISR withheld on every paycheck with overtime, and the exempt part the payroll CFDI declares. ' +
      '"exempt_by_law" exempts 50 % of the double-paid hours within the LFT weekly limit, up to 5 daily UMA of the ' +
      'payment date per week of the period; triple-paid hours go as an earning of their own and are taxed whole. ' +
      'The pay for a rest day worked with no other day in its place (earning `rest_day_worked`) has the same 50 % ' +
      'and shares the same 5 UMA a week. "taxed_in_full" taxes all overtime and every rest day worked, except of a ' +
      'worker who earns the minimum wage of their zone: the law exempts theirs whole, under either answer.',
    options: [
      { value: 'exempt_by_law', label: 'Exempt it as LISR art. 93 fr. I says: half, up to 5 UMA a week' },
      { value: 'taxed_in_full', label: 'Tax all overtime and rest days worked, with no exemption' },
    ],
    defaultValue: 'exempt_by_law',
    defaultRationale:
      'LISR art. 93 fr. I exempts 50 % of overtime pay within the labour-law limit (LFT art. 66, dated by the ' +
      'reform of DOF 01-05-2026), up to 5 times the minimum wage (the UMA since DOF 27-01-2016) per week of ' +
      'service. Withholding on the exempt half over-withholds the worker every period. Taxing it whole is for a ' +
      'firm that cannot evidence the overtime was worked, where the SAT would reject the exemption.',
    whyAsking:
      'The law exempts part of the overtime, but only overtime that was really worked and recorded. A firm with ' +
      'time records applies the exemption; one without them may prefer to withhold on all of it.',
    whatIDo:
      'With "exempt_by_law" I split each overtime line into its exempt and taxable part and compute the ISR on the ' +
      'taxable one. Every overtime line must carry its `hours`: a line without them, or hours of one week that, added to the ' +
      'other lines and runs, pass the LFT weekly limit, stop the run before any paycheck is written. A line says its ' +
      'week in `overtime_week`; without it, all its hours must fit in one week. A `rest_day_worked` line needs no hours and uses none of that limit; its exempt half comes out ' +
      'of the same weekly room as the overtime. With "taxed_in_full" the whole line is taxed and no hours are needed, ' +
      'except for a worker who earns the minimum wage: theirs is exempt whole, and its hours are asked to check the limit.',
    ifSkipped: 'I apply the exemption of the law.',
    priority: 42,
  },
  // #297 · MNE-001-110 review. "Por cada semana de servicios" has two honest
  // readings for a period that is not a whole number of weeks (invariant 6).
  // Reader: `weeksOfService` in payroll/mx/isr-exemption.ts.
  {
    key: 'overtime_exempt_weeks',
    textKey: 'overtime_exempt_weeks',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'How many weeks of service does a pay period count for the overtime cap of LISR art. 93 fr. I (5 UMA per week)?',
    impact:
      'It moves the exempt overtime of every period that is not a whole number of weeks, not the LFT hours limit, which is of each week: a quincena gets 5 × 15/7 UMA (1 256.89 from February 2026) with "calendar_days_over_seven", and 5 × 2 UMA (1 173.10) with "whole_weeks_of_period". A weekly payroll gets 5 UMA either way.',
    options: [
      { value: 'calendar_days_over_seven', label: 'The period\'s calendar days / 7: a quincena is 15/7 weeks' },
      { value: 'whole_weeks_of_period', label: 'Only the whole weeks in the period: a quincena is 2 weeks, a month 4' },
    ],
    defaultValue: 'calendar_days_over_seven',
    defaultRationale:
      'Fraction I caps the exemption "por cada semana de servicios" and neither the LISR, its regulation nor the RMF says how a period that is not a whole number of weeks counts them. Days / 7 scales the weekly cap to the days of the period, the way the ISR tariff of each period is scaled to its days (Anexo 8 RMF: weekly, ten-day, fifteen-day and monthly tariffs). Whole weeks is the stricter reading of the words, and never exempts a part of a week: it withholds more. Please confirm this default.',
    whyAsking:
      'The law caps overtime per week, but most payrolls pay by quincena or month, and there are two honest ways to count the weeks in them.',
    whatIDo:
      'I multiply the 5 UMA cap by the weeks this answer gives: the period\'s days / 7, or the whole weeks in it.',
    ifSkipped: 'I count the period\'s days / 7.',
    priority: 42,
  },
  // #1466 · MNE-001-937. LISR art. 93 caps social welfare by the minimum wage
  // raised to the year, and since 2016 the UMA has a published annual value
  // (LDVUMA art. 4: × 30.4 × 12) besides the daily × 365. Reader:
  // `socialWelfareRoom` in payroll/mx/social-welfare-exemption.ts.
  {
    key: 'social_welfare_annual_uma',
    textKey: 'social_welfare_annual_uma',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'For the social-welfare cap of LISR art. 93 (7 and 1 UMA "elevado al año"), how is the UMA raised to the year?',
    impact:
      'It moves the exempt part of every `social_welfare` earning of a worker near or past the cap; read by social-welfare-exemption.ts. With "smaller_of_both" the year is the smaller of the daily UMA × 365 and the annual UMA INEGI publishes: in 2026 that is 42,794.64, so the limit is 299,562.48 and the floor 42,794.64. With "daily_times_365" it is 117.31 × 365 = 42,818.15: a limit of 299,727.05 and a floor of 42,818.15.',
    options: [
      { value: 'smaller_of_both', label: 'The smaller of the daily UMA × 365 and the annual UMA INEGI publishes' },
      { value: 'daily_times_365', label: 'The daily UMA × 365' },
    ],
    defaultValue: 'smaller_of_both',
    defaultRationale:
      'LISR art. 93 limits the social-welfare exemption by the minimum wage "elevado al año", and since 2016 the minimum wage as a unit is the UMA, whose annual value the LDVUMA (art. 4) sets as the monthly value × 12, the daily × 30.4 × 12. Raising the daily UMA to a year of 365 days is the other honest reading. The default takes the smaller year, which leaves less room and withholds more (ADR-0006).',
    whyAsking:
      'The law raises the minimum wage to the year, and the UMA has a published annual value of 364.8 days, so two figures fit the words.',
    whatIDo:
      'On the payment date I multiply the 7 and the 1 of the law by the year this answer gives, and with them cap the social welfare exempt in the calendar year.',
    ifSkipped: 'I take the smaller of the two years, which withholds more.',
    priority: 42,
  },
  // #1466 · MNE-001-937. The cap is on the income of the year, which a paycheck
  // does not know yet. Reader: `socialWelfareRoom`.
  {
    key: 'social_welfare_year_income',
    textKey: 'social_welfare_year_income',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'For the social-welfare cap of LISR art. 93, which income of the year does a paycheck measure against the 7 UMA?',
    impact:
      'It moves the exempt part of every `social_welfare` earning; read by social-welfare-exemption.ts. The year exempts up to the greater of 1 annual UMA and 7 annual UMA less the year\'s income. With "greater_of_annual_salary_and_year_to_date" that income is the greater of the employee\'s contractual annual_salary and the year to date with this paycheck: a worker of 600,000.00 a year has 1 annual UMA exempt in the year (42,794.64 with the UMA of 2026) from the first paycheck on. With "year_to_date" it is the year to date with this paycheck alone: early in the year that worker\'s 50,000.00 of social welfare is all exempt, and the difference is left for the year\'s end.',
    options: [
      { value: 'greater_of_annual_salary_and_year_to_date', label: 'The greater of the contractual annual salary and the year to date with this paycheck' },
      { value: 'year_to_date', label: 'The year to date with this paycheck only' },
    ],
    defaultValue: 'greater_of_annual_salary_and_year_to_date',
    defaultRationale:
      'LISR art. 93 sets the cap on the income of the year, which no paycheck knows before December. More income leaves less room, so the default counts the greater of what the contract says the year pays and what the year has paid so far: it never exempts more than the year to date alone, and withholds more early in the year (ADR-0006).',
    whyAsking:
      'The cap is annual and the payroll is not: a paycheck in January has to estimate the income of the whole year, and the two usual estimates exempt different amounts until December.',
    whatIDo:
      'For each social_welfare line I add the employee\'s earnings of the calendar year other than social welfare and this paycheck\'s, take the greater of that and annual_salary under the default, and exempt what is left of the year\'s room.',
    ifSkipped: 'I measure the greater of the contractual salary and the year to date, which withholds more.',
    priority: 42,
  },
  {
    key: 'isn_estado_que_causa',
    textKey: 'isn_taxing_state',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'For the state payroll tax (ISN), which state does a worker belong to: the one where the work is performed, or the one of the firm\'s tax domicile?',
    impact:
      'It decides which state you file in and at which rate — the rates run from about 1% to 4% and each state audits its own.',
    options: [
      {
        value: 'centro_de_trabajo',
        label: 'Where the work is performed (the employee\'s work state)',
      },
      {
        value: 'domicilio_fiscal',
        label: 'The state of the firm\'s tax domicile, for every worker',
      },
    ],
    defaultValue: 'centro_de_trabajo',
    defaultRationale:
      'The ISN is a state tax on payroll paid for work performed within that state, so the work state ' +
      'is the one that can demand it. A firm whose workers all sit at the tax domicile gets the same ' +
      'answer either way; one with people in several states does not, and filing everything in the ' +
      'head office state is how a firm ends up owing another state for years without knowing.',
    whyAsking:
      'Remote and multi-state workforces make this a real fork, and it is not a rule the system can settle: it depends on where your establishments are and what each state\'s law says about them.',
    whatIDo:
      'I group each pay run by the state this policy points at, look up that state\'s rate for the period, and accrue one ISN liability per state. If a state has no rate captured, I say which state and which period rather than computing zero.',
    ifSkipped:
      'I use the employee\'s work state. If your establishments are all in one state, this changes nothing.',
    priority: 43,
  },
  {
    // MNE-001-941 (#1330) · When the net pay of a run is owed. Reader:
    // buildPayRunEntry, through WAGES_RECOGNITION_KEY (gl-posting-service.ts).
    key: 'payroll_wages_recognition',
    textKey: 'payroll_wages_recognition',
    category: 'contable',
    question: 'Is the net pay of a pay run owed from the end of its period, or booked only when it is paid?',
    impact:
      'Governs the entry of `pay-run post`. With "accrue_at_period_end" the entry is dated on the period end and ' +
      'credits the net pay to wages payable, and a second entry on the pay date pays it from the bank. With ' +
      '"on_payment_date" one entry on the pay date credits the net to the bank. The gross, the withholdings, the ' +
      'employer contributions and the ISN are the same either way; what moves is the date of the expense.',
    options: [
      { value: 'accrue_at_period_end', label: 'At the period end: the net is owed in wages payable until its payment cancels it' },
      { value: 'on_payment_date', label: 'On the pay date: one entry, the net straight to the bank' },
    ],
    defaultValue: 'accrue_at_period_end',
    defaultRationale:
      'NIF D-3 books the payroll as it is earned: wages and the employer burden, payroll tax included, against ' +
      'wages payable ("Nómina devengada: Cargo Sueldos y salarios (+ carga social: IMSS patronal, Infonavit, SAR, ' +
      'impuesto sobre nómina) · Abono Sueldos por pagar"). The work of a period is done on its last day, so its ' +
      'expense and its debt belong to that date even when the money leaves later. It is the conservative answer: ' +
      'it recognizes the liability sooner.',
    whyAsking:
      'A fortnight paid two days after it ends, or a month paid on the first day of the next, is one payroll with two possible dates in the ledger.',
    whatIDo:
      'When you post a pay run I date its entry and credit its net as you choose here; at the period end, I add the entry of its payment on the pay date.',
    ifSkipped:
      'The run entry is dated on the period end and its net is owed in wages payable until the payment entry on the pay date.',
    priority: 44,
  },
  {
    key: 'provision_cuotas_patronales',
    textKey: 'employer_contribution_accrual',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'Do you accrue the employer IMSS and INFONAVIT contributions with every pay run, or once a month when they are paid?',
    impact:
      'It decides whether a mid-month payroll shows its employer cost immediately or only at the month end.',
    options: [
      { value: 'por_corrida', label: 'With every pay run, next to the payroll that caused it' },
      { value: 'mensual_al_cierre', label: 'Once a month, matching how they are actually paid' },
    ],
    defaultValue: 'por_corrida',
    defaultRationale:
      'The employer contribution is a cost of the same work the payroll pays for, and accruing it with ' +
      'its pay run keeps the cost of a period complete without waiting for the month end. Firms that ' +
      'reconcile against the SUA line by line often prefer the monthly accrual, and that is a real ' +
      'criterion, not an error.',
    whyAsking:
      'IMSS and INFONAVIT are paid monthly and bimonthly, not per pay run, so there is a genuine choice between matching the cost and matching the payment.',
    whatIDo:
      'I write one employer liability row per pay run or one per month according to this, and the quota reconciliation sheet of the month reads whichever you chose.',
    ifSkipped:
      'They accrue with each pay run.',
    priority: 45,
  },
  {
    // MNE-001-878 (#111) · The close accrues the year-end bonus, vacations and
    // the vacation premium against 2202-2204 and the pay-run entry debited the
    // whole gross to wages: the benefit was expensed twice. Reader:
    // `readBenefitPayment` (payroll/common/benefit-payment.ts), through the
    // entry of `pay-run post`.
    key: 'benefit_payment_against_provision',
    textKey: 'benefit_payment_against_provision',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'When a pay run pays aguinaldo, vacation days or vacation premium, does the payment settle the provision the close accrued, or is it expense when paid?',
    impact:
      'It decides what the entry of `pay-run post` debits for the earning lines of type aguinaldo, pto or vacaciones (vacation days) and prima_vacacional; benefit-payment.ts reads it when a run pays one of them. With "consume_provision" each is debited to its provision (the accounts of the roles provision_aguinaldo, provision_vacaciones and provision_prima_vacacional: 2202, 2203 and 2204 in the seeded chart) up to what the provision holds, only the excess is wages expense, in a line of its own that the accrual of that month takes off (`payroll accrue`), and what is not paid stays in the provision. With "expense_on_payment" the whole gross is wages expense: it is for a firm that does not accrue these benefits, and the entry is refused while the provision of a benefit the run pays carries a balance. Vacation days paid inside the salary line are not seen: itemize them as pto or vacaciones. Entries already posted are not changed.',
    options: [
      { value: 'consume_provision', label: 'Against the provision: the payment settles what the close accrued, and only the excess is expense' },
      { value: 'expense_on_payment', label: 'Expense when paid: only for a firm that does not accrue these benefits' },
    ],
    defaultValue: 'consume_provision',
    defaultRationale:
      'Under NIF D-3 a short-term benefit is expensed as the worker earns it, against a liability, and paying it settles that liability. A firm that accrues at the close and also expenses the payment counts the benefit twice and keeps a liability it no longer owes; consuming the provision first does neither, the conservative option of ADR-0006. A firm that does not accrue has no provision to consume, and both answers give it the same entry.',
    whyAsking:
      'The monthly close accrues these benefits to expense (`payroll accrue`). When a run pays them I cannot tell on my own whether your firm keeps that accrual: some firms accrue every month, others expense the benefit in the month it is paid.',
    whatIDo:
      'With "consume_provision" I debit each benefit paid to its provision, up to what it holds at the end of the pay date\'s month less what pay-run drafts awaiting review will take, and the rest to wages expense in a line of its own, which the accrual of that month takes off. With "expense_on_payment" I debit the whole gross to wages expense, and I refuse the entry while the provision of a benefit the run pays carries a balance.',
    ifSkipped: 'The payment consumes the provision first, and only the excess is expense.',
    priority: 45,
  },
  {
    // MNE-001-878 (#111), part 4 · In which period the correction of benefits
    // paid to wages while provisioned is dated. Reader:
    // `readBenefitCorrectionPeriod` (payroll/common/benefit-payment-correction.ts).
    key: 'benefit_payment_correction_period',
    textKey: 'benefit_payment_correction_period',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'The correction of benefits a pay run paid to wages while their provision held them: in which period is its entry dated?',
    impact:
      'It dates the draft `npm run correct:benefit-payments` writes for `mnemosine review`; benefit-payment-correction.ts reads it for each request. The draft debits each provision and credits wages for what the census of those payments names, and only for payments of a fiscal year still open: a payment of a closed year is left out and named. One draft per fiscal year: a request corrects the earliest open year with payments and names the later ones. With "current_period" a draft of the year in course is dated today, and one of an earlier year not yet sealed the last day of its last open regular period, never in the current year: the months of the payments keep the figures they reported. With "last_payment_month" it is dated the last day of the month of the latest payment it corrects. Under either answer the date must fall in an open period: if it does not, the request is refused and nothing is written; no period is reopened.',
    options: [
      { value: 'current_period', label: 'Today, in the open period (an earlier year: its last open period): no month already reported changes' },
      { value: 'last_payment_month', label: 'The last day of the month of the latest payment corrected, if that month is open' },
    ],
    defaultValue: 'current_period',
    defaultRationale:
      'An error of the year in course is corrected in that year, against the original accounts, and nothing is edited or reopened (NIF B-1, as the register of entries of this system carries it). Dating the correction today changes no month already reported or closed, the conservative option of ADR-0006. A firm that has not reported the months concerned may prefer the entry next to the payments it corrects.',
    whyAsking:
      'The correction moves expense between months of the same year, and I cannot tell which months your firm has already reported.',
    whatIDo:
      'With "current_period" I date the draft today, or, for a payment of an earlier year not yet sealed, the last day of its last open regular period. With "last_payment_month" I date it the last day of the month of the latest payment it corrects. If that day is not in an open period I refuse and write nothing.',
    ifSkipped: 'The draft is dated today, in the open period; that of an earlier year, in its last open period.',
    priority: 45,
  },
  {
    // MNE-001-957 (#1068) · A month closed with `close` with benefits still to
    // accrue. Reader: `getPeriodCloseStatus` (period-close.ts), box
    // benefits-accrued, through `severityOfMissingCloseStep`.
    key: 'benefit_accrual_missing_at_close',
    textKey: 'benefit_accrual_missing_at_close',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'A month ends with aguinaldo, vacations or vacation premium still to accrue for its workers: can it be closed?',
    impact:
      'Governs the box benefits-accrued of the close checklist; period-close.ts reads it for every regular month that is not sealed, and close and close --hard both read the checklist. The box is red while the month\'s accrual plan, the one payroll accrue and the accrue-benefits step of closing run post, still has a worker to accrue or a worker whose record stops the accrual. With "block" the soft close and the hard close are refused naming them. With "warn" they go through and the checklist warns. An entity without workers in Mexico, or a firm that answers expense_on_payment to benefit_payment_against_provision, sees the box green under either answer.',
    options: [
      { value: 'block', label: 'Block: refuse the close until the accrual is posted' },
      { value: 'warn', label: 'Warn: close it and name the workers still to accrue' },
    ],
    defaultValue: 'block',
    defaultRationale:
      'NIF D-3, as the accounting manual of this system carries it, accrues aguinaldo, vacations and vacation premium during the year, month by month, not all at once in December (NIF A-1, chapter 20, accrual). A month sealed without its accrual understates its expense and its liability, and the seal is undone only by reopening the month. Refusing the close until the accrual is posted, unless the firm answers otherwise, is the conservative option of ADR-0006; warning is for a firm that runs the accrual apart and reviews what the checklist names.',
    whyAsking:
      'closing run accrues these benefits every month before it closes it; a firm that closes with close alone may run payroll accrue apart, or not at every close. I need to know whether a month with benefits still to accrue can be closed.',
    whatIDo:
      'With "block" I refuse the close of such a month and name the workers still to accrue. With "warn" I close it and the checklist names them.',
    ifSkipped: 'I refuse to close a month whose benefits are still to accrue.',
    priority: 45,
  },
  {
    // MNE-001-907 (#1075) · Whether the census of bills reclassified as
    // non-deductible whose VAT a payment left in 1130 also proposes their
    // correcting drafts. Reader: `draftNonDeductibleVatCorrection`
    // (accounting/non-deductible-vat-correction.ts).
    key: 'non_deductible_vat_correction',
    textKey: 'non_deductible_vat_correction',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question:
      'A bill reclassified as non-deductible whose VAT a payment left credited in 1130: do I only list it, or also propose its correcting draft?',
    impact:
      'It governs `npm run correct:non-deductible-vat`; non-deductible-vat-correction.ts reads it for each request. The census lists each bill the AP door reclassified to the non-deductible expense (cash above the LISR art. 27 fr. III limit) whose VAT its payments released to 1130 anyway, with the month the IVA workpaper credited it and whether that month\'s return is filed, and writes nothing under either answer. With "list_only" a request for drafts is refused and nothing is written. With "draft_correction" a person\'s request writes one draft per bill for `mnemosine review`, DR 1135 / CR 1130, dated the day of its last release, or as cfdi_periodo_cerrado says when that period is not open or its month is filed; nothing is posted and no period is reopened. The complementary return of a filed month is named, never filed.',
    options: [
      { value: 'list_only', label: 'List the bills and write nothing' },
      { value: 'draft_correction', label: 'Propose one draft per bill for a person to post in review' },
    ],
    defaultValue: 'list_only',
    defaultRationale:
      'The VAT of an expense that is not deductible is not creditable (LIVA art. 5o. fr. I; LISR art. 27 fr. III for cash above the limit), so the correction is due; but it moves the ledger of months that may already be declared, and only a person weighs that against a complementary return. Listing writes nothing, the conservative option of ADR-0006.',
    whyAsking:
      'The correction changes the VAT ledger of months your firm may have already declared, and I cannot tell whether you want it proposed now or prefer to settle those months with a complementary return first.',
    whatIDo:
      'With "list_only" I name each bill, its VAT in 1130 and the month it was credited, and write nothing. With "draft_correction" I also propose, when a person asks, one draft per bill; a person posts it in review.',
    ifSkipped: 'I only list the bills: nothing is drafted.',
    priority: 45,
  },
  {
    // T13 · Se añade al final, que es donde crece el catálogo.
    //
    // LA MITAD QUE NO SE PREGUNTA. La balanza y el estado de resultados
    // filtraban `a.is_active = true` y el balance general no, de modo que
    // `account archive 4100` —permitido sin `--force`, porque una cuenta de
    // resultados barrida por el cierre tiene saldo de por vida cero— dejaba el
    // estado de resultados de un ejercicio FIRMADO en Revenue 0.0000 mientras
    // el balance general al 31-dic seguía cuadrando. Eso NO entra aquí: no hay
    // despacho para el que un informe emitido deba perder dinero real porque
    // alguien ordenó el catálogo, y ofrecerlo como opción sería poner una
    // respuesta falsa en el menú. Se corrigió en el código.
    //
    // Lo que sí es criterio, y por eso vive aquí, es lo que queda cuando el
    // dinero ya está a salvo: el renglón VACÍO.
    key: 'informes_cuentas_archivadas',
    textKey: 'archived_accounts_in_reports',
    category: 'contable',
    question:
      'Once an account is archived, does it keep its row in a trial balance where it has nothing to show?',
    impact:
      'Only affects an archived account that NEVER received a posted line before the cutoff — a ' +
      'line of the chart that was opened and retired without ever being used. The moment an ' +
      'archived account has any posted history, it is shown in every report and no setting here ' +
      'can hide it: that is what stopped a signed income statement from changing when the chart ' +
      'was tidied, and it is deliberately conservative — the rule errs towards showing, because ' +
      'the failure it exists to prevent is money disappearing from a signed statement. What this ' +
      'decides is whether the never-used retired line keeps its zero row, month after month.',
    options: [
      {
        value: 'retirar_cuando_no_tiene_nada',
        label: 'Drop it: an archived line that was never used comes off the trial balance',
      },
      {
        value: 'mantener_en_la_balanza',
        label: 'Keep it at zero, like any unused account, so the row set matches the chart every month',
      },
    ],
    defaultValue: 'retirar_cuando_no_tiene_nada',
    defaultRationale:
      'It is what archiving is FOR — the firm retired the line to stop seeing it — and it is what ' +
      'the reports already did, so no balanza gains rows it never had. Keeping it is a real ' +
      'criterion for a firm that reconciles the Anexo 24 against a fixed chart and wants the same ' +
      'set of rows every period; neither answer moves a figure, which is exactly why it is a ' +
      'preference and not a correction.',
    whyAsking:
      'Retiring a line of your chart at year end is routine. What is not obvious is whether that ' +
      'line should disappear from next year\'s trial balance or stay there at zero, and both are ' +
      'defensible bookkeeping.',
    whatIDo:
      'In the trial balance I always include an archived account that the ledger backs up to the ' +
      'report cutoff — ANY posted line up to it, not just movement in the range — so no figure ' +
      'ever vanishes. On "retirar" I leave out the archived accounts that never received one; ' +
      'on "mantener" I keep ' +
      'them, at zero, alongside the unused active accounts the balanza already lists. The income ' +
      'statement, the balance sheet and the ledger do not read this policy at all: they already ' +
      'show exactly the accounts that carry something in the period.',
    ifSkipped:
      'An archived account that was never used drops off the trial balance. Every archived ' +
      'account with posted history stays, always.',
    priority: 22,
  },
  {
    key: 'flujo_efectivo_sin_clasificar',
    textKey: 'cash_flow_unclassified',
    category: 'contable',
    question:
      'When an account moved but belongs to no section of the cash flow statement, do I publish the statement naming it, or refuse until it has one?',
    impact:
      'This is NOT the same question as the statement not tying to cash. Two unclassified accounts ' +
      'whose amounts cancel leave the net tying perfectly against the bank while operating, ' +
      'investing and financing are each wrong by the part that belonged to them. The residue is ' +
      'invisible from the outside: nobody can catch it by comparing against the bank statement.',
    options: [
      { value: 'avisar', label: 'Publish it, naming every account that landed in no section' },
      { value: 'bloquear', label: 'Refuse to emit it until every account that moved has a section' },
    ],
    defaultValue: 'avisar',
    defaultRationale:
      'Refusing would leave the firm without a statement it may need for a filing deadline, and the ' +
      'remedy — giving the account an fs_category — is a catalog edit the preparer may not be able ' +
      'to make at that moment. Naming the accounts keeps the document usable and puts the gap where ' +
      'the preparer sees it.',
    whyAsking:
      'Whether a statement with an unclassified account is publishable is your call. The one thing ' +
      'I will not do is stay quiet about it: an account that moved and fell in no section is a ' +
      'subtotal that is wrong without the total showing it.',
    whatIDo: 'I publish the statement and name every account that moved without a section.',
    ifSkipped: 'I publish it and name them.',
    priority: 40,
  },
  {
    // MNE-001-147 · #309: the owner's decision of 2026-09-29. The reader is
    // withholding-accounts.ts, which the classifier, `account role sync`,
    // doctor and the close checklist go through.
    key: 'withholding_accounts_layout',
    textKey: 'withholding_accounts_layout',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'On which accounts does the ISR and VAT this entity withholds from its suppliers accumulate?',
    impact:
      'Decides where fees and lease withholdings are booked until the 17th pays them. Payroll ISR ' +
      'stays on 2140 in every layout. One account per tax gives the two lines of the monthly ' +
      'payment and of the DIOT without splitting a balance. Three accounts follow the SAT grouping ' +
      'code (216.03 leases, 216.04 professional services, 216.10 VAT); ISR withheld on anything ' +
      'that is not a lease, the 1.25 % of RESICO (LISR 113-J) on goods, services or freight included, is ' +
      'booked as professional services; a RESICO real-estate lease is booked as a lease. With one ' +
      'account per tax, 2141 holds ' +
      'lease and fees ISR together, so its grouping code in the Anexo 24 trial balance (CFF 28-IV) can ' +
      'only be one of the two. One account needs the working paper to split ISR from VAT, and the ' +
      'approval of a draft can only check their sum.',
    options: [
      { value: 'per_tax', label: 'One account per tax: 2141 ISR withheld, 2142 VAT withheld' },
      { value: 'single', label: 'One account for both: 2143 ISR and VAT withheld' },
      {
        value: 'by_concept',
        label: 'Three accounts: 2144 ISR on leases (216.03), 2145 ISR on professional services (216.04), 2142 VAT (216.10)',
      },
    ],
    defaultValue: 'per_tax',
    defaultRationale:
      'The withholder pays the ISR (LISR 106, 116) and the VAT (LIVA 1-A, 5-D) it withheld with the ' +
      'monthly return due on the 17th, as separate taxes, and the DIOT reports the VAT withheld per ' +
      'supplier (LIVA 32-VIII): a balance per tax is what both read without any split. It is what ' +
      'entities are seeded with.',
    whyAsking:
      'Some firms keep one withholdings account, others one per tax, others follow the SAT grouping code line by line.',
    whatIDo:
      'I point the two withholding roles at the accounts of the layout, create the ones missing, and book each withholding there.',
    ifSkipped: 'I keep one account per tax: 2141 for ISR, 2142 for VAT.',
    priority: 40,
  },
  {
    // MNE-001-147 · #309. What happens to an entity whose withholding roles do
    // not follow the layout above: the ones seeded before MNE-001-056 have
    // both on 2140, with payroll ISR. Read by withholding-accounts.ts.
    key: 'withholding_accounts_existing',
    textKey: 'withholding_accounts_existing',
    jurisdictions: MEXICO_ONLY,
    category: 'contable',
    question: 'When an existing entity\'s withholding roles do not follow the layout, what do I do?',
    impact:
      'Governs entities seeded before the layout existed (both roles on 2140, with payroll ISR) or ' +
      'whose layout changed. "warn" names them in doctor and in the close checklist, without ' +
      'blocking, with the command that fixes them: `account role sync`, which has --dry-run. ' +
      '"repoint" runs it when this key or the layout is set, and warns about what it could not move. ' +
      '"keep" does neither. The command ' +
      'creates the missing accounts and repoints the roles, audited; it posts nothing and leaves ' +
      'past balances where they are. A mapping someone set by hand is never overwritten.',
    options: [
      { value: 'warn', label: 'Warn in doctor and in the close checklist, naming the command' },
      { value: 'repoint', label: 'Repoint them, audited, when the layout is set' },
      { value: 'keep', label: 'Leave them as they are, without warning' },
    ],
    defaultValue: 'warn',
    defaultRationale:
      'Repointing changes where next month\'s withholdings land, and the balance already on 2140 ' +
      'stays there until someone reclassifies it with an entry. The books must let each operation be ' +
      'traced to its account (CFF 28, RCFF 33): a change a person reviewed with --dry-run is one the ' +
      'firm can explain to an auditor, a change nobody looked at is not.',
    whyAsking: 'Moving the roles of a company that is already posting changes its books from the next entry on.',
    whatIDo: 'I warn and name `account role sync`; with "repoint" I run it myself when the layout is set.',
    ifSkipped: 'I warn, and change nothing.',
    priority: 41,
  },
  {
    // MNE-001-345 · LISR art. 27 fr. III. The CFDI ingestion already asks this
    // fork as the decision `efectivo_no_deducible` (non-deductible, or the CFDI
    // method is wrong). This key says what to do when cash above the limit shows
    // up OUTSIDE the ingestion: a bill approved from its CFDI (FormaPago 01) or a
    // vendor payment recorded with --method cash. Reader: cash-deductibility.ts.
    key: 'cash_over_limit_outside_ingestion',
    textKey: 'cash_over_limit_outside_ingestion',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'When a bill is settled in cash above the LISR limit outside the CFDI ingestion, what do I do?',
    impact:
      'Governs `bill approve` (for a bill whose CFDI says FormaPago 01) and `payment create --method cash`. ' +
      'With "signal" the operation returns a deductibility-at-risk finding and changes nothing. With ' +
      '"draft_reclassification" it also proposes, as a draft a person approves, moving the bill\'s expense and ' +
      'IVA to the non-deductible account. With "ignore" it says nothing. A bill the ingestion created is never ' +
      'judged again: its answer to `efectivo_no_deducible` stands.',
    options: [
      { value: 'signal', label: 'Signal it and change nothing: a person decides' },
      { value: 'draft_reclassification', label: 'Signal it and propose the non-deductible reclassification as a draft' },
      { value: 'ignore', label: 'Say nothing' },
    ],
    defaultValue: 'signal',
    defaultRationale:
      'LISR art. 27 fr. III denies the deduction of what is paid in cash above the limit, and LIVA art. 5 fr. I ' +
      'denies the IVA credit with it; but the law keys on how the payment was really made, which a bill alone ' +
      'does not prove (the CFDI method may be the wrong one, the same exception the ingestion offers). The ' +
      'books keep what was posted (NIF A-1, faithful representation) and a person is told, with the figures, ' +
      'before the return is filed.',
    whyAsking:
      'Cash above the limit makes the expense non-deductible, but only if it really was paid in cash. Some firms want a draft ready, others only the warning.',
    whatIDo:
      'I compare the cash against the limit in force on the payment date and report it; with "draft_reclassification" I leave a draft in the review queue.',
    ifSkipped: 'I signal it and change nothing.',
    priority: 42,
  },
  {
    // MNE-001-962 (#1075) · LISR art. 27 fr. III speaks of cash payments above
    // the limit; whether a bill settled in several cash payments is judged by
    // its total or by each payment is a fork of accepted practice (reviewer 06
    // of 27 Nov 2026, finding G19). Reader: `cashLimitFinding`
    // (cash-deductibility.ts), through CASH_MEASURE_KEY.
    key: 'cash_limit_measured_by',
    textKey: 'cash_limit_measured_by',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'Is cash above the LISR art. 27 fr. III limit measured by the whole expense it settles, or by each payment?',
    impact:
      'Governs the finding of `payment create --method cash`; cash-deductibility.ts reads it on each cash payment. ' +
      'With "operation" the cash is measured against the total of the bills it settles (never less than the payment), ' +
      'so a 5,000.00 bill paid in cash in 1,900.00, 1,900.00 and 1,200.00 is signalled on every payment, naming the ' +
      'bill and its 5,000.00. With "payment" each cash payment is measured by itself, and those three are silent. ' +
      'The CFDI ingestion and `bill approve` measure the CFDI\'s total, which for FormaPago 01 is one payment of the ' +
      'whole, so they read the same under either answer. What happens with the finding is `cash_over_limit_outside_ingestion`; ' +
      'nothing is posted.',
    options: [
      { value: 'operation', label: 'By the whole expense the cash settles, warning from the first payment' },
      { value: 'payment', label: 'By each cash payment on its own' },
    ],
    defaultValue: 'operation',
    defaultRationale:
      'LISR art. 27 fr. III denies the deduction of cash payments above the limit, and LIVA art. 5 fr. I the IVA ' +
      'credit with it. An expense split into cash payments under the limit is what the rule exists to stop, so ' +
      'measuring the whole expense is the conservative reading (ADR-0006), and it is the figure the CFDI ingestion ' +
      'already measures: the two doors agree. It only warns, and the books keep what was posted (NIF A-1).',
    whyAsking:
      'The law speaks of payments above the limit; some firms read it as each payment, others as the whole expense paid in cash. The answer decides whether splitting a bill into small cash payments is warned.',
    whatIDo:
      'With "operation" I compare the total of the expense the cash settles with the limit in force on the payment date and warn at the first payment; with "payment" I compare each payment by itself.',
    ifSkipped: 'I measure the whole expense the cash settles.',
    priority: 42,
  },
  {
    // MNE-001-572 (#789) · An advance received by cheque, applied before the
    // bank cashes it where it would cancel IVA nobody has caused (a PPD
    // invoice, or a PUE one at another treatment). Reader:
    // `defersUncausedCancellation` in payment-service.ts, and the cashing
    // (`deferredAdvanceIva`, treasury-posting.ts) for "defer_to_cashing". The owner's answer
    // of 19 Nov 2026 on #789: «Rechazar + clave para diferir».
    key: 'cheque_advance_before_cashing',
    textKey: 'cheque_advance_before_cashing',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'An advance received by cheque is applied to an invoice before the bank cashes the cheque, where it would cancel IVA not caused yet: what do I do?',
    impact:
      'Governs `receipt apply` of a cheque with no cashing recorded whose cash carries its advance\'s IVA, to a PPD invoice or to a PUE one at another treatment. ' +
      'With "refuse" nothing is written, and the message names `bank check reconcile --receipt`, after which the application goes through. ' +
      'With "defer_to_cashing" an application to a PPD invoice posts now with no IVA line, and the cashing nets that IVA against the share the invoice releases that day; a PUE invoice at another treatment releases none, so it is still refused. ' +
      'A PUE invoice at the receipt\'s own treatment is applied either way.',
    options: [
      { value: 'refuse', label: 'Refuse until the cashing is recorded' },
      { value: 'defer_to_cashing', label: 'Apply it to a PPD invoice now and net its IVA on the cashing day' },
    ],
    defaultValue: 'refuse',
    defaultRationale:
      'LIVA art. 1-B, second paragraph: a price paid by cheque is collected, and its IVA caused, the day the bank cashes the cheque. ' +
      'Applying its advance before then would cancel in the ledger IVA nobody has caused yet, so the month would read less IVA than the paper. ' +
      'Refusing posts nothing without review, the conservative option of ADR-0006.',
    whyAsking:
      'Some firms apply a customer\'s cheque to its invoice the day it arrives, before the bank cashes it. That works if the IVA of the advance is settled on the cashing day; refusing keeps every month exact until then.',
    whatIDo:
      'With "refuse" I refuse the application and name the cashing command. With "defer_to_cashing" I apply it to a PPD invoice with no IVA line and net its IVA when the cashing is recorded; a PUE invoice at another treatment I still refuse.',
    ifSkipped: 'I refuse the application until the cashing is recorded.',
    priority: 58,
  },
  {
    // MNE-001-585 (#792, part 2/3) · A receipt with no treatment unapplied
    // from a PPD invoice. Reader: `keptUnderPolicy` in payment-service.ts,
    // read only when some row would keep IVA. The owner's answer of 19 Nov
    // 2026 on #623 (comment 7013109077): «Mantener causado + clave».
    key: 'plain_receipt_unapply_iva',
    textKey: 'plain_receipt_unapply_iva',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'A receipt with no advance treatment is unapplied from a PPD invoice: does the IVA its collection caused stay caused, or go back to uncollected?',
    impact:
      'Governs `receipt unapply` of a receipt with no advance treatment on a PPD invoice whose collection released its IVA. ' +
      'With "keep_caused" the IVA stays in 2120 and the cash goes back to 2150 for its base, carrying that IVA, so applying it again nets it instead of causing it twice. ' +
      'With "repark_same_month" each allocation whose IVA was released in the calendar month of the unapply goes back to 2125, with the IEPS it moved; one released in an earlier month stays caused, and so does a cheque the bank has not cashed. ' +
      'The IVA workpaper keeps the IVA caused under either answer, and its tie-out names a re-park.',
    options: [
      { value: 'keep_caused', label: 'Keep the IVA caused and carry it on the cash back on account' },
      { value: 'repark_same_month', label: 'Re-park it when the unapply is in the month the IVA was released' },
    ],
    defaultValue: 'keep_caused',
    defaultRationale:
      'LIVA art. 1-B, first paragraph: a price is collected when it is received, even as an advance, and an unapply returns no money. ' +
      'LIVA art. 7: only a documented return, discount or bonus takes the IVA back. ' +
      'Keeping it caused never lowers a month without a refund, the conservative option of ADR-0006. ' +
      'Re-parking in a later month would lower a month already declared, which takes an amended return (CFF art. 32), so neither answer does it.',
    whyAsking:
      'Some firms treat an unapply in the same month as the correction of a mistake, and want the invoice\'s IVA back as uncollected until the cash is applied again. Keeping it caused follows the law and nets when the cash is applied again.',
    whatIDo:
      'With "keep_caused" I leave the IVA in 2120 and record on the allocation what it kept. With "repark_same_month" I move back to 2125 the IVA of each allocation released in the month of the unapply, keep the rest caused, and the dry run says why.',
    ifSkipped: 'I keep the IVA caused.',
    priority: 59,
  },
  {
    // MNE-001-612 (#792, risk 1 of #905) · A credit note issued while a
    // customer cheque was held, reversed after the cashing that netted it.
    // The ledger posts the same pair under either answer
    // (`followNoteReversal`, ar-ap-posting.ts); the answer decides the IVA
    // paper's month. Reader: `keptRestitutionsUpTo` and
    // `reversedAfterCashing` in iva-workpaper.ts.
    key: 'note_reversal_after_cashing_iva',
    textKey: 'note_reversal_after_cashing_iva',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'A credit note issued while a customer cheque was held is reversed after the bank cashed the cheque: in which month does the IVA paper count the IVA the note no longer restitutes?',
    impact:
      'Governs the IVA workpaper after `credit-note void` of such a note. Under either answer the ledger posts DR 2150 / CR 2120 for that IVA, dated with the reversal, or with the cashing when the reversal is dated before it. ' +
      'With "reversal_month" the paper counts it in the month of that entry, so every month ties out with the ledger and no month already declared moves. ' +
      'With "cashing_month" the paper reads the note as never issued and counts it in the month of the cashing; the tie-out names the amended return that month needs and the correction in the month of the reversal.',
    options: [
      { value: 'reversal_month', label: 'Count it in the month of the reversal, as the ledger does' },
      { value: 'cashing_month', label: 'Count it in the month of the cashing, as if the note had never been issued' },
    ],
    defaultValue: 'reversal_month',
    defaultRationale:
      'LIVA art. 1-B and decision (A) on cash kept on account: the cash the note covered was owed back to the customer, not consideration, and the cancellation is the act that makes it consideration held on account again. ' +
      'The ledger dates that correction with the reversal (NIF B-1), and counting it there changes no month already declared and lowers none, the conservative option of ADR-0006. ' +
      'Reading the cancelled CFDI as never issued (CFF art. 29-A) is also accepted, and takes an amended return of the cashing\'s month (CFF art. 32).',
    whyAsking:
      'Some firms treat a cancelled credit note as if it had never existed and amend the month it affected; others recognise the cancellation in the month it happens. The ledger is the same either way.',
    whatIDo:
      'With "reversal_month" I count that IVA in the month of the reversal\'s correction. With "cashing_month" I count it in the month of the cashing and name, in the tie-out, the amended return and the correction.',
    ifSkipped: 'I count it in the month of the reversal.',
    priority: 60,
  },
  {
    // MNE-001-754 (#855, part 2 of MNE-001-682) · A vendor payment undone in a
    // later month. The ledger is the same under either answer; the answer
    // decides the papers' month. Reader: `readVendorUndoIvaMonth` (sat/diot),
    // which the DIOT and the IVA workpaper call once for each month they build.
    key: 'vendor_undo_iva_month',
    textKey: 'vendor_undo_iva_month',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'A vendor payment that released a bill\'s IVA is unapplied or reversed in a later month: in which month do the DIOT and the IVA workpaper take that IVA out?',
    impact:
      'Governs the DIOT and the IVA workpaper after `payment unapply` or `payment reverse` of a vendor payment applied in an earlier month; hechos.ts reads it once for each month either builds. ' +
      'Under either answer the ledger credits the creditable IVA (1130) on the day of the undo. ' +
      'With "undo_month" the papers take it out in the month of the undo, so the month it counted in keeps what it declared and every month ties out with the ledger. ' +
      'With "payment_month" the papers read the application as never having existed: the month it counted in no longer counts it and needs an amended return, and the month of the undo takes nothing out; the notice DIOT-PAYMENT-UNDONE says so in both months, and the tie-out names the cause in both. ' +
      'An undo dated in the month of the application nets there under either answer.',
    options: [
      { value: 'undo_month', label: 'Take it out in the month of the undo, as the ledger does' },
      { value: 'payment_month', label: 'Count it in no month, and amend the month of the payment' },
    ],
    defaultValue: 'undo_month',
    defaultRationale:
      'The ledger takes the IVA out of 1130 on the day of the undo, and creditable IVA is the tax effectively paid on a bill (LIVA art. 5 fr. III, as the CFDI manual of this system carries it; the text of the LIVA is not in this system): after the undo the books show the bill owed again. ' +
      'Counting the undo in its own month changes no month already declared and keeps every month tied to the ledger, the conservative option of ADR-0006. ' +
      'When the application should never have existed, amending the month it counted in (CFF art. 32) is also accepted.',
    whyAsking:
      'A vendor reversal stores no cause, so I cannot tell a transfer that came back from an application that should never have existed. Some firms take the undo out in its own month, as the ledger does; others amend the month the payment counted in.',
    whatIDo:
      'With "undo_month" I take the undone IVA out in the month of the undo. With "payment_month" I count it in no month, and name, in the notice and the tie-out of both months, the amended return the month of the payment needs.',
    ifSkipped: 'I take it out in the month of the undo.',
    priority: 61,
  },
  // MNE-001-1325 (#1776). A CFDI issued after the month of the payment. Read by
  // `readLateInvoiceVat` (accounting/vat-support.ts), only for a bill whose
  // document is dated in a later month.
  {
    key: 'late_invoice_vat_credit',
    textKey: 'late_invoice_vat_credit',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question: 'A vendor\'s CFDI was issued in a month after the bill was paid: is its VAT credited in the month of the payment?',
    impact:
      'Governs the VAT of a paid bill whose CFDI, customs document or foreign receipt is dated in a later month than its payment. Read by vat-support.ts when a payment, an application or the cashing of a cheque would release that VAT, and again by `bill support add`. With "not_credited" the VAT stays in 1135 and no month credits it; the DIOT, the VAT paper and `doctor` name the bill. With "payment_month" it is credited in the month of the payment, and when that month was already declared the return needs a complementary one (CFF art. 32). A document dated in the month of the payment, or before, is always credited in that month, however late it arrives, and a bill with no document credits nothing under either answer. Changing the answer moves nothing by itself: `bill support add <bill>` applies it to a bill that waits. VAT already credited stays.',
    options: [
      { value: 'not_credited', label: 'No month credits it: it stays in 1135, named' },
      { value: 'payment_month', label: 'Credit it in the month of the payment' },
    ],
    defaultValue: 'not_credited',
    defaultRationale:
      'LIVA art. 5o. fr. II asks for a CFDI that states the VAT (an import has its customs document, and a resident abroad with no permanent establishment in Mexico its own receipt: RMF 2026 rules 2.7.1.14 and 12.1.4) and fr. III credits it in the month it was paid, but neither says what happens when the document is issued later, and the sources contradict each other. The Federal Court of Administrative Justice (TFJA) held in IX-J-SS-72 (Revista 21, September 2023), about the tax code of 2016 to 2018, that the CFDI must have been issued in the period of the operation. PRODECON\'s criterion 59/2017 accepts the VAT paid in the month even when the CFDI was issued later; portal.prodecon.gob.mx did not answer, so only its heading was read, through IDC, a secondary source. The default follows the court, the option that never credits VAT the authority may reject (ADR-0006).',
    whyAsking:
      'Crediting that VAT in the month of the payment can be rejected in a review or a refund; not crediting it costs you the VAT of that purchase. If your adviser defends the credit, choose it here.',
    whatIDo:
      'With "not_credited" I leave that VAT in 1135 and name the bill until you decide what to do with it. With "payment_month" I credit it in the month the bill was paid, and I say when that month was already declared.',
    ifSkipped: 'I do not credit it, and I name the bill.',
    priority: 61,
  },
  {
    // Decision review #1507 · An asset sale with its CFDI undone by `asset
    // restore`. The ledger is the same under every answer; the answer decides
    // the IVA paper's month. Reader: `readAssetSaleRestoreIva`
    // (fiscal/asset-sales.ts), which the IVA workpaper calls once for each
    // charged side it builds.
    key: 'asset_sale_restore_iva',
    textKey: 'asset_sale_restore_iva',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'An asset sold with its CFDI is restored with `asset restore` and its CFDI stays valid: in which month does the IVA workpaper take out the VAT of the sale?',
    impact:
      'Governs the charged side of the IVA workpaper after `asset restore` of a sale disposed of with `--cfdi-uuid`; asset-sales.ts reads it once for each charged side the paper builds. ' +
      'Under every answer the ledger reverses the whole disposal entry, its VAT in 2120 included, on the day of the restore, and the CFDI is open again for another disposal. ' +
      'With "keep_caused" the VAT of a CFDI counts once, in the month of its first disposal, and stays there while the CFDI is valid: neither the restore nor a later disposal of the same CFDI moves it. A credit note that restitutes it counts in its own month, and a CFDI cancelled at the SAT leaves in the month of the restore. ' +
      'With "restore_month" the paper follows the ledger: the restore takes the VAT out in its month and a later disposal counts it again. ' +
      'With "sale_month" a restored sale counts in no month: the month of the sale no longer counts it, and a return already filed for it needs a complementary one. ' +
      'Where the paper parts from the ledger, a notice names the asset in that month and the tie-out explains the difference.',
    options: [
      { value: 'keep_caused', label: 'Keep it caused while the CFDI is valid: only its cancellation or a credit note takes it out' },
      { value: 'restore_month', label: 'Take it out in the month of the restore, as the ledger does' },
      { value: 'sale_month', label: 'Count it in no month, and amend the month of the sale' },
    ],
    defaultValue: 'keep_caused',
    defaultRationale:
      'LIVA arts. 1o.-B and 11: the sale is made, and its VAT caused, when the price is collected, and a restore in the books returns no money. ' +
      'LIVA art. 7o.: only a restitution stated in a document that names the original CFDI takes that VAT back, in the return of the month of the restitution. ' +
      'Keeping it caused while the CFDI stays valid never lowers a month without that document, and a later disposal of the same CFDI does not cause it twice, the conservative option of ADR-0006. ' +
      'Taking it out of the month of the sale is also accepted when the sale should never have been booked: a month already declared is then amended, not offset (CFF art. 32).',
    whyAsking:
      'A restore undoes the disposal in the books, not the CFDI: the buyer still holds an invoice with its VAT. Some firms link the CFDI again to the right asset and keep the VAT where it was caused; others take it out in the month of the restore, as the ledger does; others amend the month of the sale.',
    whatIDo:
      'With "keep_caused" I count the VAT of a sale CFDI once, in the month of its first disposal, and take it out only when the CFDI is cancelled or with a credit note. With "restore_month" I take it out in the month of the restore and count it again with the next disposal. With "sale_month" I leave a restored sale out of every month and name, in the month of the sale, the complementary return it needs.',
    ifSkipped: 'I keep the VAT caused while the CFDI is valid.',
    priority: 61,
  },
  {
    // MNE-001-947 (#1079) · The date of the mirror `bill void` posts. The
    // entry is the same under either answer; the answer decides its month.
    // Reader: `voidBill` (ap/bill-service.ts), once for each void.
    key: 'bill_void_mirror_date',
    textKey: 'bill_void_mirror_date',
    category: 'contable',
    question: 'An approved vendor bill is voided: which date does the mirror of its entry carry?',
    impact:
      'Governs `bill void`; bill-service.ts reads it once for each void. Under either answer the mirror takes back every line of the bill\'s entry: the expense, the payable and the IVA parked in 1135. ' +
      'With "void_date" the mirror is dated the day of the void in the entity\'s time zone, as `invoice void` dates its own, so no month already closed or declared moves. ' +
      'With "bill_date" the mirror is dated the day of the bill\'s entry, so the bill\'s month reads as if the bill had never been; when no open period holds that day, the key cfdi_periodo_cerrado decides, and only its answer "periodo_actual" dates the mirror the day of the void: under any other answer the void is refused and nothing is written.',
    options: [
      { value: 'void_date', label: 'The day of the void, as `invoice void` does' },
      { value: 'bill_date', label: 'The day of the bill\'s entry, as if the bill had never been' },
    ],
    defaultValue: 'void_date',
    defaultRationale:
      'A posted entry is corrected by a reversal and never edited (NIF B-1, as migration 041 and the accounting manual of this system carry it), and the reversal is an act of the day it is made. ' +
      'Dating the mirror that day changes no month already closed or declared, the conservative option of ADR-0006. ' +
      'A CFDI can be cancelled until the month the annual return of its year is due (CFF art. 29-A, as the payables manual of this system quotes it), so a cancellation can arrive after the bill\'s month was declared. ' +
      'Reading the cancelled CFDI as never issued and dating the mirror with the bill is also accepted; in a month already declared it takes an amended return (CFF art. 32).',
    whyAsking:
      'When a vendor cancels a CFDI you already approved, some firms take the expense out on the day they learn of it; others take it out of the month it was booked in and amend that month. The entry is the same either way.',
    whatIDo:
      'With "void_date" I date the mirror the day you void the bill. With "bill_date" I date it the day of the bill\'s entry, and when that period is not open I follow cfdi_periodo_cerrado.',
    ifSkipped: 'I date the mirror the day of the void.',
    priority: 62,
  },
  {
    // MNE-001-953 (#1079) · A bill that carries the invoice number of a live bill of
    // the same vendor. Reader: `guardVendorInvoice` (ap/vendor-invoice-guard.ts), for
    // `bill create`, `bill approve`, their REST routes and the inbox.
    key: 'duplicate_vendor_bill',
    textKey: 'duplicate_vendor_bill',
    category: 'contable',
    question: 'A bill carries the folio of a live bill of the same vendor: is it refused, or does it enter with a notice?',
    impact:
      'Governs `bill create`, `bill approve` and their REST routes, and the inbox when a CFDI\'s Serie+Folio is already on a bill of its issuer captured by hand; vendor-invoice-guard.ts reads it once for each bill that meets another. The same folio is the same vendor and the same letters and digits in upper case (F-881, f 881 and F881 are one); a void bill and a bill with no folio are never compared. ' +
      'With "refuse" the bill is not written, or not approved, and the refusal names the other bill. With "warn" it enters, `bill create` and `bill approve` say which bill already carries the folio, and `ap check --check duplicate-bill` lists the pair until one is voided.',
    options: [
      { value: 'refuse', label: 'Refuse it and name the bill that already carries the folio' },
      { value: 'warn', label: 'Let it in with a notice; `ap check` lists the pair' },
    ],
    defaultValue: 'refuse',
    defaultRationale:
      'A liability is a present obligation that comes from a past event (NIF A-1, cap. 50, as the framework manual of this system carries it); a second bill for the same vendor invoice books a payable and an expense that no event is behind, and refusing it before it is written is the conservative option of ADR-0006. ' +
      'Letting it in with a notice is also accepted for a vendor that really reuses its folios; the review then falls to `ap check`.',
    whyAsking:
      'Some vendors number every invoice once, and a repeated folio is a double capture; others restart their numbering or reuse a folio across series, and a firm that buys from them wants the bill to enter and be reviewed.',
    whatIDo:
      'With "refuse" I write nothing and name the bill that already carries the folio. With "warn" I write the bill and tell you which one carries the same folio.',
    ifSkipped: 'I refuse the bill and name the one that already carries its folio.',
    priority: 62,
  },
  {
    // MNE-001-879 (#1069) · Which months an asset is depreciated through
    // before `asset dispose` takes it off the books. The draft is the same
    // under either answer; the answer moves one month between depreciation
    // and the loss. Reader: `disposeAsset` (assets/asset-dispose.ts), once for
    // each disposal.
    key: 'asset_disposal_month_depreciation',
    textKey: 'asset_disposal_month_depreciation',
    category: 'contable',
    question: 'An asset is disposed of during a month: is that month depreciated first?',
    impact:
      'Governs `asset dispose`; asset-dispose.ts reads it once for each disposal. The draft cancels the cost and the accumulated depreciation of the live rows, and books the rest, less any proceeds of a sale, as a loss or a gain. ' +
      'With "through_previous_month" the asset is depreciated through the month before the disposal: a month already posted on or after the disposal month is refused, naming its entry. ' +
      'With "through_disposal_month" the month of the disposal must be posted first (depreciation post), and the loss is one month of depreciation lower. ' +
      'On Mexican books the tax schedule counts the month of the disposal only when the asset leaves on its last day (LISR art. 31, complete months of use).',
    options: [
      { value: 'through_previous_month', label: 'Through the month before the disposal, the mirror of a whole first month' },
      { value: 'through_disposal_month', label: 'Through the month of the disposal, posted first' },
    ],
    defaultValue: 'through_previous_month',
    defaultRationale:
      'NIF C-6 depreciates an asset from the moment it is available for use, as the registry manual of this system carries it, and convencion_primer_mes "mes_completo" charges that first month whole. ' +
      'Leaving out the month the asset leaves is the mirror of that convention: no month is depreciated twice and nothing is depreciated past the day the asset was held, the conservative option of ADR-0006. ' +
      'Either way the result of the disposal is what was received less the book value (IAS 16, as the IFRS manual of this system carries it); depreciating the month of the disposal first is also accepted.',
    whyAsking:
      'When an asset leaves in the middle of a month, some firms charge that month as depreciation before taking it off the books; others stop at the month before. The total charged to results is the same; the split between depreciation and the loss is not.',
    whatIDo:
      'With "through_previous_month" I cancel what was depreciated through the month before the disposal. With "through_disposal_month" I ask for that month to be posted first and cancel it too.',
    ifSkipped: 'I depreciate through the month before the disposal.',
    priority: 64,
  },
  {
    // MNE-001-909 (#1075, the standards review of 27 Nov 2026, finding V-4).
    // The IVA workpaper credited the whole IVA of a paid bill in the month of
    // its payment, the part the entity withholds and remits included. LIVA
    // art. 5o. fr. IV credits that part in the monthly return after the one
    // that remitted it: one paper, the one of the month after. Reader: `readWithheldVatCreditMonth`
    // (accounting/withheld-vat-parking.ts), once for each month the paper or the DIOT builds.
    // MNE-001-1307 (#1534): the law leaves no second month, so `payment_month` is retired. The RLIVA (art. 22-B)
    // and the RMF 2026 (rule 4.1.4) repeat the wait for returns of two and three months, and LIVA art. 1o.-A
    // fr. IV, whose importers could credit it at once, was repealed (DOF 11-12-2013).
    key: 'withheld_vat_credit_month',
    textKey: 'withheld_vat_credit_month',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'A vendor\'s bill carries IVA the entity withholds and remits (LIVA art. 1o.-A): in which month does the IVA workpaper credit that withheld IVA?',
    impact:
      'Governs the creditable IVA of the IVA workpaper for a bill whose CFDI withholds IVA; its reader is in withheld-vat-parking.ts, and the paper asks it once for each month it builds. ' +
      'The month of the payment credits only the IVA paid to the vendor, and the withheld part is credited in the paper of the following month, and in no other, up to what the withholdings return recorded for the month says was remitted (`filing record --form withholdings`); with nothing recorded, a person may state the remittance on that paper (`--withheld-vat-remitted`, the month it was withheld in and the acuse of the return that remitted it), and without either it is credited in no month, and that paper names it. ' +
      'The ledger does the same on each payment: the entry parks the withheld IVA in an account of its own (role iva_retenido_por_acreditar, 1137). ' +
      'This key had a second option, "payment_month", which credited the whole IVA with the payment. The law does not allow it, so it is no longer offered: an answer that says it is read as "after_remittance", and the paper, the DIOT and `doctor` name the months it credited early. What was posted then keeps its entry, and the tie-out names what it left in the other account. ' +
      'The DIOT follows it: the month of the payment declares the withheld IVA apart and not as creditable, and the following month declares it as creditable when its remittance is recorded; a payment the ledger credited whole stays whole in its month.',
    options: [
      { value: 'after_remittance', label: 'Credit it in the return after the one that remitted it' },
    ],
    retiredOptions: [
      { retired: 'payment_month', readAs: 'after_remittance', refusal: 'error.VALIDATION_ERROR.policy.withheld_vat_payment_month' },
    ],
    defaultValue: 'after_remittance',
    defaultRationale:
      'LIVA art. 5o. fr. IV, as the payables manual of this system carries it from the official text: the IVA withheld and remitted may be credited in the monthly return following the one in which the withholding was remitted. ' +
      'It is the only answer the law allows, and so the only one offered (ADR-0006).',
    whyAsking:
      'The law credits withheld IVA only after it is remitted. I read that remittance from the withholdings return a person recorded, or from what a person states with its acuse.',
    whatIDo:
      'I leave the withheld IVA out of the month of the payment and credit it in the paper of the following month, up to what its recorded remittance covers.',
    ifSkipped: 'I credit it only in the paper of the following month, once its remittance is recorded or stated there.',
    priority: 63,
  },
  {
    // MNE-001-915 (#308, #1321 part 1). `filing post --form iva` proposes the
    // month's IVA determination as a draft; this key dates it. Reader:
    // `readTaxSettlementEntryDate` (fiscal/iva-settlement.ts), once per draft.
    key: 'tax_settlement_entry_date',
    textKey: 'tax_settlement_entry_date',
    jurisdictions: MEXICO_ONLY,
    category: 'fiscal',
    question:
      'The month\'s IVA determination entry settles the IVA charged against the IVA creditable into the IVA payable or the balance in favour: on what day is it dated?',
    impact:
      'Governs the date of the draft `filing post --form iva` proposes; iva-settlement.ts reads it once for each draft. With "month_end" the entry is dated the last day of the month the return covers, so the payable or the balance in favour is in that month\'s balance sheet. With "filing_date" it is dated the day the return in force for the month was filed, as `filing record` recorded it, and the draft is refused while no return is recorded. Under either answer a person posts the draft from mnemosine review, and the IVA workpaper leaves the entry out of its tie-outs.',
    options: [
      { value: 'month_end', label: 'On the last day of the month the return covers' },
      { value: 'filing_date', label: 'On the day the month\'s return was filed' },
    ],
    defaultValue: 'month_end',
    defaultRationale:
      'NIF A-1, cap. 20 (accrual), as the framework manual of this system carries it: the effects of a transaction are recognised when they occur. The IVA is computed per calendar month (LIVA art. 5o.-D, as the registry manual of this system carries it from the official text), so what the month leaves payable or in favour belongs to that month, though its return is filed by the 17th of the next. Dating it at the month\'s end shows the month\'s balance sheet what it owes, the conservative option of ADR-0006. Dating it on the filing day is what a firm that books the tax with its return does, and stays for the firm that decides it.',
    whyAsking:
      'Some firms book the month\'s IVA at the month\'s end and others when its return is filed. The figures are the same; the month whose balance sheet shows them is not.',
    whatIDo:
      'With "month_end" I date the draft the last day of the month. With "filing_date" I date it the day the return recorded for the month was filed, and refuse it while none is recorded.',
    ifSkipped: 'I date it the last day of the month.',
    priority: 62,
  },
  {
    // MNE-001-979 (#1084, the norms review of 27 Nov 2026, finding G39). An
    // approved US run books its Form 941 tax with a deposit date, and that date
    // depends on the entity's deposit schedule. The law decides the schedule by
    // a lookback this system does not compute yet (MNE-001-338), so the firm
    // states it. Reader: `accrueUsLiabilities` (payroll/usa/us-employer-liability.ts),
    // once for each approved run with US paychecks.
    key: 'us_federal_deposit_schedule',
    textKey: 'us_federal_deposit_schedule',
    jurisdictions: UNITED_STATES_ONLY,
    category: 'fiscal',
    question: 'Is the entity a monthly or a semiweekly depositor of its Form 941 taxes this year?',
    impact:
      'Governs the due date of the 941_federal row an approved US run books in employer_tax_liabilities; us-employer-liability.ts reads it once for each approved run with US paychecks. ' +
      'With "semiweekly" the taxes of a Wednesday, Thursday or Friday payday are due the following Wednesday, and those of a Saturday to Tuesday payday the following Friday. ' +
      'With "monthly" the taxes of every payday of a month are due the 15th of the following month. ' +
      'Under either answer $100,000 accumulated on a day of a deposit period is due the next business day, and a monthly depositor that reaches it is treated as semiweekly through the end of the following year. ' +
      'FUTA and the state taxes do not read this key.',
    options: [
      { value: 'semiweekly', label: 'Semiweekly: more than $50,000 of Form 941 taxes in the lookback period' },
      { value: 'monthly', label: 'Monthly: $50,000 or less in the lookback period' },
    ],
    defaultValue: 'semiweekly',
    defaultRationale:
      'IRS Publication 15, section 11, as payroll.md of this system quotes it: the schedule is decided before each year by the Form 941 taxes of the lookback period, July 1 to June 30, monthly for $50,000 or less and semiweekly for more. ' +
      'This system does not compute the lookback yet, and the semiweekly date is never later than the monthly one for the same payday, so a deposit made by it is never late: the conservative option of ADR-0006. ' +
      'A firm whose lookback was $50,000 or less, or a new employer in its first year, answers "monthly".',
    whyAsking:
      'Whether a payday\'s taxes are due within days or by the 15th of next month depends on what the entity reported in its lookback period, which I do not compute yet.',
    whatIDo:
      'With "semiweekly" I date the 941 deposit of each payday the following Wednesday or Friday. With "monthly" I date it the 15th of the following month.',
    ifSkipped: 'I date it as a semiweekly depositor, the earlier date.',
    priority: 64,
  },
  {
    // MNE-001-977 (#91, the norms review of 27 Nov 2026, finding G05). A US bonus
    // or commission withholds its federal income tax by IRS Publication 15, section
    // 7: a flat 22 % or the aggregate method is the employer's choice; the
    // mandatory cases (no income tax withheld from regular wages, the excess over
    // $1,000,000) are law and not asked. Reader: `readUsSupplementalWageMethod`
    // (payroll/usa/federal/supplemental-wages.ts), once for each run with a US
    // paycheck that has supplemental wages.
    key: 'us_supplemental_wage_method',
    textKey: 'us_supplemental_wage_method',
    jurisdictions: UNITED_STATES_ONLY,
    category: 'fiscal',
    question: 'How does the entity withhold federal income tax on supplemental wages, such as a bonus or a commission?',
    impact:
      'Governs the federal income tax of a US paycheck with supplemental wages: a line marked is_supplemental, or any line of a bonus run; supplemental-wages.ts reads it once for each run with such a paycheck. ' +
      'With "flat_rate" the supplemental wages are withheld at the optional flat rate of IRS Publication 15, section 7 (22 % in 2024, 2025 and 2026), and the regular wages of the same paycheck by Worksheet 1A. ' +
      'With "aggregate" they are added to the regular wages paid with them or, paid apart, to the last regular wages and the supplemental wages paid since; the tax is figured on the total and what those wages already withheld is subtracted. ' +
      'Under either answer the aggregate method applies when no income tax was withheld from the worker\'s regular wages this year or last, and the supplemental wages over $1,000,000 in the calendar year are withheld at the mandatory rate (37 %). ' +
      'The state income tax does not read this key.',
    options: [
      { value: 'flat_rate', label: 'Optional flat rate: 22 % of the supplemental wages (Publication 15, section 7, method 1a)' },
      { value: 'aggregate', label: 'Aggregate: added to the regular wages, less the tax already withheld (method 1b)' },
    ],
    defaultValue: 'flat_rate',
    defaultRationale:
      'IRS Publication 15, section 7, as payroll.md of this system quotes it: a supplemental payment identified separately may be withheld at a flat 22 % («no other percentage allowed») or by adding it to the regular wages (method 1b), and only by method 1b when no income tax was withheld from the regular wages in the current or preceding calendar year. ' +
      'This system checks that condition itself and applies method 1b where the law requires it, so "flat_rate" is used only where Publication 15 allows it. ' +
      'Between the two, the flat rate withholds no less in the common case: the aggregate method figures the tax as if the bonus were paid every period, so for a worker whose wages and bonus stay within the 22 % bracket it withholds less (a single worker paid 2,000.00 biweekly in 2026: a 5,000.00 bonus withholds 1,100.00 flat against 1,090.54 aggregated, and a 1,000.00 bonus 220.00 against 164.23). ' +
      'That is the conservative option of ADR-0006. ' +
      'A firm whose workers earn above the 24 % bracket, where the aggregate method withholds more, answers "aggregate".',
    whyAsking:
      'Publication 15 lets the employer choose how to withhold on a bonus paid separately, and the two methods withhold different amounts.',
    whatIDo:
      'With "flat_rate" the paycheck withholds 22 % of the supplemental wages. With "aggregate" I add them to the regular wages, figure the tax on the total and subtract what was already withheld.',
    ifSkipped: 'The paycheck withholds the flat 22 %, or by the aggregate method where the law requires it.',
    priority: 65,
  },
  {
    // MNE-001-981 (#1084, part 2; the norms review of 27 Nov 2026, findings
    // G16 and G17). A state with a balance of federal advances reduces the FUTA
    // credit (IRC §3302(c)(2)); the year's rate comes out in November. Whether
    // each run books it at the last known rate or the year end books it is the
    // firm's. Reader: `creditReductionRateToAccrue`
    // (payroll/usa/federal/futa-credit-reduction.ts), once for each pay run.
    key: 'us_futa_credit_reduction_accrual',
    textKey: 'us_futa_credit_reduction_accrual',
    jurisdictions: UNITED_STATES_ONLY,
    category: 'fiscal',
    question: 'When does a pay run book the FUTA credit reduction of a state that owes federal advances?',
    impact:
      'Governs the FUTA a US paycheck charges in a credit reduction state; futa-credit-reduction.ts reads it once for each pay run with a US paycheck in a work state. ' +
      'With "each_run_at_last_known_rate" each paycheck charges the rate after the maximum credit plus the work state\'s credit reduction in legal_parameters on the pay date, the last one known, and the FUTA liability and its entry carry it. ' +
      'With "at_year_end" each paycheck charges the rate after the maximum credit only, and the Form 940 names the credit reduction left to book. ' +
      'Line 11 and Schedule A of the Form 940 always use the year\'s official rate.',
    options: [
      { value: 'each_run_at_last_known_rate', label: 'With each pay run, at the last known rate of the work state' },
      { value: 'at_year_end', label: 'At the year end, when the year\'s rate is published' },
    ],
    defaultValue: 'each_run_at_last_known_rate',
    defaultRationale:
      'IRC §3302(c)(2) reduces the FUTA credit of an employer paying wages in a state with a balance of federal advances, and the Schedule A (Form 940) of each year prints the rate, which the Department of Labor sets in November. ' +
      'Booking it with each run at the last known rate recognizes the larger liability earlier, the conservative option of ADR-0006; the Instructions for Form 940 let the extra liability be deposited during the year, though it is due with the fourth quarter. ' +
      'A firm that books it when the year\'s rate is published answers "at_year_end".',
    whyAsking:
      'The year\'s credit reduction rate is published in November, after most of the year\'s pay runs: whether each run books it at the last known rate or the year end books it all is the firm\'s choice.',
    whatIDo:
      'With "each_run_at_last_known_rate" I add the work state\'s last known credit reduction to each paycheck\'s FUTA. With "at_year_end" I charge the rate after the maximum credit only, and the Form 940 names what is left to book.',
    ifSkipped: 'I add it to each paycheck\'s FUTA at the last known rate, the larger liability first.',
    priority: 64,
  },
  {
    // #242. "Today" was the UTC day: from 18:00 to midnight in Mexico City it
    // is already tomorrow, and a credit note without --date was persisted with
    // the next day's date, folio series and period. Which zone the books live
    // in is the firm's answer (owner's decision, 2026-09-26), and an entity can
    // carry its own row (Tijuana, Cancún, Sonora). Its reader is `todayFor`.
    key: TIME_ZONE_POLICY_KEY,
    textKey: 'time_zone',
    category: 'operativa',
    question: 'In which time zone does "today" fall for these books?',
    impact:
      'Every date the system fills in by itself — a credit note created without --date, for one — ' +
      'is the calendar day in this zone at that moment. At 20:00 in Mexico City it is already the ' +
      'next day in UTC; a date taken from UTC lands the document in the next day, and on the last ' +
      'day of a month in the next period and folio series.',
    options: [
      { value: 'America/Mexico_City', label: 'Central Mexico (UTC−6 all year)' },
      { value: 'America/Tijuana', label: 'Baja California (follows US daylight saving)' },
      { value: 'America/Cancun', label: 'Quintana Roo (UTC−5 all year)' },
      { value: 'America/Hermosillo', label: 'Sonora (UTC−7 all year)' },
    ],
    typedAs: 'time_zone',
    defaultValue: 'America/Mexico_City',
    defaultRationale:
      'Most Mexican books keep central time, which has no daylight saving since 2022. Any IANA zone ' +
      'is accepted; one the runtime does not know is refused, because a misspelt zone would ' +
      'otherwise fall back to some other clock without saying so.',
    whyAsking:
      'The server clock runs in UTC. Whether the day a document is dated is Mexico City\'s, ' +
      'Tijuana\'s or Cancún\'s is a fact about your books that I cannot guess.',
    whatIDo: 'I take the calendar day in this zone whenever a date is not given to me.',
    ifSkipped: 'I use Mexico City\'s day.',
    priority: 30,
  },

];


/**
 * Keys the panel asked and the law answers (ADR-0006, amendment of 23 December
 * 2026). Their rows stay as history: nothing reads, lists or takes them.
 * The state laws cause the payroll tax at the payment (MNE-001-1351).
 */
const RETIRED_POLICY_KEYS: ReadonlySet<string> = new Set(['isn_momento_de_causacion']);

export function isRetiredPolicy(key: string): boolean {
  return RETIRED_POLICY_KEYS.has(key);
}

/** Whether a stored row is a question of `jurisdiction`: an orphan row still is, a retired key is not. */
export function isPolicyShown(key: string, jurisdiction: JurisdictionCode | null | undefined): boolean {
  const spec = getPolicySpec(key);
  return spec ? policyAppliesIn(spec, jurisdiction) : !isRetiredPolicy(key);
}

export function getPolicySpec(key: string): PolicySpec | undefined {
  return POLICY_CATALOG.find((p) => p.key === key);
}
