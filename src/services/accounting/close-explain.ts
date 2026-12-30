import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { NotFoundError, ValidationError, textIn } from '../../utils/errors.js';
import { runLedgerChecks } from './ledger-checks.js';
import { holdsMonthSql, monthIdSql } from './periodo-de-corrida.js';
import {
  CLOSE_CHECK_CODES,
  CLOSE_CHECK_ITEMS,
  FEES_WITHOUT_WITHHOLDING_ROWS,
  UNSEALED_PERIODS_OF_YEAR,
  type CloseCheckCode,
  type SubledgerCode,
  askedOfTheAccrual,
  getPeriodCloseStatus,
  readSubledgerSide,
  staleOpenings,
  yearMonthGaps,
} from './period-close.js';
import { inventoryWithoutOutflow } from '../inventory/year-end-count-link.js';
import { missingYearCloseAttestations, SOURCE_OF_ATTESTATION } from './year-close-attestations.js';
import { MAPPING_SCHEMES } from './account-service.js';
import { censusWithholdingLayout, describeWithholdingPlan, needsSync } from './withholding-accounts.js';
import { censusRiskPremiumOfNextPeriod } from '../payroll/mx/risk-premium-of-next-period.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { deferredRevenueBacking, revisionDeAmortizacionAlCierre, type RevisionDeCierre } from '../accruals/prepaid-service.js';
import { LIVE_ROW, assetsOwingNothing, inquilinoDeLaEntidad, settledLaterSql } from '../assets/depreciation.js';
import { reconcileInventory } from '../inventory/reconcile.js';
import { reconcileAssetRegister } from '../assets/asset-reconcile.js';
import { getPolicy } from '../policy/policy-service.js';
import { reconcileCensus } from '../sat-census/reconcile.js';
import { entityScope } from '../../database/scope.js';
import { listPaymentsAwaitingRep, watchedAtClose } from './rep-expected.js';
import { unrevaluedBalancesAtClose } from './fx-revaluation.js';
import { planMonthlyProvisions, provisionsSettledLater } from '../accruals/provisions-run.js';
import { BENEFIT_PAYMENT_POLICY } from '../payroll/common/benefit-payment.js';
import type { Language, MessageParams, TranslationKey } from '../../i18n/index.js';

// ============================================================
// F06b · `closing explain <codigo>` — LOS RENGLONES OFENSORES
//
// `getPeriodCloseStatus` CUENTA («3 draft invoices»); esta superficie LISTA:
// ids, montos y fechas de lo que cada casilla encontró, más el comando exacto
// que lo corrige. Son los MISMOS detectores —cada consulta de aquí es la de
// su casilla, con SELECT de renglones en lugar de COUNT— y el espejo se
// vigila con una prueba: si un código existe en el checklist, existe aquí.
//
// POR QUÉ NO SE FACTORIZA EL SQL EN FRAGMENTOS COMPARTIDOS: el checklist
// corre a veces DENTRO de la transacción del cierre (R1) y necesita conteos
// baratos; esta superficie corre siempre fuera y pagina. Compartir el texto
// SQL acoplaría las dos formas por la más rígida; compartir el PREDICADO se
// garantiza con el comentario cruzado en cada consulta y con la prueba de
// completitud del registro.
// ============================================================

/**
 * Un renglón ofensor: columnas planas, dinero como CADENA, fechas ISO. The one
 * value that is not flat is `detail_params`, which a row from a keyed finding
 * carries beside its `detail_key` (MNE-001-782): the leaf paints the text.
 */
export type RenglonOfensor = Record<string, string | number | boolean | null | MessageParams>;

export interface ExplicacionDeCierre {
  codigo: CloseCheckCode;
  item: string;
  /** El comando exacto que corrige lo listado. */
  remedio: string;
  /** Present when the remedy above is the English of this key. */
  remedy_key?: TranslationKey;
  /** Cuántos renglones ofensores hay EN TOTAL (renglones puede venir acotado). */
  total: number;
  renglones: RenglonOfensor[];
}

/**
 * The remedies that explain themselves in words, by key (#1373): the leaf
 * renders them in its reader's language. The others are a command, or a
 * command with an English note, and are printed as they are.
 */
const REMEDY_KEYS = {
  'previous-period-closed': 'accounting.close.remedy.previous_period_closed',
  'entries-posted': 'accounting.close.remedy.entries_posted',
} as const satisfies Partial<Record<CloseCheckCode, TranslationKey>>;

/**
 * El remedio de cada casilla, UNA vez: es lo que `closing explain` promete
 * («y el comando exacto que lo corrige») y lo que la prueba de completitud
 * exige que exista para todo código del registro.
 */
