import Decimal from 'decimal.js';
import { query, withTransaction, currentTenant } from '../../database/connection.js';
import { getPolicy } from '../policy/policy-service.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { createJournalEntry, attestEntryAsync, reverseWithinTransaction } from './posting.js';
import { runLedgerChecks } from './ledger-checks.js';
import { listPaymentsAwaitingRep, watchedAtClose } from './rep-expected.js';
import { FIXED_ASSET_ACCOUNT_SQL } from '../xml-ingestion/expense-line-account.js';
import { checkMappingCoverageDetallada } from './account-service.js';
import { arReconcile } from '../ar/ar-controls.js';
import { apReconcile } from '../ap/ap-controls.js';
import { reconcileInventory, type InventoryReconciliation } from '../inventory/reconcile.js';
import { censusGapPolicy, gapsOf, reconcileCensus, severityOfCensusGap, type CensusReconciliation, type Direction } from '../sat-census/reconcile.js';
import { entityScope } from '../../database/scope.js';
import { censusWithholdingLayout, describeWithholdingPlan, needsSync } from './withholding-accounts.js';
import { censusRiskPremiumOfNextPeriod, riskPremiumCommand } from '../payroll/mx/risk-premium-of-next-period.js';
import {
  deferredRevenueBacking,
  revisionDeAmortizacionAlCierre,
  type DeferredRevenueBacking,
  type RevisionDeCierre,
} from '../accruals/prepaid-service.js';
import {
  NAMED_IN_NOTE, assetsOutOfUseNote, heldAtCloseSql, metodoDeLaBase, reversedMonthsAtClose, unitsOfProductionNote,
  type BaseDepreciacion,
} from '../assets/depreciation.js';
import { scheduleStartSql } from '../assets/tax-months.js';
import { queryAccumulatedBalances } from '../reporting/report-service.js';
import { reconcileAssetRegister, type RegisterTie } from '../assets/asset-reconcile.js';
import { DEFAULT_FUNCTIONAL_CURRENCY, atMinorUnit, minorUnitDecimals } from '../fx/conversion.js';
import { functionalCurrencyOf } from './moneda-origen.js';
import { unrevaluedBalancesAtClose, type UnrevaluedBalance } from './fx-revaluation.js';
import { planMonthlyProvisions, type ProvisionPlan } from '../accruals/provisions-run.js';
import { BENEFIT_PAYMENT_POLICY } from '../payroll/common/benefit-payment.js';
import { inventoryWithoutOutflow, type InventoryWithoutOutflow } from '../inventory/year-end-count-link.js';
import { missingYearCloseAttestations, SOURCE_OF_ATTESTATION, type YearCloseAttestationKind } from './year-close-attestations.js';
import { sqlFiscalJurisdiction, sqlKeepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import { AccountingError, NotFoundError, textIn, type KeyedText } from '../../utils/errors.js';
import type { Language, TranslationKey } from '../../i18n/index.js';
import { logger } from '../../utils/logger.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { DepreciationMethod, FiscalPeriodStatus } from '../../types/index.js';
import type { FiscalPeriod, FixedAsset, JournalEntry, JournalEntryType } from '../../types/index.js';

/** MNE-001-881 · An owing asset with units of production on either book, as the box reads it. */
type UnitsCandidate = Pick<
  FixedAsset,
  'asset_number' | 'asset_name' | 'depreciation_method' | 'book_depreciation_method' | 'tax_depreciation_method'
>;

/**
 * EL ORIGEN QUE A LOS ASIENTOS DE CIERRE LES FALTABA.
 *
 * Nacían con `source_type` NULO, que en este libro significa exactamente una
 * cosa: «alguien redactó esta póliza a mano». No es el caso — el contenido lo
 * calcula el barrido a partir de los saldos y nadie lo elige— y la
 * consecuencia era que el maker-checker (`autorizarPosteo`, posting.ts) los
 * tomaría por manuales y bloquearía el cierre de ejercicio en cuanto un
 * despacho pusiera `segregacion_de_funciones` en 'exigir'.
 *
 * Se marca el origen en vez de eximirlos por `entry_type`, porque
 * `entry_type` viajaba en el cuerpo de `POST /v1/journal-entries` (el enum
 * admitía 'closing') y eximir por él devolvería la misma bandera JSON que este
 * tramo cierra. `source_type` sólo lo pone el motor. MNE-001-643: the REST
 * body takes only the manual types now, and `allow_manual_entries` exempts by
 * this origin too (engine-origin.ts).
 */
const ORIGEN_CIERRE = 'period_close';

// ============================================================
// EL CHECKLIST DEL CIERRE — casillas con NOMBRE ESTABLE
//
// Cada casilla lleva un `codigo` kebab-case además de su `item` en prosa:
// `closing check --check <codigo>`, `closing explain <codigo>` y cualquier
// script filtran por el código sin parsear inglés. La prosa puede afinarse;
// el código, una vez publicado, no cambia — es el contrato.
//
// La lista es también el REGISTRO de verificaciones que el catálogo pide
// para `closing check` (sin valor, `--check` imprime estos nombres).
// ============================================================

export const CLOSE_CHECK_CODES = [
  'previous-period-closed',
  'entries-posted',
  'bank-reconciled',
  'bank-variance-frozen',
  'bank-items-overdue',
  'bank-lines-unexplained',
  'invoices-reviewed',
  'fees-without-withholding',
  'depreciation-posted',
  'prepaid-amortized',
  'deferred-revenue-recognized',
  'benefits-accrued',
  'fx-revalued',
  'trial-balance',
  'ledger-integrity',
  'rep-parked',
  'rep-missing',
  'sat-agrupador-missing',
  'ar-subledger-delta',
  'ap-subledger-delta',
  'inventory-subledger-delta',
  'asset-register-delta',
  'withholding-accounts-layout',
  'risk-premium-missing',
  'sat-census-missing',
  'year-months-sealed',
  'year-months-revalued-accrued',
  'year-attestations-signed',
  'inventory-outflow-recorded',
] as const;
export type CloseCheckCode = (typeof CLOSE_CHECK_CODES)[number];

/**
 * MNE-001-995 · The boxes that look at a duty of Mexican tax law. An entity
 * that keeps no Mexican books (`keepsMexicanBooks`) has none of them: the
 * checklist neither asks nor lists them, and `closing explain` says so.
 */
export const MEXICAN_CLOSE_CHECKS: ReadonlySet<string> = new Set<CloseCheckCode>([
  'fees-without-withholding',
  'rep-parked',
  'rep-missing',
  'sat-agrupador-missing',
  'withholding-accounts-layout',
  'sat-census-missing',
]);

/**
 * La prosa de cada casilla, UNA vez. Los textos existentes se conservan
 * literales: hay pruebas y renderizadores que los buscan por `item`.
 */
export const CLOSE_CHECK_ITEMS: Readonly<Record<CloseCheckCode, string>> = {
  'previous-period-closed': 'Previous period closed',
  'entries-posted': 'All journal entries posted',
  'bank-reconciled': 'Bank reconciliations complete',
  'bank-variance-frozen': 'Reconciliation variance frozen at zero',
  'bank-items-overdue': 'Reconciling items within their expected dates',
  'bank-lines-unexplained': 'Bank statement lines explained',
  'invoices-reviewed': 'All invoices reviewed',
  'fees-without-withholding': 'Professional fees received carry their ISR withholding',
  'depreciation-posted': 'Depreciation calculated and posted',
  'prepaid-amortized': 'Prepaid expenses amortized for the period',
  'deferred-revenue-recognized': 'Deferred revenue recognized and backed for the period',
  'benefits-accrued': 'Employee benefits accrued for the period',
  'fx-revalued': 'Foreign-currency balances revalued at the closing rate',
  'trial-balance': 'Trial balance balanced',
  'ledger-integrity': 'Ledger passes its blocking checks',
  'rep-parked': 'Parked payment receipts (REP) resolved',
  'rep-missing': 'Payments in period have their REP',
  'sat-agrupador-missing': 'Accounts with movement have their SAT grouping code',
  'ar-subledger-delta': 'Receivables subledger agrees with its control account',
  'ap-subledger-delta': 'Payables subledger agrees with its control account',
  'inventory-subledger-delta': 'Inventory subledger agrees with its control account',
  'asset-register-delta': 'Fixed-asset register agrees with its control accounts',
  'withholding-accounts-layout': 'Withholding roles follow the withholding accounts layout',
  'risk-premium-missing': 'The next pay period has its work-risk premium recorded',
  'sat-census-missing': 'Every CFDI the SAT lists for the period is in the books',
  'year-months-sealed': 'Every other period of the fiscal year is hard-closed',
  'year-months-revalued-accrued': 'Every month of the fiscal year has its revaluation and its benefit accrual',
  'year-attestations-signed': 'Going concern, subsequent events and inflationary environment attested',
  'inventory-outflow-recorded': 'Inventory purchased in the fiscal year has a cost of sales',
};

export type CloseCheckSeverity = 'blocking' | 'warning';

/**
 * MNE-001-796 · One part of what a box found. A key where the finding can
 * refuse the close, so that the refusal reads in its reader's language; prose
 * where it only warns, or where another service wrote it.
 */
export type ClosePart = string | KeyedText;

/** The boxes whose finding opens with their title, and the key of that title. */
const BOX_TITLES = {
  'prepaid-amortized': 'accounting.close.box.prepaid_amortized',
  'deferred-revenue-recognized': 'accounting.close.box.deferred_revenue_recognized',
  'benefits-accrued': 'accounting.close.box.benefits_accrued',
  'fx-revalued': 'accounting.close.box.fx_revalued',
  'ar-subledger-delta': 'accounting.close.box.ar_subledger_delta',
  'ap-subledger-delta': 'accounting.close.box.ap_subledger_delta',
  'sat-census-missing': 'accounting.close.box.sat_census_missing',
  'year-months-revalued-accrued': 'accounting.close.box.year_months_revalued_accrued',
  'year-attestations-signed': 'accounting.close.box.year_attestations_signed',
} as const satisfies Partial<Record<CloseCheckCode, TranslationKey>>;

/** «Title: part; part», the finding of a box that opens with its title. */
export function boxFinding(code: keyof typeof BOX_TITLES, parts: readonly ClosePart[]): KeyedText {
  return {
    key: 'accounting.close.finding.box',
    lists: { title: { join: '', items: [{ key: BOX_TITLES[code] }] }, parts: { join: '; ', items: parts } },
  };
}

/** The parts as the box keeps them: the checklist is stored with the period, so it stays in English. */
function boxDetails(parts: readonly ClosePart[]): string | undefined {
  return parts.length > 0 ? parts.map((part) => textIn(part, 'en')).join('; ') : undefined;
}

/**
 * Qué peso tiene una línea de banco sin explicar al cierre, según el panel.
 *
 * SOLO el literal 'bloquear_cierre' bloquea: 'partida_conciliatoria' y
 * 'suspenso' dicen «arrástrala» o «apárcala», así que si al cierre sigue sin
 * explicar es trabajo incompleto que se AVISA con su remedio — y un valor
 * desconocido del panel también avisa, por el mismo criterio defensivo de
 * rep_faltante_*: un valor raro no puede congelar el cierre de un despacho.
 */
export function severidadDeLineaSinPartida(valorDelPanel: string): CloseCheckSeverity {
  return valorDelPanel === 'bloquear_cierre' ? 'blocking' : 'warning';
}

/**
 * Qué peso tiene, al cierre, una cuenta movida sin código agrupador del SAT.
 *
 * SOLO el literal 'bloquear' bloquea. 'avisar' —el defecto del panel— y
 * cualquier valor que no sea ninguno de los dos avisan, por el mismo criterio
 * defensivo de rep_faltante_* y de la línea de banco sin partida: un valor raro
 * del panel no puede congelar el cierre de un despacho. Y el defecto avisa
 * porque cerrar el mes y presentarlo ante el SAT son dos plazos distintos: la
 * cuenta sin mapear rompe el segundo, no el primero.
 */
export function severidadDelAgrupadorFaltante(valorDelPanel: string): CloseCheckSeverity {
  return valorDelPanel === 'bloquear' ? 'blocking' : 'warning';
}

/**
 * MNE-001-129 (#128). The weight of a missing accrual run at close, as
 * `depreciacion_faltante_al_cierre` and `amortizacion_faltante_al_cierre`
 * answer it. Only the literal 'bloquear' blocks; 'avisar' (the default of
 * both) and any odd value warn, by the same defensive rule as the other
 * policy-governed boxes: an odd panel value cannot freeze a firm's close.
 */
export function severityOfMissingAccrual(policyValue: string): CloseCheckSeverity {
  return policyValue === 'bloquear' ? 'blocking' : 'warning';
}

/**
 * MNE-001-957 (#1068). The weight of a close run's step that nobody ran:
 * `fx_revaluation_missing_at_close` and `benefit_accrual_missing_at_close`
 * answer it. Only the literal 'warn' warns; any other value falls on the
 * default, which blocks, and says so (as `yearSealNeedsSealedMonths`).
 */
export function severityOfMissingCloseStep(policyKey: string, policyValue: string): CloseCheckSeverity {
  if (policyValue === 'warn') return 'warning';
  if (policyValue !== 'block') avisarValorDesconocido(policyKey, policyValue, 'block');
  return 'blocking';
}

/** How many balances or workers a box names before summing up the rest with «+N». */
const NAMED_IN_A_BOX = 5;

/**
 * MNE-001-950 (#1068). The `previous-period-closed` box, apart and without a
 * database: red while a period that starts before this one is not
 * soft_close, hard_close or locked, naming the oldest. Its weight is
 * `previous_period_open_at_close`'s; `block` by default.
 */
export function previousPeriodClosedBox(
  oldestOpen: { period_name: string; status: string } | undefined,
  policyValue: string,
  language: Language = 'es'
): PeriodCloseChecklistItem {
  return {
    codigo: 'previous-period-closed',
    item: CLOSE_CHECK_ITEMS['previous-period-closed'],
    is_complete: !oldestOpen,
    severity: severityOfMissingCloseStep('previous_period_open_at_close', policyValue),
    details: oldestOpen
      ? textIn({ key: 'accounting.close.detail.previous_period_open', params: { period: oldestOpen.period_name, status: oldestOpen.status } }, language)
      : undefined,
  };
}

/**
 * MNE-001-950 (#1068). The `bank-reconciled` box, apart and without a
 * database: red while an active bank account has no balanced, approved or
 * posted session covering the period, naming each. Its weight is
 * `bank_reconciliation_missing_at_close`'s; `block` by default. An entity with
 * no bank account is never blocked: the box stays unticked and says it could
 * not verify, as a warning under either answer.
 */
export function bankReconciledBox(
  bankAccounts: number,
  unreconciled: readonly string[],
  policyValue: string,
  language: Language = 'es'
): PeriodCloseChecklistItem {
  const named = unreconciled.slice(0, NAMED_IN_A_BOX).join('; ');
  const more = unreconciled.length > NAMED_IN_A_BOX ? ` (+${unreconciled.length - NAMED_IN_A_BOX})` : '';
  return {
    codigo: 'bank-reconciled',
    item: CLOSE_CHECK_ITEMS['bank-reconciled'],
    // `bankAccounts > 0` is not decoration: zero bank accounts used to tick
    // «complete» by vacuity. Checked-and-fine and nothing-to-check differ.
    is_complete: bankAccounts > 0 && unreconciled.length === 0,
    severity:
      bankAccounts === 0 ? 'warning' : severityOfMissingCloseStep('bank_reconciliation_missing_at_close', policyValue),
    details:
      bankAccounts === 0
        ? textIn({ key: 'accounting.close.detail.no_bank_account' }, language)
        : unreconciled.length > 0
          ? `${unreconciled.length} accounts not reconciled: ${named}${more}`
          : undefined,
  };
}

/**
 * MNE-001-957. The `fx-revalued` box, apart and without a database: red
 * while a foreign balance stands at the period's end with no live run of
 * `closing fx revalue` (NIF B-15: monetary items at the closing rate). An
 * entity with nothing in a foreign currency sees it green.
 */
export function fxRevaluedBox(unrevalued: readonly UnrevaluedBalance[], policyValue: string, periodEnd: string): PeriodCloseChecklistItem {
  return {
    codigo: 'fx-revalued',
    item: CLOSE_CHECK_ITEMS['fx-revalued'],
    is_complete: unrevalued.length === 0,
    severity: severityOfMissingCloseStep('fx_revaluation_missing_at_close', policyValue),
    details: boxDetails(fxRevaluedParts(unrevalued, periodEnd)),
  };
}

export function fxRevaluedParts(unrevalued: readonly UnrevaluedBalance[], periodEnd: string): ClosePart[] {
  if (unrevalued.length === 0) return [];
  const balances = unrevalued.slice(0, NAMED_IN_A_BOX).map((b): KeyedText => ({
    key: 'accounting.close.part.fx_balance',
    params: { account: b.accountCode, currency: b.currency, amount: b.foreignBalance, book: b.bookBalance, rate: b.rate || 'none' },
  }));
  return [{
    key: 'accounting.close.part.fx_not_revalued',
    params: { count: unrevalued.length, date: periodEnd, more: Math.max(0, unrevalued.length - NAMED_IN_A_BOX) },
    lists: { balances: { join: '; ', items: balances } },
  }];
}

/**
 * MNE-001-957. The `benefits-accrued` box, apart and without a database: red
 * while the month's accrual plan (the one `payroll accrue` and the close run
 * post) still has a worker to accrue, or a worker whose record stops it (NIF
 * D-3: aguinaldo, vacations and their premium accrue month by month). An
 * entity without employees sees it green. `plan` is null for a firm that
 * answered `expense_on_payment` to `benefit_payment_against_provision`: the
 * panel already says it does not accrue, so nothing is owed and the box says
 * why instead of asking twice.
 */
export function benefitsAccruedBox(
  plan: Pick<ProvisionPlan, 'rows' | 'errors' | 'total' | 'periodo'> | null,
  policyValue: string,
  language: Language = 'es'
): PeriodCloseChecklistItem {
  const severity = severityOfMissingCloseStep('benefit_accrual_missing_at_close', policyValue);
  if (plan === null) {
    return {
      codigo: 'benefits-accrued',
      item: CLOSE_CHECK_ITEMS['benefits-accrued'],
      is_complete: true,
      severity,
      details: 'the firm expenses these benefits when paid (benefit_payment_against_provision = expense_on_payment): nothing accrues',
    };
  }
  const parts = benefitsAccruedParts(plan, language);
  return {
    codigo: 'benefits-accrued',
    item: CLOSE_CHECK_ITEMS['benefits-accrued'],
    is_complete: parts.length === 0,
    severity,
    details: boxDetails(parts),
  };
}

/**
 * `errors` are the accrual plan's own sentences, by key, and read in the
 * language of their frame: that is the refusal. The checklist keeps its frames
 * in English and has always kept these sentences as the plan wrote them, in
 * Spanish: `listedIn` fixes the language they are listed in (MNE-001-733).
 */
export function benefitsAccruedParts(
  plan: Pick<ProvisionPlan, 'rows' | 'errors' | 'total' | 'periodo'> | null,
  listedIn?: Language
): ClosePart[] {
  const parts: ClosePart[] = [];
  if (plan && plan.rows.length > 0) {
    parts.push({
      key: 'accounting.close.part.benefits_to_accrue',
      params: { count: plan.rows.length, period: plan.periodo.nombre, total: plan.total },
    });
  }
  if (plan && plan.errors.length > 0) {
    parts.push({
      key: 'accounting.close.part.benefits_stopped',
      params: { count: plan.errors.length },
      lists: {
        errors: {
          join: '; ',
          items: plan.errors.slice(0, NAMED_IN_A_BOX).map((e) => (listedIn === undefined ? e : textIn(e, listedIn))),
        },
      },
    });
  }
  return parts;
}

export interface PeriodCloseChecklistItem {
  /** Nombre estable kebab-case; el contrato de `closing check|explain`. */
  codigo: CloseCheckCode;
  item: string;
  is_complete: boolean;
  /**
   * El peso de la casilla EN SU ESTADO ACTUAL: las gobernadas por política se
   * resuelven contra el panel al evaluar. Incompleta y 'blocking' detiene el
   * cierre; incompleta y 'warning' sólo avisa. En una casilla completa el
   * campo dice qué pasaría si dejara de estarlo.
   */
  severity: CloseCheckSeverity;
  details?: string;
}

export interface PeriodCloseStatus {
  can_close: boolean;
  blocking_issues: string[];
  warnings: string[];
  checklist: PeriodCloseChecklistItem[];
  /**
   * MNE-001-661. Only on the last period of a fiscal year: the other periods
   * of that year that are not hard-closed or locked, in books order.
   */
  unsealed_periods?: UnsealedPeriod[];
}

/** Cuántas cuentas se nombran en el detalle antes de resumir con un «+N». */
const AGRUPADORES_NOMBRADOS = 5;

/**
 * F07a · La casilla del agrupador, aparte y sin base de datos.
 *
 * Se separa del detector por lo mismo que `severidadDeLineaSinPartida`: lo que
 * hay que poder probar renglón por renglón es el JUICIO —cuándo está completa,
 * con qué peso y qué dice— y no la consulta que le da de comer.
 *
 * La distinción que esta función existe para sostener: `poblacion === 0` NO es
 * cobertura completa. Una entidad sin un solo movimiento posteado no tiene sus
 * cuentas bien mapeadas, tiene cero cuentas que mirar, y firmar «completo» ahí
 * es el verde por vacuidad que las casillas de banco y depreciación ya
 * confesaron. Revisado-y-bien y nada-que-revisar no son lo mismo.
 */
export function casillaDelAgrupador(
  cobertura: { poblacion: number; huecos: Array<{ code: string; name: string }> },
  valorDelPanel: string,
  finDelPeriodo: string,
  language: Language = 'es'
): PeriodCloseChecklistItem {
  const huecos = cobertura.huecos;
  const nombradas =
    huecos
      .slice(0, AGRUPADORES_NOMBRADOS)
      .map((h) => `${h.code} ${h.name}`)
      .join('; ') +
    (huecos.length > AGRUPADORES_NOMBRADOS ? ` (+${huecos.length - AGRUPADORES_NOMBRADOS})` : '');
  return {
    codigo: 'sat-agrupador-missing',
    item: CLOSE_CHECK_ITEMS['sat-agrupador-missing'],
    is_complete: cobertura.poblacion > 0 && huecos.length === 0,
    severity: severidadDelAgrupadorFaltante(valorDelPanel),
    details:
      cobertura.poblacion === 0
        ? textIn({ key: 'accounting.close.detail.no_account_moved', params: { date: finDelPeriodo } }, language)
        : huecos.length > 0
          ? // Las cuentas POR SU NOMBRE: un conteo manda a buscar, una lista
            // manda a mapear. El corte en cinco es el de ledger-integrity.
            textIn({
              key: 'accounting.close.detail.accounts_without_agrupador',
              params: { count: huecos.length, moved: cobertura.poblacion, accounts: nombradas },
            }, language)
          : undefined,
  };
}

/**
 * MNE-001-119 (#312). The census box, apart and without a database: the
 * JUDGEMENT (when it is complete, how it weighs, what it says) is what gets
 * tested, not the query behind it. Complete means every CFDI the SAT lists
 * for the period is in the books AND both directions were loaded; a direction
 * nobody loaded is not «nothing missing» (same rule as the agrupador box).
 * The box weighs as its heaviest direction, per `census_missing_at_close`.
 */
export function censusBox(rec: CensusReconciliation, policyValue: string): PeriodCloseChecklistItem {
  const gaps = censusGaps(rec);
  const severity: CloseCheckSeverity = gaps.some((g) => severityOfCensusGap(policyValue, g.d) === 'blocking')
    ? 'blocking' : 'warning';
  const parts = censusParts(rec);
  return {
    codigo: 'sat-census-missing',
    item: CLOSE_CHECK_ITEMS['sat-census-missing'],
    is_complete: parts.length === 0,
    severity,
    details: boxDetails(parts),
  };
}

const CENSUS_DIRECTIONS: readonly Direction[] = ['issued', 'received'];

const censusGaps = (rec: CensusReconciliation): Array<{ d: Direction; n: number }> =>
  CENSUS_DIRECTIONS.map((d) => ({ d, n: gapsOf(rec, d) })).filter((g) => g.n > 0);

export function censusParts(rec: CensusReconciliation): ClosePart[] {
  return [
    ...censusGaps(rec).map((g): KeyedText => ({ key: 'accounting.close.part.census_gap', params: { count: g.n, direction: g.d } })),
    ...CENSUS_DIRECTIONS.filter((d) => !rec.covered[d]).map(
      (d): KeyedText => ({ key: 'accounting.close.part.census_not_loaded', params: { direction: d } })
    ),
  ];
}

/** A period of a fiscal year that still takes entries: not 'hard_close', not 'locked'. */
export interface UnsealedPeriod {
  period_name: string;
  status: string;
}

/**
 * MNE-001-661 (#602). The other periods of the fiscal year that $2 closes
 * which are not sealed, in books order. No row when $2 is not the last period
 * of its year: only that one sweeps the result. One statement, bounded by
 * entity and fiscal year (at most twelve rows); the checklist and
 * `closing explain` both run this text, so they cannot disagree.
 */
export const UNSEALED_PERIODS_OF_YEAR = `
  SELECT p.period_name, p.status
    FROM fiscal_periods last
    JOIN fiscal_periods p
      ON p.entity_id = last.entity_id AND p.fiscal_year_id = last.fiscal_year_id AND p.id <> last.id
   WHERE last.id = $2 AND last.entity_id = $1
     AND p.status NOT IN ('hard_close', 'locked')
     AND NOT EXISTS (SELECT 1 FROM fiscal_periods later
                      WHERE later.entity_id = last.entity_id AND later.fiscal_year_id = last.fiscal_year_id
                        AND later.period_number > last.period_number)
   ORDER BY p.period_number`;

/**
 * What `year_seal_with_unsealed_months` answers. Only the literal
 * 'accept_unsealed' lets the year be sealed over them; any other value falls
 * on the default, which is the option that sweeps nothing early, and says so.
 */
export function yearSealNeedsSealedMonths(policyValue: string): boolean {
  if (policyValue === 'accept_unsealed') return false;
  if (policyValue !== 'require_hard_close') {
    avisarValorDesconocido('year_seal_with_unsealed_months', policyValue, 'require_hard_close');
  }
  return true;
}

/** «December 2025 (soft_close), …»: each period with its status, as the refusal and the box name them. */
export function nameUnsealed(unsealed: UnsealedPeriod[]): string {
  return unsealed.map((p) => `${p.period_name} (${p.status})`).join(', ');
}

/**
 * MNE-001-661 (#602). The box of a fiscal year's last period, apart and
 * without a database. The annual seal sweeps what is posted at that moment,
 * and a period that is not hard-closed still takes entries.
 *
 * It weighs as the panel says, in the state the period is in: under the
 * default it blocks the SEAL, so it blocks once the period stands at it
 * ('soft_close'). The soft close of the last period sweeps nothing and is
 * reversible, so there the box only warns that the seal will be refused.
 */
export function yearMonthsSealedBox(
  unsealed: UnsealedPeriod[],
  policyValue: string,
  periodStatus: string
): PeriodCloseChecklistItem {
  const required = yearSealNeedsSealedMonths(policyValue);
  const atTheSeal = periodStatus === 'soft_close';
  const outcome = !required
    ? 'The firm accepts sealing the fiscal year over them (policy year_seal_with_unsealed_months)'
    : atTheSeal
      ? 'The fiscal year is not sealed over a period that still takes entries: hard-close each first, ' +
        'or answer the policy year_seal_with_unsealed_months'
      : 'The seal of the fiscal year will be refused until each is, or until the policy ' +
        'year_seal_with_unsealed_months accepts it';
  return {
    codigo: 'year-months-sealed',
    item: CLOSE_CHECK_ITEMS['year-months-sealed'],
    is_complete: unsealed.length === 0,
    severity: required && atTheSeal ? 'blocking' : 'warning',
    details: unsealed.length > 0 ? `${nameUnsealed(unsealed)}: not hard-closed. ${outcome}` : undefined,
  };
}

/**
 * MNE-001-869 (#1068). What `year_seal_attestations` answers. Only the
 * literal 'warn' lets the year be sealed without the three signatures; any
 * other value falls on the default, which requires them, and says so.
 */
export function yearSealNeedsAttestations(policyValue: string): boolean {
  if (policyValue === 'warn') return false;
  if (policyValue !== 'require') avisarValorDesconocido('year_seal_attestations', policyValue, 'require');
  return true;
}

/**
 * MNE-001-869. The box of a fiscal year's last period: red while a kind of
 * attestation has no signature for the year. It blocks only at the seal (the
 * period in soft_close), as `yearMonthsSealedBox`: the soft close sweeps
 * nothing, and the signatures come after the statements are drawn up.
 */
export function yearAttestationsBox(
  missing: readonly YearCloseAttestationKind[],
  policyValue: string,
  periodStatus: string
): PeriodCloseChecklistItem {
  const required = yearSealNeedsAttestations(policyValue);
  return {
    codigo: 'year-attestations-signed',
    item: CLOSE_CHECK_ITEMS['year-attestations-signed'],
    is_complete: missing.length === 0,
    severity: required && periodStatus === 'soft_close' ? 'blocking' : 'warning',
    details: boxDetails(yearAttestationsParts(missing)),
  };
}

export function yearAttestationsParts(missing: readonly YearCloseAttestationKind[]): ClosePart[] {
  if (missing.length === 0) return [];
  const kinds = missing.map((k) => `${k} (${SOURCE_OF_ATTESTATION[k]})`).join(', ');
  return [{ key: 'accounting.close.part.attestations_unsigned', params: { kinds } }];
}

/**
 * MNE-001-884 (#1464). The box of a fiscal year's last period: red while the
 * inventory account took purchases in the year and nothing left it, so the
 * year's cost of sales is short by what was sold. Always a warning: a year
 * that bought and sold nothing looks the same, and only a person knows.
 */
export function inventoryOutflowBox(found: InventoryWithoutOutflow | null): PeriodCloseChecklistItem {
  return {
    codigo: 'inventory-outflow-recorded',
    item: CLOSE_CHECK_ITEMS['inventory-outflow-recorded'],
    is_complete: found === null,
    severity: 'warning',
    details: found
      ? `${found.account} was charged ${found.debits} in the fiscal year and credited nothing: no cost of sales was posted for it ` +
        '(annual inventory close --year <year> --counted <amount> --source <text>)'
      : undefined,
  };
}

/** MNE-001-869. A month of the year and what of its close it lacks. */
export interface MonthGap {
  period_name: string;
  revaluation: boolean;
  accrual: boolean;
}

/**
 * MNE-001-869. The box of a fiscal year's last period: red while another
 * regular month of the year lacks its revaluation (NIF B-15) or its benefit
 * accrual (NIF D-3). Each half weighs as the month's own key says
 * (`fx_revaluation_missing_at_close`, `benefit_accrual_missing_at_close`), and
 * only at the seal, as `yearAttestationsBox`.
 */
export function yearMonthsRevaluedAccruedBox(
  gaps: readonly MonthGap[],
  policies: { fx: string; benefits: string },
  periodStatus: string
): PeriodCloseChecklistItem {
  const blocks =
    (gaps.some((g) => g.revaluation) && severityOfMissingCloseStep('fx_revaluation_missing_at_close', policies.fx) === 'blocking') ||
    (gaps.some((g) => g.accrual) && severityOfMissingCloseStep('benefit_accrual_missing_at_close', policies.benefits) === 'blocking');
  return {
    codigo: 'year-months-revalued-accrued',
    item: CLOSE_CHECK_ITEMS['year-months-revalued-accrued'],
    is_complete: gaps.length === 0,
    severity: blocks && periodStatus === 'soft_close' ? 'blocking' : 'warning',
    details: boxDetails(yearMonthsRevaluedAccruedParts(gaps)),
  };
}

export function yearMonthsRevaluedAccruedParts(gaps: readonly MonthGap[]): ClosePart[] {
  if (gaps.length === 0) return [];
  const months = gaps.map((g): KeyedText => ({
    key: 'accounting.close.part.year_month_gap',
    params: { period: g.period_name, lacks: g.revaluation && g.accrual ? 'both' : g.revaluation ? 'revaluation' : 'accrual' },
  }));
  return [{ key: 'accounting.close.part.year_months_without', lists: { months: { join: '; ', items: months } } }];
}

/**
 * MNE-001-869. The other regular months of the fiscal year that `periodId`
 * closes, each with what it lacks. The revaluation is read live for every
 * month (a run of the month is live, or no foreign balance stands off its
 * closing rate). The accrual is read live for a month that can still take
 * it; for a sealed one, from the checklist its seal kept (a month sealed
 * before that box existed is not named: nothing says what it lacked).
 */
export async function yearMonthGaps(
  ctx: { tenantId: string; entityId: string },
  periodId: string,
  accrues: boolean,
  client?: pg.PoolClient
): Promise<MonthGap[]> {
  const sql = `
    SELECT p.id, p.period_name, to_char(p.end_date, 'YYYY-MM-DD') AS end_date, p.status,
           (SELECT (b->>'is_complete')::boolean FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(p.close_checklist) = 'array' THEN p.close_checklist ELSE '[]'::jsonb END) b
             WHERE b->>'codigo' = 'benefits-accrued' LIMIT 1) AS accrued_at_seal
      FROM fiscal_periods last
      JOIN fiscal_periods p
        ON p.entity_id = last.entity_id AND p.fiscal_year_id = last.fiscal_year_id AND p.id <> last.id
     WHERE last.id = $2 AND last.entity_id = $1 AND p.period_type = 'regular'
     ORDER BY p.period_number`;
  type Month = { id: string; period_name: string; end_date: string; status: string; accrued_at_seal: boolean | null };
  const months = (client ? await client.query<Month>(sql, [ctx.entityId, periodId]) : await query<Month>(sql, [ctx.entityId, periodId])).rows;
  const gaps: MonthGap[] = [];
  for (const m of months) {
    const revaluation = (await unrevaluedBalancesAtClose(ctx, { id: m.id, end: m.end_date }, client)).length > 0;
    let accrual = false;
    if (accrues && ['hard_close', 'locked'].includes(m.status)) accrual = m.accrued_at_seal === false;
    else if (accrues) {
      const plan = await planMonthlyProvisions(ctx.entityId, m.id);
      accrual = plan.rows.length > 0 || plan.errors.length > 0;
    }
    if (revaluation || accrual) gaps.push({ period_name: m.period_name, revaluation, accrual });
  }
  return gaps;
}

type ChecklistQuery = <T extends Record<string, unknown>>(
  sql: string,
  params: unknown[]
) => Promise<pg.QueryResult<T>>;

/**
 * ACT-2 (#322). The balance the ledger carries in fixed-asset accounts at the
 * end of the period, as a 2-decimal string, or null when it is zero.
 *
 * "Fixed-asset account" is either what the chart says (`account_subtype =
 * 'fixed_asset'`, the seeded 12xx leaves) or what an asset class of this
 * entity points its asset account at, so an imported chart whose classes were
 * mapped by hand is seen too. Accumulated depreciation is a contra-asset and
 * is not counted: a fully depreciated asset still needs its register entry.
 *
 * `periodEnd` is the period's last day (YYYY-MM-DD). With `client`, both
 * reads run inside the close's transaction, under its lock. Exported for its
 * unit test (MNE-001-436).
 */
export async function fixedAssetBalanceWithoutRegister(
  entityId: string,
  periodEnd: string,
  client?: pg.PoolClient
): Promise<string | null> {
  const q = <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
    client ? client.query<T>(sql, params) : query<T>(sql, params);
  // Which accounts are fixed assets is the chart's and the asset classes'
  // business; the balance is the report layer's (T14 · #101, MNE-001-436).
  const accounts = await q<{ id: string }>(
    `SELECT a.id
       FROM accounts a
      WHERE a.entity_id = $1
        AND ${FIXED_ASSET_ACCOUNT_SQL}`,
    [entityId]
  );
  if (accounts.rows.length === 0) return null;
  // Every posted entry up to the period end, closing entries included, and
  // by date alone: no `periodId`, so closing December still sees the
  // period-13 entries dated December 31, as this box always read them.
  const rows = await queryAccumulatedBalances(
    entityId,
    { date: periodEnd, inclusive: true },
    { ignoreClosingPolicy: true, accountIds: accounts.rows.map((a) => a.id), ...(client ? { client } : {}) }
  );
  const balance = rows.reduce((sum, row) => sum.plus(row.balance), new Decimal(0));
  return balance.isZero() ? null : balance.toFixed(2);
}

/** A balance-sheet account whose carried beginning is not what the ledger gives. */
export interface StaleOpening {
  code: string;
  carried: string;
  ledger: string;
  difference: string;
}

/**
 * MNE-001-049 (#99). The balance-sheet accounts whose beginning balance in
 * this period, as the carry wrote it, differs from the sum of every posted
 * line of the periods before it, in the books' order (start_date,
 * period_number) that the carry and the chain check follow.
 *
 * Asked only when the previous period is hard closed or locked: only then has
 * a carry claimed the figure. Before that the column was never seeded, and a
 * zero there is absence (the auxiliary says `inicial_confiable: false`), not a
 * wrong beginning. Balance-sheet accounts only: income accounts do not carry.
 */
export async function staleOpenings(
  entityId: string,
  periodId: string,
  q: ChecklistQuery = query
): Promise<StaleOpening[]> {
  const r = await q<{ code: string; carried: string; ledger: string; difference: string }>(
    `WITH cut AS (
       SELECT start_date, period_number FROM fiscal_periods WHERE id = $2 AND entity_id = $1
     ), previous AS (
       SELECT fp.status FROM fiscal_periods fp CROSS JOIN cut
        WHERE fp.entity_id = $1 AND (fp.start_date, fp.period_number) < (cut.start_date, cut.period_number)
        ORDER BY fp.start_date DESC, fp.period_number DESC LIMIT 1
     ), ledger AS (
       SELECT jel.account_id,
              COALESCE(SUM(jel.debit_amount), 0) - COALESCE(SUM(jel.credit_amount), 0) AS balance
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.entity_id = $1 AND je.status = 'posted'
         JOIN fiscal_periods jp ON jp.id = je.fiscal_period_id AND jp.entity_id = $1
        CROSS JOIN cut
        WHERE (jp.start_date, jp.period_number) < (cut.start_date, cut.period_number)
        GROUP BY jel.account_id
     )
     SELECT a.code,
            COALESCE(ab.beginning_balance, 0)::text AS carried,
            COALESCE(l.balance, 0)::text AS ledger,
            (COALESCE(ab.beginning_balance, 0) - COALESCE(l.balance, 0))::text AS difference
       FROM accounts a
       LEFT JOIN account_balances ab ON ab.account_id = a.id AND ab.fiscal_period_id = $2
       LEFT JOIN ledger l ON l.account_id = a.id
      WHERE a.entity_id = $1
        AND a.account_type IN ('asset', 'liability', 'equity',
                               'contra_asset', 'contra_liability', 'contra_equity')
        AND EXISTS (SELECT 1 FROM previous WHERE status IN ('hard_close', 'locked'))
        AND COALESCE(ab.beginning_balance, 0) <> COALESCE(l.balance, 0)
      ORDER BY a.code`,
    [entityId, periodId]
  );
  return r.rows;
}

/**
 * MNE-001-049 (#99). Closes the period's fiscal year once none of its
 * periods, period 13 included, is left outside 'hard_close' or 'locked', and
 * returns the year closed, or null. Nothing wrote `fiscal_years.status`
 * before, so a year sealed to its last period still read 'open'. Guarded like
 * every UPDATE here: entity, the state it leaves and the condition it needs,
 * in the same statement.
 */
export async function closeFiscalYearIfSealed(
  client: pg.PoolClient,
  entityId: string,
  periodId: string
): Promise<number | null> {
  const r = await client.query<{ year_number: number }>(
    `UPDATE fiscal_years fy SET status = 'closed', updated_at = NOW()
      WHERE fy.entity_id = $1 AND fy.status = 'open'
        AND fy.id = (SELECT fiscal_year_id FROM fiscal_periods WHERE id = $2 AND entity_id = $1)
        AND NOT EXISTS (SELECT 1 FROM fiscal_periods p
                         WHERE p.fiscal_year_id = fy.id AND p.status NOT IN ('hard_close', 'locked'))
      RETURNING fy.year_number`,
    [entityId, periodId]
  );
  return r.rows[0]?.year_number ?? null;
}

/** The other half: reopening a period of a closed year opens the year again. */
export async function reopenFiscalYearOf(
  client: pg.PoolClient,
  entityId: string,
  periodId: string
): Promise<number | null> {
  const r = await client.query<{ year_number: number }>(
    `UPDATE fiscal_years fy SET status = 'open', updated_at = NOW()
      WHERE fy.entity_id = $1 AND fy.status = 'closed'
        AND fy.id = (SELECT fiscal_year_id FROM fiscal_periods WHERE id = $2 AND entity_id = $1)
      RETURNING fy.year_number`,
    [entityId, periodId]
  );
  return r.rows[0]?.year_number ?? null;
}

/** The two ledgers whose subledger the close reconciles against its control. */
export type SubledgerCode = 'ar-subledger-delta' | 'ap-subledger-delta';

/**
 * One subledger against its control account, both as positive balances in
 * their natural sign, and `delta = control − subledger`. `null` means the
 * entity has no account mapped to the control role.
 */
export interface SubledgerSide {
  control: string;
  subledger: string;
  delta: string;
  balanced: boolean;
}

/**
 * Reads one subledger against its control through the SAME service its own
 * command uses (`ar reconcile`, `ap reconcile`), so the close and the
 * command can never disagree about the figure.
 *
 * MNE-001-650 (#596): the close passes its period's last day, and both sides
 * are read at the end of it: the ledger cut at that day, and what each
 * document owed that day (the dated aging's definitions). A document settled
 * after the period end was still owed at it and leaves no delta, and a hand
 * entry on the control in a later month is that month's finding, not this
 * one's. A check that blocks the close of a month reads the end of that month.
 * Without `asOf`, both sides are today's, as `ar reconcile` reads undated.
 */
export async function readSubledgerSide(
  entityId: string,
  code: SubledgerCode,
  asOf?: string
): Promise<SubledgerSide | null> {
  try {
    if (code === 'ar-subledger-delta') {
      const r = await arReconcile(entityId, asOf === undefined ? {} : { asOf });
      return { control: r.control_balance, subledger: r.subledger_net, delta: r.delta, balanced: r.balanced };
    }
    const r = await apReconcile(entityId, asOf === undefined ? {} : { asOf });
    // `apReconcile` reports `subledger − ledger`; the close speaks `control − subledger`.
    return { control: r.mayor, subledger: r.subdiario, delta: new Decimal(r.diferencia).negated().toFixed(2), balanced: r.cuadra };
  } catch (err) {
    if (err instanceof AccountingError && err.code === 'MISSING_ROLE_ACCOUNT') return null;
    throw err;
  }
}

/**
 * MNE-001-129 (#128). The prepaid box, separate from its reader like the
 * subledger one. The review comes from `revisionDeAmortizacionAlCierre`, the
 * SAME service `prepaid run` uses to pick what to accrue, so the close and
 * the run can never disagree about which schedules are pending.
 *
 * With no schedule covering the period the box is green: unlike a bank or a
 * fixed-asset register, most entities have no prepaid expenses at all, and
 * "no schedule owes this month" is the fact the policy asks about.
 */
export function prepaidAmortizedCheck(review: RevisionDeCierre): PeriodCloseChecklistItem {
  const pending = review.pendientes.length;
  return {
    codigo: 'prepaid-amortized',
    item: CLOSE_CHECK_ITEMS['prepaid-amortized'],
    is_complete: pending === 0 && !review.movedByReversal?.length,
    severity: pending === 0 && review.movedByReversal?.length ? 'warning' : severityOfMissingAccrual(review.reaccion),
    details: boxDetails(prepaidAmortizedParts(review)),
  };
}

/** What an entry dated in another period changes of a box: who to look for, since the run may have nothing to post (MNE-001-852). */
function reversalParts(review: RevisionDeCierre): ClosePart[] {
  const backLater = review.pendientes.filter((p) => p.back_later).length;
  const cancelledLater = review.pendientes.filter((p) => p.cancelled_later).length;
  const reversedLater = review.movedByReversal?.filter((p) => p.reversed_later).length ?? 0;
  const takenBack = review.movedByReversal?.filter((p) => p.taken_back).length ?? 0;
  return [
    ...(backLater > 0 ? [{ key: 'accounting.close.part.back_later' as const, params: { count: backLater, period: review.periodo } }] : []),
    ...(cancelledLater > 0 ? [{ key: 'accounting.close.part.cancelled_later' as const, params: { count: cancelledLater, period: review.periodo } }] : []),
    ...(reversedLater > 0 ? [{ key: 'accounting.close.part.reversed_later' as const, params: { count: reversedLater, period: review.periodo } }] : []),
    ...(takenBack > 0 ? [{ key: 'accounting.close.part.schedules_taken_back' as const, params: { count: takenBack, period: review.periodo } }] : []),
  ];
}

export function prepaidAmortizedParts(review: RevisionDeCierre): ClosePart[] {
  const count = review.pendientes.length;
  const pending: ClosePart[] =
    count > 0 ? [{ key: 'accounting.close.part.prepaid_pending', params: { count, period: review.periodo } }] : [];
  return [...pending, ...reversalParts(review)];
}

/**
 * MNE-001-299 (#111). The deferred-revenue box: the checklist sees the
 * balance against the calendar. Red when a schedule owes the period (its
 * weight is the missing-at-close policy, as in the prepaid box), or when a
 * contract-liability account's credit at the period's end differs from what
 * its schedules still have to recognize: above, revenue nobody will
 * recognize; below, a schedule the ledger no longer backs. The second is a
 * warning: the figures say which, and the accountant decides.
 */
export function deferredRevenueCheck(
  review: RevisionDeCierre,
  backing: readonly DeferredRevenueBacking[],
  codeOf: (accountId: string) => string = (id) => id
): PeriodCloseChecklistItem {
  const pending = review.pendientes.length;
  const apart = backing.filter((b) => !new Decimal(b.ledger).equals(b.scheduled));
  const parts = deferredRevenueParts(review, backing, codeOf);
  return {
    codigo: 'deferred-revenue-recognized',
    item: CLOSE_CHECK_ITEMS['deferred-revenue-recognized'],
    is_complete: parts.length === 0,
    // Like the prepaid box, green still says with what weight it watches; a
    // balance apart from its schedules, alone, only warns, and so does a
    // month that a reversal moved.
    severity: pending === 0 && (apart.length > 0 || review.movedByReversal?.length) ? 'warning' : severityOfMissingAccrual(review.reaccion),
    details: boxDetails(parts),
  };
}

export function deferredRevenueParts(
  review: RevisionDeCierre,
  backing: readonly DeferredRevenueBacking[],
  codeOf: (accountId: string) => string = (id) => id
): ClosePart[] {
  const count = review.pendientes.length;
  const pending: ClosePart[] =
    count > 0 ? [{ key: 'accounting.close.part.deferred_pending', params: { count, period: review.periodo } }] : [];
  const apart = backing
    .filter((b) => !new Decimal(b.ledger).equals(b.scheduled))
    .map((b): KeyedText => ({
      key: 'accounting.close.part.deferred_apart',
      params: {
        account: codeOf(b.accountId),
        ledger: new Decimal(b.ledger).toFixed(4),
        scheduled: new Decimal(b.scheduled).toFixed(4),
        apart: new Decimal(b.ledger).minus(b.scheduled).toFixed(4),
      },
    }));
  return [...pending, ...reversalParts(review), ...apart];
}

/**
 * The subledger check, separate from its reader so the judgement can be
 * tested row by row without a database. A delta blocks: the close must not
 * seal a subledger that disagrees with its control (#98). Without a control
 * account there is nothing to reconcile against, and that is said as a
 * warning instead of a vacuous green.
 */
export function subledgerDeltaCheck(code: SubledgerCode, side: SubledgerSide | null): PeriodCloseChecklistItem {
  return {
    codigo: code,
    item: CLOSE_CHECK_ITEMS[code],
    is_complete: side !== null && side.balanced,
    severity: side === null ? 'warning' : 'blocking',
    details: boxDetails(subledgerDeltaParts(code, side)),
  };
}

export function subledgerDeltaParts(code: SubledgerCode, side: SubledgerSide | null): ClosePart[] {
  const receivables = code === 'ar-subledger-delta';
  // Prose: with no control account the box only warns.
  if (side === null) return [`no control account mapped (role ${receivables ? 'cxc' : 'cxp'}): could not reconcile`];
  if (side.balanced) return [];
  return [{
    key: 'accounting.close.part.subledger_delta',
    params: {
      control: side.control, subledger: side.subledger, delta: side.delta,
      command: receivables ? 'ar reconcile' : 'ap reconcile',
    },
  }];
}

/**
 * MNE-001-1214 (#1464). The `inventory-subledger-delta` box, apart and without
 * a database: red while an inventory account does not hold what the movements
 * of its items are worth at the period's end, naming each side and the first
 * causes. Its weight is `inventory_subledger_difference_at_close`'s; `block`
 * by default. Green or red, it names what makes the figure not final though
 * both sides agree: a re-costing draft nobody reviewed, a sale with no cost
 * yet, and an item whose kept totals are not those of its movements.
 */
export function inventorySubledgerBox(r: InventoryReconciliation, policyValue: string): PeriodCloseChecklistItem {
  const named = <T>(rows: readonly T[], say: (row: T) => string): string =>
    rows.slice(0, NAMED_IN_A_BOX).map(say).join('; ') + (rows.length > NAMED_IN_A_BOX ? ` (+${rows.length - NAMED_IN_A_BOX})` : '');
  const apart = r.accounts.filter((a) => !new Decimal(a.difference).isZero());
  const recosts = r.waiting.filter((d) => d.proposes === 'recost');
  const details = [
    apart.length > 0
      ? `${named(apart, (a) => `${a.account}: control ${a.control} vs subledger ${a.subledger} · delta ${a.difference}`)} ` +
        `(inventory reconcile --as-of ${r.as_of} lists the causes)`
      : null,
    r.causes.length > 0 ? `from ${named(r.causes, (c) => `${c.cause}${c.reference ? ` ${c.reference}` : ''} ${c.date} ${c.amount}`)}` : null,
    recosts.length > 0
      ? `${recosts.length} re-costing draft(s) not reviewed: ${named(recosts, (d) => `${d.item} ${d.amount} dated ${d.date}`)} (mnemosine review)`
      : null,
    r.uncosted.length > 0
      ? `${r.uncosted.length} sale(s) with no cost yet: ${named(r.uncosted, (s) => `${s.invoice ?? s.date} ${s.item} x ${s.quantity}`)}`
      : null,
    r.stale_items.length > 0
      ? `${r.stale_items.length} item(s) whose totals are not those of their movements: ${named(r.stale_items, (i) => i.item)}`
      : null,
  ].filter((d): d is string => d !== null);
  return {
    codigo: 'inventory-subledger-delta',
    item: CLOSE_CHECK_ITEMS['inventory-subledger-delta'],
    is_complete: r.balanced,
    severity: severityOfMissingCloseStep('inventory_subledger_difference_at_close', policyValue),
    details: details.length > 0 ? details.join('; ') : undefined,
  };
}

/**
 * MNE-001-886 part 2 (#1069). The fixed-asset register against its control
 * accounts, read by the SAME service `asset reconcile` uses, at the period's
 * last day, so the box and the command never disagree about a figure.
 *
 * IT WARNS, IT DOES NOT BLOCK, as the plan of the task says. The difference
 * has many honest causes the register
 * cannot settle by itself (an opening balance entered later, an asset still
 * to register, a cost entry still to post), and the accountant who
 * reads the figures decides. With no control account at all there is
 * nothing to tie: the box says so in words, and an empty register is the
 * depreciation box's finding, not this one's.
 */
export function assetRegisterTieBox(tie: RegisterTie): PeriodCloseChecklistItem {
  const apart = tie.rows.filter((r) => !new Decimal(r.difference).isZero());
  const named = apart
    .slice(0, NAMED_IN_A_BOX)
    .map((r) => `${r.code} (${r.role}): register ${r.register}, ledger ${r.ledger}, difference ${r.difference}`);
  const more = apart.length > NAMED_IN_A_BOX ? ` (+${apart.length - NAMED_IN_A_BOX})` : '';
  return {
    codigo: 'asset-register-delta',
    item: CLOSE_CHECK_ITEMS['asset-register-delta'],
    is_complete: apart.length === 0,
    severity: 'warning',
    details:
      tie.rows.length === 0
        ? 'no fixed-asset control account (no asset and no class with accounts): nothing to tie'
        : apart.length > 0
          ? `${named.join('; ')}${more} (asset reconcile --as-of ${tie.as_of} prints every account)`
          : undefined,
  };
}

/**
 * MNE-001-148 (#309) · Professional fees from an individual (regime 612) that
 * `fees_without_withholding=record_as_issued` posted with no ISR withheld, and
 * (MNE-001-057) any CFDI `withholding_mismatch=record_as_issued` posted with a
 * withholding other than the law's, in entries of the period. The classifier marks them in the facts it stores; the
 * checkbox counts these rows and `closing explain` lists them, so the two
 * cannot disagree. $3 is the row limit.
 */
export const FEES_WITHOUT_WITHHOLDING_ROWS = `
  SELECT cc.cfdi_uuid, je.entry_number, cc.facts->>'emisorRfc' AS issuer_rfc,
         cc.facts->>'subtotal' AS subtotal, COUNT(*) OVER()::text AS total_ofensores
    FROM cfdi_classifications cc
    JOIN journal_entries je ON je.id = cc.journal_entry_id AND je.entity_id = cc.entity_id
   WHERE cc.entity_id = $1 AND je.fiscal_period_id = $2 AND je.status = 'posted'
     AND 'record_as_issued' IN (cc.facts->>'feesWithoutWithholding', cc.facts->>'withholdingMismatch')
   ORDER BY je.entry_date, je.entry_number
   LIMIT $3`;

/**
 * MNE-001-796 · `unitsOfProductionNote` as a finding of the close, by key. The
 * note itself is what the close stores of the depreciation step.
 */
export function unitsOfProductionFinding(assets: ReadonlyArray<Pick<UnitsCandidate, 'asset_number' | 'asset_name'>>): KeyedText {
  return {
    key: 'accounting.close.finding.units_of_production',
    params: {
      count: assets.length,
      assets: assets.slice(0, NAMED_IN_NOTE).map((a) => `${a.asset_number} ${a.asset_name}`).join(', '),
      more: Math.max(0, assets.length - NAMED_IN_NOTE),
    },
  };
}

/** How many draft ids the refusal names before summarising with «+N». */
const AI_DRAFTS_NAMED = 5;

export interface PendingAiDrafts {
  count: number;
  /** The oldest few, at most AI_DRAFTS_NAMED. */
  ids: string[];
}

/**
 * Decision review #1500 · AI drafts still waiting for review whose
 * `entry_date` falls in [startDate, endDate]. RCFF art. 33 apartado B fr. I:
 * entries are made in the month of the operation, so a draft dated in a
 * period belongs to it, and sealing the period first would leave it with no
 * month to post in.
 *
 * ONE READER FOR EVERY DOOR. The engine's checklist below counts it under
 * the period's row lock (REST, the CLI and the closing conductor all close
 * through it), and the AI close assistant (`getAiBlockers`) reports the same
 * count. Before, only the assistant counted, so REST sealed over them.
 */
export async function pendingAiDraftsInPeriod(
  entityId: string,
  startDate: string,
  endDate: string,
  client?: pg.PoolClient
): Promise<PendingAiDrafts> {
  const sql = `SELECT id::text AS id, COUNT(*) OVER()::text AS total
       FROM ai_drafts
      WHERE entity_id = $1 AND status = 'pending_review'
        AND (payload->>'entry_date')::date BETWEEN $2::date AND $3::date
      ORDER BY created_at, id
      LIMIT $4`;
  const params = [entityId, startDate, endDate, AI_DRAFTS_NAMED];
  const r = client
    ? await client.query<{ id: string; total: string }>(sql, params)
    : await query<{ id: string; total: string }>(sql, params);
  return {
    count: r.rows.length > 0 ? parseInt(r.rows[0].total, 10) : 0,
    ids: r.rows.map((row) => row.id),
  };
}

/**
 * MNE-001-796 · The reasons that block a status, one for one with its
 * `blocking_issues`, for the refusal to render in its reader's language. They
 * travel beside the status and not in it: its shape is the API's and
 * `--json`'s, and the texts there do not follow the reader.
 */
const REASONS = new WeakMap<PeriodCloseStatus, readonly ClosePart[]>();

function cannotClose(status: PeriodCloseStatus): AccountingError {
  const items = REASONS.get(status) ?? status.blocking_issues;
  return new AccountingError('CANNOT_CLOSE_PERIOD', { key: 'error.CANNOT_CLOSE_PERIOD', lists: { issues: { join: '; ', items } } });
}

export async function getPeriodCloseStatus(
  periodId: string,
  entityId: string,
  client?: pg.PoolClient,
  language: Language = 'es'
): Promise<PeriodCloseStatus> {
  // Con `client`, el checklist corre DENTRO de la transacción del cierre,
  // con la fila del periodo ya bajo FOR UPDATE (R1): la foto y el acto son
  // el mismo instante. Sin él, es la consulta informativa de siempre.
  const q = <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
    client ? client.query<T>(sql, params) : query<T>(sql, params);
  const blocking_issues: string[] = [];
  const reasons: ClosePart[] = [];
  const warnings: string[] = [];
  /**
   * `listedIn`: a finding the status has always listed in English stays there
   * for every reader; the others follow `language` (MNE-001-1226). `listed`:
   * what it lists, when that is not the reason itself.
   */
  const found = (severity: CloseCheckSeverity, finding: ClosePart, listedIn: Language = 'en', listed: ClosePart = finding): void => {
    if (severity === 'blocking') reasons.push(finding);
    (severity === 'blocking' ? blocking_issues : warnings).push(textIn(listed, listedIn));
  };
  const checklist: PeriodCloseChecklistItem[] = [];

  // LA PERTENENCIA SE COMPRUEBA ANTES DE CONTAR NADA. Cada detector filtra
  // por entidad, así que sobre un periodo ajeno (o inexistente) todos
  // contarían cero y el resultado sería un «todo limpio» FABRICADO — la ruta
  // REST lo servía como can_close: true incluso sobre un UUID inventado. 404
  // por pertenencia, como toda la serie TEN. La misma consulta resuelve el
  // inquilino, que varias casillas leen del panel de políticas (línea de
  // banco sin explicar, REP) y todas comparten.
  const dueno = await q<{ tenant_id: string; start_date: string; end_date: string; status: string; period_type: string; period_name: string; closes_year: boolean; jurisdiction: string; mexican_books: boolean }>(
    // `closes_year`: the definition the seal uses to decide that it sweeps,
    // the highest period_number of the fiscal year (MNE-001-661).
    `SELECT le.tenant_id, ${sqlFiscalJurisdiction('le')} AS jurisdiction, ${sqlKeepsMexicanBooks('le')} AS mexican_books,
            to_char(fp.start_date, 'YYYY-MM-DD') AS start_date,
            to_char(fp.end_date, 'YYYY-MM-DD') AS end_date, fp.status, fp.period_type, fp.period_name,
            NOT EXISTS (SELECT 1 FROM fiscal_periods later
                         WHERE later.entity_id = fp.entity_id AND later.fiscal_year_id = fp.fiscal_year_id
                           AND later.period_number > fp.period_number) AS closes_year
       FROM fiscal_periods fp
       JOIN legal_entities le ON le.id = fp.entity_id
      WHERE fp.id = $2 AND fp.entity_id = $1`,
    [entityId, periodId]
  );
  if (dueno.rows.length === 0) {
    throw new NotFoundError('Fiscal period', periodId);
  }
  const ctxPanel = { tenantId: dueno.rows[0].tenant_id, entityId };
  // CONTRACT: false leaves out the boxes of MEXICAN_CLOSE_CHECKS (MNE-001-995).
  const mexicanBooks = dueno.rows[0].mexican_books;
  // El corte del periodo, ya en texto ISO: la casilla del agrupador lo usa
  // como fecha de acumulación y varios mensajes lo citan.
  const finDelPeriodo = dueno.rows[0].end_date;

  // 0. NINGÚN PERIODO ANTERIOR SIGUE SIN CERRAR.
  //
  // Nada lo comprobaba: cerrar octubre antes que septiembre deja huecos — el
  // arrastre de saldos siembra el periodo siguiente con finales que después
  // cambian, y el checklist de septiembre se evalúa cuando octubre ya congeló
  // su verdad. `close` sin `--period` ya elige el más viejo, pero `--period`
  // permitía saltárselo sin que ninguna casilla lo dijera.
  //
  // SE BUSCA EL MÁS VIEJO SIN CERRAR, no el inmediato anterior. Mirar sólo al
  // inmediato descansa en una inducción —«si el anterior cerró, los de antes
  // también»— que `period reopen` rompe a propósito: un enero reabierto
  // detrás de un febrero cerrado sería invisible al cerrar marzo, y los
  // huecos que la reapertura deja son exactamente lo que esta casilla
  // persigue. 'future' tampoco cuenta como cerrado: un mes que nunca se abrió
  // no es un mes revisado, y el posteo no lo rechaza (sólo hard_close/locked).
  //
  // ¿BLOQUEA O AVISA? Es una bifurcación de criterio contable (hay despachos
  // que cierran estrictamente en orden y despachos que adelantan un mes con
  // ajuste posterior), and since MNE-001-950 the panel answers it:
  // `previous_period_open_at_close`, `block` by default (ADR-0006).
  const periodoAnterior = await q<{ period_name: string; status: string }>(
    `SELECT period_name, status FROM fiscal_periods
      WHERE entity_id = $1
        AND start_date < (SELECT start_date FROM fiscal_periods WHERE id = $2 AND entity_id = $1)
        AND status NOT IN ('soft_close', 'hard_close', 'locked')
      ORDER BY start_date ASC LIMIT 1`,
    [entityId, periodId]
  );
  const anterior = periodoAnterior.rows[0];
  const previousPolicy = await getPolicy(ctxPanel, 'previous_period_open_at_close', client);
  const previousBox = previousPeriodClosedBox(anterior, previousPolicy.value, language);
  checklist.push(previousBox);
  if (anterior && previousBox.severity === 'blocking') {
    found('blocking', {
      key: 'accounting.close.finding.previous_period_open',
      params: { period: anterior.period_name, status: anterior.status },
    });
  } else if (anterior) {
    found('warning', {
      key: 'accounting.close.warning.previous_period_open',
      params: { period: anterior.period_name, status: anterior.status },
    }, language);
  }

  // 1. Check all journal entries are posted
  const draftEntries = await q<{ count: string }>(
    `SELECT COUNT(*) as count FROM journal_entries
     WHERE fiscal_period_id = $1 AND entity_id = $2 AND status IN ('draft', 'pending_approval')`,
    [periodId, entityId]
  );
  const draftCount = parseInt(draftEntries.rows[0].count, 10);
  checklist.push({
    codigo: 'entries-posted',
    item: CLOSE_CHECK_ITEMS['entries-posted'],
    is_complete: draftCount === 0,
    severity: 'blocking',
    details: draftCount > 0 ? `${draftCount} entries still in draft/pending` : undefined,
  });
  if (draftCount > 0) found('blocking', { key: 'accounting.close.finding.entries_unposted', params: { count: draftCount } });

  // 1b. Decision review #1500 · AI drafts dated in the period, still pending
  // review. Same weight as an unposted entry: they are entries of this month
  // that nobody has posted yet. Named by id so the refusal says which.
  const aiDrafts = await pendingAiDraftsInPeriod(entityId, dueno.rows[0].start_date, finDelPeriodo, client);
  if (aiDrafts.count > 0) {
    found('blocking', {
      key: 'accounting.close.finding.ai_drafts_pending',
      params: { count: aiDrafts.count, ids: aiDrafts.ids.join(', '), more: Math.max(0, aiDrafts.count - aiDrafts.ids.length) },
    });
  }

  // 2. Check bank reconciliations complete
  //
  // LA SESIÓN TIENE QUE CUBRIR EL PERIODO, no simplemente terminar después —
  // Y EL CONTEO TIENE QUE TRAER SU UNIVERSO. Las dos mitades de este predicado
  // vienen de arreglos distintos y las dos hacían falta:
  //
  // 1. El predicado era `rs.end_date >= periodo.end_date`, y con eso la sesión
  //    de SEPTIEMBRE tildaba la casilla de AGOSTO —30/09 es posterior a 31/08—
  //    aunque agosto no se hubiera conciliado nunca. «Cubrir» es empezar no
  //    después del periodo y acabar no antes: para la conciliación mensual
  //    normal es exactamente la sesión de ese mes.
  // 2. El COUNT daba 0 también cuando no había NI UNA cuenta bancaria, y el
  //    checklist firmaba «complete»: verde por vacuidad, nadie miró nada. Por
  //    eso el conteo trae también el total.
  //
  // Importa más desde F05c: hasta este tramo `balanced` se ponía sin aritmética
  // y la casilla mentía por su origen; ahora `balanced` se gana, así que lo
  // único que puede hacerla mentir es leerlo mal.
  // MNE-001-950: the accounts are named, and the panel weighs the box
  // (`bank_reconciliation_missing_at_close`, `block` by default). The cover
  // predicate is still written once, here: E1.2's mutation mirror anchors on it.
  const unreconciledAccounts = await q<{ total: string; sin_conciliar: string; sin_sesion: string[] }>(
    `SELECT COUNT(*) as total,
            COUNT(*) FILTER (WHERE NOT x.cubierta) as sin_conciliar,
            COALESCE(array_agg(x.account_name ORDER BY x.account_name COLLATE "C") FILTER (WHERE NOT x.cubierta), '{}') AS sin_sesion
       FROM (SELECT ba.account_name, EXISTS (
              SELECT 1 FROM reconciliation_sessions rs
              WHERE rs.bank_account_id = ba.id
              AND rs.status IN ('balanced', 'approved', 'posted')
              AND rs.start_date <= (SELECT start_date FROM fiscal_periods WHERE id = $2)
              AND rs.end_date   >= (SELECT end_date   FROM fiscal_periods WHERE id = $2)
            ) AS cubierta
              FROM bank_accounts ba
             WHERE ba.entity_id = $1 AND ba.is_active = true) x`,
    [entityId, periodId]
  );
  const totalBancos = parseInt(unreconciledAccounts.rows[0].total, 10);
  const unreconCount = parseInt(unreconciledAccounts.rows[0].sin_conciliar, 10);
  const bankPolicy = await getPolicy(ctxPanel, 'bank_reconciliation_missing_at_close', client);
  const bankBox = bankReconciledBox(totalBancos, unreconciledAccounts.rows[0].sin_sesion ?? [], bankPolicy.value, language);
  checklist.push(bankBox);
  if (unreconCount > 0 && bankBox.severity === 'blocking') {
    found('blocking', {
      key: 'accounting.close.finding.banks_unreconciled',
      params: { count: unreconCount, accounts: (unreconciledAccounts.rows[0].sin_sesion ?? []).join('; ') },
    });
  } else if (unreconCount > 0) {
    warnings.push(`${unreconCount} bank accounts not reconciled`);
  }

  // 2b. LA VARIACIÓN CONGELADA (054). La casilla anterior mira el ESTADO de
  // la sesión; ésta mira el DATO que ese estado afirma: `variance` con su
  // `arithmetic_computed_at`. Una sesión balanceada SIN aritmética es el
  // defecto histórico de F05c en persona —un cero por DEFAULT leído como
  // cuadre— y el CHECK de la 054 lo impide hacia adelante, pero el cierre no
  // puede citar como evidencia una fila que lo viole: eso BLOQUEA. Una
  // variación congelada distinta de cero es legal (la política de tolerancia
  // la admitió y mandó arrastrar el residual como partida nombrada), así que
  // sólo AVISA — y la casilla de partidas vencidas es la que persigue ese
  // residual si envejece.
  //
  // LAS DOS ENTIDADES, la de la cuenta y la de la sesión, como en
  // `listarPartidas` y por lo mismo: una sesión bien sellada colgada de una
  // cuenta ajena no puede tildar nada aquí.
  //
  // El predicado de cobertura va como JOIN a fiscal_periods y NO con la
  // grafía `(SELECT start_date FROM ...)` de la casilla anterior, adrede: el
  // espejo de mutación de E1.2 ancla en ESA línea literal y la exige única —
  // una segunda copia idéntica dejaría vivo al mutante que ablanda la
  // primera. Mismo significado, otra letra.
  const sesionesSospechosas = await q<{
    account_name: string;
    variance: string;
    sin_aritmetica: boolean;
  }>(
    `SELECT ba.account_name, rs.variance::text AS variance,
            (rs.arithmetic_computed_at IS NULL) AS sin_aritmetica
       FROM reconciliation_sessions rs
       JOIN bank_accounts ba ON ba.id = rs.bank_account_id
       JOIN fiscal_periods fp ON fp.id = $2 AND fp.entity_id = $1
      WHERE ba.entity_id = $1 AND rs.entity_id = $1 AND ba.is_active = true
        AND rs.status IN ('balanced', 'approved', 'posted')
        AND rs.start_date <= fp.start_date
        AND rs.end_date >= fp.end_date
        AND (rs.variance <> 0 OR rs.arithmetic_computed_at IS NULL)
      ORDER BY ba.account_name`,
    [entityId, periodId]
  );
  const sinAritmetica = sesionesSospechosas.rows.filter((r) => r.sin_aritmetica);
  const conResidual = sesionesSospechosas.rows.filter((r) => !r.sin_aritmetica);
  const noArithmetic = textIn({ key: 'accounting.close.detail.no_arithmetic' }, language);
  checklist.push({
    codigo: 'bank-variance-frozen',
    item: CLOSE_CHECK_ITEMS['bank-variance-frozen'],
    is_complete: sesionesSospechosas.rows.length === 0,
    severity: sinAritmetica.length > 0 ? 'blocking' : 'warning',
    details:
      sesionesSospechosas.rows.length > 0
        ? sesionesSospechosas.rows
            // La variación viaja como CADENA tal cual la guarda la columna
            // (DECIMAL 19,4): recortarla a dos decimales al mostrarla es el
            // defecto que F05a cazó tres veces.
            .map((r) => `${r.account_name}: ${r.sin_aritmetica ? noArithmetic : `variance ${r.variance}`}`)
            .join('; ')
        : undefined,
  });
  if (sinAritmetica.length > 0) {
    found('blocking', {
      key: 'accounting.close.finding.sessions_without_arithmetic',
      params: { count: sinAritmetica.length },
    }, language);
  }
  if (conResidual.length > 0) {
    found('warning', { key: 'accounting.close.warning.frozen_variance', params: { count: conResidual.length } }, language);
  }

  // 2c. LAS PARTIDAS CONCILIATORIAS VENCIDAS. El criterio es el de
  // `derivarEscalamiento` (reconciling-items.ts), literal: 'vencido' lo dice
  // EL CALENDARIO —el día después de `fecha_esperada`— y lo derivado gana a
  // lo guardado; sin fecha esperada se respeta lo escrito en la columna. Se
  // mide contra CURRENT_DATE y no contra el fin del periodo porque el
  // escalamiento es del reloj de quien persigue, no del mes que se cierra:
  // una partida vencida se persigue HOY, la cierre quien la cierre.
  //
  // SUM(ABS(...)) y no la suma firmada: el signo de `importe` es su
  // aportación a la conciliación, y sumar firmado dejaría que un cheque en
  // circulación tape a un depósito en tránsito — la magnitud perseguida es
  // la suma de magnitudes.
  const partidasVencidas = await q<{ count: string; importe: string }>(
    `SELECT COUNT(*)::text AS count, COALESCE(SUM(ABS(ri.importe)), 0)::text AS importe
       FROM reconciling_items ri
      WHERE ri.entity_id = $1
        AND ri.resuelta_at IS NULL
        AND ((ri.fecha_esperada IS NOT NULL AND ri.fecha_esperada < CURRENT_DATE)
          OR (ri.fecha_esperada IS NULL AND ri.escalamiento = 'vencido'))`,
    [entityId]
  );
  const vencidas = parseInt(partidasVencidas.rows[0].count, 10);
  checklist.push({
    codigo: 'bank-items-overdue',
    item: CLOSE_CHECK_ITEMS['bank-items-overdue'],
    is_complete: vencidas === 0,
    severity: 'warning',
    details:
      vencidas > 0
        ? textIn({ key: 'accounting.close.detail.items_overdue', params: { count: vencidas, amount: partidasVencidas.rows[0].importe } }, language)
        : undefined,
  });
  if (vencidas > 0) {
    found('warning', { key: 'accounting.close.warning.items_overdue', params: { count: vencidas } }, language);
  }

  // 2d. LOS MOVIMIENTOS QUE NADIE EXPLICA. Mismo criterio literal que
  // `movimientosSinExplicar` (reconciliation-service.ts): el cotejo VIVO se
  // le pregunta a `reconciliation_matches` (unapplied_at IS NULL), nunca a la
  // caché `is_matched`, y una partida conciliatoria que cite el movimiento
  // también lo explica. ACUMULADO hasta el fin del periodo y no acotado a él,
  // porque los saldos que la conciliación compara son acumulados: un cargo de
  // marzo sin registrar en agosto sigue dentro del saldo que el banco publica
  // en agosto. `bank_transactions` no tiene entity_id: la frontera es el JOIN
  // a `bank_accounts`, DENTRO del SQL.
  const sinExplicar = await q<{ count: string; importe: string }>(
    `SELECT COUNT(*)::text AS count, COALESCE(SUM(ABS(bt.amount)), 0)::text AS importe
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id
      WHERE ba.entity_id = $1 AND ba.is_active = true
        AND bt.transaction_date <= (SELECT end_date FROM fiscal_periods WHERE id = $2)
        AND NOT EXISTS (
              SELECT 1 FROM reconciliation_matches rm
               WHERE rm.bank_transaction_id = bt.id AND rm.unapplied_at IS NULL)
        AND NOT EXISTS (
              SELECT 1 FROM reconciling_items ri
               WHERE ri.bank_transaction_id = bt.id AND ri.entity_id = ba.entity_id)`,
    [entityId, periodId]
  );
  const lineasSinExplicar = parseInt(sinExplicar.rows[0].count, 10);
  // La política que F05c dejó en el panel decide si esto avisa o bloquea.
  const polLinea = await getPolicy(ctxPanel, 'linea_banco_sin_partida_al_cierre');
  const severidadLinea = severidadDeLineaSinPartida(polLinea.value);
  checklist.push({
    codigo: 'bank-lines-unexplained',
    item: CLOSE_CHECK_ITEMS['bank-lines-unexplained'],
    is_complete: lineasSinExplicar === 0,
    severity: severidadLinea,
    details:
      lineasSinExplicar > 0
        ? textIn({ key: 'accounting.close.detail.bank_lines_unexplained', params: { count: lineasSinExplicar, amount: sinExplicar.rows[0].importe } }, language)
        : undefined,
  });
  if (lineasSinExplicar > 0) {
    found(severidadLinea, {
      key: 'accounting.close.finding.bank_lines_unexplained',
      params: { count: lineasSinExplicar },
    }, language);
  }

  // 3. Check invoices reviewed
  const draftInvoices = await q<{ count: string }>(
    `SELECT COUNT(*) as count FROM invoices
     WHERE entity_id = $1
     AND invoice_date BETWEEN (SELECT start_date FROM fiscal_periods WHERE id = $2)
                           AND (SELECT end_date FROM fiscal_periods WHERE id = $2)
     AND status = 'draft'`,
    [entityId, periodId]
  );
  const draftInvCount = parseInt(draftInvoices.rows[0].count, 10);
  checklist.push({
    codigo: 'invoices-reviewed',
    item: CLOSE_CHECK_ITEMS['invoices-reviewed'],
    is_complete: draftInvCount === 0,
    severity: 'warning',
    details: draftInvCount > 0 ? `${draftInvCount} draft invoices` : undefined,
  });
  if (draftInvCount > 0) warnings.push(`${draftInvCount} draft invoices in period`);

  // 3b. MNE-001-148 · FEES RECORDED WITHOUT THE ISR WITHHELD. Only a warning:
  // the firm chose to record them, and what is at stake is the deduction
  // (LISR 27-V), which the close cannot fix.
  if (mexicanBooks) {
    const unwithheldFees = await q<{ total_ofensores: string }>(FEES_WITHOUT_WITHHOLDING_ROWS, [entityId, periodId, 1]);
    const unwithheldCount = parseInt(unwithheldFees.rows[0]?.total_ofensores ?? '0', 10);
    checklist.push({
      codigo: 'fees-without-withholding',
      item: CLOSE_CHECK_ITEMS['fees-without-withholding'],
      is_complete: unwithheldCount === 0,
      severity: 'warning',
      details:
        unwithheldCount > 0
          ? `${unwithheldCount} CFDI(s) recorded as issued without the withholding the law requires: the expense may not be deductible (LISR 27-V)`
          : undefined,
    });
    if (unwithheldCount > 0) {
      warnings.push(`${unwithheldCount} CFDI(s) recorded without the withholding the law requires (LISR 27-V)`);
    }
  }

  // 4. Check depreciation calculated
  //
  // El gemelo del item bancario, con la misma mentira por vacuidad: cero
  // activos daba «Depreciation calculated and posted» sin que existiera
  // depreciación alguna que calcular. Mismo remedio: el universo viaja en el
  // conteo y con cero activos el item confiesa que no comprobó nada.
  //
  // MNE-001-646 · A month is depreciated while the ledger backs its row
  // (`heldAtCloseSql`): a reversed or voided entry leaves the asset owing it.
  // CONTRACT (MNE-001-852): the ledger at the END of the period, like every balance
  // of this checklist, so a reversal dated later does not leave this month owed:
  // it is named here (`reversed_later`) and in the month it does change (`taken_back`), as a warning.
  //
  // MNE-001-887 · Land (401) is never in use for this box: it owes no month,
  // and a register of land alone has nothing to depreciate.
  //
  // MNE-001-881 · The same read brings the owing assets that carry units of
  // production on either book, so the box can name them. `owes` is computed
  // once per asset; the order is written into the SQL (COLLATE "C").
  const reversed = await reversedMonthsAtClose(entityId, periodId, client);
  const undepreciatedAssets = await q<{
    total: string;
    registered: string;
    sin_depreciar: string;
    before_tax_start: string;
    back_later: string;
    reversed_later: string;
    taken_back: string;
    moved: string;
    por_unidades: UnitsCandidate[];
    out_of_use: Array<{ asset_number: string; status: string }>;
  }>(
    `SELECT COUNT(*) FILTER (WHERE a.active) as total,
            COUNT(*) as registered,
            COUNT(*) FILTER (WHERE a.owes) as sin_depreciar,
            COUNT(*) FILTER (WHERE a.owes AND a.before_tax_start) as before_tax_start,
            COUNT(*) FILTER (WHERE a.owes AND a.stands_today) as back_later,
            COUNT(*) FILTER (WHERE a.active AND a.reversed_later) as reversed_later,
            COUNT(*) FILTER (WHERE a.active AND NOT a.owes AND a.taken_back) as taken_back,
            COUNT(*) FILTER (WHERE a.active AND NOT a.owes AND (a.taken_back OR a.reversed_later)) as moved,
            COALESCE(json_agg(json_build_object(
              'asset_number', a.asset_number, 'asset_name', a.asset_name,
              'depreciation_method', a.depreciation_method,
              'book_depreciation_method', a.book_depreciation_method,
              'tax_depreciation_method', a.tax_depreciation_method
            ) ORDER BY a.asset_number COLLATE "C") FILTER (WHERE a.owes AND 'units_of_production' IN
              (a.depreciation_method, a.book_depreciation_method, a.tax_depreciation_method)), '[]') as por_unidades,
            COALESCE(json_agg(json_build_object('asset_number', a.asset_number, 'status', a.status)
              ORDER BY a.asset_number COLLATE "C") FILTER (WHERE NOT a.active), '[]') as out_of_use
     FROM (
       SELECT fa.asset_number, fa.asset_name, fa.depreciation_method,
              fa.book_depreciation_method, fa.tax_depreciation_method,
              fa.status = 'active' AND NOT fa.non_depreciable AS active,
              fa.status,
              fa.status = 'active' AND NOT fa.non_depreciable AND NOT ${heldAtCloseSql('$3')} AS owes,
              fa.id = ANY($4::uuid[]) AS stands_today,
              fa.id = ANY($5::uuid[]) AS taken_back,
              fa.id = ANY($6::uuid[]) AS reversed_later,
              ${scheduleStartSql('fa', 'tax')} > (SELECT end_date FROM fiscal_periods WHERE id = $2 AND entity_id = $1) AS before_tax_start
         FROM fixed_assets fa
        WHERE fa.entity_id = $1
     ) a`,
    [entityId, periodId, reversed.held, reversed.standsToday, reversed.takenBack, reversed.reversedLater]
  );
  const totalActivos = parseInt(undepreciatedAssets.rows[0].total, 10);
  const registeredAssets = parseInt(undepreciatedAssets.rows[0].registered, 10);
  let undepCount = parseInt(undepreciatedAssets.rows[0].sin_depreciar, 10);
  // MNE-001-1354 · When the panel posts the tax book, an asset owes nothing before the first month used whole.
  const beforeTaxStart = Number(undepreciatedAssets.rows[0].before_tax_start ?? 0);
  if (beforeTaxStart > 0 && (await getPolicy(ctxPanel, 'base_depreciacion')).value === 'tasa_lisr') undepCount -= beforeTaxStart;
  // Which of the two methods governs is the panel's answer, read only when
  // there is a candidate: a firm without such an asset pays no extra query.
  let byUnits = undepreciatedAssets.rows[0].por_unidades;
  if (byUnits.length > 0) {
    const basis = (await getPolicy(ctxPanel, 'base_depreciacion')).value as BaseDepreciacion;
    byUnits = byUnits.filter((a) => metodoDeLaBase(a, basis) === DepreciationMethod.UNITS_OF_PRODUCTION);
  }
  const unitsNote = byUnits.length > 0 ? unitsOfProductionNote(byUnits) : null;
  // MNE-001-880 · A REGISTER WITH ASSETS AND NONE IN USE HAS NOTHING TO
  // DEPRECIATE. With every asset retired (or fully depreciated) the box said
  // that no asset was registered and that it could not check, and it stayed
  // open: false twice. It was checked, and no asset owes the month. The
  // assets out of use are named by state, from the same read. An EMPTY
  // register is another fact and stays as it was: open, could not check.
  const noneInUse = totalActivos === 0 && registeredAssets > 0;
  const reversedParts: ClosePart[] = (
    [
      ['back_later', undepreciatedAssets.rows[0].back_later],
      ['reversed_later', undepreciatedAssets.rows[0].reversed_later],
      ['assets_taken_back', undepreciatedAssets.rows[0].taken_back],
    ] as const
  )
    .filter(([, n]) => Number(n ?? 0) > 0)
    .map(([part, n]) => ({ key: `accounting.close.part.${part}` as const, params: { count: Number(n), period: dueno.rows[0].period_name } }));
  const movedAssets = Number(undepreciatedAssets.rows[0].moved ?? 0);
  const depreciationDetail = [
    undepCount > 0
      ? `${undepCount} assets without depreciation${unitsNote ? `; ${unitsNote}` : ''}`
      : noneInUse
        ? '0 fixed assets in use: nothing to depreciate'
        : null,
    boxDetails(reversedParts) ?? null,
    assetsOutOfUseNote(undepreciatedAssets.rows[0].out_of_use),
  ].filter((part) => part !== null);
  // ACT-2 (#322): an empty register is only "nothing to check" when the
  // ledger agrees. Fixed assets on the balance sheet with no asset registered
  // means the month was never depreciated, and that is a finding, not a pass.
  // The register is empty only when it holds NO asset in any status: a fully
  // depreciated asset keeps its gross cost on the books legitimately, and
  // telling the accountant to register it again would duplicate it.
  const unregistered =
    registeredAssets === 0 ? await fixedAssetBalanceWithoutRegister(entityId, finDelPeriodo, client) : null;
  // MNE-001-129 (#128): the panel promised this box follows
  // `depreciacion_faltante_al_cierre` and it carried a literal 'warning'. The
  // policy speaks of ACTIVE assets whose run is missing, so it weighs the box
  // only when there are some; an empty register is "could not check" and
  // keeps warning, or 'bloquear' would freeze every entity without assets.
  const polDepreciation = await getPolicy(ctxPanel, 'depreciacion_faltante_al_cierre');
  const depreciationSeverity: CloseCheckSeverity =
    totalActivos > 0 && !(undepCount === 0 && movedAssets > 0) ? severityOfMissingAccrual(polDepreciation.value) : 'warning';
  checklist.push({
    codigo: 'depreciation-posted',
    item: CLOSE_CHECK_ITEMS['depreciation-posted'],
    // `totalActivos > 0` no es adorno: sin él, cero activos fijos firmaba
    // «completo» por vacuidad. Revisado-y-bien y nada-que-revisar no son
    // lo mismo, y en un checklist de cierre esa diferencia es el punto.
    is_complete: (totalActivos > 0 && undepCount === 0 && movedAssets === 0) || noneInUse,
    severity: depreciationSeverity,
    details: unregistered
      ? `0 fixed assets registered, but the fixed-asset accounts carry ${unregistered} at ${finDelPeriodo}: ` +
        'register them (asset create) so the month can be depreciated'
      : registeredAssets === 0
        ? textIn({ key: 'accounting.close.detail.no_fixed_asset' }, language)
        : depreciationDetail.join('; ') || undefined,
  });
  if (undepCount > 0) {
    found(depreciationSeverity, { key: 'accounting.close.finding.assets_undepreciated', params: { count: undepCount } });
    if (byUnits.length > 0) found(depreciationSeverity, unitsOfProductionFinding(byUnits));
  }
  for (const part of reversedParts) found('warning', part);
  if (unregistered) {
    warnings.push(
      `Fixed-asset accounts carry ${unregistered} and no fixed asset is registered: nothing was depreciated`
    );
  }

  // 4b. MNE-001-129 (#128) · PREPAID SCHEDULES RUN FOR THE PERIOD. The panel
  // promised `amortizacion_faltante_al_cierre` turns "the checklist item"
  // red and the checklist had none: its only reader was `prepaid run`.
  // Through the POOL, like runLedgerChecks: reads of committed data, with the
  // period row already under FOR UPDATE inside a close.
  const prepaidReview = await revisionDeAmortizacionAlCierre(entityId, periodId);
  const prepaidCheck = prepaidAmortizedCheck(prepaidReview);
  checklist.push(prepaidCheck);
  // 4c. MNE-001-299 · DEFERRED REVENUE, RUN AND BACKED. Same review, kind
  // deferred_revenue, plus the liability's balance against its schedules.
  const deferredReview = await revisionDeAmortizacionAlCierre(entityId, periodId, 'deferred_revenue');
  const backing = await deferredRevenueBacking(entityId, { id: periodId, end: finDelPeriodo });
  const deferredCheck = deferredRevenueCheck(deferredReview, backing);
  checklist.push(deferredCheck);
  if (!deferredCheck.is_complete) {
    found(deferredCheck.severity, boxFinding('deferred-revenue-recognized', deferredRevenueParts(deferredReview, backing)));
  }
  if (!prepaidCheck.is_complete) {
    found(prepaidCheck.severity, boxFinding('prepaid-amortized', prepaidAmortizedParts(prepaidReview)));
  }

  // 4d. MNE-001-957 (#1068) · THE TWO STEPS `closing run` TAKES AND `close`
  // DID NOT ASK FOR: the month's benefit accrual (NIF D-3) and the closing
  // revaluation (NIF B-15). Each weighs as its panel key says, block by
  // default. Only on a month the engines can post in: a regular period that
  // is not sealed. Period 13 accrues and revalues nothing (its month did),
  // and a sealed month takes no entry, so neither has these boxes.
  if (dueno.rows[0].period_type === 'regular' && !['hard_close', 'locked'].includes(dueno.rows[0].status)) {
    const benefitsPolicy = await getPolicy(ctxPanel, 'benefit_accrual_missing_at_close', client);
    const fxPolicy = await getPolicy(ctxPanel, 'fx_revaluation_missing_at_close', client);
    const accrues = (await getPolicy(ctxPanel, BENEFIT_PAYMENT_POLICY, client)).value !== 'expense_on_payment';
    // Through the pool, like the prepaid box: the plan reads committed data.
    const accrual = accrues ? await planMonthlyProvisions(entityId, periodId) : null;
    const benefitsBox = benefitsAccruedBox(accrual, benefitsPolicy.value, language);
    const unrevalued = await unrevaluedBalancesAtClose(ctxPanel, { id: periodId, end: finDelPeriodo }, client);
    const fxBox = fxRevaluedBox(unrevalued, fxPolicy.value, finDelPeriodo);
    checklist.push(benefitsBox, fxBox);
    if (!benefitsBox.is_complete) {
      found(
        benefitsBox.severity, boxFinding('benefits-accrued', benefitsAccruedParts(accrual)),
        'en', boxFinding('benefits-accrued', benefitsAccruedParts(accrual, language))
      );
    }
    if (!fxBox.is_complete) found(fxBox.severity, boxFinding('fx-revalued', fxRevaluedParts(unrevalued, finDelPeriodo)));
  }

  // 5. THE TRIAL BALANCE, AGAINST THE LEDGER (MNE-001-049, #99).
  //
  // This box was decorative: it only foots debit_total against credit_total,
  // two sums posting raises by the same amount after validation refused any
  // entry that does not foot, so it can only catch a table written from
  // outside. That footing stays. What the box now also reads is the column
  // no other box does: the period's BEGINNING balances, the figure the
  // auxiliary publishes and the Anexo 24 attests. A correction the carry did
  // not reach leaves the month opening at the old figure, and ledger-integrity
  // stays green: its chain check only reads the links touching this period,
  // and a stale carry agrees with itself link by link.
  //
  // CONTRACT: ANY difference blocks (MNE-001-1299, CCom art. 33 E and 35): every
  // posted entry foots exactly, so 0.0001 here is a fault and not a rounding.
  const trialBalance = await q<{ diff: string }>(
    `SELECT ABS(SUM(COALESCE(debit_total, 0)) - SUM(COALESCE(credit_total, 0))) as diff
     FROM account_balances
     WHERE fiscal_period_id = $1 AND entity_id = $2`,
    [periodId, entityId]
  );
  const tbDiff = new Decimal(trialBalance.rows[0]?.diff || '0');
  const stale = await staleOpenings(entityId, periodId, q);
  const tbFindings = [
    ...(!tbDiff.isZero() ? [`Out of balance by ${tbDiff.toFixed(4)}`] : []),
    ...(stale.length > 0
      ? [
          `${stale.length} account(s) open at a figure the ledger does not give, ` +
            stale
              .slice(0, 3)
              .map((s) => `${s.code} carried ${s.carried}, ledger ${s.ledger}`)
              .join('; ') +
            ' (closing explain trial-balance lists them all)',
        ]
      : []),
  ];
  checklist.push({
    codigo: 'trial-balance',
    item: CLOSE_CHECK_ITEMS['trial-balance'],
    is_complete: tbFindings.length === 0,
    severity: 'blocking',
    details: tbFindings.length > 0 ? tbFindings.join('; ') : undefined,
  });
  if (!tbDiff.isZero()) {
    found('blocking', { key: 'accounting.close.finding.trial_balance_off', params: { amount: tbDiff.toFixed(4) } });
  }
  if (stale.length > 0) {
    found('blocking', { key: 'accounting.close.finding.stale_openings', params: { count: stale.length } });
  }

  // 5b. EL MAYOR PASA SUS VERIFICACIONES BLOQUEANTES. `runLedgerChecks`
  // existía desde F01 y el cierre NO lo consumía: sólo lo llamaban
  // `ledger check` y el verificador de respaldo, así que un periodo podía
  // cerrarse con `account_balances` desviado de las líneas posteadas o con
  // posteos sin autor en la bitácora. La balanza de arriba no lo cubre: suma
  // débitos contra créditos y un descuadre SIMÉTRICO (la caché mintiendo
  // igual en los dos lados) le pasa de largo.
  //
  // Va por el POOL y no por `client`, y es deliberado: `runLedgerChecks` no
  // acepta cliente y son lecturas de datos confirmados. Dentro del cierre
  // (R1) la fila del periodo ya está bajo FOR UPDATE, que se cruza con el
  // FOR SHARE de todo posteo, así que ningún posteo en vuelo puede colarse
  // entre esta foto y el UPDATE — la segunda conexión es el mismo costo que
  // ya paga getPolicy aquí mismo. Sin nombres corre las BLOQUEANTES
  // (balance, audit-trail), que es el contrato del catálogo; `balance` se
  // acota a este periodo, `audit-trail` es del mayor entero a propósito: un
  // posteo sin autor es un hecho sin autor, esté en el mes que esté.
  // MNE-001-662 (#602): `closing` makes `year-sweep` name the sealed years
  // this period follows, so the next close waits until period 13 is closed
  // again, while the months of that same year can still close.
  const hallazgosMayor = await runLedgerChecks(entityId, undefined, { period: periodId, closing: periodId });
  const bloqueantesMayor = hallazgosMayor.filter((h) => h.severity === 'blocking');
  checklist.push({
    codigo: 'ledger-integrity',
    item: CLOSE_CHECK_ITEMS['ledger-integrity'],
    is_complete: bloqueantesMayor.length === 0,
    severity: 'blocking',
    details:
      bloqueantesMayor.length > 0
        ? bloqueantesMayor
            .slice(0, 3)
            .map((h) => `${h.check}: ${h.referencia}`)
            .join('; ') + (bloqueantesMayor.length > 3 ? ` (+${bloqueantesMayor.length - 3})` : '')
        : undefined,
  });
  if (bloqueantesMayor.length > 0) {
    found('blocking', { key: 'accounting.close.finding.ledger_checks', params: { count: bloqueantesMayor.length } }, language);
  }

  // 6. F02 · REP-2: the REP checklist. Two counts the close did not look at:
  // the REPs that arrived and were parked (needs_review), and the period's
  // payments still without a REP — received (the payment already credited
  // its IVA; the REP is the receipt that supports that credit) and issued
  // (our OWN filing obligation, with a SAT deadline). Whether each one
  // blocks or only warns is decided by rep_faltante_recibido and
  // rep_faltante_emitido: ONLY the literal 'bloquear' blocks (closed when
  // declared); 'avisar' or an unknown value warns — an odd panel value must
  // not freeze a firm's close. rep_faltante_recibido='no_vigilar' takes the
  // supplier side out of the close altogether.
  //
  // ACOTADO POR `document_date` DENTRO DEL PERIODO. Esta casilla tenía el
  // vicio de F05c en su forma pura: contaba pre_registrations SIN ningún
  // filtro de periodo, así que un REP de noviembre aparcado avisaba sobre el
  // cierre de AGOSTO — la casilla hablaba de otro mes, igual que la sesión
  // de septiembre tildaba la conciliación de agosto. Lo que el cierre
  // pregunta es si EL PERIODO tiene pendientes, no si el buzón está vacío:
  // un REP fechado después del periodo se atiende en el cierre de SU mes, y
  // uno fechado antes era asunto del cierre anterior (la casilla 0 es la que
  // vigila que ese cierre haya ocurrido).
  if (mexicanBooks) {
    const repAparcados = await q<{ count: string }>(
      `SELECT COUNT(*) as count FROM pre_registrations
        WHERE entity_id = $1 AND document_type = 'payment'
          AND validation_status = 'needs_review'
          AND status NOT IN ('completed', 'rejected', 'duplicate')
          AND document_date BETWEEN (SELECT start_date FROM fiscal_periods WHERE id = $2)
                                AND (SELECT end_date   FROM fiscal_periods WHERE id = $2)`,
      [entityId, periodId]
    );
    const aparcados = parseInt(repAparcados.rows[0].count, 10);
    checklist.push({
      codigo: 'rep-parked',
      item: CLOSE_CHECK_ITEMS['rep-parked'],
      is_complete: aparcados === 0,
      severity: 'warning',
      details: aparcados > 0 ? textIn({ key: 'accounting.close.detail.rep_parked', params: { count: aparcados } }, language) : undefined,
    });
    if (aparcados > 0) found('warning', { key: 'accounting.close.warning.rep_parked', params: { count: aparcados } }, language);

    // MNE-001-125 (#327): only payments that really await a REP — completed,
    // applied to a document the ledger treats as PPD (a PUE never takes one),
    // and for collections only on a stamped invoice. See rep-expected.ts: the
    // same list feeds `closing explain rep-missing` and `rep missing list`.
    // The two policies are ALWAYS read (not only with a count > 0): the box
    // publishes its `severity` even when complete, so `closing check` can say
    // how strictly it watches each check.
    const [repExpected, polRecibido, polEmitido] = await Promise.all([
      listPaymentsAwaitingRep(q, entityId, { periodId }),
      getPolicy(ctxPanel, 'rep_faltante_recibido'),
      getPolicy(ctxPanel, 'rep_faltante_emitido'),
    ]);
    const watched = watchedAtClose(repExpected, polRecibido.value);
    const pagosSinRepRecibidos = watched.filter((p) => p.direction === 'received').length;
    const pagosSinRepEmitidos = watched.filter((p) => p.direction === 'issued').length;
    // Con pendientes, la severidad es la del pendiente que HAY (un cobro sin
    // REP bajo 'avisar' no puede volverse bloqueante porque la otra política
    // sea estricta); completa, es la más grave de las dos configuradas.
    const repFaltanteBloquea =
      pagosSinRepRecibidos + pagosSinRepEmitidos > 0
        ? (pagosSinRepRecibidos > 0 && polRecibido.value === 'bloquear') ||
          (pagosSinRepEmitidos > 0 && polEmitido.value === 'bloquear')
        : polRecibido.value === 'bloquear' || polEmitido.value === 'bloquear';
    checklist.push({
      codigo: 'rep-missing',
      item: CLOSE_CHECK_ITEMS['rep-missing'],
      is_complete: pagosSinRepRecibidos + pagosSinRepEmitidos === 0,
      severity: repFaltanteBloquea ? 'blocking' : 'warning',
      details:
        pagosSinRepRecibidos + pagosSinRepEmitidos > 0
          ? textIn({ key: 'accounting.close.detail.rep_missing', params: { received: pagosSinRepRecibidos, issued: pagosSinRepEmitidos } }, language)
          : undefined,
    });
    if (pagosSinRepRecibidos > 0) {
      found(polRecibido.value === 'bloquear' ? 'blocking' : 'warning', {
        key: 'accounting.close.finding.rep_missing_received',
        params: { count: pagosSinRepRecibidos },
      }, language);
    }
    if (pagosSinRepEmitidos > 0) {
      found(polEmitido.value === 'bloquear' ? 'blocking' : 'warning', {
        key: 'accounting.close.finding.rep_missing_issued',
        params: { count: pagosSinRepEmitidos },
      }, language);
    }
    // Collections of stamped invoices whose method is not in the mirror: the
    // ledger assumed PUE, so they are not counted above, but the doubt is
    // said out loud rather than hidden.
    if (repExpected.unknownIssuedMethod.length > 0) {
      found('warning', { key: 'accounting.close.warning.payment_method_unknown', params: { count: repExpected.unknownIssuedMethod.length } }, language);
    }
  }

  // 7. F07a · EL AGRUPADOR DEL ANEXO 24 EN LAS CUENTAS QUE SE MOVIERON.
  //
  // La casilla que faltaba en TODAS las tarjetas. El CFF art. 28 fr. IV pide
  // entregar el catálogo de cuentas con su código agrupador, y hasta aquí el
  // cierre no preguntaba por él ni una vez: un mes se cerraba «limpio» y la
  // presentación era imposible, cosa que se descubría al armar el XML.
  //
  // POR QUÉ AVISA Y NO BLOQUEA (por omisión). Cerrar el mes y presentarlo
  // ante el SAT son dos plazos distintos, y una cuenta sin mapear sólo rompe
  // el segundo: congelar los libros por un catálogo fiscal confunde dos
  // obligaciones. La política 'agrupador_faltante_al_cierre' es la que lo
  // decide y SÓLO el literal 'bloquear' bloquea — mismo criterio defensivo
  // que rep_faltante_* y que severidadDeLineaSinPartida: un valor raro del
  // panel no puede congelar el cierre de un despacho.
  //
  // POR QUÉ LA POBLACIÓN SE FIJA AQUÍ Y NO LA ELIGE EL PANEL. El alcance de
  // la compuerta ('agrupador_alcance_de_la_compuerta') gobierna a `map check`,
  // que mira el CATÁLOGO entero — ahí sí cabe preferir cubrirlo antes de que
  // se mueva. En el cierre lo que está en juego son la BALANZA y las PÓLIZAS
  // de ESTE periodo, y su conjunto de cuentas no es una preferencia: es un
  // hecho de los datos. Por eso la casilla pide el alcance explícito y su
  // prosa puede afirmar lo que afirma.
  //
  // Y SE ACUMULA HASTA EL CORTE, no se acota al periodo: una cuenta que se
  // movió en enero y no en marzo sigue llevando SaldoIni en la balanza de
  // marzo, el SAT la lee, y acotar al mes la habría dejado pasar justo en el
  // cierre donde hace falta.
  //
  // Va por el POOL y no por `client`, como runLedgerChecks y por lo mismo:
  // son lecturas de datos confirmados y dentro del cierre la fila del periodo
  // ya está bajo FOR UPDATE.
  if (mexicanBooks) {
    const polAgrupador = await getPolicy(ctxPanel, 'agrupador_faltante_al_cierre');
    const cobertura = await checkMappingCoverageDetallada(entityId, 'sat-agrupador', {
      tenantId: ctxPanel.tenantId,
      hasta: finDelPeriodo,
      alcance: 'cuentas_con_movimientos',
    });
    const sinAgrupador = cobertura.huecos;
    const casillaAgrupador = casillaDelAgrupador(cobertura, polAgrupador.value, finDelPeriodo, language);
    checklist.push(casillaAgrupador);
    if (sinAgrupador.length > 0) {
      found(casillaAgrupador.severity, {
        key: 'accounting.close.finding.accounts_without_agrupador',
        params: { count: sinAgrupador.length },
      }, language);
    }
  }

  // 8. MNE-001-035 (#98) · EACH SUBLEDGER AGREES WITH ITS CONTROL ACCOUNT.
  // `runArChecks` was born as the battery this checklist would consume and
  // its `subledger-delta` probe is blocking, yet nothing here asked: a month
  // could be hard-closed with 1 240 000 on the control and 1 190 000 in the
  // subledger, and correcting it afterwards takes a reopen. Through the POOL,
  // like runLedgerChecks and for the same reason: reads of committed data,
  // with the period row already under FOR UPDATE inside a close. Both sides
  // at the period's last day (MNE-001-650).
  for (const code of ['ar-subledger-delta', 'ap-subledger-delta'] as const) {
    const side = await readSubledgerSide(entityId, code, finDelPeriodo);
    const check = subledgerDeltaCheck(code, side);
    checklist.push(check);
    if (!check.is_complete) found(check.severity, boxFinding(code, subledgerDeltaParts(code, side)));
  }

  // 8b. MNE-001-1214 (#1464) · SO DOES THE INVENTORY OF AN ENTITY THAT KEEPS
  // ITEMS, by the service of `inventory reconcile`. An entity that did not
  // adopt the engine has no item subledger, so it has no box and its panel is
  // not asked. What does not move the balance is said as a warning.
  const inventory = await reconcileInventory({ tenantId: ctxPanel.tenantId, entityId }, finDelPeriodo);
  if (inventory.applies) {
    const box = inventorySubledgerBox(inventory, (await getPolicy(ctxPanel, 'inventory_subledger_difference_at_close')).value);
    checklist.push(box);
    if (box.details) {
      found(box.is_complete ? 'warning' : box.severity, `${box.item}: ${box.details}`);
    }
  }

  // 8c. MNE-001-886 part 2 (#1069) · THE FIXED-ASSET REGISTER AGREES WITH ITS
  // CONTROL ACCOUNTS (NIF C-6: the register explains the cost and the
  // accumulated depreciation the ledger carries). A warning, never a block.
  // Through the pool, like check 8, at the period's last day.
  const assetTie = assetRegisterTieBox(await reconcileAssetRegister(ctxPanel.tenantId, entityId, finDelPeriodo));
  checklist.push(assetTie);
  if (!assetTie.is_complete) warnings.push(`${assetTie.item}: ${assetTie.details}`);

  // 9. MNE-001-147 (#309) · THE WITHHOLDING ROLES FOLLOW THE PANEL'S LAYOUT.
  // A warning and never a block, by the owner's decision: the month posts
  // fine either way, only not on the accounts the firm chose. Through the
  // pool, like checks 7 and 8.
  if (mexicanBooks) {
    const [withholding] = await censusWithholdingLayout({ tenantId: ctxPanel.tenantId, entityId });
    const withholdingOff = withholding !== undefined && needsSync(withholding);
    checklist.push({
      codigo: 'withholding-accounts-layout',
      item: CLOSE_CHECK_ITEMS['withholding-accounts-layout'],
      is_complete: !withholdingOff,
      severity: 'warning',
      details: withholdingOff
        ? `${describeWithholdingPlan(withholding).join('; ')} (account role sync --dry-run shows the plan)`
        : undefined,
    });
    if (withholdingOff) warnings.push(`${CLOSE_CHECK_ITEMS['withholding-accounts-layout']}: account role sync`);
  }

  // 9b. MNE-001-1042 (#1076) · THE NEXT PAY RUN HAS ITS WORK-RISK PREMIUM.
  // Only for a Mexican entity with workers. A warning and never a block: the
  // month being closed does not depend on it, the next pay run does.
  const nextPremium = await censusRiskPremiumOfNextPeriod({ tenantId: ctxPanel.tenantId, entityId }, toCalendarDate(new Date()));
  if (nextPremium.entities > 0) {
    const [lacks] = nextPremium.missing;
    checklist.push({
      codigo: 'risk-premium-missing',
      item: CLOSE_CHECK_ITEMS['risk-premium-missing'],
      is_complete: !lacks,
      severity: 'warning',
      details: lacks
        ? `${lacks.entityName}: ${lacks.registration === null ? 'no IMSS employer registration' : `no premium of registration ${lacks.registration}`} ` +
          `on ${lacks.missingOn}, so the next pay-run calculate is refused (${riskPremiumCommand(lacks)})`
        : undefined,
    });
    if (lacks) warnings.push(`${CLOSE_CHECK_ITEMS['risk-premium-missing']}: ${riskPremiumCommand(lacks)}`);
  }

  // 10. MNE-001-119 (#312) · THE SAT CENSUS AGAINST THE BOOKS. Only for an
  // entity that has loaded a census at all: the box is opt-in by use, so a
  // firm that never loads one is not nagged by a check it cannot pass.
  if (mexicanBooks) {
    const rangoDelPeriodo = await q<{ start_date: string }>(
      `SELECT to_char(start_date, 'YYYY-MM-DD') AS start_date FROM fiscal_periods WHERE id = $2 AND entity_id = $1`,
      [entityId, periodId]
    );
    const census = await reconcileCensus(
      entityScope(ctxPanel.tenantId, entityId), rangoDelPeriodo.rows[0].start_date, finDelPeriodo
    );
    if (census.hasLoads) {
      const box = censusBox(census, await censusGapPolicy(ctxPanel));
      checklist.push(box);
      if (!box.is_complete) found(box.severity, boxFinding('sat-census-missing', censusParts(census)));
    }
  }

  // 11. MNE-001-661 (#602) · THE YEAR'S LAST PERIOD WAITS FOR THE OTHERS. Only
  // on that period: it is the one whose seal sweeps the result, and a monthly
  // close has nothing to say here. One statement for the whole year, and the
  // panel says whether the firm seals over periods that still take entries.
  let unsealed_periods: UnsealedPeriod[] | undefined;
  if (dueno.rows[0].closes_year) {
    unsealed_periods = (await q<{ period_name: string; status: string }>(
      UNSEALED_PERIODS_OF_YEAR, [entityId, periodId]
    )).rows;
    const yearSeal = await getPolicy(ctxPanel, 'year_seal_with_unsealed_months', client);
    const box = yearMonthsSealedBox(unsealed_periods, yearSeal.value, dueno.rows[0].status);
    checklist.push(box);
    // The finding alone: it opens with the periods, which is what is acted on.
    // As prose: where it blocks, the seal is refused before the generic refusal, by a key of its own.
    if (box.details) found(box.severity, box.details);

    // 11b. MNE-001-869 (#1068) · THE YEAR'S MONTHS HAVE THEIR REVALUATION AND
    // ACCRUAL, AND THE THREE JUDGEMENTS ARE SIGNED. The attestations name
    // NIF A-2 (going concern uncertainties), B-13 and B-10: a Mexican entity's, as the key that weighs them.
    const accrues = (await getPolicy(ctxPanel, BENEFIT_PAYMENT_POLICY, client)).value !== 'expense_on_payment';
    const gaps = await yearMonthGaps(ctxPanel, periodId, accrues, client);
    const gapsBox = yearMonthsRevaluedAccruedBox(
      gaps,
      {
        fx: (await getPolicy(ctxPanel, 'fx_revaluation_missing_at_close', client)).value,
        benefits: (await getPolicy(ctxPanel, 'benefit_accrual_missing_at_close', client)).value,
      },
      dueno.rows[0].status
    );
    checklist.push(gapsBox);
    if (gapsBox.details) found(gapsBox.severity, boxFinding('year-months-revalued-accrued', yearMonthsRevaluedAccruedParts(gaps)));
    if (dueno.rows[0].jurisdiction === 'MX') {
      const missing = await missingYearCloseAttestations(entityId, periodId, client);
      const signedBox = yearAttestationsBox(
        missing,
        (await getPolicy(ctxPanel, 'year_seal_attestations', client)).value,
        dueno.rows[0].status
      );
      checklist.push(signedBox);
      if (signedBox.details) found(signedBox.severity, boxFinding('year-attestations-signed', yearAttestationsParts(missing)));
    }
    // 11c. MNE-001-884 (#1464) · PURCHASES THAT NEVER BECAME COST OF SALES.
    const outflowBox = inventoryOutflowBox(await inventoryWithoutOutflow(ctxPanel, periodId, client));
    checklist.push(outflowBox);
    if (outflowBox.details) {
      found(outflowBox.severity, `${outflowBox.item}: ${outflowBox.details}`);
    }
  }

  const status: PeriodCloseStatus = {
    can_close: blocking_issues.length === 0,
    blocking_issues,
    warnings,
    checklist,
    ...(unsealed_periods ? { unsealed_periods } : {}),
  };
  REASONS.set(status, reasons);
  return status;
}

export async function softClosePeriod(
  periodId: string,
  entityId: string,
  userId: string,
  reason?: string
): Promise<FiscalPeriod> {
  // Cierre y rastro en la MISMA transacción. Antes eran dos query()
  // independientes: si el renglón de auditoría fallaba, el periodo quedaba
  // cerrado sin constancia de quién lo cerró. Y desde R1 el CHECKLIST también
  // vive dentro: se evaluaba fuera, así que un posteo en vuelo podía
  // confirmar entre la foto y el UPDATE — el periodo cerraba con un checklist
  // que no lo contaba. El FOR UPDATE de la fila se cruza con el FOR SHARE que
  // todo posteo toma (posting.ts): la foto y el acto son el mismo instante.
  return withTransaction(async (client) => {
    const candado = await client.query<{ status: string }>(
      'SELECT status FROM fiscal_periods WHERE id = $1 AND entity_id = $2 FOR UPDATE',
      [periodId, entityId]
    );
    if (candado.rows.length === 0) {
      throw new AccountingError('PERIOD_NOT_FOUND', { key: 'error.PERIOD_NOT_FOUND' });
    }
    if (candado.rows[0].status !== 'open') {
      throw new AccountingError('PERIOD_NOT_OPEN', { key: 'error.PERIOD_NOT_OPEN' });
    }

    const status = await getPeriodCloseStatus(periodId, entityId, client);
    if (!status.can_close) {
      throw cannotClose(status);
    }

    const result = await client.query<FiscalPeriod>(
      `UPDATE fiscal_periods
       SET status = 'soft_close', soft_close_date = NOW(), closed_by = $1,
           close_checklist = $2
       WHERE id = $3 AND entity_id = $4 AND status = 'open'
       RETURNING *`,
      [userId, JSON.stringify(status.checklist), periodId, entityId]
    );

    if (result.rows.length === 0) {
      throw new AccountingError('PERIOD_NOT_OPEN', { key: 'error.PERIOD_NOT_OPEN' });
    }

    await registrarAuditoria(client, {
      tenantId: await inquilinoDe(client, entityId),
      legalEntityId: entityId,
      userId,
      action: 'close',
      entityType: 'fiscal_period',
      entityId: periodId,
      newValues: { status: 'soft_close' },
      reason,
    });

    return result.rows[0];
  });
}

/** El inquilino del contexto, o el de la entidad. */
async function inquilinoDe(client: pg.PoolClient, entityId: string): Promise<string> {
  const delContexto = currentTenant();
  if (delContexto) return delContexto;
  const r = await client.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM legal_entities WHERE id = $1',
    [entityId]
  );
  const tenantId = r.rows[0]?.tenant_id;
  if (!tenantId) {
    throw new AccountingError(
      'TENANT_NO_RESUELTO',
      { key: 'error.TENANT_NO_RESUELTO.close', params: { entity: entityId } }
    );
  }
  return tenantId;
}

