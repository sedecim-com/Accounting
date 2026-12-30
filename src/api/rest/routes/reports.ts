import { Router, Request, Response } from 'express';
import { requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/async-handler.js';
import { ValidationError } from '../../../utils/errors.js';
import { withReadSnapshot } from '../../../database/connection.js';
import {
  getTrialBalance,
  getBalanceSheet,
  getIncomeStatement,
  getGeneralLedger,
  getAgedReceivables,
  getAgedPayables,
  comparedCutoff,
  comparedPeriodRange,
  type AgedReceivableRow,
  type BalanceSheetReport,
  type IncomeStatementReport,
  type AgedPayableRow,
} from '../../../services/reporting/report-service.js';
import {
  getCashFlowStatement,
  type MetodoDeFlujo,
} from '../../../services/reporting/cash-flow-service.js';
import { cashFlowRange, conciliarFlujoDeEfectivo, type FlujoDerivado } from '../../../services/reporting/cash-flow-reconcile.js';
import { getComprehensiveIncome, type ComprehensiveIncome } from '../../../services/reporting/comprehensive-income.js';
import { compareBasisOf, type CompareBasis } from '../../../services/reporting/comparative.js';
import { toCsv, csvAttachment } from '../../../utils/csv.js';
import { localizedSection, reportGroupLabel, unsweptPriorYearsWarning } from '../../../i18n/report-labels.js';
import type { Language } from '../../../i18n/index.js';
import { responseLanguage, responseLocale } from '../middleware/locale.js';
import { todayForEntity } from '../../../services/policy/today.js';

// ============================================================
// /v1/reports/*
//
// The SQL and the sign conventions moved to
// src/services/reporting/report-service.ts, so the CLI and the agent
// tools compute a trial balance the same way this endpoint does. What
// stays here is the HTTP contract and nothing else: the query-string
// names, the defaults, the response envelope and the exact key set of
// each row. The projections below are deliberate — the service returns a
// superset (ids, customer_number, vendor_number) that this surface has
// never published, and an endpoint is not the place to start.
// ============================================================

const router = Router();

const meta = (req: Request) => ({
  request_id: req.headers['x-request-id'],
  timestamp: new Date().toISOString(),
  version: 'v1',
});

/**
 * A statement that carries LABELS says which language they are in, and says it
 * in the two places a caller looks: the header and the envelope.
 *
 * This is the contract I9 wrote for errors, applied where it is unconditional
 * instead of conditional. There, a body declares its language only when the
 * message really came from a catalog key, because most are still prose. Here
 * EVERY section label is rendered from a key, so the declaration is always
 * honest — and `Vary` is what keeps a cache from serving a Spanish balance
 * sheet to a caller who asked for English.
 */
function declaringLanguage(res: Response): Language {
  res.setHeader('Content-Language', responseLocale(res));
  res.vary('Accept-Language');
  return responseLanguage(res);
}

/**
 * `?compare=prior-year|prior-period` (MNE-001-872); a bare `?compare` is the
 * prior year (comparative.ts says why). Checked before the ledger is read.
 * The answer gains `comparative`: the compared dates, `available`, and the
 * prior `statement` in the same shape as `data`, read by the same service, or
 * null when no fiscal year of the entity reaches the compared dates.
 */
function compareAsked(value: unknown): CompareBasis | undefined {
  const basis = compareBasisOf(value);
  if (basis === null) throw new ValidationError({ key: 'report.compare.unknown', params: { value: String(value) } });
  return basis;
}

// The prior statement, labelled as the handlers below label the current one.
// The current one stays written out in its handler, where the E2.2 criterion
// reads each section's labelling.
const priorBalanceSheet = (prior: BalanceSheetReport, language: Language) => ({
  assets: localizedSection(prior.assets, language),
  liabilities: localizedSection(prior.liabilities, language),
  equity: localizedSection(prior.equity, language),
  earned_capital: { ...prior.earned_capital, name: reportGroupLabel(prior.earned_capital.key, language) },
  total_liabilities_and_equity: prior.total_liabilities_and_equity,
  out_of_balance: prior.out_of_balance,
  is_balanced: prior.is_balanced,
});

/** The NIF B-3 levels (MNE-001-870): each section with its label in the request's language, and the subtotals. */
const localizedPresentation = (p: IncomeStatementReport['presentation'], language: Language) => ({
  classification: p.classification,
  sections: p.sections.map((s) => localizedSection(s, language)),
  levels: p.levels,
});

/**
 * What NIF B-3 puts below the net (MNE-001-870): the ORI by account and the
 * comprehensive income. Absent for an entity whose books are not NIF.
 */
const localizedComprehensiveIncome = (income: ComprehensiveIncome | null, language: Language) =>
  income
    ? {
        comprehensive_income: {
          ...income,
          other_comprehensive_income: localizedSection(income.other_comprehensive_income, language),
        },
      }
    : {};

const priorIncomeStatement = (prior: IncomeStatementReport, income: ComprehensiveIncome | null, language: Language) => ({
  revenue: localizedSection(prior.revenue, language),
  expenses: localizedSection(prior.expenses, language),
  net_income: prior.net_income,
  presentation: localizedPresentation(prior.presentation, language),
  ...localizedComprehensiveIncome(income, language),
  ...(prior.closing ? { closing_entries: prior.closing } : {}),
});

/**
 * Columns of the CSV rendering of the trial balance, in order.
 *
 * These are exactly the columns queryTrialBalanceRows projects -- so the CSV
 * and the JSON `data.accounts` carry the same facts in two encodings, and
 * neither one invents a field.
 *
 * The totals block stays out of the CSV. A trailing total row is the classic
 * way to break every consumer that sums a column; callers who want the
 * is_balanced check ask for JSON, which is where it lives.
 */
const TRIAL_BALANCE_CSV_COLUMNS = [
  'account_id',
  'account_code',
  'account_name',
  'account_type',
  'debit_total',
  'credit_total',
  'ending_balance',
] as const;

/**
 * F07a · LAS DOS COLUMNAS DEL ANEXO 24, Y POR QUÉ VAN Y VIENEN.
 *
 * El nodo Ctas de la BalanzaComprobacion pide cuatro cifras —SaldoIni, Debe,
 * Haber y SaldoFin— y este CSV es con lo que un despacho arma el papel de
 * trabajo de la entrega. Publicaba tres, así que la cuarta columna que el
 * servicio ya calcula se caía en el borde de la ruta sin que nada lo dijera.
 *
 * Se añaden SÓLO cuando la balanza tiene un ANTES (un periodo fiscal o un
 * rango con fecha de inicio). Emitirlas siempre pondría una celda vacía en la
 * balanza acumulada, y una celda vacía en una hoja de cálculo se lee como un
 * cero: sería declarar que el contribuyente abrió en nada, que es exactamente
 * la mentira que F07a vino a matar. La cabecera cambia con el alcance porque
 * el documento cambia con el alcance.
 *
 * El orden es el del Anexo 24 —SaldoIni, Debe, Haber, SaldoFin— con
 * `ending_balance` conservado en su sitio: para un rango NO es un saldo final
 * sino el movimiento neto (Debe menos Haber), y los consumidores que ya leen
 * esa columna la siguen encontrando donde estaba.
 */
const TRIAL_BALANCE_CSV_ANEXO24 = [
  'account_id',
  'account_code',
  'account_name',
  'account_type',
  'beginning_balance',
  'debit_total',
  'credit_total',
  'ending_balance',
  'final_balance',
] as const;

// GET /v1/reports/trial-balance
router.get('/trial-balance', requirePermission('reports:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, fiscal_period_id, as_of_date, account_level, format = 'json' } = req.query;

  // Rechazado, no servido en silencio como JSON. Contestar ?format=xlsx con un
  // cuerpo JSON es exactamente como ?format=csv pasó ignorado tanto tiempo.
  if (format !== 'json' && format !== 'csv') {
    throw new ValidationError(`format must be 'json' or 'csv', got '${String(format)}'`, 'format');
  }
  const entityId = entity_id as string || req.entityId;

  if (!entityId) throw new ValidationError('entity_id is required');

  // CONTRACT: no `account_level` means every level, as the CLI without
  // `--level`. It used to default to '5' and trim silently (#100). A level,
  // when given, is a roll-up cut (report-service `maxLevel`), never a filter.
  let maxLevel: number | undefined;
  if (account_level !== undefined) {
    const raw = typeof account_level === 'string' ? account_level : JSON.stringify(account_level);
    maxLevel = typeof account_level === 'string' ? Number(account_level) : NaN;
    if (!Number.isInteger(maxLevel) || maxLevel < 1) {
      throw new ValidationError(
        `account_level must be a whole number of at least 1, got '${raw}'`,
        'account_level'
      );
    }
  }

  const report = await getTrialBalance(entityId, {
    ...(maxLevel !== undefined ? { maxLevel } : {}),
    fiscalPeriodId: fiscal_period_id as string | undefined,
    asOfDate: as_of_date as string | undefined,
  });

  if (format === 'csv') {
    res.type('text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', csvAttachment(`trial-balance-${entityId}`));
    res.send(
      toCsv(report.inicial ? TRIAL_BALANCE_CSV_ANEXO24 : TRIAL_BALANCE_CSV_COLUMNS, report.rows)
    );
    return;
  }

  res.json({
    data: {
      entity_id: entityId,
      accounts: report.rows,
      totals: report.totals,
      // Sólo viaja cuando el rango contiene el cierre del ejercicio: la
      // balanza lo cuenta y tiene que decirlo, o no se puede atar contra un
      // estado de resultados que lo deja fuera.
      ...(report.closing ? { closing_entries: report.closing } : {}),
      // F07a · La cuarta columna sin su procedencia no se puede firmar. Este
      // bloque dice de dónde salió el SaldoIni (del mayor o del arrastre del
      // cierre duro), si ya es FIRME —lo jura el periodo ANTERIOR, no el
      // consultado— y, sobre todo, `descuadres`: las cuentas donde
      // SaldoIni + Debe − Haber no da el SaldoFin, que es el recálculo que la
      // autoridad rehace sobre el archivo sellado. Calcularlo y no publicarlo
      // dejaba la balanza con cara de correcta. Viaja por lo mismo que
      // `closing_entries` y sólo cuando la balanza tiene un ANTES.
      ...(report.inicial ? { opening_balance: report.inicial } : {}),
    },
    meta: meta(req),
  });
}));