export const REMEDIO_DE: Readonly<Record<CloseCheckCode, string>> = {
  'previous-period-closed': textIn({ key: REMEDY_KEYS['previous-period-closed'] }, 'en'),
  'entries-posted': textIn({ key: REMEDY_KEYS['entries-posted'] }, 'en'),
  'bank-reconciled': 'mnemosine bank reconciliation run <account> --period <YYYY-MM>',
  'bank-variance-frozen': 'mnemosine bank reconciliation status <session>',
  'bank-items-overdue': 'mnemosine bank reconciling-item assign <session> <item> --expected <YYYY-MM-DD>',
  'bank-lines-unexplained': 'mnemosine bank reconciliation run <account> --period <YYYY-MM>',
  'invoices-reviewed': 'mnemosine invoice issue <invoice_number>',
  'fees-without-withholding': 'mnemosine cfdi explain <uuid>  (and ask the vendor for a substitute CFDI with the withholding)',
  'depreciation-posted': 'mnemosine depreciation run --period <YYYY-MM>',
  'prepaid-amortized': 'mnemosine prepaid run --period <YYYY-MM>',
  'benefits-accrued':
    'mnemosine payroll accrue --period <YYYY-MM>  (or answer the policy benefit_accrual_missing_at_close with mnemosine pending)',
  'fx-revalued':
    'mnemosine closing fx revalue <period>  (or answer the policy fx_revaluation_missing_at_close with mnemosine pending)',
  'deferred-revenue-recognized':
    'mnemosine deferred-revenue run --period <YYYY-MM>  (a balance apart from its schedules: deferred-revenue create, or reverse the entry)',
  'trial-balance':
    'mnemosine close --period <period> --hard  (re-seals the earlier month whose correction the carry did not reach; ' +
    'a cache that does not foot is named by mnemosine ledger check --check balance)',
  'ledger-integrity': 'mnemosine ledger check --period <YYYY-MM>',
  'rep-parked': 'mnemosine rep reconcile',
  'rep-missing': 'mnemosine rep missing list',
  'sat-agrupador-missing': 'mnemosine account map set <code> --scheme sat-agrupador --value <c_CodAgrup>',
  'ar-subledger-delta':
    'mnemosine ar reconcile --as-of <period end>  (lists the manual entries on the control account)',
  'ap-subledger-delta': 'mnemosine ap reconcile --as-of <period end> --explain  (splits the delta into named items)',
  'inventory-subledger-delta':
    'mnemosine inventory reconcile --as-of <period end>  (names each entry that explains the difference; or answer the policy ' +
    'inventory_subledger_difference_at_close with mnemosine pending)',
  'asset-register-delta':
    'mnemosine asset reconcile --as-of <period end>  (then asset create for an asset the register lacks, ' +
    'or the entry that brings the ledger to the register)',
  'withholding-accounts-layout': 'mnemosine account role sync --dry-run  (then without --dry-run to apply it)',
  'risk-premium-missing':
    'mnemosine entity risk-premium add <entity> --kind <kind> --since <date> --premium <percent> --source <document>  ' +
    '(with no registration, first: mnemosine entity edit <entity> --imss-registration <number>)',
  'sat-census-missing': 'mnemosine sat download reconcile --period <YYYY-MM>',
  'year-months-sealed':
    'mnemosine close --period <period> --hard  (each period listed, oldest first; or answer the policy ' +
    'year_seal_with_unsealed_months with mnemosine pending)',
  'year-months-revalued-accrued':
    'mnemosine period reopen <period>, then closing fx revalue <period> or payroll accrue --period <YYYY-MM>  ' +
    '(or answer fx_revaluation_missing_at_close or benefit_accrual_missing_at_close with mnemosine pending)',
  'year-attestations-signed':
    'mnemosine closing attestation record <kind> <year> --text <statement>  (or answer the policy year_seal_attestations with mnemosine pending)',
  'inventory-outflow-recorded':
    'mnemosine annual inventory close --year <year> --counted <amount> --source <text>  (then approve its draft in mnemosine review)',
};

export interface OpcionesDeExplicacion {
  /** Máximo de renglones a devolver (el total real siempre viaja aparte). */
  limit?: number;
  /** The language of the findings written by key; Spanish when nobody says. */
  language?: Language;
}

const LIMITE_POR_OMISION = 20;

type Runner = (entityId: string, periodId: string, limit: number, language: Language) => Promise<{
  total: number;
  renglones: RenglonOfensor[];
}>;

/** COUNT(*) OVER() en cada consulta: el total viaja con los renglones. */
async function filas(
  sql: string,
  params: unknown[]
): Promise<{ total: number; renglones: RenglonOfensor[] }> {
  const r = await query<RenglonOfensor & { total_ofensores: string }>(sql, params);
  const total = r.rows.length > 0 ? parseInt(String(r.rows[0].total_ofensores), 10) : 0;
  return {
    total,
    renglones: r.rows.map(({ total_ofensores: _omitido, ...resto }) => resto),
  };
}

/**
 * Mirror of check 8 (MNE-001-035): one row with both sides and the delta
 * when a subledger disagrees with its control. The causes are enumerated by
 * the reconcile command the remedy names; repeating that list here would be
 * a second copy to drift.
 */
/** MNE-001-1433 · the month a period that is not one stands for, for the rows of its monthly boxes. Empty on a month. */
async function monthAskedAbout(entityId: string, periodId: string): Promise<{ month?: string }> {
  const r = await query<{ month: string }>(
    `SELECT m.period_name AS month
       FROM fiscal_periods fp
       JOIN fiscal_periods m ON m.id = ${monthIdSql('fp')} AND m.entity_id = fp.entity_id
      WHERE fp.id = $2 AND fp.entity_id = $1 AND fp.period_type <> 'regular'`,
    [entityId, periodId]
  );
  return r.rows[0] ? { month: r.rows[0].month } : {};
}