/** A hard-closed period, with what its carry-forward reached. */
export type HardClosedPeriod = FiscalPeriod & {
  carry_forward: CarryForwardResult;
  /** The fiscal year this close sealed to its last period, or null. */
  fiscal_year_closed: number | null;
};

export async function hardClosePeriod(
  periodId: string,
  entityId: string,
  userId: string,
  reason?: string
): Promise<HardClosedPeriod> {
  // Closing entries are created with the transaction's client (atomic with
  // the hard close), so attestation must fire here, AFTER commit.
  const closingEntryIds: string[] = [];
  let emitidosDelCierre = 0;
  let reversasDelCierre = 0;
  let avisosDelCierre: string[] = [];
  const closed = await withTransaction(async (client) => {
    // Verify soft_close
    const periodResult = await client.query<FiscalPeriod>(
      'SELECT * FROM fiscal_periods WHERE id = $1 AND entity_id = $2 FOR UPDATE',
      [periodId, entityId]
    );

    if (periodResult.rows.length === 0) {
      throw new AccountingError('PERIOD_NOT_FOUND', { key: 'error.PERIOD_NOT_FOUND' });
    }

    const period = periodResult.rows[0];

    if (period.status !== FiscalPeriodStatus.SOFT_CLOSE) {
      throw new AccountingError(
        'PERIOD_NOT_SOFT_CLOSED',
        { key: 'error.PERIOD_NOT_SOFT_CLOSED' }
      );
    }

    // The seal re-reads the checklist, like the soft close does. Passing it
    // at soft close is not enough: the period's entries are frozen, but a
    // document dated in it can still reach a subledger afterwards, and the
    // subledger check reads the period's end (#98, MNE-001-650); only the CLI
    // used to ask again before the irreversible step — REST and any other
    // caller sealed it anyway.
    const status = await getPeriodCloseStatus(periodId, entityId, client);
    // MNE-001-661 (#602). The annual seal over a period that still takes
    // entries is refused by key, naming each one, before the generic refusal.
    const waiting = status.checklist.find((c) => c.codigo === 'year-months-sealed');
    if (waiting && !waiting.is_complete && waiting.severity === 'blocking') {
      const unsealed = status.unsealed_periods ?? [];
      throw new AccountingError(
        'YEAR_MONTHS_NOT_SEALED',
        {
          key: 'error.YEAR_MONTHS_NOT_SEALED',
          params: { period: period.period_name, count: unsealed.length, periods: nameUnsealed(unsealed) },
        },
        { unsealed_periods: unsealed }
      );
    }
    if (!status.can_close) {
      throw cannotClose(status);
    }

    // Check if this is a year-end period (last period in fiscal year)
    const isYearEnd = await client.query<{ is_last: boolean }>(
      `SELECT (fp.period_number = MAX(fp2.period_number)) as is_last
       FROM fiscal_periods fp
       JOIN fiscal_periods fp2 ON fp2.fiscal_year_id = fp.fiscal_year_id
       WHERE fp.id = $1
       GROUP BY fp.period_number`,
      [periodId]
    );

    // Generate closing entries for year-end
    if (isYearEnd.rows[0]?.is_last) {
      const cierre = await generateClosingEntries(
        client,
        entityId,
        periodId,
        userId,
        new Date(period.end_date),
        reason
      );
      // Los espejos de la reversa también son asientos nuevos: se atestan
      // igual que los del cierre.
      closingEntryIds.push(...cierre.ids, ...cierre.reversas);
      reversasDelCierre = cierre.reversas.length;
      avisosDelCierre = cierre.avisos;
      emitidosDelCierre = cierre.ids.length;
    }

    // Carry balance-sheet endings into the next period's beginnings.
    // Runs AFTER closing entries so a year-end carry already reflects the
    // P&L swept into retained earnings.
    const carry = await carryForwardBalances(client, entityId, periodId);

    // Hard close
    // MNE-001-869: the checklist the seal passed is the one kept, so the
    // year's seal reads what the month lacked when it was sealed.
    const sealed = await client.query(
      `UPDATE fiscal_periods
       SET status = 'hard_close', hard_close_date = NOW(), close_checklist = $3
       WHERE id = $1 AND entity_id = $2 AND status = 'soft_close'`,
      [periodId, entityId, JSON.stringify(status.checklist)]
    );
    if (sealed.rowCount !== 1) throw new AccountingError('PERIOD_NOT_SOFT_CLOSED', { key: 'error.PERIOD_NOT_SOFT_CLOSED' });
    const yearClosed = await closeFiscalYearIfSealed(client, entityId, periodId);

    // El sello duro deja rastro en la misma transacción, igual que el suave.
    // Antes NO auditaba nada: el único vestigio era hard_close_date, sin
    // quién ni por qué — y es el acto que genera asientos de cierre y
    // arrastra saldos.
    await registrarAuditoria(client, {
      tenantId: await inquilinoDe(client, entityId),
      legalEntityId: entityId,
      userId,
      action: 'close',
      entityType: 'fiscal_period',
      entityId: periodId,
      oldValues: { status: 'soft_close' },
      newValues: {
        status: 'hard_close',
        closing_entries: emitidosDelCierre,
        // Sólo cuando hubo: un cierre normal no ensucia el rastro con ceros.
        ...(reversasDelCierre > 0 ? { closing_reversals: reversasDelCierre } : {}),
        ...(avisosDelCierre.length > 0 ? { resultados_sin_barrer: avisosDelCierre } : {}),
        carried_into: carry.periods,
        ...(carry.stopped_at_locked ? { carry_stopped_at_locked: carry.stopped_at_locked } : {}),
        ...(yearClosed !== null ? { fiscal_year_closed: yearClosed } : {}),
      },
      reason,
    });

    // Candado sobre los asientos del periodo. Era un UPDATE, y el UPDATE no
    // escribía nada: `SET status = CASE WHEN status='posted' THEN 'posted'
    // ELSE status END` asigna a cada fila el valor que ya tenía. Medido sobre
    // un periodo de 1.5 M asientos, cambiaba 0 filas de 1 500 000.
    //
    // No escribir el dato no significa no pagarlo. Postgres versiona igual
    // cada fila «actualizada», rehace sus doce índices —`status` está indexado
    // tres veces, así que no hay actualización HOT que lo salve— y dispara
    // `journal_entries_posteado_inmutable` (041, ENABLE ALWAYS desde la 058)
    // una vez POR FILA, que a su vez arma dos JSONB para compararlos. Medido:
    // 400 k asientos → 36 s; 800 k → 87 s. Con el statement_timeout de 60 s
    // que el pool ya aplica, el cierre duro de un inquilino grande moría en
    // esta sentencia con 57014 y `withTransaction` revertía TODO lo anterior
    // —arrastre de saldos, sello de hard_close y su renglón de auditoría—,
    // así que el periodo no cerraba nunca y el motivo aparecía como «tardó
    // demasiado» en la sentencia que menos hacía de todo el cierre.
    //
    // El candado sí se quería, y es lo único que el UPDATE conseguía: se pide
    // directamente. FOR UPDATE toma exactamente la misma fuerza de bloqueo
    // sobre las mismas filas, sin versionarlas ni tocar índices ni despertar
    // el disparador. Los mismos 1.5 M de asientos: 2 s en vez de 87 s.
    await client.query(
      `SELECT id FROM journal_entries
       WHERE fiscal_period_id = $1 AND entity_id = $2
       FOR UPDATE`,
      [periodId, entityId]
    );

    const result = await client.query<FiscalPeriod>(
      'SELECT * FROM fiscal_periods WHERE id = $1',
      [periodId]
    );

    return { ...result.rows[0], carry_forward: carry, fiscal_year_closed: yearClosed };
  });

  const tenantId = currentTenant();
  if (tenantId) {
    for (const entryId of closingEntryIds) {
      attestEntryAsync(tenantId, entityId, entryId);
    }
  }
  return closed;
}