// GET /v1/reports/balance-sheet
router.get('/balance-sheet', requirePermission('reports:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, as_of_date } = req.query;
  const entityId = entity_id as string || req.entityId;

  if (!entityId || !as_of_date) throw new ValidationError('entity_id and as_of_date are required');
  const basis = compareAsked(req.query.compare);

  const report = await getBalanceSheet(entityId, { asOfDate: as_of_date as string });
  const language = declaringLanguage(res);
  const compared = basis && (await comparedCutoff(entityId, basis, as_of_date as string));
  const prior = compared?.available ? await getBalanceSheet(entityId, { asOfDate: compared.as_of_date! }) : null;

  res.json({
    data: {
      entity_id: entityId,
      as_of_date,
      ...(compared ? { comparative: { ...compared, statement: prior && priorBalanceSheet(prior, language) } } : {}),
      assets: localizedSection(report.assets, language),
      liabilities: localizedSection(report.liabilities, language),
      equity: localizedSection(report.equity, language),
      // Reserves, results, the result of the period and ORI (NIF C-11): named
      // in the negotiated language, as the CLI table names it (MNE-001-652).
      earned_capital: { ...report.earned_capital, name: reportGroupLabel(report.earned_capital.key, language) },
      // An earlier year's result not swept yet, and the warning that names it (#1504).
      ...(report.unswept_prior_years
        ? {
            unswept_prior_years: {
              ...report.unswept_prior_years,
              warning: unsweptPriorYearsWarning(report.unswept_prior_years, language),
            },
          }
        : {}),
      total_liabilities_and_equity: report.total_liabilities_and_equity,
      // El sobre CALCULABA estas dos y las tiraba: getBalanceSheet las publica
      // (report-service.ts:1031-1032) y aquí se quedaban fuera, así que un
      // tablero que lea este extremo no tiene con qué saber si el estado cuadra
      // — el mismo hueco que la herramienta del agente, en la otra superficie.
      out_of_balance: report.out_of_balance,
      is_balanced: report.is_balanced,
    },
    meta: { ...meta(req), language },
  });
}));