/** The schedules of a box, as it counts them: those the month owes, then those a later date settled, with its entry (MNE-001-1433). */
function scheduleRows({ pendientes, settledLater }: RevisionDeCierre): RenglonOfensor[] {
  const settled = new Set(settledLater.map((s) => s.id));
  return [...pendientes.filter((p) => !settled.has(p.id)), ...settledLater].map((s) => ({ ...s }));
}

/**
 * MNE-001-957 · The month the two engine boxes look at: its tenant and last
 * day, or null where the checklist has no such box (period 13, a sealed one).
 */
async function engineMonth(entityId: string, periodId: string): Promise<{ tenantId: string; end: string } | null> {
  const r = await query<{ tenant_id: string; end_date: string }>(
    `SELECT le.tenant_id, to_char(fp.end_date, 'YYYY-MM-DD') AS end_date
       FROM fiscal_periods fp JOIN legal_entities le ON le.id = fp.entity_id
      WHERE fp.id = $2 AND fp.entity_id = $1
        AND fp.period_type = 'regular' AND fp.status NOT IN ('hard_close', 'locked')`,
    [entityId, periodId]
  );
  return r.rows[0] ? { tenantId: r.rows[0].tenant_id, end: r.rows[0].end_date } : null;
}

/** Both sides at the period's last day, as the checklist reads them (MNE-001-650). */
async function subledgerRows(entityId: string, periodId: string, code: SubledgerCode): ReturnType<Runner> {
  const end = await query<{ end_date: string }>(
    `SELECT to_char(end_date, 'YYYY-MM-DD') AS end_date FROM fiscal_periods WHERE id = $2 AND entity_id = $1`,
    [entityId, periodId]
  );
  const side = await readSubledgerSide(entityId, code, end.rows[0]?.end_date);
  if (side === null || side.balanced) return { total: 0, renglones: [] };
  return {
    total: 1,
    renglones: [{ control_balance: side.control, subledger_balance: side.subledger, delta: side.delta }],
  };
}

/**
 * MNE-001-886 part 2 · The control accounts that differ from the register at
 * the period's last day, read by the service the box and `asset reconcile` use.
 */
async function assetRegisterRows(entityId: string, periodId: string, limit: number): ReturnType<Runner> {
  const month = await query<{ tenant_id: string; end_date: string }>(
    `SELECT le.tenant_id, to_char(fp.end_date, 'YYYY-MM-DD') AS end_date
       FROM fiscal_periods fp JOIN legal_entities le ON le.id = fp.entity_id
      WHERE fp.id = $2 AND fp.entity_id = $1`,
    [entityId, periodId]
  );
  if (!month.rows[0]) return { total: 0, renglones: [] };
  const tie = await reconcileAssetRegister(month.rows[0].tenant_id, entityId, month.rows[0].end_date);
  const apart = tie.rows.filter((r) => !new Decimal(r.difference).isZero());
  return {
    total: apart.length,
    renglones: apart.slice(0, limit).map((r) => ({
      account: r.code, name: r.name, role: r.role, assets: r.assets,
      register: r.register, ledger: r.ledger, difference: r.difference,
    })),
  };
}