/** What a carry-forward did, for the close to record and show. */
export interface CarryForwardResult {
  /** account_balances rows written, over every period the cascade reached. */
  carried: number;
  /** Names of the periods whose beginnings were rewritten, in books order. */
  periods: string[];
  /** The locked period the cascade stopped at without writing, if any. */
  stopped_at_locked: string | null;
}

/**
 * Seeds the NEXT period's account_balances with the closed period's ending
 * balances as beginning_balance — balance-sheet accounts only (P&L accounts
 * reset yearly through closing entries and hold per-period activity).
 * Invariant kept everywhere: ending = beginning + debit_total - credit_total,
 * in the ledger's sign convention (positive = debit nature).
 * Idempotent: recomputes from components on conflict.
 *
 * IN CASCADE (#99). A period is re-closed after a correction, and the months
 * after it may already be hard closed: each of those carried its own ending,
 * built on the old beginning, into the month after it. Rewriting only the
 * next period left July right and August, September and the rest wrong. So
 * the carry goes on while the period it just rewrote is hard closed, and
 * stops at the first one that is not: that one's close never carried
 * anything, so there is nothing after it to redo.
 *
 * A 'locked' period is never written: its figures have already left the
 * system. The cascade stops before it and says which one it was.
 */
export async function carryForwardBalances(
  client: pg.PoolClient,
  entityId: string,
  closedPeriodId: string
): Promise<CarryForwardResult> {
  const result: CarryForwardResult = { carried: 0, periods: [], stopped_at_locked: null };
  let fromId = closedPeriodId;
  for (;;) {
    // The next period in the books' order, (start_date, period_number), and
    // not the first one starting after this one ends: December ends on
    // December 31, the day the year-end adjustment period (13) starts, and
    // "after the end" jumped straight to January, leaving period 13 without
    // its beginnings and letting its own close overwrite January's with its
    // activity alone (#304).
    const next = await client.query<{ id: string; period_name: string; status: FiscalPeriodStatus }>(
      `SELECT fp.id, fp.period_name, fp.status FROM fiscal_periods fp
         JOIN fiscal_periods closed ON closed.id = $2
       WHERE fp.entity_id = $1
         AND (fp.start_date, fp.period_number) > (closed.start_date, closed.period_number)
       ORDER BY fp.start_date ASC, fp.period_number ASC LIMIT 1`,
      [entityId, fromId]
    );
    if (next.rows.length === 0) return result; // next year not created yet — nothing to seed
    const target = next.rows[0];
    if (target.status === FiscalPeriodStatus.LOCKED) {
      result.stopped_at_locked = target.period_name;
      return result;
    }
    result.carried += await carryInto(client, entityId, fromId, target.id);
    result.periods.push(target.period_name);
    if (target.status !== FiscalPeriodStatus.HARD_CLOSE) return result;
    fromId = target.id;
  }
}