// GET /v1/reports/income-statement
router.get('/income-statement', requirePermission('reports:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, start_date, end_date } = req.query;
  const entityId = entity_id as string || req.entityId;

  if (!entityId || !start_date || !end_date) throw new ValidationError('entity_id, start_date, end_date are required');
  const basis = compareAsked(req.query.compare);

  const report = await getIncomeStatement(entityId, {
    startDate: start_date as string,
    endDate: end_date as string,
  });
  const language = declaringLanguage(res);
  const compared = basis && (await comparedPeriodRange(entityId, basis, { startDate: start_date as string, endDate: end_date as string }));
  const prior = compared?.available
    ? await getIncomeStatement(entityId, { startDate: compared.start_date!, endDate: compared.end_date! })
    : null;
  const income = await getComprehensiveIncome(report);
  const priorIncome = prior && (await getComprehensiveIncome(prior));

  res.json({
    data: {
      entity_id: entityId,
      start_date, end_date,
      ...(compared ? { comparative: { ...compared, statement: prior && priorIncomeStatement(prior, priorIncome, language) } } : {}),
      revenue: localizedSection(report.revenue, language),
      expenses: localizedSection(report.expenses, language),
      net_income: report.net_income,
      presentation: localizedPresentation(report.presentation, language),
      ...localizedComprehensiveIncome(income, language),
      ...(report.closing ? { closing_entries: report.closing } : {}),
    },
    meta: { ...meta(req), language },
  });
}));