const RUNNERS: Record<CloseCheckCode, Runner> = {
  // Espejo de la casilla 0: TODOS los periodos anteriores sin cerrar, el más
  // viejo primero. No sólo el inmediato: el hueco que `period reopen` deja
  // detrás de un mes ya cerrado es un renglón ofensor igual que los demás, y
  // era invisible cuando esta lista se conformaba con mirar un paso atrás.
  'previous-period-closed': (entityId, periodId, limit) =>
    filas(
      `SELECT fp.period_name, fp.status,
              to_char(fp.start_date, 'YYYY-MM-DD') AS start_date,
              to_char(fp.end_date, 'YYYY-MM-DD') AS end_date,
              COUNT(*) OVER()::text AS total_ofensores
         FROM fiscal_periods fp
        WHERE fp.entity_id = $1
          AND fp.start_date < (SELECT start_date FROM fiscal_periods WHERE id = $2 AND entity_id = $1)
          AND fp.status NOT IN ('soft_close', 'hard_close', 'locked')
        ORDER BY fp.start_date ASC
        LIMIT $3`,
      [entityId, periodId, limit]
    ),

  'entries-posted': (entityId, periodId, limit) =>
    filas(
      `SELECT je.entry_number, je.status,
              to_char(je.entry_date, 'YYYY-MM-DD') AS entry_date,
              je.description,
              COUNT(*) OVER()::text AS total_ofensores
         FROM journal_entries je
        WHERE je.fiscal_period_id = $2 AND je.entity_id = $1
          AND je.status IN ('draft', 'pending_approval')
        ORDER BY je.entry_date, je.entry_number
        LIMIT $3`,
      [entityId, periodId, limit]
    ),

  // Espejo de la casilla 2: cuentas activas SIN sesión que CUBRA el periodo.
  'bank-reconciled': (entityId, periodId, limit) =>
    filas(
      `SELECT ba.account_name, ba.bank_name, ba.id,
              COUNT(*) OVER()::text AS total_ofensores
         FROM bank_accounts ba
        WHERE ba.entity_id = $1 AND ba.is_active = true
          AND NOT EXISTS (
            SELECT 1 FROM reconciliation_sessions rs
             WHERE rs.bank_account_id = ba.id
               AND rs.status IN ('balanced', 'approved', 'posted')
               AND rs.start_date <= (SELECT start_date FROM fiscal_periods WHERE id = $2)
               AND rs.end_date   >= (SELECT end_date   FROM fiscal_periods WHERE id = $2))
        ORDER BY ba.account_name
        LIMIT $3`,
      [entityId, periodId, limit]
    ),

  // Espejo de la casilla 2b: la variación congelada que no es cero, o la
  // sesión balanceada sin aritmética (054). El monto sale ::text tal cual lo
  // guarda la columna DECIMAL(19,4): recortar a la salida es el defecto que
  // F05a cazó tres veces.
  'bank-variance-frozen': (entityId, periodId, limit) =>
    filas(
      `SELECT ba.account_name, rs.id AS session_id, rs.status,
              rs.variance::text AS variance,
              (rs.arithmetic_computed_at IS NULL) AS sin_aritmetica,
              to_char(rs.start_date, 'YYYY-MM-DD') AS start_date,
              to_char(rs.end_date, 'YYYY-MM-DD') AS end_date,
              COUNT(*) OVER()::text AS total_ofensores
         FROM reconciliation_sessions rs
         JOIN bank_accounts ba ON ba.id = rs.bank_account_id
        WHERE ba.entity_id = $1 AND rs.entity_id = $1 AND ba.is_active = true
          AND rs.status IN ('balanced', 'approved', 'posted')
          AND rs.start_date <= (SELECT start_date FROM fiscal_periods WHERE id = $2)
          AND rs.end_date   >= (SELECT end_date   FROM fiscal_periods WHERE id = $2)
          AND (rs.variance <> 0 OR rs.arithmetic_computed_at IS NULL)
        ORDER BY ba.account_name
        LIMIT $3`,
      [entityId, periodId, limit]
    ),

  // Espejo de la casilla 2c, con el criterio de derivarEscalamiento: vencido
  // lo dice el calendario y lo derivado gana a lo guardado.
  'bank-items-overdue': (entityId, _periodId, limit) =>
    filas(
      `SELECT ri.id, ri.reconciliation_session_id AS session_id, ri.tipo,
              ri.importe::text AS importe,
              to_char(ri.fecha, 'YYYY-MM-DD') AS fecha,
              to_char(ri.fecha_esperada, 'YYYY-MM-DD') AS fecha_esperada,
              ri.responsable,
              (CURRENT_DATE - ri.fecha)::int AS antiguedad_dias,
              COUNT(*) OVER()::text AS total_ofensores
         FROM reconciling_items ri
        WHERE ri.entity_id = $1
          AND ri.resuelta_at IS NULL
          AND ((ri.fecha_esperada IS NOT NULL AND ri.fecha_esperada < CURRENT_DATE)
            OR (ri.fecha_esperada IS NULL AND ri.escalamiento = 'vencido'))
        ORDER BY ri.fecha
        LIMIT $2`,
      [entityId, limit]
    ),

  // Espejo de la casilla 2d: cotejo VIVO en reconciliation_matches, nunca la
  // caché is_matched; acumulado hasta el fin del periodo; la frontera de
  // entidad es el JOIN a bank_accounts, dentro del SQL.
  'bank-lines-unexplained': (entityId, periodId, limit) =>
    filas(
      `SELECT bt.id, ba.account_name,
              to_char(bt.transaction_date, 'YYYY-MM-DD') AS transaction_date,
              bt.amount::text AS amount,
              bt.description,
              COUNT(*) OVER()::text AS total_ofensores
         FROM bank_transactions bt
         JOIN bank_accounts ba ON ba.id = bt.bank_account_id
        WHERE ba.entity_id = $1 AND ba.is_active = true
          AND bt.transaction_date <= (SELECT end_date FROM fiscal_periods WHERE id = $2)
          AND NOT EXISTS (
                SELECT 1 FROM reconciliation_matches rm
                 WHERE rm.bank_transaction_id = bt.id AND rm.unapplied_at IS NULL)
          AND NOT EXISTS (
                SELECT 1 FROM reconciling_items ri
                 WHERE ri.bank_transaction_id = bt.id AND ri.entity_id = ba.entity_id)
        ORDER BY bt.transaction_date, bt.id
        LIMIT $3`,
      [entityId, periodId, limit]
    ),

  'invoices-reviewed': (entityId, periodId, limit) =>
    filas(
      `SELECT i.invoice_number,
              to_char(i.invoice_date, 'YYYY-MM-DD') AS invoice_date,
              i.total_amount::text AS total_amount,
              i.currency_code,
              COUNT(*) OVER()::text AS total_ofensores
         FROM invoices i
        WHERE i.entity_id = $1 AND i.status = 'draft'
          AND i.invoice_date BETWEEN (SELECT start_date FROM fiscal_periods WHERE id = $2)
                                 AND (SELECT end_date   FROM fiscal_periods WHERE id = $2)
        ORDER BY i.invoice_date, i.invoice_number
        LIMIT $3`,
      [entityId, periodId, limit]
    ),

  'fees-without-withholding': (entityId, periodId, limit) =>
    filas(FEES_WITHOUT_WITHHOLDING_ROWS, [entityId, periodId, limit]),

  // The same predicate the checklist box counts with (`LIVE_ROW`); land owes no month (MNE-001-887),
  // nor does an asset the run would post nothing for (`assetsOwingNothing`). Period 13 asks about
  // its month, like the box, and its rows name it (MNE-001-1433).
  'depreciation-posted': async (entityId, periodId, limit) => {
    const owingNothing = await assetsOwingNothing(await inquilinoDeLaEntidad(entityId), entityId, periodId);
    const found = await filas(
      `SELECT fa.asset_number, fa.asset_name,
              to_char(fa.acquisition_date, 'YYYY-MM-DD') AS acquisition_date,
              fa.acquisition_cost::text AS acquisition_cost,
              later.after, later.entry, later.entry_date,
              COUNT(*) OVER()::text AS total_ofensores
         FROM fixed_assets fa
         LEFT JOIN LATERAL ${settledLaterSql('$2', '(SELECT end_date FROM fiscal_periods WHERE id = $2)')} later ON true
        WHERE fa.entity_id = $1 AND fa.status = 'active' AND NOT fa.non_depreciable
          AND (later.after IS NOT NULL OR (NOT EXISTS (
            SELECT 1 FROM depreciation_schedules ds
             WHERE ds.asset_id = fa.id AND ${LIVE_ROW}
               AND ${holdsMonthSql('ds.fiscal_period_id', '$2')})
          AND fa.id <> ALL($4::uuid[])))
        ORDER BY fa.asset_number COLLATE "C"
        LIMIT $3`,
      [entityId, periodId, limit, owingNothing]
    );
    const month = await monthAskedAbout(entityId, periodId);
    return { ...found, renglones: found.renglones.map(({ after, entry, entry_date, ...r }) => ({ ...month, ...r, ...(after ? { after, entry, entry_date } : {}) })) };
  },

  // The same review the checklist box reads (`prepaidAmortizedCheck`), so
  // the list and the count cannot drift apart.
  'prepaid-amortized': async (entityId, periodId, limit) => {
    const review = await revisionDeAmortizacionAlCierre(entityId, periodId);
    const month = await monthAskedAbout(entityId, periodId);
    const rows = scheduleRows(review).map((p) => ({ ...month, ...p }));
    return { total: rows.length, renglones: rows.slice(0, limit) };
  },

  // MNE-001-299 · the same two reads the box makes: the schedules that owe
  // the period, then each liability whose balance is apart from its schedules.
  // CONTRACT (MNE-001-1433): in period 13 every row carries its `month`, of either kind.
  'deferred-revenue-recognized': async (entityId, periodId, limit) => {
    const review = await revisionDeAmortizacionAlCierre(entityId, periodId, 'deferred_revenue');
    const end = await query<{ end: string }>(
      `SELECT to_char(end_date, 'YYYY-MM-DD') AS end FROM fiscal_periods WHERE id = $1 AND entity_id = $2`,
      [periodId, entityId]
    );
    const apart = end.rows[0]
      ? (await deferredRevenueBacking(entityId, { id: periodId, end: end.rows[0].end })).filter(
          (b) => !new Decimal(b.ledger).equals(b.scheduled)
        )
      : [];
    const month = await monthAskedAbout(entityId, periodId);
    const rows: RenglonOfensor[] = [
      ...scheduleRows(review).map((p) => ({ ...month, ...p })),
      ...apart.map((b) => ({ ...month, account_id: b.accountId, ledger: b.ledger, scheduled: b.scheduled })),
    ];
    return { total: rows.length, renglones: rows.slice(0, limit) };
  },

  // Mirror of check 4d (MNE-001-957): the SAME plan the box reads, one row
  // per worker still to accrue and one per record that stops the accrual.
  'benefits-accrued': async (entityId, periodId, limit, language) => {
    const month = await engineMonth(entityId, periodId);
    if (!month) return { total: 0, renglones: [] };
    const treatment = await getPolicy({ tenantId: month.tenantId, entityId }, BENEFIT_PAYMENT_POLICY);
    if (treatment.value === 'expense_on_payment') return { total: 0, renglones: [] };
    const settled = await provisionsSettledLater(entityId, { id: periodId, end: month.end });
    const plan = askedOfTheAccrual(await planMonthlyProvisions(entityId, periodId), settled);
    const rows: RenglonOfensor[] = [
      ...plan.rows.map((r) => ({
        employee_number: r.worker.employee_number,
        employee: r.worker.nombre,
        aguinaldo: r.provision.aguinaldo,
        vacaciones: r.provision.vacaciones,
        prima_vacacional: r.provision.prima_vacacional,
        total: r.provision.total,
      })),
      ...settled.map(({ employee_id: _id, ...s }) => ({ ...s })),
      ...plan.errors.map((finding) => ({ finding: textIn(finding, language) })),
    ];
    return { total: rows.length, renglones: rows.slice(0, limit) };
  },

  // Mirror of check 4d (MNE-001-957): the SAME balances the box counts.
  'fx-revalued': async (entityId, periodId, limit) => {
    const month = await engineMonth(entityId, periodId);
    if (!month) return { total: 0, renglones: [] };
    const owed = await unrevaluedBalancesAtClose({ tenantId: month.tenantId, entityId }, { id: periodId, end: month.end });
    return {
      total: owed.length,
      renglones: owed.slice(0, limit).map((b) => ({
        account: b.accountCode,
        currency: b.currency,
        foreign_balance: b.foreignBalance,
        book_balance: b.bookBalance,
        closing_rate: b.rate,
      })),
    };
  },

  // The footing is an AGGREGATE: its offending row is the difference itself.
  // The beginnings the ledger does not give are one row per account (#99).
  'trial-balance': async (entityId, periodId, limit) => {
    const r = await query<{ d: string; c: string; diff: string }>(
      `SELECT COALESCE(SUM(COALESCE(debit_total, 0)), 0)::text AS d,
              COALESCE(SUM(COALESCE(credit_total, 0)), 0)::text AS c,
              ABS(COALESCE(SUM(COALESCE(debit_total, 0)) - SUM(COALESCE(credit_total, 0)), 0))::text AS diff
         FROM account_balances
        WHERE fiscal_period_id = $2 AND entity_id = $1`,
      [entityId, periodId]
    );
    const fila = r.rows[0];
    const rows: RenglonOfensor[] =
      Number(fila.diff) > 0.01 ? [{ debit_total: fila.d, credit_total: fila.c, difference: fila.diff }] : [];
    for (const s of await staleOpenings(entityId, periodId)) {
      rows.push({ account: s.code, carried_opening: s.carried, ledger_opening: s.ledger, difference: s.difference });
    }
    return { total: rows.length, renglones: rows.slice(0, limit) };
  },

  // Espejo de la casilla 5b: los hallazgos BLOQUEANTES de runLedgerChecks,
  // que ya vienen como renglones señalables. A finding whose text is a
  // catalogue key keeps that key and its params (MNE-001-782), so the leaf
  // paints it in the reader's language; one without a key is the same three
  // fields as before.
  'ledger-integrity': async (entityId, periodId, limit) => {
    const hallazgos = await runLedgerChecks(entityId, undefined, { period: periodId, closing: periodId });
    const bloqueantes = hallazgos.filter((h) => h.severity === 'blocking');
    return {
      total: bloqueantes.length,
      renglones: bloqueantes.slice(0, limit).map((h) => ({
        check: h.check,
        referencia: h.referencia,
        detalle: h.detalle,
        ...(h.detail_key ? { detail_key: h.detail_key, detail_params: h.detail_params ?? {} } : {}),
      })),
    };
  },

  // Espejo de la casilla 6, CON el filtro por document_date del periodo: el
  // REP de noviembre no es un renglón ofensor del cierre de agosto.
  'rep-parked': (entityId, periodId, limit) =>
    filas(
      `SELECT pr.id, pr.external_reference,
              to_char(pr.document_date, 'YYYY-MM-DD') AS document_date,
              pr.total_amount::text AS total_amount,
              pr.currency_code,
              COUNT(*) OVER()::text AS total_ofensores
         FROM pre_registrations pr
        WHERE pr.entity_id = $1 AND pr.document_type = 'payment'
          AND pr.validation_status = 'needs_review'
          AND pr.status NOT IN ('completed', 'rejected', 'duplicate')
          AND pr.document_date BETWEEN (SELECT start_date FROM fiscal_periods WHERE id = $2)
                                   AND (SELECT end_date   FROM fiscal_periods WHERE id = $2)
        ORDER BY pr.document_date, pr.id
        LIMIT $3`,
      [entityId, periodId, limit]
    ),

  // Mirror of the rep-missing box (MNE-001-125): the SAME list the box
  // counts, from rep-expected.ts, after the same rep_faltante_recibido
  // filter, so `total` always equals the box's received + issued. Both
  // sides in one list, tagged by direction: recibido = the supplier payment
  // whose REP has not arrived; emitido = the collection whose REP we owe.
  'rep-missing': async (entityId, periodId, limit) => {
    const owner = await query<{ tenant_id: string }>(
      `SELECT tenant_id FROM legal_entities WHERE id = $1`,
      [entityId]
    );
    const [expected, receivedPolicy] = await Promise.all([
      listPaymentsAwaitingRep(query, entityId, { periodId }),
      getPolicy({ tenantId: owner.rows[0].tenant_id, entityId }, 'rep_faltante_recibido'),
    ]);
    const watched = watchedAtClose(expected, receivedPolicy.value).sort(
      (x, y) => x.payment_date.localeCompare(y.payment_date) || x.payment_number.localeCompare(y.payment_number)
    );
    return {
      total: watched.length,
      renglones: watched.slice(0, limit).map((p) => ({
        direction: p.direction === 'received' ? 'recibido' : 'emitido',
        payment_number: p.payment_number,
        payment_date: p.payment_date,
        payment_amount: p.amount,
        currency_code: p.currency_code,
        method: p.method,
      })),
    };
  },

  // Espejo de la casilla 7 (F07a): las cuentas CON MOVIMIENTO POSTEADO hasta
  // el corte del periodo a las que les falta el agrupador del Anexo 24. Mismo
  // predicado que `checkMappingCoverageDetallada` con alcance
  // 'cuentas_con_movimientos' y `hasta` = fin del periodo, y por lo mismo
  // acumulado y no acotado al mes: una cuenta movida en enero lleva SaldoIni
  // en la balanza de marzo.
  //
  // La COLUMNA sale de MAPPING_SCHEMES y no escrita a mano: el agrupador ya
  // cambió de casilla una vez (mx_nif_code → codigo_agrupador_sat, migración
  // 063) y una copia literal aquí habría quedado apuntando al sitio viejo sin
  // que nada lo dijera. Es una constante del módulo, no entrada del usuario.
  //
  // La entidad va en las DOS tablas —la cuenta y el asiento— igual que en la
  // compuerta: un asiento de otra entidad no puede ser el que obligue a
  // mapear ésta.
  'sat-agrupador-missing': (entityId, periodId, limit) =>
    filas(
      `SELECT a.code, a.name, a.account_level, m.lineas AS lineas_posteadas,
              COUNT(*) OVER()::text AS total_ofensores
         FROM accounts a
         JOIN (
           SELECT jel.account_id, COUNT(*)::int AS lineas
             FROM journal_entry_lines jel
             JOIN journal_entries je
               ON je.id = jel.journal_entry_id
              AND je.status = 'posted'
              AND je.entity_id = $1
              AND je.entry_date <= (SELECT end_date FROM fiscal_periods WHERE id = $2)
            GROUP BY jel.account_id
         ) m ON m.account_id = a.id
        WHERE a.entity_id = $1 AND a.is_active = true
          AND a.${MAPPING_SCHEMES['sat-agrupador']} IS NULL
        ORDER BY a.code
        LIMIT $3`,
      [entityId, periodId, limit]
    ),

  // Mirror of the census box (MNE-001-119): the CFDI the SAT lists or cancelled
  // that the books do not carry, each tagged with what it needs.
  'sat-census-missing': async (entityId, periodId, limit) => {
    const period = await query<{ tenant_id: string; start_date: string; end_date: string }>(
      `SELECT le.tenant_id, to_char(fp.start_date, 'YYYY-MM-DD') AS start_date,
              to_char(fp.end_date, 'YYYY-MM-DD') AS end_date
         FROM fiscal_periods fp JOIN legal_entities le ON le.id = fp.entity_id
        WHERE fp.id = $2 AND fp.entity_id = $1`,
      [entityId, periodId]
    );
    if (period.rows.length === 0) return { total: 0, renglones: [] };
    const p = period.rows[0];
    const rec = await reconcileCensus(entityScope(p.tenant_id, entityId), p.start_date, p.end_date);
    const all = [
      ...rec.toFetch.map((i) => ({ needs: 'fetch', ...i })),
      ...rec.toPost.map((i) => ({ needs: 'post', ...i })),
      ...rec.cancelledBooked.map((i) => ({ needs: 'reverse', ...i })),
    ];
    return { total: all.length, renglones: all.slice(0, limit) };
  },

  // Mirror of check 11 (MNE-001-661): the statement of the box, one row per
  // period of the year that is not sealed. At most twelve, so the limit is
  // applied to the rows already read.
  'year-months-sealed': async (entityId, periodId, limit) => {
    const { rows } = await query<{ period_name: string; status: string }>(UNSEALED_PERIODS_OF_YEAR, [entityId, periodId]);
    return { total: rows.length, renglones: rows.slice(0, limit) };
  },

  // Mirrors of check 11b (MNE-001-869): each month with what it lacks, and
  // each kind of attestation the year has no signature for.
  'year-months-revalued-accrued': async (entityId, periodId, limit) => {
    const t = await query<{ tenant_id: string }>('SELECT tenant_id FROM legal_entities WHERE id = $1', [entityId]);
    const ctx = { tenantId: t.rows[0].tenant_id, entityId };
    const accrues = (await getPolicy(ctx, BENEFIT_PAYMENT_POLICY)).value !== 'expense_on_payment';
    const gaps = await yearMonthGaps(ctx, periodId, accrues);
    return { total: gaps.length, renglones: gaps.slice(0, limit).map((g) => ({ ...g })) };
  },
  'year-attestations-signed': async (entityId, periodId) => {
    const missing = await missingYearCloseAttestations(entityId, periodId);
    return { total: missing.length, renglones: missing.map((kind) => ({ kind, source: SOURCE_OF_ATTESTATION[kind] })) };
  },
  // Mirror of check 11c (MNE-001-884): the inventory account and what the year charged it.
  'inventory-outflow-recorded': async (entityId, periodId) => {
    const t = await query<{ tenant_id: string }>('SELECT tenant_id FROM legal_entities WHERE id = $1', [entityId]);
    const found = await inventoryWithoutOutflow(entityScope(t.rows[0].tenant_id, entityId), periodId);
    return found ? { total: 1, renglones: [{ ...found, credits: '0.00' }] } : { total: 0, renglones: [] };
  },

  'ar-subledger-delta': (entityId, periodId) => subledgerRows(entityId, periodId, 'ar-subledger-delta'),
  'ap-subledger-delta': (entityId, periodId) => subledgerRows(entityId, periodId, 'ap-subledger-delta'),
  // Mirror of check 8b (MNE-001-1214): everything the box names, by the service it reads.
  'inventory-subledger-delta': async (entityId, periodId, limit) => {
    const { rows: [p] } = await query<{ tenant_id: string; end_date: string }>(
      `SELECT le.tenant_id, to_char(fp.end_date, 'YYYY-MM-DD') AS end_date
         FROM fiscal_periods fp JOIN legal_entities le ON le.id = fp.entity_id
        WHERE fp.id = $2 AND fp.entity_id = $1`,
      [entityId, periodId]
    );
    if (!p) return { total: 0, renglones: [] };
    const r = await reconcileInventory({ tenantId: p.tenant_id, entityId }, p.end_date);
    const all = [
      ...r.causes.map((c) => ({ kind: 'cause', ...c })),
      ...r.waiting.map((w) => ({ kind: 'waiting-draft', ...w })),
      ...r.uncosted.map((u) => ({ kind: 'uncosted-sale', ...u })),
      ...r.stale_items.map((i) => ({ kind: 'stale-item', ...i })),
    ];
    return { total: all.length + r.causes_omitted, renglones: all.slice(0, limit) };
  },
  'asset-register-delta': assetRegisterRows,
  // Mirror of check 9 (MNE-001-147): one row per change the plan would make.
  'withholding-accounts-layout': async (entityId) => {
    const [plan] = await censusWithholdingLayout({ entityId });
    const rows = plan && needsSync(plan) ? describeWithholdingPlan(plan).map((change) => ({ change })) : [];
    return { total: rows.length, renglones: rows };
  },
  // Mirror of check 9b (MNE-001-1042): the entity, the day it lacks and the period that needs it.
  'risk-premium-missing': async (entityId) => {
    const { missing } = await censusRiskPremiumOfNextPeriod({ entityId }, toCalendarDate(new Date()));
    return {
      total: missing.length,
      renglones: missing.map((m) => ({
        entity: m.entityName, tax_id: m.taxId, registration: m.registration,
        missing_on: m.missingOn, period_start: m.periodStart, period_end: m.periodEnd,
      })),
    };
  },
};