/** One link of the cascade: `fromId`'s endings become `toId`'s beginnings. */
async function carryInto(
  client: pg.PoolClient,
  entityId: string,
  fromId: string,
  toId: string
): Promise<number> {
  const result = await client.query(
    `INSERT INTO account_balances (
        account_id, fiscal_period_id, entity_id,
        beginning_balance, debit_total, credit_total, ending_balance)
     SELECT ab.account_id, $3, ab.entity_id,
            ab.ending_balance, 0, 0, ab.ending_balance
     FROM account_balances ab
     JOIN accounts a ON a.id = ab.account_id
     WHERE ab.fiscal_period_id = $2 AND ab.entity_id = $1
       AND a.account_type IN ('asset', 'liability', 'equity',
                              'contra_asset', 'contra_liability', 'contra_equity')
       -- Un final en cero no ESTRENA renglón —no hay acumulado que sembrar—,
       -- pero sí CORRIGE el que ya exista. Con ending_balance <> 0 a secas,
       -- la fila quedaba fuera del origen, el ON CONFLICT no llegaba a correr
       -- y el inicial VIEJO sobrevivía: reabrir junio para cancelar una
       -- cuenta por cobrar de 3 000 dejaba junio cerrando en 0 y julio
       -- abriendo en 3 000. Justo la corrección que se reabre a hacer es la
       -- que no llegaba al mes siguiente.
       AND (ab.ending_balance <> 0
            OR EXISTS (SELECT 1 FROM account_balances nb
                        WHERE nb.account_id = ab.account_id
                          AND nb.fiscal_period_id = $3))
     ON CONFLICT (account_id, fiscal_period_id)
     DO UPDATE SET
       beginning_balance = EXCLUDED.beginning_balance,
       ending_balance = EXCLUDED.beginning_balance
                        + account_balances.debit_total - account_balances.credit_total,
       updated_at = NOW()`,
    [entityId, fromId, toId]
  );
  return result.rowCount ?? 0;
}