/**
 * The key set this endpoint has always published, held stable by hand.
 * MNE-001-647 adds `currency_code` (the currency of the two amounts) and
 * `book_amount_due` (the balance in the entity's functional currency).
 */
const publishedInvoice = (r: AgedReceivableRow) => ({
  customer_id: r.customer_id,
  customer_name: r.customer_name,
  invoice_id: r.invoice_id,
  invoice_number: r.invoice_number,
  invoice_date: r.invoice_date,
  due_date: r.due_date,
  currency_code: r.currency_code,
  total_amount: r.total_amount,
  amount_due: r.amount_due,
  book_amount_due: r.book_amount_due,
  days_overdue: r.days_overdue,
});

const publishedBill = (r: AgedPayableRow) => ({
  vendor_id: r.vendor_id,
  vendor_name: r.vendor_name,
  bill_id: r.bill_id,
  bill_number: r.bill_number,
  bill_date: r.bill_date,
  due_date: r.due_date,
  currency_code: r.currency_code,
  total_amount: r.total_amount,
  amount_due: r.amount_due,
  book_amount_due: r.book_amount_due,
  days_overdue: r.days_overdue,
});

// GET /v1/reports/aged-receivables
router.get('/aged-receivables', requirePermission('reports:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, as_of_date } = req.query;
  const entityId = entity_id as string || req.entityId;
  const asOf = as_of_date as string || (await todayForEntity(entityId as string));

  // Unlike its siblings this endpoint has never validated entity_id; the cast
  // keeps that behaviour rather than turning a silent empty result into a 422.
  // MNE-001-648: a stated as_of_date is read as that date; without one, today's balances.
  const report = await getAgedReceivables(entityId as string, {
    asOfDate: asOf, order: 'party', reconstruct: Boolean(as_of_date),
  });

  res.json({
    data: {
      entity_id: entityId, as_of_date: asOf, balance_basis: report.balance_basis,
      invoices: report.rows.map(publishedInvoice),
      totals_by_currency: report.totals_by_currency, total_book_amount_due: report.total_book_amount_due,
    },
    meta: meta(req),
  });
}));