/** ¿Es un código del registro? (para validar entrada de CLI sin lanzar). */
export function esCodigoDeCierre(valor: string): valor is CloseCheckCode {
  return (CLOSE_CHECK_CODES as readonly string[]).includes(valor);
}

/**
 * Los renglones ofensores de UNA casilla del cierre, con su remedio.
 *
 * `codigo` se valida contra el registro ANTES de tocar la base: un código
 * desconocido es un error de uso que lista los disponibles, no un universo
 * vacío que tranquiliza (la lección de los filtros de ledger-checks).
 */
export async function explainCloseCheck(
  entityId: string,
  periodId: string,
  codigo: string,
  opts: OpcionesDeExplicacion = {}
): Promise<ExplicacionDeCierre> {
  if (!esCodigoDeCierre(codigo)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.close_check_unknown',
      params: { check: codigo, known: CLOSE_CHECK_CODES.join(', ') },
    });
  }
  const { limit = LIMITE_POR_OMISION, language = 'es' } = opts;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.close_explain_limit',
      params: { value: String(opts.limit) },
    });
  }
  // La misma pertenencia que getPeriodCloseStatus y por lo mismo: cada
  // consulta filtra por entidad, así que sobre un periodo ajeno (o
  // inexistente) todas devolverían cero renglones — un «limpio» fabricado
  // donde corresponde un 404 por pertenencia (serie TEN).
  const dueno = await query<{ ok: number }>(
    `SELECT 1 AS ok FROM fiscal_periods WHERE id = $1 AND entity_id = $2`,
    [periodId, entityId]
  );
  if (dueno.rows.length === 0) {
    throw new NotFoundError('Fiscal period', periodId);
  }
  const found = await RUNNERS[codigo](entityId, periodId, limit, language);
  return {
    codigo,
    item: CLOSE_CHECK_ITEMS[codigo],
    remedio: REMEDIO_DE[codigo],
    ...(codigo in REMEDY_KEYS ? { remedy_key: REMEDY_KEYS[codigo as keyof typeof REMEDY_KEYS] } : {}),
    ...(found.total > 0 ? found : await findingOfTheBox(entityId, periodId, codigo, language)),
  };
}

/**
 * ✘ WITH NO ROW TO LIST (#99). A box can fail on an EMPTY universe —no bank
 * account, no fixed asset, no account with movement, no control account—
 * and then no detector here has a row to return, while the checklist says ✘.
 * This surface printed «nothing to explain» over it. So when the detector is
 * empty the box itself is asked, and a ✘ comes back as one row with its own
 * words: explain can no longer contradict the checklist, for any box.
 */
async function findingOfTheBox(
  entityId: string,
  periodId: string,
  code: CloseCheckCode,
  language: Language
): Promise<{ total: number; renglones: RenglonOfensor[] }> {
  const box = (await getPeriodCloseStatus(periodId, entityId, undefined, language)).checklist.find((c) => c.codigo === code);
  return box && !box.is_complete
    ? { total: 1, renglones: [{ finding: box.details ?? box.item }] }
    : { total: 0, renglones: [] };
}