/** How a fiscal year opened: the period before it, and what its seal carried in. */
export interface FiscalYearOpening {
  /** The period right before the year's first one, in books order; null for the entity's first year. */
  previous: { period_name: string; status: FiscalPeriodStatus } | null;
  /** What was carried, or null when `previous` is missing or not sealed: its own hard close will carry. */
  carry: CarryForwardResult | null;
}

/**
 * MNE-001-644 (#594). The other end of the carry. The hard close seeds the
 * next period, and when the next year did not exist yet it seeded nothing: a
 * year created after its predecessor was sealed opened with no beginnings and
 * could not close its January. So opening a year asks the same question from
 * its side: if the period before its first one is sealed ('hard_close' or
 * 'locked', the states the chain check holds to a carry), that period's
 * carry-forward runs now. It is the same carry, not a second one.
 *
 * FOR SHARE on that period crosses the FOR UPDATE the hard close holds from
 * its first statement: whichever of the two commits second sees the other,
 * so a year created while its predecessor is being sealed is seeded by one
 * of them. A period that is not sealed is left alone; its close will carry.
 */
export async function openFiscalYearOnSealedBooks(
  client: pg.PoolClient,
  entityId: string,
  fiscalYearId: string
): Promise<FiscalYearOpening> {
  const before = await client.query<{ id: string; period_name: string; status: FiscalPeriodStatus }>(
    `SELECT fp.id, fp.period_name, fp.status FROM fiscal_periods fp
      WHERE fp.entity_id = $1
        AND (fp.start_date, fp.period_number) < (
          SELECT first.start_date, first.period_number FROM fiscal_periods first
           WHERE first.entity_id = $1 AND first.fiscal_year_id = $2
           ORDER BY first.start_date ASC, first.period_number ASC LIMIT 1)
      ORDER BY fp.start_date DESC, fp.period_number DESC LIMIT 1
      FOR SHARE OF fp`,
    [entityId, fiscalYearId]
  );
  if (before.rows.length === 0) return { previous: null, carry: null };
  const { id, period_name, status } = before.rows[0];
  const sealed = status === FiscalPeriodStatus.HARD_CLOSE || status === FiscalPeriodStatus.LOCKED;
  return {
    previous: { period_name, status },
    carry: sealed ? await carryForwardBalances(client, entityId, id) : null,
  };
}