// GET /v1/reports/aged-payables
router.get('/aged-payables', requirePermission('reports:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, as_of_date } = req.query;
  const entityId = entity_id as string || req.entityId;
  const asOf = as_of_date as string || (await todayForEntity(entityId as string));

  // MNE-001-649: a stated as_of_date is read as that date; without one, today's balances.
  const report = await getAgedPayables(entityId as string, {
    asOfDate: asOf, order: 'party', reconstruct: Boolean(as_of_date),
  });

  res.json({
    data: {
      entity_id: entityId, as_of_date: asOf, balance_basis: report.balance_basis, bills: report.rows.map(publishedBill),
      vendor_credits: report.vendor_credits, total_vendor_credits: report.total_vendor_credits,
      totals_by_currency: report.totals_by_currency, total_book_amount_due: report.total_book_amount_due,
    },
    meta: meta(req),
  });
}));

/**
 * `?method=` en el idioma de la API (inglés) y en el del panel (español).
 *
 * Un valor que no se reconoce se RECHAZA en vez de caer al indirecto: pedir
 * «direct» y recibir el indirecto sin aviso es el defecto que G1b vino a
 * corregir, y pedir «dirceto» y recibirlo también lo sería.
 */
function metodoPedido(valor: unknown): MetodoDeFlujo {
  const v = String(valor).toLowerCase();
  if (v === 'direct' || v === 'directo') return 'directo';
  if (v === 'indirect' || v === 'indirecto') return 'indirecto';
  throw new ValidationError(`method must be 'indirect' or 'direct', received '${String(valor)}'`);
}

/** One end of the range: a query string that repeats it names no day (MNE-001-1301). */
function oneDate(value: unknown, field: string): string {
  if (typeof value === 'string') return value;
  throw new ValidationError({ key: 'error.VALIDATION_ERROR.cash_flow.date_unreadable', params: { value: String(value) } }, field);
}

/**
 * What cash moved in the ledger beside what the statement declares, from the
 * same reader as `cashflow reconcile`. `difference` is the statement less the
 * ledger, and `ties` is that it is exactly zero.
 */
async function cashOf(entityId: string, range: { startDate: string; endDate: string }, statement: FlujoDerivado) {
  const c = await conciliarFlujoDeEfectivo(entityId, { ...range, derivado: statement });
  return {
    opening_balance: c.efectivo.saldo_inicial,
    movement: c.residuo.real,
    closing_balance: c.efectivo.saldo_final,
    statement_movement: c.residuo.derivado,
    difference: c.residuo.importe,
    ties: c.residuo.cuadra,
    policy: { key: 'flujo_efectivo_descuadre', value: c.politica_descuadre, defined: c.politica_descuadre_definida },
  };
}

/** The panel answers that a statement that does not tie is not given. */
const isRefused = (cash: Awaited<ReturnType<typeof cashOf>>): boolean => !cash.ties && cash.policy.value === 'bloquear';