// ============================================================
// EL BARRIDO DEL EJERCICIO — POR SIGNO, NO POR abs()
//
// El saldo llega en la convención del mayor: DEUDOR POSITIVO
// (SUM(debit_total - credit_total)). Barrer una cuenta es asentarla del lado
// CONTRARIO a su saldo, y eso lo decide el signo — nada más.
//
// Por qué abs() parecía funcionar: en la cuenta de naturaleza normal el signo
// es siempre el mismo (un ingreso tiene saldo acreedor, o sea negativo; un
// gasto, deudor, positivo), así que «cargar siempre los ingresos y abonar
// siempre los gastos» acierta por casualidad — el signo era constante y el
// código no lo miraba.
//
// Por qué falla en la contra-natural: la 4400 «Devoluciones sobre Ventas» es
// revenue de naturaleza DEUDORA y la 5200 «Devoluciones sobre Compras» es
// expense de naturaleza ACREEDORA. Ahí abs() borra el signo que contradice al
// tipo de cuenta y asienta del MISMO lado que el saldo: en vez de barrer,
// DUPLICA —la cuenta queda al doble en lugar de en cero— y el total se infla
// con lo que debía restar. Con ventas 10 000 y devoluciones 2 000 el ingreso
// se acumulaba como 12 000.
//
// El asiento seguía cuadrando —la línea puente cancelaba el exceso— así que
// ninguna verificación de cuadre lo veía. La que lo ve es la del residuo:
// verificarQueElEjercicioBarrio.
// ============================================================

/** Un saldo de cuenta de resultados, en la convención del mayor. */
export interface SaldoDeResultados {
  account_id: string;
  /** Código de la cuenta; sirve para nombrarla si el barrido la deja con saldo. */
  code?: string;
  /** SUM(debit_total - credit_total) del ejercicio: positivo = deudor. */
  balance: string;
}

export interface LineaDeCierre {
  account_id: string;
  debit_amount: string | null;
  credit_amount: string | null;
  description: string;
}

export interface BarridoDeCierre {
  lineas: LineaDeCierre[];
  /**
   * Suma de los saldos barridos CON SIGNO (deudor positivo), cuatro decimales.
   * Con abs() esto era la suma de valores absolutos, y una devolución INFLABA
   * el ingreso en vez de restarlo.
   */
  total: string;
}

/** El asiento que BARRE: el lado contrario al saldo. */
function lineaQueBarre(accountId: string, balance: Decimal, description: string): LineaDeCierre {
  return balance.greaterThan(0)
    ? { account_id: accountId, debit_amount: null, credit_amount: balance.toFixed(4), description }
    : { account_id: accountId, debit_amount: balance.abs().toFixed(4), credit_amount: null, description };
}

/**
 * La línea puente contra la cuenta de enlace: el MISMO lado que el total,
 * porque es la contrapartida de todo lo que se barrió del lado contrario.
 */
function lineaPuente(accountId: string, total: Decimal, description: string): LineaDeCierre {
  return total.greaterThan(0)
    ? { account_id: accountId, debit_amount: total.toFixed(4), credit_amount: null, description }
    : { account_id: accountId, debit_amount: null, credit_amount: total.abs().toFixed(4), description };
}

/**
 * Convierte saldos de resultados en las líneas que los dejan en cero, más la
 * línea puente contra la cuenta de enlace.
 *
 * Sirve para los tres tramos del cierre —ingresos contra 3900, gastos contra
 * 3900 y 3900 contra la cuenta de destino— porque los tres son la misma
 * operación: asentar lo contrario al saldo y enlazar por el neto.
 *
 * Total cero con líneas: legítimo (ventas 10 000 y devoluciones 10 000 se
 * barren entre sí). No lleva puente y el asiento cuadra igual. El guarda
 * viejo `greaterThan(0)` acertaba en ese caso por accidente y se volvía un
 * fallo duro con total NEGATIVO —un ejercicio de sólo devoluciones, o gastos
 * netos acreedores—: omitía la contrapartida y el asiento salía descuadrado.
 *
 * MNE-001-862 (#1066): the sweep posts the currency's minor unit. A balance is
 * cut TOWARDS ZERO to it, so no line takes out more than its account holds;
 * the fraction an account posted at four decimals before still carries stays
 * on it. The check after the sweep names it and the firm's policy on unswept
 * results weighs it, until the adjusting entry of MNE-001-863 takes it out.
 * A ledger kept in cents sweeps to zero as before.
 */
export function barrerCuentasDeResultados(
  saldos: ReadonlyArray<SaldoDeResultados>,
  puente: { account_id: string; descripcionCuenta: string; descripcionPuente: string },
  decimals = minorUnitDecimals(DEFAULT_FUNCTIONAL_CURRENCY)
): BarridoDeCierre {
  const lineas: LineaDeCierre[] = [];
  let total = new Decimal(0);

  for (const saldo of saldos) {
    const balance = new Decimal(saldo.balance).toDecimalPlaces(decimals, Decimal.ROUND_DOWN);
    if (balance.isZero()) continue; // una cuenta sin saldo no se barre ni ensucia el asiento
    lineas.push(lineaQueBarre(saldo.account_id, balance, puente.descripcionCuenta));
    total = total.plus(balance);
  }

  if (!total.isZero()) {
    lineas.push(lineaPuente(puente.account_id, total, puente.descripcionPuente));
  }

  return { lineas, total: total.toFixed(4) };
}

/**
 * Where the result of the year lands, by the panel: the ROLE whose account
 * takes it (MNE-001-867), not a code.
 *
 * ONLY the literal 'directo_a_acumulados' merges the year with the earlier
 * ones. The default and any unknown value go the two-step way: the result of
 * the year (3300 in the seeded chart) keeps what THIS year earned
 * identifiable until the asamblea resolves, the only reversible way of the two.
 */