// GET /v1/reports/cash-flow
//
// EXTRACTED (G1b). The engine lived here, entire, and was the reason the CLI
// and the agent had no statement of cash flows at all. It now lives in
// src/services/reporting/cash-flow-service.ts, and what stays here is the
// HTTP contract: the query-string names, the defaults and the envelope.
//
// The published key set DOES change, and deliberately. The old body carried
// `adjustments.accounts_receivable_change`, `accounts_payable_change` and
// `asset_purchases`/`asset_disposals` — names for three concepts the engine
// could not compute: the first two were matched with `name ILIKE
// '%receivable%'` against a chart seeded in Spanish (so they were always
// '0.0000'), and the last two came from the `fixed_assets` master rather than
// the ledger. Keeping the names over the corrected numbers would publish a
// concept the sections no longer carry; the account-level `lines` now say
// what moved, and `self_check` says whether every account that moved landed
// in a section. The three section keys keep their published names.
//
// That sentence names `self_check.all_classified`, and until T13 there was no
// such field: the only boolean was `ties`, computed from the SUM of the
// unclassified section, so two imported accounts of +5,000 and −5,000 left it
// true and the body claimed a classification nobody had made. The two facts
// are published separately now because they are two facts: `ties` is the net
// against cash, and is what `cash.ties` measures in the ledger;
// `all_classified` is the section-by-section claim. This statement stands when
// both are true: with every account classified, a close typed by hand against a
// bank (`self_check.closing_cash_movement`) still leaves it untied.
//
// `method` is no longer echoed. Asking for the direct method used to return
// the indirect one labelled as direct; now it fails with what is missing.
//
// CONTRACT (MNE-001-1301): the body carries `cash`, the statement tied to the
// ledger, whatever the panel answers about a statement that does not tie. When
// it does not and the answer is to refuse it, this is a 422, where the terminal
// exits with 4. A compared statement that does not tie says so in its own
// `cash` and refuses nothing: it is not the one asked for.
// A range that ends before it starts is a 422 too, however its days are written
// (`2026-7-31`); it used to be an empty 200. So is a date that is no day,
// or an end of the range given twice.
// The document describes both by hand: CASH_FLOW_PATH in openapi.ts.
router.get('/cash-flow', requirePermission('reports:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, start_date, end_date, method } = req.query;
  const entityId = entity_id as string || req.entityId;

  if (!entityId || !start_date || !end_date) throw new ValidationError('entity_id, start_date, end_date are required');
  const basis = compareAsked(req.query.compare);
  const chosenMethod = method ? { metodo: metodoPedido(method) } : {};

  const tied = async (range: { startDate: string; endDate: string }) => {
    // Its basis is for the tie-out, which reads neither the panel nor the cash accounts again; it is not published.
    const { cash_basis, ...statement } = await getCashFlowStatement(entityId, { ...range, ...chosenMethod });
    return { ...statement, cash: await cashOf(entityId, range, { ...statement, cash_basis }) };
  };

  // The one range the statement, the tie, the compared dates and the refusal use.
  const range = cashFlowRange({ startDate: oneDate(start_date, 'start_date'), endDate: oneDate(end_date, 'end_date') });
  // One snapshot for the statement, its tie and the compared ones: an entry posted meanwhile is in both sides or in none.
  const { statement, compared, prior } = await withReadSnapshot(async () => {
    const asked = await tied(range);
    const other = basis && !isRefused(asked.cash) && (await comparedPeriodRange(entityId, basis, range));
    return {
      statement: asked,
      compared: other,
      prior: other && other.available ? await tied({ startDate: other.start_date!, endDate: other.end_date! }) : null,
    };
  });
  const { cash } = statement;
  if (isRefused(cash)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.cash_flow.untied_blocked',
      params: {
        statement: cash.statement_movement, ledger: cash.movement, difference: cash.difference,
        entity: entityId, start: range.startDate, end: range.endDate, method: statement.method,
      },
    });
  }

  res.json({ data: { ...statement, ...(compared ? { comparative: { ...compared, statement: prior } } : {}) }, meta: meta(req) });
}));

// GET /v1/reports/general-ledger
router.get('/general-ledger', requirePermission('reports:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, account_id, start_date, end_date, page = '1', per_page = '100' } = req.query;
  const entityId = entity_id as string || req.entityId;

  if (!entityId) throw new ValidationError('entity_id is required');

  const pageNum = Math.max(1, parseInt(page as string, 10));
  const perPage = Math.min(250, parseInt(per_page as string, 10));
  const offset = (pageNum - 1) * perPage;

  const report = await getGeneralLedger(entityId, {
    accountId: account_id as string | undefined,
    startDate: start_date as string | undefined,
    endDate: end_date as string | undefined,
    limit: perPage,
    offset,
  });

  res.json({
    data: report.rows,
    pagination: {
      page: pageNum, per_page: perPage,
      total_pages: Math.ceil(report.total / perPage),
      total_count: report.total,
      next_cursor: null, prev_cursor: null,
    },
    meta: meta(req),
  });
}));

export default router;