/**
 * UN VALOR QUE EL PANEL NO CONOCE NO PASA EN SILENCIO.
 *
 * Los tres mapeadores de política del cierre caen, por diseño, en la opción
 * más conservadora cuando el valor no es ninguno de los literales — y eso
 * está bien: un dedazo en el panel no debe congelar el cierre de un despacho.
 * Lo que NO está bien es que no se entere nadie: el despacho creería haber
 * elegido una cosa y el sistema estaría haciendo otra, para siempre y sin
 * rastro. Se avisa una vez, con la clave y el valor recibido.
 *
 * Se escribe UNA sola función y la usan los tres, porque el defecto es de
 * clase: revisar sólo el que la revisión nombró habría dejado los otros dos
 * mudos con aspecto de resueltos.
 */
function avisarValorDesconocido(clave: string, valor: string, elegido: string): void {
  logger.warn(
    `The policy ${clave} is set to "${valor}", which is none of its options. ` +
      `Using "${elegido}", the conservative one. Check the panel: mnemosine pending define ${clave}`
  );
}

export type YearResultDestinationRole = 'resultado_del_ejercicio' | 'resultados_acumulados';

export function yearResultDestinationRole(valorDelPanel: string): YearResultDestinationRole {
  if (valorDelPanel === 'directo_a_acumulados') return 'resultados_acumulados';
  if (valorDelPanel !== 'dos_pasos_hasta_asamblea') {
    avisarValorDesconocido('destino_del_resultado_del_ejercicio', valorDelPanel, 'dos_pasos_hasta_asamblea');
  }
  return 'resultado_del_ejercicio';
}

/** The income summary the year's revenue and expenses are closed to (MNE-001-867). */
const INCOME_SUMMARY_ROLE = 'resumen_de_resultados';

/**
 * MNE-001-867 (#1068). The accounts the three roles of the close point to, by
 * role, in the close's own transaction. The account must be of the same
 * entity: a role row is data a person wrote with `account role set`.
 *
 * NOTE: the tenant is the entity's own (legal_entities), not the one of the
 * async context: a caller that seals with a stale context, as the plan's
 * behaviour harness does, would otherwise find no role at all.
 */
async function closeAccountsByRole(
  client: pg.PoolClient,
  entityId: string
): Promise<Map<string, string>> {
  const r = await client.query<{ role: string; account_id: string }>(
    `SELECT ar.role, ar.account_id
       FROM account_roles ar
       JOIN legal_entities le ON le.id = ar.entity_id AND le.tenant_id = ar.tenant_id
       JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
      WHERE ar.entity_id = $1 AND ar.qualifier IS NULL
        AND ar.role = ANY($2::text[])`,
    [entityId, [INCOME_SUMMARY_ROLE, 'resultado_del_ejercicio', 'resultados_acumulados']]
  );
  return new Map(r.rows.map((row) => [row.role, row.account_id]));
}

export type AccionDeRecierre = 'reversar' | 'incremental' | 'prohibir';

/**
 * Qué hacer con el cierre YA emitido cuando el periodo se reabrió y se cierra
 * otra vez.
 *
 * Un valor desconocido cae en 'incremental' —barrer lo que quede— y no en
 * 'reversar': es el único de los tres que no escribe nada por su cuenta, y
 * partiendo de los saldos vigentes no puede duplicar el resultado. Si el
 * cierre anterior barrió bien, no queda nada que barrer y no emite líneas.
 */
export function accionDeRecierre(valorDelPanel: string): AccionDeRecierre {
  if (valorDelPanel === 'reversar_y_reemitir') return 'reversar';
  if (valorDelPanel === 'prohibir') return 'prohibir';
  if (valorDelPanel !== 'incremental') {
    avisarValorDesconocido('cierre_recierre_de_periodo_reabierto', valorDelPanel, 'incremental');
  }
  return 'incremental';
}

/**
 * Qué peso tiene una cuenta de resultados que sobrevive al barrido.
 *
 * MNE-001-1023 (#1066): 'tolerancia' left the panel. It promised «up to the
 * entity's closing tolerance» and that figure does not exist
 * (`closing_tolerance` belongs to the reconciliation sessions), so it always
 * blocked like 'bloquear_cierre'. A firm that answered it before keeps the
 * answer in its row: the panel reads it as that option (`retiredOptions`,
 * MNE-001-1276), and a value it does not know stops before this function.
 * Un valor desconocido AVISA, por el mismo criterio defensivo de
 * severidadDeLineaSinPartida: un valor raro no congela el cierre de un despacho.
 */
export function severidadDeResultadoSinBarrer(valorDelPanel: string): 'bloquear' | 'avisar' {
  if (valorDelPanel === 'bloquear_cierre') return 'bloquear';
  if (valorDelPanel === 'tolerancia') {
    logger.warn(
      'The policy severidad_resultado_sin_barrer holds "tolerancia", an option the panel no longer offers: ' +
        'the closing tolerance it promised never existed. It reads as "bloquear_cierre", as it always did. ' +
        'Answer it again: mnemosine pending reopen severidad_resultado_sin_barrer, then ' +
        'mnemosine pending define severidad_resultado_sin_barrer'
    );
    return 'bloquear';
  }
  if (valorDelPanel !== 'avisar') {
    avisarValorDesconocido('severidad_resultado_sin_barrer', valorDelPanel, 'avisar');
  }
  return 'avisar';
}

/** Lo que el cierre anual dejó, para atestar y para el rastro. */
export interface AsientosDeCierreAnual {
  /** Los asientos de cierre emitidos. */
  ids: string[];
  /** Espejos del cierre anterior, cuando el periodo se reabrió y se recerró. */
  reversas: string[];
  /** Cuentas que no barrieron, cuando el panel manda avisar en vez de bloquear. */
  avisos: string[];
}

async function generateClosingEntries(
  client: pg.PoolClient,
  entityId: string,
  periodId: string,
  userId: string,
  periodEndDate: Date,
  reason?: string
): Promise<AsientosDeCierreAnual> {
  const resultado: AsientosDeCierreAnual = { ids: [], reversas: [], avisos: [] };

  // Las tres políticas se leen DENTRO de la transacción del cierre (el
  // cliente del llamador): getPolicy sin cliente toma una segunda conexión
  // del pool y el cierre ya tiene la suya tomada y en transacción.
  const ctxPanel = { tenantId: await inquilinoDe(client, entityId), entityId };
  const polDestino = await getPolicy(ctxPanel, 'destino_del_resultado_del_ejercicio', client);
  const polRecierre = await getPolicy(ctxPanel, 'cierre_recierre_de_periodo_reabierto', client);
  const polResiduo = await getPolicy(ctxPanel, 'severidad_resultado_sin_barrer', client);

  // MNE-001-867 (#1068). THE ACCOUNTS OF THE CLOSE COME BY ROLE, not by code.
  // Up to this change the sweep looked for 3900 and 3200 with
  // is_system_account and for 3300 as it was: a migrated client that keeps
  // its result of the year in 304.01 saw it land on the seeded 3300, outside
  // its Anexo 24 catalogue. Migration 368 pointed the three roles at exactly
  // those accounts, so an entity that did not repoint them closes as before.
  // Retained earnings is never 3100 «Capital Social» (NIF C-11): ROLE_MAP
  // seeds it on 3200.
  const closeAccounts = await closeAccountsByRole(client, entityId);
  const destinationRole = yearResultDestinationRole(polDestino.value);
  const incomeSummaryId = closeAccounts.get(INCOME_SUMMARY_ROLE);
  const destinoId = closeAccounts.get(destinationRole);
  const nombreDestino = destinationRole === 'resultado_del_ejercicio' ? 'Result of the Period' : 'Retained Earnings';

  // WITHOUT THE ROLE THERE IS NO SWEEP, AND THAT IS NOT A CLOSE.
  //
  // It used to log, sweep nothing and let the seal die later with
  // RESULTADO_SIN_BARRER, which named the income accounts and not the cause;
  // a missing 3300 fell back to 3200 with a log line only. Now the role the
  // close needs, and is missing, is named with its remedy, and the whole
  // close rolls back. A year with nothing to sweep needs no bridge and seals
  // as before.
  if (!incomeSummaryId || !destinoId) {
    if ((await unsweptBalances(client, entityId, periodId)).length === 0) return resultado;
    throw new AccountingError('MISSING_ROLE_ACCOUNT', {
      key: 'error.MISSING_ROLE_ACCOUNT.year_end_close',
      params: { role: incomeSummaryId ? destinationRole : INCOME_SUMMARY_ROLE },
    });
  }

  // 0. EL CIERRE ANTERIOR, SI LO HAY.
  //
  // `period reopen` (F06b) hizo alcanzable volver a cerrar un periodo que ya
  // emitió su cierre. Sin este tramo, el segundo cierre emitía un juego
  // COMPLETO de asientos y nada retiraba el primero: el resultado entraba dos
  // veces a capital. Se reconocen por entry_type='closing' + el periodo —el
  // esquema sí lo permite—, ya posteados y sin espejo previo; el espejo nace
  // con entry_type='reversing', así que una reversa nunca se toma por cierre.
  // FOR UPDATE porque reverseWithinTransaction lo exige del llamador.
  //
  // El discriminante es el que hay: la ruta REST de pólizas aceptaba
  // entry_type='closing' a mano, así que una póliza tecleada como «de cierre»
  // en el periodo de cierre entra en esta reversa. Se declaró de cierre; se
  // trata como de cierre. MNE-001-643 closed that door (the REST body takes
  // only the manual types), but an entry typed so before it is still read here.
  const cierresPrevios = await client.query<JournalEntry>(
    `SELECT * FROM journal_entries
      WHERE entity_id = $1 AND fiscal_period_id = $2
        AND entry_type = 'closing' AND status = 'posted'
        AND reversed_by_entry_id IS NULL
      ORDER BY entry_number
      FOR UPDATE`,
    [entityId, periodId]
  );

  if (cierresPrevios.rows.length > 0) {
    const accion = accionDeRecierre(polRecierre.value);
    const numeros = cierresPrevios.rows.map((e) => e.entry_number).join(', ');

    if (accion === 'prohibir') {
      throw new AccountingError(
        'CIERRE_YA_EMITIDO',
        { key: 'error.CIERRE_YA_EMITIDO', params: { entries: numeros } }
      );
    }

    if (accion === 'reversar') {
      // Por el camino de la 041: espejo posteado con folio propio y motivo
      // auditado, jamás una edición del asiento original (NIF B-1).
      const motivo =
        `Recierre de periodo reabierto: se reversa el cierre anterior antes de volver a emitirlo` +
        (reason ? ` · ${reason}` : '');
      for (const previo of cierresPrevios.rows) {
        const espejo = await reverseWithinTransaction(
          client,
          previo,
          userId,
          `Reversal of ${previo.entry_number}: ${motivo}`,
          periodEndDate,
          periodId
        );
        resultado.reversas.push(espejo.id);
      }
    }
    // 'incremental': el cierre anterior se queda en pie y el barrido de abajo
    // parte de los saldos VIGENTES, así que sólo emite lo que quede.
  }

  // 1. Close Revenue accounts. Balances aggregate over EVERY period of the
  // fiscal year being closed: per-period rows hold activity only (P&L
  // accounts do not carry forward), so closing just the last period (the
  // old query) left the earlier months' P&L unclosed.
  const revenueAccounts = await client.query<SaldoDeResultados>(
    `SELECT ab.account_id as account_id, a.code,
            SUM(ab.debit_total - ab.credit_total) as balance
     FROM account_balances ab
     JOIN accounts a ON a.id = ab.account_id
     JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
     WHERE a.entity_id = $1 AND ab.entity_id = $1 AND a.account_type = 'revenue'
     AND fp.fiscal_year_id = (SELECT fiscal_year_id FROM fiscal_periods WHERE id = $2)
     GROUP BY ab.account_id, a.code`,
    [entityId, periodId]
  );

  // 2. Close Expense accounts (same full-fiscal-year aggregation)
  const expenseAccounts = await client.query<SaldoDeResultados>(
    `SELECT ab.account_id as account_id, a.code,
            SUM(ab.debit_total - ab.credit_total) as balance
     FROM account_balances ab
     JOIN accounts a ON a.id = ab.account_id
     JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
     WHERE a.entity_id = $1 AND ab.entity_id = $1 AND a.account_type = 'expense'
     AND fp.fiscal_year_id = (SELECT fiscal_year_id FROM fiscal_periods WHERE id = $2)
     GROUP BY ab.account_id, a.code`,
    [entityId, periodId]
  );

  const decimals = minorUnitDecimals(await functionalCurrencyOf(client, entityId));
  const barridoIngresos = barrerCuentasDeResultados(revenueAccounts.rows, {
    account_id: incomeSummaryId,
    descripcionCuenta: 'Close revenue to Income Summary',
    descripcionPuente: 'Revenue closed to Income Summary',
  }, decimals);
  const barridoGastos = barrerCuentasDeResultados(expenseAccounts.rows, {
    account_id: incomeSummaryId,
    descripcionCuenta: 'Close expense to Income Summary',
    descripcionPuente: 'Expenses closed to Income Summary',
  }, decimals);
  const closingLines = [...barridoIngresos.lineas, ...barridoGastos.lineas];

  // Create closing journal entry (revenue + expenses). Dated at the END of
  // the period being closed — new Date() (the old code) landed them in the
  // CURRENT open period, so the closed year's P&L never zeroed out in its
  // own period. Same client: atomic with the hard close.
  //
  // And booked INTO the period being closed, not wherever the date points:
  // period 13 shares December 31 with December, and while December still
  // accepts postings the date alone would put the close there (#304).
  if (closingLines.length > 0) {
    const entry = await createJournalEntry(
      entityId,
      periodEndDate,
      'closing' as JournalEntryType,
      'Year-end closing entries',
      closingLines,
      userId,
      { autoPost: true, client, sourceType: ORIGEN_CIERRE, sourceId: periodId, fiscalPeriodId: periodId }
    );
    resultado.ids.push(entry.id);
  }

  // 3. Close Income Summary to the destination the panel chose.
  //
  // Lo que queda en 3900 tras los dos puentes es la suma de los dos totales
  // CON SIGNO, en la misma convención deudor-positivo: negativo = saldo
  // acreedor = UTILIDAD. Barrerlo es el mismo acto que barrer cualquier otra
  // cuenta, así que va por la misma función — el abs() aparece una sola vez,
  // DESPUÉS de que el signo eligió el lado, que es donde siempre estuvo bien.
  const saldoResumen = new Decimal(barridoIngresos.total).plus(barridoGastos.total);
  if (!saldoResumen.isZero()) {
    const esUtilidad = saldoResumen.isNegative();
    const barridoResumen = barrerCuentasDeResultados(
      [{ account_id: incomeSummaryId, balance: saldoResumen.toFixed(4) }],
      {
        account_id: destinoId,
        descripcionCuenta: 'Close Income Summary',
        descripcionPuente: `Net ${esUtilidad ? 'income' : 'loss'} to ${nombreDestino}`,
      },
      decimals
    );
    const entry = await createJournalEntry(
      entityId,
      periodEndDate,
      'closing' as JournalEntryType,
      `Close Income Summary to ${nombreDestino}`,
      barridoResumen.lineas,
      userId,
      { autoPost: true, client, sourceType: ORIGEN_CIERRE, sourceId: periodId, fiscalPeriodId: periodId }
    );
    resultado.ids.push(entry.id);
  }

  // 4. LA COMPROBACIÓN QUE NO EXISTÍA.
  //
  // Nada verificaba que el ejercicio quedara en cero, y por eso el abs()
  // sobrevivió: el asiento cuadraba, `is_balanced` decía true y las cuentas
  // quedaban al DOBLE. Esta consulta es la única que lo ve.
  await verificarQueElEjercicioBarrio(
    client,
    entityId,
    periodId,
    polResiduo.value,
    resultado.avisos
  );

  return resultado;
}

/** The revenue and expense accounts that keep a balance over the fiscal year of `periodId`. */
async function unsweptBalances(
  client: pg.PoolClient,
  entityId: string,
  periodId: string
): Promise<Array<{ code: string; name: string; balance: string }>> {
  const r = await client.query<{ code: string; name: string; balance: string }>(
    `SELECT a.code, a.name, SUM(ab.debit_total - ab.credit_total)::text as balance
     FROM account_balances ab
     JOIN accounts a ON a.id = ab.account_id
     JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
     WHERE a.entity_id = $1 AND ab.entity_id = $1
     AND a.account_type IN ('revenue', 'expense')
     AND fp.fiscal_year_id = (SELECT fiscal_year_id FROM fiscal_periods WHERE id = $2)
     GROUP BY a.id, a.code, a.name
     HAVING SUM(ab.debit_total - ab.credit_total) <> 0
     ORDER BY a.code`,
    [entityId, periodId]
  );
  return r.rows;
}

/**
 * Tras emitir, ninguna cuenta de resultados del ejercicio puede conservar
 * saldo. Con 'bloquear_cierre' (el defecto) la excepción revierte la
 * transacción ENTERA del cierre duro y nombra las cuentas con su saldo.
 */
export async function verificarQueElEjercicioBarrio(
  client: pg.PoolClient,
  entityId: string,
  periodId: string,
  valorDelPanel: string,
  avisos: string[]
): Promise<void> {
  const residuos = await unsweptBalances(client, entityId, periodId);
  if (residuos.length === 0) return;

  const detalle = residuos
    .map((r) => `${r.code} ${r.name}: ${new Decimal(r.balance).toFixed(4)}`)
    .join('; ');

  if (severidadDeResultadoSinBarrer(valorDelPanel) === 'bloquear') {
    const onlyFraction = await allBelowMinorUnit(client, entityId, residuos);
    throw new AccountingError(
      'RESULTADO_SIN_BARRER',
      {
        key: onlyFraction ? 'error.RESULTADO_SIN_BARRER.subcent' : 'error.RESULTADO_SIN_BARRER',
        params: { count: residuos.length, detail: detalle },
      }
    );
  }

  const aviso =
    `El cierre dejó ${residuos.length} cuenta(s) de resultados con saldo (${detalle}): ` +
    'revisa el barrido antes de firmar los estados del ejercicio.';
  avisos.push(aviso);
  logger.warn(aviso, { entity_id: entityId, fiscal_period_id: periodId });
}

/**
 * MNE-001-1024 (#1066): whether EVERY residue is below the minor unit of the
 * entity's currency, i.e. the sweep's own cut (`atMinorUnit` down) leaves
 * nothing of it. That is a fraction posted at four decimals before 862 part 2f,
 * and its refusal names `ledger subcent list` / `ledger subcent correct`
 * (MNE-001-863). One residue of a cent or more keeps the general text.
 *
 * NOTE: no currency has a minor unit above 1, so a residue of a whole unit or
 * more answers without reading the currency: the extra statement runs only on
 * a refusal that can be a fraction.
 */
async function allBelowMinorUnit(
  client: pg.PoolClient,
  entityId: string,
  residues: ReadonlyArray<{ balance: string }>
): Promise<boolean> {
  if (residues.some((r) => new Decimal(r.balance).abs().greaterThanOrEqualTo(1))) return false;
  const currency = await functionalCurrencyOf(client, entityId);
  return residues.every((r) => atMinorUnit(r.balance, 'down', currency).isZero());
}

// Need to import pg for the client type
import pg from 'pg';
