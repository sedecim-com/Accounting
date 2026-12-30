import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, currentTenant } from '../../database/connection.js';
import { ValidationError, NotFoundError } from '../../utils/errors.js';
import type { BalanceSheetSection, IncomeStatementSection } from '../../types/index.js';
import {
  avisoDeCierreEnRango,
  condicionDeCierre,
  criterioDeCierreEnInformes,
  predicadoSinCierre,
  type AvisoDeCierre,
  type CriterioDeCierre,
  type RangoConsultado,
} from './criterio-cierre.js';
import {
  criterioDeCuentasArchivadas,
  predicadoDeCuentaEnBalanza,
} from './criterio-archivadas.js';
import { getPolicy } from '../policy/policy-service.js';
import { zoneForEntity } from '../policy/today.js';
import { entityFiscalYearBounds, fiscalYearBounds as datesOfFiscalYear, resolvePeriod, utcDay } from '../accounting/fiscal-calendar-service.js';
import { IEPS_DUE_ROLE, IEPS_MOVE_TAG, IEPS_UNCOLLECTED_ROLE, RECEIVED_IEPS_PENDING_ROLE } from '../accounting/ieps-roles.js';
import { COLLECTED_ON_THE_SPOT_SQL, CREDIT_NOTE_REFUND_SOURCE, NEVER_RECEIVABLE_STATUSES, amountDueAsOfSql, collectedAsOfSql, noteAppliedOnSql, voidedAfterSql } from '../ar/customer-service.js';
import { NEVER_PAYABLE_STATUSES, billAmountDueAsOfSql } from '../ap/bill-amount-due-as-of.js';
import { queryVendorCredits, totalVendorCredits, type VendorCreditRow } from '../ap/vendor-credit-balance.js';
import { HELD_RESTITUTION_TAG } from '../payments/customer-advance.js';
import { sqlKeepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import { minorUnitDecimalsSql } from '../fx/conversion.js';
import { comparedRange, dayBefore, priorPeriodCutoff, yearEarlier, type CompareBasis } from './comparative.js';
import {
  buildIncomeStatementPresentation,
  readIncomeStatementClassification,
  type IncomeStatementPresentation,
} from './income-statement-levels.js';

// ============================================================
// REPORTING — domain service
//
// Until now the six financial reports existed THREE times: inline in
// src/api/rest/routes/reports.ts, again in src/ai/tools/report-tools.ts,
// and nowhere at all for the CLI. src/services/reporting/ was an empty
// directory. Three copies of a trial balance is three trial balances.
//
// The file is deliberately split in two layers, because the three
// surfaces agree about the QUERY and disagree about the PRESENTATION:
//
//   query*Rows()  — the SQL. One implementation, shared by REST, the
//                   agent tools and the CLI — and by the services that
//                   read a balance to guard money (the AR and AP
//                   reconciliations, the prepaid backing, the IEPS on cash basis, the
//                   external-ledger diff, the close's fixed-asset box,
//                   the bank reconciliation's book balance, the VAT a
//                   bank fee still parks,
//                   the FX revaluation line, its foreign balances and
//                   its marker's net, the IVA paper's withholding
//                   per sale and receipt movement, the filing paper's
//                   entries and the ISR withheld per entry, the DIOT's exempt
//                   revenue, the cash-flow statement's movement by
//                   account and its non-cash entries, and its tie-out's
//                   opening and movement of cash and residue suspects,
//                   the opening check's ledger, the receivable a
//                   collection credits and the held IVA a reversed note
//                   gives back, an invoice's IVA taken, the VAT put back,
//                   a bank account's book balance and posted lines,
//                   the IVA paper's bank fees and issued credit notes,
//                   the open invoiced advance a credit note applies; T14, #101). This is
//                   the part
//                   where a mistake produces a wrong number.
//   get*()        — assembly: sections, sign conventions, totals. Used
//                   by REST and the CLI, which publish the same shape.
//                   The agent tools keep their own (2-decimal, flatter)
//                   projection over the same rows, because changing what
//                   the agent sees is not a refactor.
//
// Two rules hold everywhere here:
//
//   MONEY IS A STRING. Postgres hands numerics back as strings and they
//   stay strings: Decimal for arithmetic, .toFixed(scale) on the way out.
//   No amount is ever a JS number, at any point, on any path.
//
//   TOTALS ARE COMPUTED OVER EVERY ROW, NEVER OVER A PAGE. limit/offset
//   slice what is DISPLAYED and the caller is handed `total` so it can
//   say so. A trial balance that quietly shows 50 of 412 accounts and
//   foots to those 50 is not a trial balance.
//
// The parenthesized (jel JOIN je) pair is load-bearing in every query:
// chaining two LEFT JOINs keeps lines from draft/pending/void entries
// when the je predicate fails. That defect was fixed once in the routes
// (and in migrations 010/012 for the materialized views) and must not
// come back here.
// ============================================================

/** Storage scale of every money column in the ledger: DECIMAL(19,4). */
export const LEDGER_SCALE = 4;

// ------------------------------------------------------------
// PERIOD RESOLUTION
// ------------------------------------------------------------

export interface PeriodRange {
  start_date: string;
  end_date: string;
  /** The fiscal period's own name when one matched, else the expression. */
  period_name: string;
  /** Present only when a real row in fiscal_periods was matched. */
  fiscal_period_id?: string;
  /**
   * false when the range came from calendar arithmetic rather than from
   * fiscal_periods. A 4-4-5 or 13-period calendar does NOT line up with
   * calendar months, so a caller should say so rather than imply the
   * range is the entity's period.
   */
  matched_fiscal_period: boolean;
  /**
   * Present only when a year in the expression was read by the entity's own
   * fiscal year and its dates are not 1 January to 31 December (MNE-001-1034).
   * The range is then the entity's year, not calendar arithmetic, and a caller
   * says that one instead.
   */
  fiscal_year?: true;
}

// There is no year 0000, and Postgres has no date in it.
const MONTH_RE = /^((?!0000)\d{4})-(\d{2})$/;
const QUARTER_RE = /^((?!0000)\d{4})-?Q([1-4])$/i;
const YEAR_RE = /^(?:FY)?((?!0000)\d{4})$/i;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Last calendar day of a month, computed in UTC so no local zone can shift it. */
function lastDayOfMonth(year: number, month: number): string {
  return utcDay(year, month, 0).toISOString().slice(0, 10);
}

interface FiscalPeriodRow {
  id: string;
  period_name: string;
  start_date: string;
  end_date: string;
}

/**
 * The calendar is read inside the tenant in force, in the statement and not
 * only by the policies of the role: another tenant's entity has no periods here.
 */
const periodInTenant = (param: string): string =>
  `(${param}::uuid IS NULL OR EXISTS (SELECT 1 FROM legal_entities le
      WHERE le.id = fiscal_periods.entity_id AND le.tenant_id = ${param}::uuid))`;

async function findPeriodsByName(entityId: string, pattern: string): Promise<FiscalPeriodRow[]> {
  const result = await query<FiscalPeriodRow>(
    `SELECT id, period_name, start_date::text AS start_date, end_date::text AS end_date
     FROM fiscal_periods
     WHERE entity_id = $1 AND period_name ILIKE $2 AND ${periodInTenant('$3')}
     ORDER BY start_date, period_number`,
    [entityId, pattern, currentTenant() ?? null]
  );
  return result.rows;
}

function calendarRange(expr: string): { start_date: string; end_date: string } | null {
  const month = MONTH_RE.exec(expr);
  if (month) {
    const [, y, m] = month;
    const monthNum = parseInt(m, 10);
    if (monthNum < 1 || monthNum > 12) return null;
    return { start_date: `${y}-${m}-01`, end_date: lastDayOfMonth(parseInt(y, 10), monthNum) };
  }
  const quarter = QUARTER_RE.exec(expr);
  if (quarter) {
    const [, y, q] = quarter;
    const first = (parseInt(q, 10) - 1) * 3 + 1;
    return {
      start_date: `${y}-${pad(first)}-01`,
      end_date: lastDayOfMonth(parseInt(y, 10), first + 2),
    };
  }
  const year = YEAR_RE.exec(expr);
  if (year) {
    const [, y] = year;
    return { start_date: `${y}-01-01`, end_date: `${y}-12-31` };
  }
  return null;
}

/**
 * CONTRACT (MNE-001-1034): a year in `--period` is the entity's fiscal year,
 * named by the year it ends in, as `year create` names it. The dates of the
 * stored year win; without one, the entity's first month and the day it was
 * incorporated give them. Null when they are the calendar year: a January
 * entity takes the path it always took. An entity the tenant in force does not
 * hold is not read, so its calendar is not told either. One query. Months and
 * quarters are of the calendar.
 */
async function fiscalYearRange(entityId: string, yearNumber: number): Promise<{ start_date: string; end_date: string } | null> {
  const { rows: [year] } = await query<{ start_month: number; incorporated_on: string | null; start_date: string | null; end_date: string | null }>(
    `SELECT le.fiscal_year_start_month AS start_month, le.incorporated_on::text AS incorporated_on,
            fy.start_date::text AS start_date, fy.end_date::text AS end_date
       FROM legal_entities le
       LEFT JOIN fiscal_years fy ON fy.entity_id = le.id AND fy.year_number = $2
      WHERE le.id = $1 AND ($3::uuid IS NULL OR le.tenant_id = $3::uuid)`,
    [entityId, yearNumber, currentTenant() ?? null]
  );
  if (!year) return null;
  const computed = entityFiscalYearBounds(yearNumber, year.start_month, year.incorporated_on) ?? datesOfFiscalYear(yearNumber, year.start_month);
  const start_date = year.start_date ?? computed.start;
  const end_date = year.end_date ?? computed.end;
  if (start_date === `${yearNumber}-01-01` && end_date === `${yearNumber}-12-31`) return null;
  return { start_date, end_date };
}

async function resolveSinglePeriod(entityId: string, expr: string): Promise<PeriodRange> {
  const trimmed = expr.trim();
  if (!trimmed) throw new ValidationError('An empty period expression selects nothing.');

  // 1. The entity's own period names win: they are the authority on what a
  //    period IS, whatever shape the fiscal calendar has.
  const exact = await findPeriodsByName(entityId, trimmed);
  if (exact.length === 1) {
    const p = exact[0];
    return {
      start_date: p.start_date,
      end_date: p.end_date,
      period_name: p.period_name,
      fiscal_period_id: p.id,
      matched_fiscal_period: true,
    };
  }
  if (exact.length > 1) {
    return spanOf(exact, trimmed);
  }

  // 2. A year is the entity's own when it is not the calendar's; the rest is
  //    calendar arithmetic: 2026-07, 2026-Q3, and FY2026 or 2026 in January.
  const yearExpr = YEAR_RE.exec(trimmed);
  const fiscal = yearExpr ? await fiscalYearRange(entityId, parseInt(yearExpr[1], 10)) : null;
  // Such a year is its range and never one period: that of a company
  // incorporated in December has the bounds of its only month, without period 13.
  // The one named 0001 that starts in the year before starts in 0000, which is no date: it is refused as 0000 written is.
  const beforeYearOne = fiscal?.start_date.startsWith('0000-') ?? false;
  if (fiscal && !beforeYearOne) return { ...fiscal, period_name: trimmed, matched_fiscal_period: false, fiscal_year: true };
  const calendar = beforeYearOne ? null : calendarRange(trimmed);
  if (calendar) {
    // If a fiscal period happens to have exactly those bounds, prefer it —
    // then the answer carries a period id and is not merely a date range.
    // A month also finds the first period of a company's first year, which
    // starts on the day it was incorporated (MNE-001-348).
    const aligned = await query<FiscalPeriodRow>(
      `SELECT id, period_name, start_date::text AS start_date, end_date::text AS end_date
       FROM fiscal_periods
       WHERE entity_id = $1 AND end_date = $3 AND ${periodInTenant('$5')}
         AND (start_date = $2 OR ($4::boolean AND period_type = 'regular' AND start_date > $2
              AND start_date = (SELECT fy.start_date FROM fiscal_years fy WHERE fy.id = fiscal_periods.fiscal_year_id)))`,
      [entityId, calendar.start_date, calendar.end_date, MONTH_RE.test(trimmed), currentTenant() ?? null]
    );
    if (aligned.rows.length === 1) {
      const p = aligned.rows[0];
      return {
        start_date: p.start_date,
        end_date: p.end_date,
        period_name: p.period_name,
        fiscal_period_id: p.id,
        matched_fiscal_period: true,
      };
    }
    return { ...calendar, period_name: trimmed, matched_fiscal_period: false };
  }

  // 3. Free text against the period names, e.g. "january".
  const fuzzy = await findPeriodsByName(entityId, `%${trimmed}%`);
  if (fuzzy.length === 1) {
    const p = fuzzy[0];
    return {
      start_date: p.start_date,
      end_date: p.end_date,
      period_name: p.period_name,
      fiscal_period_id: p.id,
      matched_fiscal_period: true,
    };
  }
  if (fuzzy.length > 1) return spanOf(fuzzy, trimmed);

  const known = await query<{ period_name: string }>(
    `SELECT period_name FROM fiscal_periods WHERE entity_id = $1 AND ${periodInTenant('$2')} ORDER BY start_date, period_number LIMIT 24`,
    [entityId, currentTenant() ?? null]
  );
  throw new ValidationError(
    `No period matches "${trimmed}". Use a period name, 2026-07, 2026-Q3, FY2026, or a range a..b.` +
      (known.rows.length
        ? ` Known periods: ${known.rows.map((r) => r.period_name).join(', ')}.`
        : ' This entity has no fiscal periods defined.')
  );
}

/** Several consecutive periods matched one expression: report their span. */
function spanOf(rows: FiscalPeriodRow[], _expr: string): PeriodRange {
  return {
    start_date: rows[0].start_date,
    end_date: rows[rows.length - 1].end_date,
    period_name: `${rows[0].period_name}..${rows[rows.length - 1].period_name}`,
    matched_fiscal_period: rows.length === 1,
  };
}

/**
 * Turns `--period` into a date range. Accepts a fiscal period name, a
 * calendar expression (2026-07, 2026-Q3), a year (FY2026, 2026), which is the
 * entity's fiscal year, or a range `a..b` whose ends are resolved independently.
 */
export async function resolvePeriodRange(entityId: string, expr: string): Promise<PeriodRange> {
  const trimmed = expr.trim();
  const sep = trimmed.indexOf('..');
  if (sep > 0) {
    const from = await resolveSinglePeriod(entityId, trimmed.slice(0, sep));
    const to = await resolveSinglePeriod(entityId, trimmed.slice(sep + 2));
    if (from.start_date > to.end_date) {
      throw new ValidationError(
        `The period range "${trimmed}" ends (${to.end_date}) before it starts (${from.start_date}).`
      );
    }
    return {
      start_date: from.start_date,
      end_date: to.end_date,
      period_name: `${from.period_name}..${to.period_name}`,
      matched_fiscal_period: false,
      ...(from.fiscal_year || to.fiscal_year ? { fiscal_year: true as const } : {}),
    };
  }
  return resolveSinglePeriod(entityId, trimmed);
}

// ------------------------------------------------------------
// TRIAL BALANCE
// ------------------------------------------------------------

export interface TrialBalanceQueryRow {
  account_id: string;
  account_code: string;
  account_name: string;
  account_type: string;
  debit_total: string;
  credit_total: string;
  ending_balance: string;
}

export interface TrialBalanceFilters extends RangoConsultado {
  /** Activity of ONE fiscal period. Mutually exclusive with the date filters. */
  fiscalPeriodId?: string;
  /** Cumulative: every posted entry up to and including this date. */
  asOfDate?: string;
  /** Activity between two dates. Used by the CLI's --since/--until and --period. */
  sinceDate?: string;
  untilDate?: string;
  /**
   * Pide la balanza EN CRUDO, sin pasar por `informes_asientos_de_cierre`.
   *
   * Lo usa el cotejo contra las vistas materializadas, que no saben de
   * criterios de presentación: si el informe dejara fuera el cierre y la vista
   * no, el cotejo denunciaría una deriva que no existe. No es una superficie
   * de informe y por eso no obedece al panel.
   */
  ignoreClosingPolicy?: boolean;
  /**
   * Leaves the closing entries (and their reversals) out whatever the panel
   * says. A tax figure is not a presentation choice: the December close
   * sweeps the year's revenue, and the provisional ISR of December would
   * read zero income (MNE-001-059).
   */
  excludeClosingEntries?: boolean;
  /**
   * Leaves out every entry that was reversed and every reversal, wherever its
   * mirror falls. What a figure counts as standing, not a presentation
   * choice: the PTU the year provisioned is the provision's credits net of
   * the accruals undone by reversal (MNE-001-849). The totals then no longer
   * tie to the ledger of the range, so no report surface asks for it.
   */
  excludeReversedPairs?: boolean;
}

/** Builds the `AND …` fragment that lives INSIDE the (jel JOIN je) pair. */
function entryFilter(filters: TrialBalanceFilters, params: unknown[], start: number): string {
  let i = start;
  if (filters.fiscalPeriodId) {
    params.push(filters.fiscalPeriodId);
    return `AND je.fiscal_period_id = $${i}`;
  }
  if (filters.asOfDate) {
    params.push(filters.asOfDate);
    return `AND je.entry_date <= $${i}`;
  }
  const parts: string[] = [];
  if (filters.sinceDate) {
    params.push(filters.sinceDate);
    parts.push(`AND je.entry_date >= $${i++}`);
  }
  if (filters.untilDate) {
    params.push(filters.untilDate);
    parts.push(`AND je.entry_date <= $${i++}`);
  }
  return parts.join(' ');
}

/**
 * One row per account with its posted debits, credits and debit-positive
 * ending balance. Zero-activity accounts are KEPT: a trial balance that hides
 * them hides the accounts someone forgot to use.
 *
 * T13 · `is_active` DEJÓ DE SER UN FILTRO Y PASÓ A SER UNA CORTESÍA. Antes
 * decía `AND a.is_active = true` a secas, y con eso `account archive 4100`
 * —que sólo exige saldo de por vida cero, justo lo que tiene una cuenta de
 * resultados ya barrida por el cierre— borraba de la balanza del ejercicio
 * FIRMADO una cuenta con 10 000 al haber y 10 000 al debe. La cuenta viva
 * entra siempre; la archivada entra cuando el mayor la respalda hasta el
 * corte. El porqué entero, y qué parte de esto decide el panel, en
 * criterio-archivadas.ts.
 */
export async function queryTrialBalanceRows(
  entityId: string,
  filters: TrialBalanceFilters = {},
  // A caller inside a transaction passes its client, so the balance reads the
  // same snapshot as the rest of its work and does not take a second
  // pooled connection while it holds the first (MNE-001-058).
  client?: pg.PoolClient,
  /** MNE-001-777: the closing criterion the caller already read; without it, it is read here. */
  closingPolicy?: CriterioDeCierre
): Promise<TrialBalanceQueryRow[]> {
  const params: unknown[] = [entityId];
  let where = 'WHERE a.entity_id = $1';

  const periodFilter = entryFilter(filters, params, 2);
  // EL TOPE DEL INFORME, en el `$n` que `entryFilter` acaba de ocupar. Su
  // precedencia es la de aquél —periodo, luego corte, luego el `hasta` del
  // rango— y `sinceDate` a solas no cuenta: es cota INFERIOR y no sirve de
  // tope. Cero = la balanza no tiene tope por arriba.
  const posicionDelCorte =
    filters.fiscalPeriodId || filters.asOfDate || filters.untilDate ? params.length : 0;

  // El criterio del panel se aplica AQUÍ, donde pasan las tres superficies.
  // Por omisión la balanza SÍ cuenta los asientos de cierre —es lo que ata la
  // balanza con el mayor— y quien la publica añade la nota que lo dice.
  const criterio = filters.ignoreClosingPolicy
    ? null
    : closingPolicy ?? (await criterioDeCierreEnInformes(entityId, client));
  const closingFilter =
    filters.excludeClosingEntries || (criterio && !criterio.enBalanza) ? predicadoSinCierre() : '';
  // Unidos sin dejar un hueco cuando uno de los dos falta: los predicados del
  // par (jel JOIN je) se leen —y se prueban— como una sola cadena.
  const reversedFilter = filters.excludeReversedPairs ? 'AND je.reversed_by_entry_id IS NULL AND NOT je.is_reversal' : '';
  const jeFilters = [periodFilter, closingFilter, reversedFilter].filter((p) => p !== '').join(' ');

  // QUÉ CUENTAS ENTRAN. Va detrás de `entryFilter` porque éste ya empujó sus
  // parámetros y la numeración sigue donde él la dejó. `ignoreClosingPolicy`
  // lo apaga por lo mismo que apaga el criterio del cierre: la balanza EN
  // CRUDO del cotejo contra las materializadas no es un informe: los dos lados
  // tienen que leer el mismo juego de cuentas o la deriva que declaran es suya
  // y no del dato.
  //
  // Esto ESTUVO MAL ARGUMENTADO, y conviene que quede escrito: aquí decía que
  // «las vistas materializan TODO lo posteado». No lo hacían — las dos
  // filtraban `a.is_active = true` —, así que dejar el mayor sin predicado
  // contra unas vistas filtradas no quitaba una deriva inventada sino que la
  // INTRODUCÍA, permanente. La migración 071 alinea las vistas con la regla de
  // T13, y sólo por eso esta rama es correcta ahora.
  const archivadas = filters.ignoreClosingPolicy
    ? null
    : await criterioDeCuentasArchivadas(entityId, client);
  where += predicadoDeCuentaEnBalanza(archivadas, filters, posicionDelCorte);

  const run = (text: string, values: unknown[]) =>
    client ? client.query<TrialBalanceQueryRow>(text, values) : query<TrialBalanceQueryRow>(text, values);
  const result = await run(
    `SELECT
      a.id AS account_id,
      a.code AS account_code,
      a.name AS account_name,
      a.account_type,
      COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0) AS debit_total,
      COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0) AS credit_total,
      COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0) AS ending_balance
    FROM accounts a
    LEFT JOIN (journal_entry_lines jel
               JOIN journal_entries je
                 ON je.id = jel.journal_entry_id
                AND je.status = 'posted' ${jeFilters})
           ON jel.account_id = a.id
    ${where}
    GROUP BY a.id, a.code, a.name, a.account_type
    ORDER BY a.code`,
    params
  );
  return result.rows;
}

export interface TrialBalanceTotals {
  total_debits: string;
  total_credits: string;
  is_balanced: boolean;
}

/**
 * Foots a trial balance. The tolerance is one cent, which is a statement
 * about rounding, not about correctness: anything larger is a real break.
 */
export function totalTrialBalance(
  rows: Pick<TrialBalanceQueryRow, 'debit_total' | 'credit_total'>[],
  scale: number = LEDGER_SCALE
): TrialBalanceTotals {
  const debits = rows.reduce((sum, r) => sum.plus(new Decimal(r.debit_total)), new Decimal(0));
  const credits = rows.reduce((sum, r) => sum.plus(new Decimal(r.credit_total)), new Decimal(0));
  return {
    total_debits: debits.toFixed(scale),
    total_credits: credits.toFixed(scale),
    is_balanced: debits.minus(credits).abs().lessThanOrEqualTo('0.01'),
  };
}

// ------------------------------------------------------------
// F07a · LA CUARTA COLUMNA: EL SALDO INICIAL DE LA BALANZA
//
// El nodo Ctas de la BalanzaComprobacion (Anexo 24) pide CUATRO cifras por
// cuenta —SaldoIni, Debe, Haber y SaldoFin— y la autoridad RECALCULA
// SaldoIni + Debe − Haber = SaldoFin sobre el archivo que recibe. Aquí había
// tres, y la tercera no es la que su nombre promete: para un rango,
// `ending_balance` NO es un saldo final, es el MOVIMIENTO NETO del rango
// (Debe − Haber, la misma resta escrita de otra manera). Renombrarla rompe
// cuatro superficies, así que se queda como está y la cuarta columna llega
// al lado, con su nombre propio.
//
// Y `final_balance` NO se calcula como inicial + debe − haber. Escrito así, el
// recálculo del SAT saldría bien SIEMPRE —es la misma expresión— y no
// comprobaría nada. Se pide APARTE al mayor, acumulado al corte, y lo que la
// balanza publica es si las dos cuentas coinciden (`cuadra`) y qué cuentas no
// (`descuadres`). Es donde se ve, por ejemplo, un asiento fechado fuera del
// periodo fiscal al que pertenece: el movimiento se filtra por
// `fiscal_period_id` y el acumulado por fecha, y ahí las dos lecturas se
// separan en vez de taparse.
//
// DE DÓNDE SALE EL INICIAL lo decide el panel. La única fuente que existía
// —`account_balances.beginning_balance`— la siembra ÚNICAMENTE
// carryForwardBalances, que corre dentro del cierre DURO: una entidad que sólo
// cierra en suave habría declarado CEROS en todas las cuentas, o sea que abrió
// el mes en nada, firmado. El defecto del panel es derivarlo del mayor, que es
// cierto en cualquier estado del periodo.
//
// CALCULABLE NO ES FIRME, y el informe dice las dos cosas:
//   · CALCULABLE es que haya cifra. Derivada del mayor la hay siempre —por eso
//     `firme` es el único campo que hace falta publicar aquí—; arrastrada del
//     cierre puede no haberla, y entonces esta balanza se niega en vez de
//     poner un cero.
//   · FIRME es que la cifra ya no pueda cambiar, y eso lo jura el periodo
//     ANTERIOR, no el consultado: un inicial derivado sobre un mes abierto es
//     correcto hoy y puede ser otro mañana, porque todavía se puede postear
//     ahí. Es la misma distinción que `inicial_confiable` hace en el auxiliar
//     (getAuxiliaryView).
//
// Las tres consultas —movimiento, inicial y final— llevan el MISMO criterio de
// asientos de cierre (`informes_asientos_de_cierre`). Si no, el ejercicio ya
// barrido se sumaría al inicial de una balanza que no lo cuenta y las cuatro
// columnas hablarían de libros distintos. Con el criterio por omisión —la
// balanza SÍ cuenta el cierre— el acumulado de una cuenta de resultados se
// pone solo en cero al cruzar el cierre del ejercicio, que es justo lo que el
// SaldoIni de enero necesita.
// ------------------------------------------------------------

/**
 * Valor por omisión de 'anexo24_balanza_saldo_inicial'. Se repite aquí por lo
 * mismo que en criterio-cierre: un informe no debe morir por no poder leer una
 * política.
 */
const SALDO_INICIAL_POR_OMISION = 'derivar_del_mayor';

export interface AccumulatedBalanceRow {
  account_id: string;
  /** Acumulado DEUDOR-POSITIVO (Σ debe − Σ haber) hasta el corte. */
  balance: string;
}

/**
 * El acumulado de cada cuenta hasta un corte: la versión para TODAS las
 * cuentas de la suma que `getAuxiliaryView` hacía para una sola.
 *
 * `inclusive` distingue las dos preguntas que la balanza necesita, que son la
 * misma consulta con `<` o con `<=`: el SALDO INICIAL es todo lo posteado
 * ANTES del primer día del rango (estricto — incluir ese día metería el
 * movimiento del propio periodo en su inicial), y el SALDO FINAL es todo lo
 * posteado HASTA el último día inclusive.
 *
 * Aquí los JOIN son internos, no el par (jel JOIN je) colgado de un LEFT: esa
 * disciplina existe para que una cuenta SIN actividad siga apareciendo en la
 * balanza, y este resultado no es una lista de cuentas sino un índice de
 * acumulados. La cuenta que no aparece se lee como cero, y es cero.
 */
export async function queryAccumulatedBalances(
  entityId: string,
  corte: {
    date?: string;
    inclusive: boolean;
    /**
     * The fiscal period the cut belongs to. Two periods can share a day —
     * December 31 is December's last and the year-end adjustment period's
     * only one (#304)— and on that day the date cannot say which entries come
     * first. With the period, the order of the books decides on the year's
     * last day: the shared-day
     * entries of an EARLIER period join the beginning balance, and those of a
     * LATER one stay out of the ending balance. Only shared days: an entry
     * dated outside its own period is still read by its date, so the
     * mismatch it causes is still reported.
     */
    periodId?: string;
  },
  filters: {
    ignoreClosingPolicy?: boolean;
    /** Only this account: the balance a control or a guard reads. */
    accountId?: string;
    /** Only these accounts: a balance a close box reads over a set (MNE-001-436). */
    accountIds?: readonly string[];
    /**
     * Run inside the caller's transaction. A guard that measures a balance
     * and then consumes it (prepaid backing, under its FOR UPDATE) must read
     * both on the same connection, or it measures outside its own lock.
     * Only with `ignoreClosingPolicy`: the panel read goes through the pool,
     * so a client plus the panel would read the policy outside the caller's
     * transaction — that combination is refused, not silently half-honoured.
     */
    client?: pg.PoolClient;
    /** MNE-001-777: the closing criterion the caller already read; without it, it is read here. */
    closingPolicy?: CriterioDeCierre;
  } = {}
): Promise<AccumulatedBalanceRow[]> {
  if (filters.client && !filters.ignoreClosingPolicy) {
    throw new ValidationError(
      'queryAccumulatedBalances: a transaction client requires ignoreClosingPolicy — the report panel is read outside the transaction'
    );
  }
  const params: unknown[] = [entityId];
  let dateFilter = '';
  if (corte.date !== undefined) {
    params.push(corte.date);
    dateFilter = `AND je.entry_date ${corte.inclusive ? '<=' : '<'} $2`;
    if (corte.periodId !== undefined) {
      params.push(corte.periodId);
      dateFilter = corte.inclusive
        ? `${dateFilter} AND NOT ${sharedDayOfAnotherPeriod('>')}`
        : `AND (je.entry_date < $2 OR ${sharedDayOfAnotherPeriod('<')})`;
    }
  }
  const criterio = filters.ignoreClosingPolicy
    ? null
    : filters.closingPolicy ?? (await criterioDeCierreEnInformes(entityId));
  const closingFilter = criterio && !criterio.enBalanza ? predicadoSinCierre() : '';
  let accountFilter = '';
  if (filters.accountId !== undefined) {
    params.push(filters.accountId);
    accountFilter = `AND a.id = $${params.length}`;
  }
  if (filters.accountIds !== undefined) {
    params.push([...filters.accountIds]);
    accountFilter = `${accountFilter} AND a.id = ANY($${params.length}::uuid[])`.trim();
  }
  const client = filters.client;
  const run = client
    ? <T extends pg.QueryResultRow>(sql: string, p: unknown[]) => client.query<T>(sql, p)
    : query;

  const result = await run<AccumulatedBalanceRow>(
    // La resta va escrita como Σcargos − Σabonos, y no como Σ(cargos − abonos)
    // que es la forma de las otras cinco consultas de este archivo. Dicen lo
    // mismo; la diferencia es que el criterio E1.2 CUENTA las cinco
    // apariciones literales de aquella expresión para que ningún mutante pueda
    // invertir una y esconderse entre las demás, y una sexta copia idéntica
    // devolvería la cuenta a cinco justo cuando el mutante la quita. El orden
    // —cargos MENOS abonos— es lo que aquí se afirma, y lo sostiene la prueba
    // de conducta: si se invierte, el saldo inicial de febrero sale −4 500.
    `SELECT
      jel.account_id,
      COALESCE(SUM(COALESCE(jel.debit_amount, 0)) - SUM(COALESCE(jel.credit_amount, 0)), 0) AS balance
    FROM accounts a
    JOIN journal_entry_lines jel ON jel.account_id = a.id
    JOIN journal_entries je
      ON je.id = jel.journal_entry_id
     AND je.entity_id = $1
     AND je.status = 'posted' ${dateFilter} ${closingFilter}
    WHERE a.entity_id = $1 ${accountFilter}
    GROUP BY jel.account_id`,
    params
  );
  return result.rows;
}

/**
 * The lifetime posted balance of ONE account, debit-positive, straight from
 * the ledger: every posted entry, closing entries included. It is the number
 * a control account is reconciled against and the number that backs a
 * prepaid schedule; neither is a presentation, so the report panel's closing
 * criterion does not apply. An account without lines reads as zero.
 */
export async function queryAccountBalance(
  entityId: string,
  accountId: string,
  client?: pg.PoolClient
): Promise<Decimal> {
  const rows = await queryAccumulatedBalances(
    entityId,
    { inclusive: true },
    { ignoreClosingPolicy: true, accountId, ...(client ? { client } : {}) }
  );
  return new Decimal(rows[0]?.balance ?? '0');
}

export interface EntryMovementRow {
  journal_entry_id: string;
  entry_number: string;
  entry_date: Date;
  description: string | null;
  /** Net debit-positive movement the entry left on the account. */
  amount: string;
  /** Who created the entry (`journal_entries.created_by`); the caller names the user. */
  created_by: string;
  /**
   * Σ `amount` and the count over EVERY row the filters keep, before `limit`:
   * a control that lists a page must still explain its balance with all of
   * them (TOTALS ARE COMPUTED OVER EVERY ROW, above).
   */
  total_amount: string;
  total_entries: number;
}

export interface EntryMovementFilters {
  /**
   * Leave out entries whose `source_type` is one of these, AND the reversals
   * of such entries. An engine reversal is born with a NULL `source_type`
   * (the reversal path does not carry the origin over), so filtering on the
   * column alone would list every clean void as if someone had typed it.
   */
  excludeSourceTypes?: readonly string[];
  /**
   * The mirror of `excludeSourceTypes`: only entries whose `source_type` is
   * one of these, AND the reversals of such entries (the FX revaluation and
   * its day-1 mirror, MNE-001-436).
   */
  onlySourceTypes?: readonly string[];
  /** Leave out these entries by id. */
  excludeEntryIds?: readonly string[];
  /** Only entries dated on or before this day (YYYY-MM-DD), the control's cut. */
  asOf?: string;
  /** Only entries dated on or after this day: with `asOf`, a month's movement (MNE-001-909). */
  since?: string;
  /** Only these entries: the net a document's own entry left on the account. */
  entryIds?: readonly string[];
  /** Only entries whose net movement on the account is a debit. */
  netDebitsOnly?: boolean;
  /** Oldest first (default) or newest first; the entry number breaks ties. */
  order?: 'oldest' | 'newest';
  limit?: number;
  /**
   * Run inside the caller's transaction (MNE-001-437): a tax paper reads its
   * documents and their entries on one connection, as `queryTrialBalanceRows`
   * and `queryAccumulatedBalances` already allow.
   */
  client?: pg.PoolClient;
}

/**
 * The movement of ONE account broken down by posted entry: what a control
 * lists when it has to say WHICH entries explain its balance. Entity and
 * account scope live in the SQL, bounded on BOTH sides — the entry's entity
 * and the account's — like queryAccumulatedBalances: the schema does not
 * forbid a line whose account belongs to another entity than its entry, and
 * a balance and the list that explains it must count the same lines.
 */
export async function queryEntryMovementsOnAccount(
  entityId: string,
  accountId: string,
  filters: EntryMovementFilters = {}
): Promise<EntryMovementRow[]> {
  const params: unknown[] = [entityId, accountId];
  const where: string[] = [];
  if (filters.excludeSourceTypes) {
    params.push([...filters.excludeSourceTypes]);
    const types = `$${params.length}::text[]`;
    where.push(
      `AND (je.source_type IS NULL OR NOT (je.source_type = ANY(${types})))
        AND NOT EXISTS (
              SELECT 1
                FROM journal_entries orig
               WHERE orig.id = je.reverses_entry_id
                 AND orig.entity_id = je.entity_id
                 AND orig.source_type = ANY(${types}))`
    );
  }
  if (filters.onlySourceTypes) {
    params.push([...filters.onlySourceTypes]);
    const types = `$${params.length}::text[]`;
    where.push(
      `AND (je.source_type = ANY(${types}) OR EXISTS (
              SELECT 1
                FROM journal_entries orig
               WHERE orig.id = je.reverses_entry_id
                 AND orig.entity_id = je.entity_id
                 AND orig.source_type = ANY(${types})))`
    );
  }
  if (filters.excludeEntryIds) {
    params.push([...filters.excludeEntryIds]);
    where.push(`AND NOT (je.id = ANY($${params.length}::uuid[]))`);
  }
  if (filters.asOf !== undefined) {
    params.push(filters.asOf);
    where.push(`AND je.entry_date <= $${params.length}::date`);
  }
  if (filters.since !== undefined) {
    params.push(filters.since);
    where.push(`AND je.entry_date >= $${params.length}::date`);
  }
  if (filters.entryIds) {
    params.push([...filters.entryIds]);
    where.push(`AND je.id = ANY($${params.length}::uuid[])`);
  }
  const having = filters.netDebitsOnly
    ? 'HAVING SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)) > 0'
    : '';
  const direction = filters.order === 'newest' ? 'DESC' : 'ASC';
  let limit = '';
  if (filters.limit !== undefined) {
    params.push(filters.limit);
    limit = `LIMIT $${params.length}`;
  }

  const client = filters.client;
  const run = client
    ? (sql: string, p: unknown[]) => client.query<EntryMovementRow>(sql, p)
    : (sql: string, p: unknown[]) => query<EntryMovementRow>(sql, p);
  const result = await run(
    `SELECT je.id           AS journal_entry_id,
            je.entry_number AS entry_number,
            je.entry_date   AS entry_date,
            je.description  AS description,
            je.created_by::text AS created_by,
            SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))::text AS amount,
            (SUM(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))) OVER ())::text AS total_amount,
            (COUNT(*) OVER ())::int AS total_entries
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN accounts a ON a.id = jel.account_id AND a.entity_id = $1
      WHERE je.entity_id = $1 AND je.status = 'posted' AND jel.account_id = $2
        ${where.join(' ')}
      GROUP BY je.id, je.entry_number, je.entry_date, je.description, je.created_by
      ${having}
      ORDER BY je.entry_date ${direction}, je.entry_number ${direction}
      ${limit}`,
    params
  );
  return result.rows;
}

/**
 * The entry is dated on the fiscal year's LAST day, which its own period
 * shares with the period of the cut ($3), and its period comes before ('<')
 * or after ('>') that one in the same fiscal year.
 *
 * Only that day: it is the one two periods share by design (December and the
 * adjustment period 13). Any other overlap is a calendar anomaly, and there
 * the date and the period keep disagreeing so the balance reports it.
 */
function sharedDayOfAnotherPeriod(order: '<' | '>'): string {
  return `EXISTS (SELECT 1 FROM fiscal_periods own
                    JOIN fiscal_periods cut ON cut.id = $3
                    JOIN fiscal_years fy ON fy.id = cut.fiscal_year_id
                   WHERE own.id = je.fiscal_period_id
                     AND je.entry_date = fy.end_date
                     AND own.fiscal_year_id = cut.fiscal_year_id
                     AND own.period_number ${order} cut.period_number
                     AND je.entry_date BETWEEN own.start_date AND own.end_date
                     AND je.entry_date BETWEEN cut.start_date AND cut.end_date)`;
}

/** Índice cuenta → acumulado, con Decimal ya construido. */
function indiceDeSaldos(rows: AccumulatedBalanceRow[]): Map<string, Decimal> {
  return new Map(rows.map((r) => [r.account_id, new Decimal(r.balance)]));
}

/** El ANTES de una balanza: la fecha desde la que se cuenta el movimiento. */
interface RangoDeLaBalanza {
  /** Primer día del rango. El inicial es todo lo posteado ESTRICTAMENTE antes. */
  desde: string;
  /** Último día, cuando el rango lo tiene acotado. */
  hasta?: string;
  fiscal_period_id?: string;
  period_name?: string;
}

/**
 * Una balanza sólo tiene saldo inicial cuando tiene un ANTES.
 *
 * `asOfDate` y la historia completa arrancan en el origen de los libros: su
 * inicial no es cero por falta de datos, es cero porque no hay nada anterior,
 * y publicar una columna de ceros ahí invita a leerlos como arrastre. Por eso
 * devuelve null y las columnas se omiten en vez de inventarse.
 */
async function rangoDeLaBalanza(
  entityId: string,
  filters: TrialBalanceFilters
): Promise<RangoDeLaBalanza | null> {
  if (filters.fiscalPeriodId) {
    // La entidad va DENTRO del SQL: un id de periodo de otra entidad no puede
    // fechar la balanza de ésta.
    const r = await query<{ id: string; period_name: string; start_date: string; end_date: string }>(
      `SELECT id, period_name, start_date::text AS start_date, end_date::text AS end_date
         FROM fiscal_periods WHERE id = $1 AND entity_id = $2`,
      [filters.fiscalPeriodId, entityId]
    );
    const p = r.rows[0];
    if (!p) return null;
    return {
      desde: p.start_date,
      hasta: p.end_date,
      fiscal_period_id: p.id,
      period_name: p.period_name,
    };
  }
  if (filters.sinceDate) {
    return { desde: filters.sinceDate, ...(filters.untilDate ? { hasta: filters.untilDate } : {}) };
  }
  return null;
}

/**
 * El periodo que precede al rango, con su estado. Es quien jura si el inicial
 * es FIRME: mirar el estado del periodo consultado contesta otra pregunta
 * —agosto puede estar cerrado con julio abierto, que se cierra fuera de orden
 * más a menudo de lo que se admite—.
 *
 * The number breaks the last tie: a company incorporated on 31 December has a
 * December and an adjustment period of that same single day, and the year is
 * sealed only when the second one is (MNE-001-348).
 */
async function periodoAnteriorA(
  entityId: string,
  desde: string
): Promise<{ period_name: string; status: string } | null> {
  const r = await query<{ period_name: string; status: string }>(
    `SELECT period_name, status
       FROM fiscal_periods
      WHERE entity_id = $1 AND end_date < $2 AND ${periodInTenant('$3')}
      ORDER BY end_date DESC, start_date DESC, period_number DESC
      LIMIT 1`,
    [entityId, desde, currentTenant() ?? null]
  );
  return r.rows[0] ?? null;
}

/** Criterio efectivo del panel para el origen del saldo inicial. */
async function criterioDeSaldoInicial(entityId: string): Promise<string> {
  const tenantId = currentTenant() ?? (await inquilinoDeLaEntidad(entityId));
  if (!tenantId) return SALDO_INICIAL_POR_OMISION;
  return (await getPolicy({ tenantId, entityId }, 'anexo24_balanza_saldo_inicial')).value;
}

async function inquilinoDeLaEntidad(entityId: string): Promise<string | undefined> {
  const r = await query<{ tenant_id: string }>(
    'SELECT tenant_id FROM legal_entities WHERE id = $1',
    [entityId]
  );
  return r.rows[0]?.tenant_id;
}

/** Lo que el cierre DURO dejó sembrado como inicial del periodo. */
async function saldosSembradosPorElCierre(
  entityId: string,
  fiscalPeriodId: string
): Promise<AccumulatedBalanceRow[]> {
  const r = await query<AccumulatedBalanceRow>(
    `SELECT account_id, beginning_balance::text AS balance
       FROM account_balances
      WHERE entity_id = $1 AND fiscal_period_id = $2`,
    [entityId, fiscalPeriodId]
  );
  return r.rows;
}

/** Una cuenta donde el recálculo del SAT no daría el saldo final declarado. */
export interface DescuadreDeCuenta {
  account_id: string;
  account_code: string;
  /** SaldoIni + Debe − Haber, que es lo que la autoridad recalcula. */
  esperado: string;
  /** El acumulado del mayor al corte, pedido aparte. */
  obtenido: string;
  /** esperado − obtenido. Nunca se absorbe: se publica. */
  diferencia: string;
}

/** La nota y la procedencia del saldo inicial de una balanza. */
export interface AvisoDeSaldoInicial {
  /** Valor efectivo de 'anexo24_balanza_saldo_inicial'. */
  criterio: string;
  /** De dónde salió la cifra de cada cuenta. */
  origen: 'mayor' | 'arrastre_del_cierre';
  /** El inicial es todo lo posteado ANTES de esta fecha. */
  desde: string;
  /**
   * La cifra ya no puede cambiar. CALCULABLE siempre lo es —si no lo fuera,
   * esta balanza no existiría—; FIRME sólo cuando el periodo ANTERIOR está
   * cerrado en duro o bloqueado, porque hasta entonces todavía se puede
   * postear ahí y el inicial de mañana sería otro.
   */
  firme: boolean;
  periodo_anterior: { period_name: string; status: string } | null;
  /** Cuentas donde SaldoIni + Debe − Haber ≠ SaldoFin. Vacío = pasa el recálculo. */
  descuadres: DescuadreDeCuenta[];
  /** Texto listo para imprimir, en el idioma del informe. */
  note: string;
}

/** Fila de balanza con las dos columnas que el Anexo 24 añade. */
export interface TrialBalanceReportRow extends TrialBalanceQueryRow {
  /**
   * SaldoIni. Presente sólo cuando la balanza tiene un ANTES —un periodo o un
   * rango con fecha de inicio—; ausente en la acumulada y en la historia
   * completa, donde no hay nada anterior que arrastrar.
   */
  beginning_balance?: string;
  /** SaldoFin: el acumulado del mayor al corte, calculado aparte del inicial. */
  final_balance?: string;
  /** SaldoIni + Debe − Haber = SaldoFin para ESTA cuenta. */
  cuadra?: boolean;
}

/** The rows where SaldoIni + Debe − Haber ≠ SaldoFin, with the difference named. */
function unbalancedRows(rows: readonly TrialBalanceReportRow[]): DescuadreDeCuenta[] {
  return rows
    .filter((r) => r.cuadra === false)
    .map((r) => {
      const esperado = new Decimal(r.beginning_balance ?? 0).plus(r.debit_total).minus(r.credit_total);
      const fin = new Decimal(r.final_balance ?? 0);
      return {
        account_id: r.account_id,
        account_code: r.account_code,
        esperado: esperado.toFixed(LEDGER_SCALE),
        obtenido: fin.toFixed(LEDGER_SCALE),
        diferencia: esperado.minus(fin).toFixed(LEDGER_SCALE),
      };
    });
}

/**
 * Añade a cada fila su SaldoIni y su SaldoFin, y comprueba el invariante que
 * el SAT recalcula. Devuelve null cuando la balanza no tiene un ANTES.
 */
async function conSaldoInicial(
  entityId: string,
  opts: TrialBalanceOptions,
  filas: TrialBalanceQueryRow[],
  closingPolicy?: CriterioDeCierre
): Promise<{ rows: TrialBalanceReportRow[]; inicial: AvisoDeSaldoInicial } | null> {
  const rango = await rangoDeLaBalanza(entityId, opts);
  if (!rango) return null;

  const criterio = await criterioDeSaldoInicial(entityId);
  const previo = await periodoAnteriorA(entityId, rango.desde);
  const firme = previo !== null && (previo.status === 'hard_close' || previo.status === 'locked');

  let origen: AvisoDeSaldoInicial['origen'];
  let iniciales: Map<string, Decimal>;
  if (criterio === 'exigir_cierre_duro') {
    // EL CRITERIO QUE SE NIEGA. Quien lo eligió pidió exactamente esto: sin
    // arrastre sembrado no hay balanza, en vez de una balanza con ceros que
    // se firma igual. El mensaje dice las dos salidas que tiene.
    origen = 'arrastre_del_cierre';
    const sembrados = rango.fiscal_period_id
      ? await saldosSembradosPorElCierre(entityId, rango.fiscal_period_id)
      : [];
    if (sembrados.length === 0) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.trial_balance.no_carried_opening',
        params: {
          from: rango.desde,
          previous: previo ? 'open' : 'none',
          period: previo?.period_name ?? '',
          status: previo?.status ?? '',
        },
      });
    }
    iniciales = indiceDeSaldos(sembrados);
  } else {
    origen = 'mayor';
    iniciales = indiceDeSaldos(
      await queryAccumulatedBalances(
        entityId,
        { date: rango.desde, inclusive: false, periodId: rango.fiscal_period_id },
        { ...opts, closingPolicy }
      )
    );
  }

  const finales = indiceDeSaldos(
    await queryAccumulatedBalances(
      entityId,
      { date: rango.hasta, inclusive: true, periodId: rango.fiscal_period_id },
      { ...opts, closingPolicy }
    )
  );

  const cero = new Decimal(0);
  const rows: TrialBalanceReportRow[] = filas.map((r) => {
    const ini = iniciales.get(r.account_id) ?? cero;
    const fin = finales.get(r.account_id) ?? cero;
    // Sin tolerancia: las cuatro columnas son DECIMAL(19,4) exactas y el SAT
    // rehace la resta con las mismas cifras. Un céntimo aquí no es redondeo.
    const cuadra = ini.plus(r.debit_total).minus(r.credit_total).equals(fin);
    return {
      ...r,
      // Las cuatro columnas salen a la escala del mayor, no a la de la nota al
      // pie: son cifras del libro, y mezclar escalas dentro de una fila es
      // como se pierde un céntimo entre columnas.
      beginning_balance: ini.toFixed(LEDGER_SCALE),
      final_balance: fin.toFixed(LEDGER_SCALE),
      cuadra,
    };
  });

  const descuadres = unbalancedRows(rows);
  const conArrastre = [...iniciales.values()].filter((v) => !v.isZero()).length;
  const partes: string[] = [];
  if (origen === 'mayor') {
    partes.push(`Opening balance derived from the ledger: everything posted before ${rango.desde}.`);
  } else {
    partes.push(
      `Opening balance carried forward by the hard close of ` +
        `${previo?.period_name ?? 'the previous period'}.`
    );
  }
  if (firme) {
    // `firme` sólo es cierto con `previo` no nulo, y TS lo sabe por el alias.
    partes.push(`Firm: ${previo.period_name} is ${previo.status}.`);
  } else if (previo) {
    partes.push(
      `Computable but NOT firm: ${previo.period_name} is '${previo.status}', so an entry ` +
        `posted there would change it.`
    );
  } else {
    partes.push(
      `No earlier fiscal period, so it should be zero` +
        (conArrastre > 0
          ? ` — and ${conArrastre} account(s) already carry a balance before ${rango.desde}.`
          : '.')
    );
  }
  if (descuadres.length > 0) {
    partes.push(
      `${descuadres.length} account(s) fail SaldoIni + Debe − Haber = SaldoFin; see descuadres.`
    );
  }

  return {
    rows,
    inicial: {
      criterio,
      origen,
      desde: rango.desde,
      firme,
      periodo_anterior: previo,
      descuadres,
      note: partes.join(' '),
    },
  };
}

export interface TrialBalanceReport {
  entity_id: string;
  /**
   * Las filas llevan SaldoIni y SaldoFin ADEMÁS de lo de siempre, nunca en su
   * lugar: `ending_balance` conserva exactamente el significado y el valor que
   * publican hoy la CLI, el REST y las herramientas del agente.
   */
  rows: TrialBalanceReportRow[];
  /** Accounts the filters matched, before limit/offset. */
  total: number;
  /** Footed over every matched account, never over the displayed page. */
  totals: TrialBalanceTotals;
  /**
   * Presente sólo cuando el rango contiene el cierre del ejercicio. Sin esta
   * nota, una balanza que lo cuenta y un estado de resultados que no parecen
   * discrepar, y quien los ata a mano concluye que uno de los dos miente.
   */
  closing?: AvisoDeCierre;
  /**
   * Presente sólo cuando la balanza tiene un ANTES —un periodo o un rango con
   * fecha de inicio—, que es cuando existe un saldo inicial que declarar.
   */
  inicial?: AvisoDeSaldoInicial;
}

export interface TrialBalanceOptions extends TrialBalanceFilters {
  /** Drop accounts whose ending balance is exactly zero. */
  excludeZero?: boolean;
  limit?: number;
  offset?: number;
  scale?: number;
  /**
   * Each account carries its own figures PLUS those of its whole subtree
   * (`accounts.parent_id`). The Anexo 24 trial balance needs it: the SAT
   * reads a ledger account as the sum of its subaccounts, and declaring it at
   * zero is accepted and wrong (#323).
   */
  rollUp?: boolean;
  /**
   * Show accounts down to this level, and IMPLIES `rollUp` (#100): the cut
   * happens after each subtree has been summed into its ancestors. As a plain
   * SQL filter it printed 1110 at zero with 1111/1112 gone, and the footing
   * OUT OF BALANCE, so there is no un-rolled way to ask for it.
   */
  maxLevel?: number;
}

/** Account id → the ids of all its ancestors, and the account's level. */
export interface AccountAncestry {
  level: number;
  ancestors: readonly string[];
}

/**
 * Every account of the entity with ALL its ancestors, from one recursive CTE.
 * `UNION` (not `UNION ALL`) is what ends the recursion on a hand-edited
 * `parent_id` cycle: the pair repeats and the working set empties.
 */
export async function queryAccountAncestry(entityId: string): Promise<Map<string, AccountAncestry>> {
  const r = await query<{ account_id: string; account_level: number; ancestors: string[] }>(
    `WITH RECURSIVE up AS (
       SELECT a.id AS account_id, a.parent_id AS ancestor_id
         FROM accounts a
        WHERE a.entity_id = $1 AND a.parent_id IS NOT NULL
       UNION
       SELECT up.account_id, p.parent_id
         FROM up JOIN accounts p ON p.id = up.ancestor_id AND p.entity_id = $1
        WHERE p.parent_id IS NOT NULL
     )
     SELECT a.id AS account_id, a.account_level,
            COALESCE(array_agg(up.ancestor_id::text) FILTER (WHERE up.ancestor_id IS NOT NULL),
                     '{}'::text[]) AS ancestors
       FROM accounts a LEFT JOIN up ON up.account_id = a.id
      WHERE a.entity_id = $1
      GROUP BY a.id, a.account_level`,
    [entityId]
  );
  return new Map(
    r.rows.map((x) => [x.account_id, { level: Number(x.account_level), ancestors: x.ancestors }])
  );
}

export interface LedgerNetRow {
  id: string;
  code: string;
  parent_code: string | null;
  normal_balance: string;
  codigo_agrupador_sat: string | null;
  /** Debit-positive net (debit − credit) of the posted entries at the cut. */
  net: string;
}

/**
 * Every account of the entity with its parent's code and its net at a cut,
 * reversal pairs left out on both sides: the reversed entry
 * (`reversed_by_entry_id`) and its mirror (`reverses_entry_id`). It is the
 * ledger side of `opening-balance check` (`checkOpeningBalance`,
 * MNE-001-616): a reversed opening stays posted on the opening day while its
 * mirror is dated the day it was voided, so counting the original "as of" the
 * opening day would double every balance right after a reload (087).
 *
 * LEFT JOINs, with the entry's predicates inside its ON, so an account with
 * no line (or only lines of a draft, a later or a reversed entry) comes back
 * at zero instead of dropping out. No closing policy is read: the check
 * compares facts of the ledger with the source's SaldoFin.
 */
export async function queryLedgerNetsWithoutReversalPairs(entityId: string, asOf: string): Promise<LedgerNetRow[]> {
  const r = await query<LedgerNetRow>(
    `SELECT a.id, a.code, p.code AS parent_code, a.normal_balance, a.codigo_agrupador_sat,
            COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))
                       FILTER (WHERE e.id IS NOT NULL), 0)::text AS net
       FROM accounts a
       LEFT JOIN accounts p ON p.id = a.parent_id AND p.entity_id = a.entity_id
       LEFT JOIN journal_entry_lines l ON l.account_id = a.id
       LEFT JOIN journal_entries e
              ON e.id = l.journal_entry_id AND e.entity_id = a.entity_id
             AND e.status = 'posted' AND e.entry_date <= $2::date
             AND e.reversed_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
      WHERE a.entity_id = $1
      GROUP BY a.id, a.code, p.code, a.normal_balance, a.codigo_agrupador_sat`,
    [entityId, asOf]
  );
  return r.rows;
}

const ROLLED_COLUMNS = ['debit_total', 'credit_total', 'ending_balance', 'beginning_balance', 'final_balance'] as const;

/**
 * THE roll-up: each row gets its own figures plus those of every row below it.
 *
 * Pure, and the only one: the Anexo 24 balanza and `trial-balance --level`
 * (#100) both come through here, so there is no second place where a subtree
 * can be summed differently. Every column is debit-positive or a plain sum of
 * amounts, so a credit-nature child (accumulated depreciation under fixed
 * assets) nets against its parent instead of adding to it. `cuadra` is
 * recomputed on the rolled figures, because that is the row the SAT redoes.
 */
export function rollUpTrialBalanceRows(
  rows: readonly TrialBalanceReportRow[],
  ancestry: ReadonlyMap<string, AccountAncestry>
): TrialBalanceReportRow[] {
  const sums = new Map(
    rows.map((r) => [r.account_id, ROLLED_COLUMNS.map((c) => new Decimal(r[c] ?? 0))])
  );
  for (const r of rows) {
    const own = ROLLED_COLUMNS.map((c) => new Decimal(r[c] ?? 0));
    for (const a of ancestry.get(r.account_id)?.ancestors ?? []) {
      const acc = a === r.account_id ? undefined : sums.get(a);
      if (acc) own.forEach((v, i) => (acc[i] = acc[i].plus(v)));
    }
  }
  return rows.map((r) => {
    const s = sums.get(r.account_id)!;
    const out: TrialBalanceReportRow = { ...r };
    ROLLED_COLUMNS.forEach((c, i) => {
      if (r[c] !== undefined) out[c] = s[i].toFixed(LEDGER_SCALE);
    });
    if (r.cuadra !== undefined) out.cuadra = s[3].plus(s[0]).minus(s[1]).equals(s[4]);
    return out;
  });
}

export async function getTrialBalance(
  entityId: string,
  opts: TrialBalanceOptions = {}
): Promise<TrialBalanceReport> {
  // The level cut happens AFTER summing: in SQL it would drop the deeper
  // levels' money before anyone could add it to their parents.
  const { maxLevel, ...queryOpts } = opts;
  const rollUp = opts.rollUp === true || maxLevel !== undefined;
  // MNE-001-777: the closing criterion is read once for the whole report and handed to the
  // rows, the opening and closing balances and the notice, which read it once each before.
  // Ignored, it is read only by the notice, as before.
  const closingPolicy = queryOpts.ignoreClosingPolicy ? undefined : await criterioDeCierreEnInformes(entityId);
  const all = await queryTrialBalanceRows(entityId, queryOpts, undefined, closingPolicy);

  // El saldo inicial se resuelve ANTES de recortar: `--exclude-zero` tiene que
  // poder mirar las cuatro columnas. Una cuenta sin movimiento en el mes pero
  // con saldo arrastrado es exactamente la que el Anexo 24 necesita —el SAT
  // recalcula sobre su SaldoIni— y la que la versión anterior del filtro
  // dejaba fuera por tener el movimiento en cero.
  const cuatroColumnas = await conSaldoInicial(entityId, queryOpts, all, closingPolicy);
  let filas: TrialBalanceReportRow[] = cuatroColumnas?.rows ?? all;
  // Footed over the OWN figures: rolled rows would count each amount once
  // per level of the tree.
  const footing = rollUp ? totalTrialBalance(filas, opts.scale ?? LEDGER_SCALE) : null;
  if (rollUp) {
    const ancestry = await queryAccountAncestry(entityId);
    filas = rollUpTrialBalanceRows(filas, ancestry).filter(
      (r) => maxLevel === undefined || (ancestry.get(r.account_id)?.level ?? 1) <= maxLevel
    );
    if (cuatroColumnas) cuatroColumnas.inicial.descuadres = unbalancedRows(filas);
  }
  const matched = opts.excludeZero
    ? filas.filter(
        (r) =>
          !new Decimal(r.ending_balance).isZero() ||
          !new Decimal(r.beginning_balance ?? 0).isZero() ||
          !new Decimal(r.final_balance ?? 0).isZero()
      )
    : filas;

  // Footing happens here, over every matched row, BEFORE the page is cut.
  const totals = footing ?? totalTrialBalance(matched, opts.scale ?? LEDGER_SCALE);
  const offset = opts.offset ?? 0;
  const rows = opts.limit === undefined
    ? matched.slice(offset)
    : matched.slice(offset, offset + opts.limit);

  const closing = await avisoDeCierreEnRango(entityId, opts, 'trial-balance', closingPolicy);
  return {
    entity_id: entityId,
    rows,
    total: matched.length,
    totals,
    ...(closing ? { closing } : {}),
    ...(cuatroColumnas ? { inicial: cuatroColumnas.inicial } : {}),
  };
}

// ------------------------------------------------------------
// BALANCE SHEET
// ------------------------------------------------------------

export interface BalanceSheetQueryRow {
  id: string;
  code: string;
  name: string;
  account_type: string;
  fs_category: string | null;
  balance: string;
}

/**
 * Debit-positive balances of every permanent account with a non-zero
 * balance at the cutoff. Sign conversion happens in the assembly, once.
 */
export async function queryBalanceSheetRows(
  entityId: string,
  asOfDate: string
): Promise<BalanceSheetQueryRow[]> {
  const result = await query<BalanceSheetQueryRow>(
    `SELECT
      a.account_type, a.fs_category, a.code, a.name, a.id,
      COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0) as balance
    FROM accounts a
    LEFT JOIN (journal_entry_lines jel
               JOIN journal_entries je
                 ON je.id = jel.journal_entry_id
                AND je.status = 'posted' AND je.entry_date <= $2)
           ON jel.account_id = a.id
    -- NOT filtered by is_active: a retired account that still carries a
    -- balance belongs on the balance sheet. Excluding it silently removed
    -- real money from the statement and was one of the reasons it did not
    -- foot. Accounts with a zero balance are dropped by the HAVING anyway.
    WHERE a.entity_id = $1
      AND a.account_type IN ('asset', 'liability', 'equity', 'contra_asset', 'contra_liability', 'contra_equity')
    GROUP BY a.id, a.account_type, a.fs_category, a.code, a.name
    HAVING COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0) != 0
    ORDER BY a.code`,
    [entityId, asOfDate]
  );
  return result.rows;
}

/**
 * naturalSign flips the debit-positive raw balance into each section's
 * natural sign so contra accounts NET against their section instead of
 * inflating it (summing abs() overstated assets by accumulated depreciation).
 */
export function buildBalanceSheetSection(
  rows: BalanceSheetQueryRow[],
  types: string[],
  /**
   * The section's stable key and its human label. Two fields and not one
   * derived from the other (I11 · issue #153): the label is going to be
   * translated, and a key computed from a translated label would change with
   * the reader's language — which is exactly what the agent and the scripts
   * must not depend on.
   */
  section: { key: string; name: string },
  naturalSign: 1 | -1,
  scale: number = LEDGER_SCALE
): BalanceSheetSection {
  const accounts = rows.filter((r) => types.includes(r.account_type));
  const categorized = new Map<string, BalanceSheetQueryRow[]>();
  for (const acct of accounts) {
    const cat = acct.fs_category || 'other';
    if (!categorized.has(cat)) categorized.set(cat, []);
    categorized.get(cat)!.push(acct);
  }

  const subsections = Array.from(categorized.entries()).map(([cat, accts]) => ({
    // The `fs_category` as stored, untouched: the label below is the one that
    // gets prettified, and later translated.
    key: cat,
    name: cat.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    total: accts.reduce((sum, a) => sum.plus(a.balance), new Decimal(0)).times(naturalSign).toFixed(scale),
    accounts: accts.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      balance: new Decimal(a.balance).times(naturalSign).toFixed(scale),
    })),
  }));

  return {
    key: section.key,
    name: section.name,
    total: subsections.reduce((sum, s) => sum.plus(new Decimal(s.total)), new Decimal(0)).toFixed(scale),
    subsections,
  };
}

/**
 * The net result of every temporary account, from inception through the
 * cutoff, as a debit-positive figure, split at the start of the cutoff's
 * fiscal year (#1504).
 *
 * Summing from inception rather than from the start of the fiscal year is
 * deliberate and is what makes the statement foot unconditionally: a closing
 * entry debits revenue and credits expense, so a year that HAS been closed
 * nets to zero here and its result is already sitting in retained earnings.
 * What survives is exactly the result not yet swept — which is precisely what
 * equity is missing. No double count when a prior year was closed.
 *
 * The split is presentation only. NIF B-6 / C-11 present the accumulated
 * results apart from the result of the year not yet closed, and many firms
 * post the prior year's closing entry months after year end: until then the
 * inception sum carried two years on the line of the result of the period.
 * The boundary is the one `fiscalYearBounds` gives `comparedCutoff`: the end
 * of the last fiscal year ended before the cutoff. Lines dated on or before
 * it are `prior_years`, and `years` names each fiscal year that still nets
 * to something, for the warning. One query, so the statement still costs two.
 */
export interface UnclosedEarnings {
  /** Inception through the cutoff, debit-positive. */
  total: string;
  /** The part dated on or before `prior_end`: years whose closing entry is not posted. */
  prior_years: string;
  /** End of the last fiscal year ended before the cutoff; null when there is none. */
  prior_end: string | null;
  /** `year_number` of each fiscal year through `prior_end` whose result is not swept. */
  years: number[];
}

export async function queryUnclosedEarningsByYear(
  entityId: string,
  asOfDate: string
): Promise<UnclosedEarnings> {
  // `contra_revenue` is not in accounts' CHECK (001): it never matched.
  const result = await query<{ balance: string; prior_years?: string; prior_end?: string | null; years?: number[] | null }>(
    `WITH lines AS (
       SELECT je.entry_date,
              COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0) AS net
       FROM accounts a
       JOIN journal_entry_lines jel ON jel.account_id = a.id
       JOIN journal_entries je ON je.id = jel.journal_entry_id
        AND je.status = 'posted' AND je.entry_date <= $2
       WHERE a.entity_id = $1
         AND a.account_type IN ('revenue', 'expense')
       GROUP BY je.entry_date
     ), bound AS (
       SELECT MAX(end_date) AS prior_end FROM fiscal_years WHERE entity_id = $1 AND end_date < $2
     )
     SELECT COALESCE((SELECT SUM(net) FROM lines), 0) AS balance,
            COALESCE((SELECT SUM(net) FROM lines WHERE entry_date <= b.prior_end), 0) AS prior_years,
            b.prior_end::text AS prior_end,
            (SELECT array_agg(fy.year_number ORDER BY fy.start_date)
               FROM fiscal_years fy
              WHERE fy.entity_id = $1 AND fy.end_date <= b.prior_end
                AND (SELECT COALESCE(SUM(l.net), 0) FROM lines l
                      WHERE l.entry_date BETWEEN fy.start_date AND fy.end_date) <> 0) AS years
       FROM bound b`,
    [entityId, asOfDate]
  );
  const row = result.rows[0];
  return {
    total: row?.balance ?? '0',
    prior_years: row?.prior_years ?? '0',
    prior_end: row?.prior_end ?? null,
    years: row?.years ?? [],
  };
}

/** The whole unswept result, debit-positive: `queryUnclosedEarningsByYear(...).total`. */
export async function queryUnclosedEarnings(entityId: string, asOfDate: string): Promise<string> {
  return (await queryUnclosedEarningsByYear(entityId, asOfDate)).total;
}

// CONTRIBUTED CAPITAL, THEN EARNED CAPITAL (MNE-001-652 · #597)
//
// NIF B-6 presents equity as contributed capital plus earned
// capital, and NIF C-11 (migration 346's header) puts the reserves, the
// accumulated results and the ORI in earned capital. The result of the period
// is an accumulated result not yet swept, so it is earned capital as well. One
// rule, not a choice: no panel key (#597, comment of 24 Nov).
//
// `equity` is contributed capital (346's COMMENT). Earned capital spans four
// subsections, so it gets its own total, `BalanceSheetReport.earned_capital`.
// Inside it the order follows the chart's numbering: reserves and results
// (3150-3300), the results of prior years not yet swept, the unswept result of
// the year, ORI (3600). Ordered by key, never by an
// account code: a chart that numbers ORI first must still print it last.

/** Equity's subsections, in the order the statement presents them. */
const EQUITY_ORDER = ['equity', 'earned_capital', 'unswept_prior_years', 'result_of_the_period', 'ori'] as const;

/** The subsections that NIF C-11 counts as earned capital. */
export const EARNED_CAPITAL_SUBSECTIONS: readonly string[] = EQUITY_ORDER.slice(1);

/** Earned capital: its total, and the keys of the subsections it groups, in order. */
export interface EarnedCapital {
  key: 'earned_capital';
  total: string;
  subsections: string[];
}

export interface BalanceSheetReport {
  entity_id: string;
  as_of_date: string;
  assets: BalanceSheetSection;
  liabilities: BalanceSheetSection;
  equity: BalanceSheetSection;
  /** Reserves, accumulated results, the result of the period and ORI (NIF C-11). */
  earned_capital: EarnedCapital;
  /**
   * Present only when a fiscal year ended before the cutoff still has a result
   * not swept by its closing entry (#1504): `amount` in equity's natural sign,
   * the line `unswept_prior_years` of equity; `through` the end of the last
   * fiscal year before the cutoff; `years` the fiscal years it comes from.
   */
  unswept_prior_years?: { amount: string; through: string; years: number[] };
  total_liabilities_and_equity: string;
  /** assets.total − (liabilities.total + equity.total). Zero when the books are sound. */
  out_of_balance: string;
  is_balanced: boolean;
}

export async function getBalanceSheet(
  entityId: string,
  opts: { asOfDate: string; scale?: number }
): Promise<BalanceSheetReport> {
  const scale = opts.scale ?? LEDGER_SCALE;
  const rows = await queryBalanceSheetRows(entityId, opts.asOfDate);

  const assets = buildBalanceSheetSection(rows, ['asset', 'contra_asset'], { key: 'assets', name: 'Assets' }, 1, scale);
  const liabilities = buildBalanceSheetSection(rows, ['liability', 'contra_liability'], { key: 'liabilities', name: 'Liabilities' }, -1, scale);
  const equity = buildBalanceSheetSection(rows, ['equity', 'contra_equity'], { key: 'equity', name: 'Equity' }, -1, scale);

  // The result of the period belongs to the owners, so it is presented inside
  // equity. Without it the statement is short by exactly the unclosed result
  // and cannot foot — which is what it did before this line existed. The part
  // of earlier fiscal years whose closing entry is not posted yet is its own
  // line: it is not the result of this period (#1504).
  const unclosed = await queryUnclosedEarningsByYear(entityId, opts.asOfDate);
  // debit-positive → equity's natural sign
  const priorYears = new Decimal(unclosed.prior_years).times(-1);
  const earnings = new Decimal(unclosed.total).minus(unclosed.prior_years).times(-1);
  const unswept = [
    {
      key: 'unswept_prior_years',
      name: 'Unswept Prior Years',
      amount: priorYears,
    },
    {
      key: 'result_of_the_period',
      name: 'Result Of The Period',
      amount: earnings,
    },
  ];
  for (const { amount, ...line } of unswept) {
    if (amount.isZero()) continue;
    equity.subsections.push({ ...line, total: amount.toFixed(scale), accounts: [] });
    equity.total = new Decimal(equity.total).plus(amount).toFixed(scale);
  }

  // A stable sort: a category outside both components keeps its code order,
  // after them.
  const rank = (key: string): number => {
    const at = (EQUITY_ORDER as readonly string[]).indexOf(key);
    return at === -1 ? EQUITY_ORDER.length : at;
  };
  equity.subsections.sort((a, b) => rank(a.key) - rank(b.key));
  const earned = equity.subsections.filter((s) => EARNED_CAPITAL_SUBSECTIONS.includes(s.key));

  const totalLiabilitiesAndEquity = new Decimal(liabilities.total)
    .plus(new Decimal(equity.total))
    .toFixed(scale);
  const outOfBalance = new Decimal(assets.total).minus(totalLiabilitiesAndEquity);

  return {
    entity_id: entityId,
    as_of_date: opts.asOfDate,
    assets,
    liabilities,
    equity,
    earned_capital: {
      key: 'earned_capital',
      total: earned.reduce((sum, s) => sum.plus(s.total), new Decimal(0)).toFixed(scale),
      subsections: earned.map((s) => s.key),
    },
    ...(priorYears.isZero()
      ? {}
      : {
          unswept_prior_years: {
            amount: priorYears.toFixed(scale),
            through: unclosed.prior_end!,
            years: unclosed.years,
          },
        }),
    total_liabilities_and_equity: totalLiabilitiesAndEquity,
    out_of_balance: outOfBalance.toFixed(scale),
    is_balanced: outOfBalance.isZero(),
  };
}

// ------------------------------------------------------------
// INCOME STATEMENT
// ------------------------------------------------------------

export interface IncomeStatementQueryRow {
  id: string;
  code: string;
  name: string;
  account_type: string;
  fs_category: string | null;
  /** Migration 397 (MNE-001-870): `financing` presents the account in the financing result. */
  income_statement_category?: string | null;
  debit_total: string;
  credit_total: string;
}

/**
 * `nonzero-net` keeps accounts whose debits and credits do not cancel — the
 * historical REST rule. `any-activity` keeps every account that moved at all,
 * including one that nets to zero, which is what the agent tool reports.
 * The distinction is real, so it is a parameter and not a silent choice.
 */
export type IncomeStatementInclude = 'nonzero-net' | 'any-activity';

export async function queryIncomeStatementRows(
  entityId: string,
  opts: { startDate: string; endDate: string; include?: IncomeStatementInclude }
): Promise<IncomeStatementQueryRow[]> {
  // EL FILTRO DEL CIERRE, UNA VEZ, DONDE PASAN LAS TRES SUPERFICIES.
  //
  // Sin él, un ejercicio con 10 000 de ventas imprime «Net income 0.0000»: el
  // asiento que barre el resultado va fechado el último día del periodo que
  // cierra, o sea DENTRO del rango, y cancela exactamente lo que el informe
  // acaba de sumar. No depende de `include` —ese parámetro decide qué cuentas
  // se muestran, no qué asientos se cuentan— porque si dependiera, la balanza
  // del agente y la del REST volverían a contestar cosas distintas.
  const criterio = await criterioDeCierreEnInformes(entityId);
  const closingFilter = criterio.enEstadoDeResultados ? '' : predicadoSinCierre();

  // Y NO hay criterio del panel sobre cuentas archivadas AQUÍ: el estado de
  // resultados ya incluye exactamente a las cuentas con actividad en el rango
  // —eso es lo que decide su HAVING—, así que no queda nada que un despacho
  // pueda preferir. La bifurcación existe sólo en la balanza, que es el
  // informe que conserva a propósito las cuentas sin movimiento.

  const having =
    (opts.include ?? 'nonzero-net') === 'any-activity'
      ? `HAVING COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0) != 0
             OR COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0) != 0`
      : `HAVING COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0) != 0`;

  const result = await query<IncomeStatementQueryRow>(
    `SELECT
      a.account_type, a.fs_category, a.income_statement_category, a.code, a.name, a.id,
      COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0) AS debit_total,
      COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0) AS credit_total
    FROM accounts a
    LEFT JOIN (journal_entry_lines jel
               JOIN journal_entries je
                 ON je.id = jel.journal_entry_id
                AND je.status = 'posted' AND je.entry_date BETWEEN $2 AND $3
                ${closingFilter})
           ON jel.account_id = a.id
    -- SIN el filtro por is_active. Este HAVING ya deja fuera a la cuenta
    -- que no se movió en el rango, así que aquel filtro sólo podía borrar
    -- una que SÍ se movió: un ejercicio cerrado imprimía Revenue 0.0000
    -- porque alguien archivó la 4100 después. Ver criterio-archivadas.ts.
    WHERE a.entity_id = $1
      AND a.account_type IN ('revenue', 'expense')
    GROUP BY a.id, a.account_type, a.fs_category, a.income_statement_category, a.code, a.name
    ${having}
    ORDER BY a.code`,
    [entityId, opts.startDate, opts.endDate]
  );
  return result.rows;
}

/**
 * WHAT THE PERIOD MOVED, BY ACCOUNT TYPE, with each SECTION's natural sign and
 * the panel's closing-entry policy (X0, #118).
 *
 * It exists because the publisher of public figures carried its own query over
 * the ledger, and disagreed with the same firm's income statement on two
 * counts, both measured against Postgres:
 *
 *  · It flipped the sign PER ACCOUNT, so a contra-natural account added to its
 *    section: 10,000 of sales with 2,000 of returns published as 12,000 rather
 *    than 8,000. The sign belongs to the SECTION — the same reason
 *    `buildIncomeStatementSection` already has written down — because abs() or
 *    a per-account sign inflates precisely the contra-natural row.
 *  · It never asked about closing entries, and the year-end close sweeps the
 *    WHOLE year into the period that closes it: the last month published
 *    revenue of −8,000. Whether to exclude them is the firm's own criterion
 *    (`informes_asientos_de_cierre`), with one switch for the income statement
 *    and another for the trial balance, and both are honoured here.
 *
 * `transaction_count` counts ENTRIES, not lines: it feeds the panel's privacy
 * threshold, and counting lines inflates the crowd behind the figure.
 */
export interface AccountTypeMovement {
  account_type: string;
  /** Natural sign of the section, at LEDGER_SCALE. */
  total: string;
  transaction_count: number;
  currency_code: string | null;
}

const CREDIT_NATURAL_TYPES = new Set(['liability', 'equity', 'revenue']);

export async function getPeriodMovementByAccountType(
  entityId: string,
  fiscalPeriodId: string
): Promise<AccountTypeMovement[]> {
  const closingPolicy = await criterioDeCierreEnInformes(entityId);
  const includeClosingIn: string[] = [];
  if (closingPolicy.enEstadoDeResultados) includeClosingIn.push('revenue', 'expense');
  if (closingPolicy.enBalanza) includeClosingIn.push('asset', 'liability', 'equity');

  const result = await query<{
    account_type: string;
    debit_total: string;
    credit_total: string;
    transaction_count: string;
    currency_code: string | null;
  }>(
    `SELECT a.account_type,
            COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0)::text AS debit_total,
            COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0)::text AS credit_total,
            COUNT(DISTINCT je.id)::text AS transaction_count,
            MAX(le.functional_currency) AS currency_code
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN accounts a ON a.id = jel.account_id
       JOIN legal_entities le ON le.id = je.entity_id
      WHERE je.entity_id = $1 AND je.fiscal_period_id = $2 AND je.status = 'posted'
        AND (a.account_type = ANY($3::text[]) OR NOT ${condicionDeCierre('je')})
      GROUP BY a.account_type`,
    [entityId, fiscalPeriodId, includeClosingIn]
  );

  return result.rows.map((row) => {
    const debitPositive = new Decimal(row.debit_total).minus(row.credit_total);
    const natural = CREDIT_NATURAL_TYPES.has(row.account_type) ? debitPositive.negated() : debitPositive;
    return {
      account_type: row.account_type,
      total: natural.toFixed(LEDGER_SCALE),
      transaction_count: Number(row.transaction_count),
      currency_code: row.currency_code,
    };
  });
}

/** Debit-positive net movement of one income-statement account. */
export function netMovement(row: Pick<IncomeStatementQueryRow, 'debit_total' | 'credit_total'>): Decimal {
  return new Decimal(row.debit_total).minus(new Decimal(row.credit_total));
}

/**
 * Revenue is credit-natural (its raw debit-positive amount is negative), so
 * the sign is flipped instead of abs()-ed — abs() would inflate a section
 * holding contra-natural rows, e.g. sales returns booked as revenue debits.
 */
export function buildIncomeStatementSection(
  rows: IncomeStatementQueryRow[],
  type: 'revenue' | 'expense',
  scale: number = LEDGER_SCALE
): IncomeStatementSection {
  const naturalSign = type === 'revenue' ? -1 : 1;
  const accounts = rows.filter((r) => r.account_type === type);
  const total = accounts
    .reduce((sum, a) => sum.plus(netMovement(a)), new Decimal(0))
    .times(naturalSign);
  return {
    key: type === 'revenue' ? 'revenue' : 'expenses',
    name: type === 'revenue' ? 'Revenue' : 'Expenses',
    total: total.toFixed(scale),
    accounts: accounts.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      amount: netMovement(a).times(naturalSign).toFixed(scale),
    })),
  };
}

export interface IncomeStatementReport {
  entity_id: string;
  start_date: string;
  end_date: string;
  revenue: IncomeStatementSection;
  expenses: IncomeStatementSection;
  net_income: string;
  /** The same rows in the NIF B-3 levels, by function or by nature as the panel says (MNE-001-870). */
  presentation: IncomeStatementPresentation;
  /** Presente sólo cuando el rango contiene el cierre del ejercicio. */
  closing?: AvisoDeCierre;
}

export async function getIncomeStatement(
  entityId: string,
  opts: { startDate: string; endDate: string; include?: IncomeStatementInclude; scale?: number }
): Promise<IncomeStatementReport> {
  const scale = opts.scale ?? LEDGER_SCALE;
  const rows = await queryIncomeStatementRows(entityId, opts);
  const revenue = buildIncomeStatementSection(rows, 'revenue', scale);
  const expenses = buildIncomeStatementSection(rows, 'expense', scale);
  const presentation = buildIncomeStatementPresentation(rows, await readIncomeStatementClassification(entityId), scale);
  const closing = await avisoDeCierreEnRango(
    entityId,
    { sinceDate: opts.startDate, untilDate: opts.endDate },
    'income-statement'
  );
  return {
    entity_id: entityId,
    start_date: opts.startDate,
    end_date: opts.endDate,
    revenue,
    expenses,
    net_income: new Decimal(revenue.total).minus(new Decimal(expenses.total)).toFixed(scale),
    presentation,
    ...(closing ? { closing } : {}),
  };
}

// ------------------------------------------------------------
// THE COMPARED DATES (MNE-001-872, #1067)
//
// The figures of the comparative column come from the statement functions
// above, called again with these dates (comparative.ts says why). What is
// read here is the fiscal calendar only: which annual close a balance sheet
// compares with, and whether the books reach the compared dates at all.
// ------------------------------------------------------------

/** The compared dates of a statement; `available` false when no fiscal year of the entity reaches them. */
export interface ComparedPeriod {
  basis: CompareBasis;
  start_date?: string;
  end_date?: string;
  as_of_date?: string;
  available: boolean;
}

/** The start of the entity's first fiscal year, and the end of the last one ended before `before`: where the balance sheet splits its result. */
export async function fiscalYearBounds(entityId: string, before: string): Promise<{ first_start: string | null; prior_end: string | null }> {
  const r = await query<{ first_start: string | null; prior_end: string | null }>(
    `SELECT MIN(start_date)::text AS first_start,
            (MAX(end_date) FILTER (WHERE end_date < $2))::text AS prior_end
       FROM fiscal_years WHERE entity_id = $1`,
    [entityId, before]
  );
  return r.rows[0] ?? { first_start: null, prior_end: null };
}

/** A balance sheet's compared cutoff: under `prior-year`, the close of the last fiscal year ended before it (NIF B-9). */
export async function comparedCutoff(
  entityId: string,
  basis: CompareBasis,
  asOfDate: string,
  startDate?: string
): Promise<ComparedPeriod> {
  const { first_start, prior_end } = await fiscalYearBounds(entityId, asOfDate);
  const cutoff =
    basis === 'prior-year'
      ? (prior_end ?? (first_start ? dayBefore(first_start) : yearEarlier(asOfDate)))
      : priorPeriodCutoff(asOfDate, startDate);
  return { basis, as_of_date: cutoff, available: first_start !== null && first_start <= cutoff };
}

/** A period statement's compared range; available when a fiscal year of the entity begins by its end. */
export async function comparedPeriodRange(
  entityId: string,
  basis: CompareBasis,
  range: { startDate: string; endDate: string }
): Promise<ComparedPeriod> {
  const { startDate, endDate } = comparedRange(basis, range);
  const { first_start } = await fiscalYearBounds(entityId, endDate);
  return { basis, start_date: startDate, end_date: endDate, available: first_start !== null && first_start <= endDate };
}

// ------------------------------------------------------------
// CASH-FLOW STATEMENT READS (MNE-001-052, #101)
//
// The indirect method deduces cash from double entry: Δcash is minus the net
// movement of every account that is not cash. These two reads are the ledger
// side of that statement; cash-flow-service.ts classifies and assembles.
// Both follow the INCOME STATEMENT's closing switch, not the trial balance's,
// because the method's first line is net income and both figures must come
// from the same entries. For the tie-out against cash it makes no difference:
// a closing entry moves results against equity and never touches cash.
// ------------------------------------------------------------

export interface PeriodAccountMovementRow {
  account_id: string;
  code: string;
  name: string;
  account_type: string;
  account_subtype: string | null;
  fs_category: string | null;
  /** The section the account declares (migration 373, MNE-001-873); null keeps the rule by category. */
  cash_flow_activity?: string | null;
  /** Interest the account holds, received or paid (migration 398, MNE-001-1172); null, none. */
  cash_flow_interest?: string | null;
  debit_total: string;
  credit_total: string;
}

/**
 * Posted debits and credits of each account in the range, leaving out
 * `excludeAccountIds`, and only the accounts that moved. The inner
 * (jel JOIN je) pair is load-bearing: two chained JOINs let lines of draft
 * entries through. The entity is bound on both sides, the entry's and the
 * account's, as in queryEntryMovementsOnAccount.
 */
export async function queryPeriodMovementByAccount(
  entityId: string,
  opts: { startDate: string; endDate: string; excludeAccountIds: readonly string[] }
): Promise<PeriodAccountMovementRow[]> {
  const closingPolicy = await criterioDeCierreEnInformes(entityId);
  const closingFilter = closingPolicy.enEstadoDeResultados ? '' : predicadoSinCierre();

  const r = await query<PeriodAccountMovementRow>(
    `SELECT a.id AS account_id, a.code, a.name,
            a.account_type, a.account_subtype, a.fs_category, a.cash_flow_activity, a.cash_flow_interest,
            COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0)::text AS debit_total,
            COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0)::text AS credit_total
       FROM accounts a
       JOIN (journal_entry_lines jel
             JOIN journal_entries je
               ON je.id = jel.journal_entry_id
              AND je.entity_id = $1
              AND je.status = 'posted'
              AND je.entry_date BETWEEN $2 AND $3
              ${closingFilter})
         ON jel.account_id = a.id
      WHERE a.entity_id = $1
        AND NOT (a.id = ANY($4::uuid[]))
      GROUP BY a.id, a.code, a.name, a.account_type, a.account_subtype, a.fs_category, a.cash_flow_activity,
               a.cash_flow_interest
     HAVING COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0) <> 0
         OR COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0) <> 0
      ORDER BY a.code`,
    [entityId, opts.startDate, opts.endDate, [...opts.excludeAccountIds]]
  );
  return r.rows;
}

/**
 * MNE-001-873 · posted debits and credits on `accountIds` from the entries
 * whose source_type is `sourceType`, and from the entries that reverse one of
 * them, in the range: what the closing revaluation (`fx_revaluation`) and its
 * day-1 mirror moved on the cash accounts, the effect of exchange-rate
 * changes on cash. The mirror carries no source_type of its own and is found
 * by `reverses_entry_id`, as fx-revaluation.ts says. Only the accounts that
 * moved; both entries are bound to the entity, the original's too.
 */
export async function queryMovementFromSourceOnAccounts(
  entityId: string,
  opts: { startDate: string; endDate: string; accountIds: readonly string[]; sourceType: string }
): Promise<PeriodAccountMovementRow[]> {
  if (opts.accountIds.length === 0) return [];
  const r = await query<PeriodAccountMovementRow>(
    `SELECT a.id AS account_id, a.code, a.name,
            a.account_type, a.account_subtype, a.fs_category, a.cash_flow_activity,
            COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0)::text AS debit_total,
            COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0)::text AS credit_total
       FROM accounts a
       JOIN (journal_entry_lines jel
             JOIN journal_entries je
               ON je.id = jel.journal_entry_id
              AND je.entity_id = $1
              AND je.status = 'posted'
              AND je.entry_date BETWEEN $2 AND $3)
         ON jel.account_id = a.id
      WHERE a.entity_id = $1
        AND a.id = ANY($4::uuid[])
        AND (je.source_type = $5
             OR EXISTS (SELECT 1 FROM journal_entries o
                         WHERE o.id = je.reverses_entry_id
                           AND o.entity_id = $1
                           AND o.source_type = $5))
      GROUP BY a.id, a.code, a.name, a.account_type, a.account_subtype, a.fs_category, a.cash_flow_activity
     HAVING COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0) <> 0
         OR COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0) <> 0
      ORDER BY a.code`,
    [entityId, opts.startDate, opts.endDate, [...opts.accountIds], opts.sourceType]
  );
  return r.rows;
}

export interface EntryAccountMovementRow {
  entry_id: string;
  entry_number: string;
  entry_date: string;
  description: string | null;
  account_id: string;
  code: string;
  name: string;
  debit_total: string;
  credit_total: string;
}

/**
 * Debits and credits per posted entry and account, for the entries in the
 * range that have a line on `withLineOn` and none on `withoutLineOn`: the
 * investing and financing entries that moved no cash, which the statement
 * leaves out and discloses apart (NIF B-2, ASC 230). One statement for the
 * whole set; the caller passes the ids its classifier chose, so the
 * classification rule is not rewritten in SQL.
 */
export async function queryEntryMovementsTouching(
  entityId: string,
  opts: {
    startDate: string;
    endDate: string;
    withLineOn: readonly string[];
    withoutLineOn: readonly string[];
  }
): Promise<EntryAccountMovementRow[]> {
  const closingPolicy = await criterioDeCierreEnInformes(entityId);
  const closingFilter = closingPolicy.enEstadoDeResultados ? '' : predicadoSinCierre();

  const r = await query<EntryAccountMovementRow>(
    `SELECT jel.journal_entry_id AS entry_id, je.entry_number,
            je.entry_date::text AS entry_date, je.description,
            a.id AS account_id, a.code, a.name,
            COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0)::text AS debit_total,
            COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0)::text AS credit_total
       FROM accounts a
       JOIN (journal_entry_lines jel
             JOIN journal_entries je
               ON je.id = jel.journal_entry_id
              AND je.entity_id = $1
              AND je.status = 'posted'
              AND je.entry_date BETWEEN $2 AND $3
              ${closingFilter})
         ON jel.account_id = a.id
      WHERE a.entity_id = $1
        AND EXISTS (SELECT 1 FROM journal_entry_lines t
                     WHERE t.journal_entry_id = jel.journal_entry_id
                       AND t.account_id = ANY($4::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM journal_entry_lines c
                         WHERE c.journal_entry_id = jel.journal_entry_id
                           AND c.account_id = ANY($5::uuid[]))
      GROUP BY jel.journal_entry_id, je.entry_number, je.entry_date, je.description,
               a.id, a.code, a.name
      ORDER BY je.entry_date, je.entry_number, a.code`,
    [entityId, opts.startDate, opts.endDate, [...opts.withLineOn], [...opts.withoutLineOn]]
  );
  return r.rows;
}

/** One line of an asset disposal, with the columns the statement classifies by. */
export interface DisposalMovementRow extends EntryAccountMovementRow {
  account_type: string;
  account_subtype: string | null;
  fs_category: string | null;
  cash_flow_activity: string | null;
}

/**
 * Decision review #1504 · debits and credits per posted entry and account,
 * leaving out `excludeAccountIds` (the cash), of the entries in the range that
 * dispose of an asset and of the entries that reverse one (`asset restore`).
 *
 * An entry disposes of an asset when the draft its `source_id` names was
 * produced by `producer` (ASSET_DISPOSAL_PRODUCER, asset-disposal-link.ts),
 * posted that very entry and carries the stored reference of an asset of the
 * entity: the test `disposedAssetOfEntry` makes there, without asking whether
 * the asset is still disposed, since a statement reads what was posted in its
 * range. The mirror carries no draft of its own and is found by
 * `reverses_entry_id`, as in queryMovementFromSourceOnAccounts; every row is
 * bound to the entity, the original's too.
 */
export async function queryAssetDisposalMovements(
  entityId: string,
  opts: { startDate: string; endDate: string; excludeAccountIds: readonly string[]; producer: string }
): Promise<DisposalMovementRow[]> {
  const r = await query<DisposalMovementRow>(
    `SELECT jel.journal_entry_id AS entry_id, je.entry_number,
            je.entry_date::text AS entry_date, je.description,
            a.id AS account_id, a.code, a.name,
            a.account_type, a.account_subtype, a.fs_category, a.cash_flow_activity,
            COALESCE(SUM(COALESCE(jel.debit_amount, 0)), 0)::text AS debit_total,
            COALESCE(SUM(COALESCE(jel.credit_amount, 0)), 0)::text AS credit_total
       FROM accounts a
       JOIN (journal_entry_lines jel
             JOIN journal_entries je
               ON je.id = jel.journal_entry_id
              AND je.entity_id = $1
              AND je.status = 'posted'
              AND je.entry_date BETWEEN $2 AND $3)
         ON jel.account_id = a.id
      WHERE a.entity_id = $1
        AND NOT (a.id = ANY($4::uuid[]))
        AND EXISTS (SELECT 1 FROM journal_entries o
                      JOIN ai_drafts d
                        ON d.id = o.source_id AND d.entity_id = $1
                       AND d.ai_model = $5 AND d.journal_entry_id = o.id
                      JOIN fixed_assets fa
                        ON fa.entity_id = $1 AND d.payload ->> 'reference' = 'asset-dispose:' || fa.id::text
                     WHERE o.id = COALESCE(je.reverses_entry_id, je.id)
                       AND o.entity_id = $1
                       AND o.source_type = 'ai_draft')
      GROUP BY jel.journal_entry_id, je.entry_number, je.entry_date, je.description,
               a.id, a.code, a.name, a.account_type, a.account_subtype, a.fs_category, a.cash_flow_activity
      ORDER BY je.entry_date, je.entry_number COLLATE "C", a.code COLLATE "C"`,
    [entityId, opts.startDate, opts.endDate, [...opts.excludeAccountIds], opts.producer]
  );
  return r.rows;
}

export interface OpeningAndMovementRow {
  /** Accumulated posted balance (debit − credit) before `startDate`. */
  opening: string;
  /** Posted movement (debit − credit) from `startDate` to `endDate`. */
  movement: string;
}

/**
 * The opening balance and the movement of a set of accounts, summed over the
 * set: the real cash movement the cash-flow statement is tied out against
 * (`movimientoRealDeEfectivo`, MNE-001-433). ONE statement, so one snapshot:
 * two reads through the pool would take two, and an entry dated before the
 * range that committed between them would show up as a residue that is not
 * there. The opening is accumulated from the ledger, not read from
 * `account_balances.beginning_balance`, which only a hard close seeds.
 *
 * Closing entries count, and no closing policy is read: a closing entry
 * sweeps results against equity and never touches cash, and the tie-out
 * compares facts of the ledger, not a presentation. A range that ends before
 * it starts goes to Postgres as given: the opening is the balance at
 * `endDate` and the movement is zero. The inner (jel JOIN je) pair, with the
 * date cut inside the JOIN, keeps draft and void lines out; the entity is
 * bound on the entry's side and the account's.
 */
export async function queryOpeningAndMovement(
  entityId: string,
  opts: { accountIds: readonly string[]; startDate: string; endDate: string }
): Promise<OpeningAndMovementRow> {
  const r = await query<OpeningAndMovementRow>(
    `SELECT
       COALESCE(SUM(CASE WHEN je.entry_date < $2
                    THEN COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)
                    ELSE 0 END), 0)::text AS opening,
       COALESCE(SUM(CASE WHEN je.entry_date BETWEEN $2 AND $3
                    THEN COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)
                    ELSE 0 END), 0)::text AS movement
       FROM (journal_entry_lines jel
        JOIN journal_entries je
          ON je.id = jel.journal_entry_id
         AND je.status = 'posted'
         AND je.entity_id = $1
         AND je.entry_date <= $3)
       JOIN accounts a ON a.id = jel.account_id AND a.entity_id = $1
      WHERE jel.account_id = ANY($4::uuid[])`,
    [entityId, opts.startDate, opts.endDate, [...opts.accountIds]]
  );
  return r.rows[0] ?? { opening: '0', movement: '0' };
}

export interface EntryEffectByCounterpartRow {
  entry_number: string;
  /**
   * Text from Postgres (`::text`), never a Date: `pg` hands a DATE over as
   * local midnight, and turning it back to ISO west of UTC moves it back a
   * day (an entry of the 25th printed as of the 24th).
   */
  entry_date: string;
  description: string | null;
  /** The entry's share of its net on cash for this counterpart, unrounded numeric as text. Positive = cash came in. */
  effect: string;
  counterpart_code: string;
  counterpart_name: string;
  counterpart_type: string;
  counterpart_subtype: string | null;
  counterpart_fs: string | null;
  counterpart_role: string | null;
}

/**
 * The effect on cash of each posted entry in the range, by counterpart: the
 * rows the tie-out's residue suspects are picked from (`sospechososDelResiduo`,
 * MNE-001-434). ONE statement for the whole set, with the cash ids as one
 * array, never one read per entry or account.
 *
 * `cash` is each entry's net (debit − credit) on `accountIds`, only for the
 * entries that moved cash. `counterparts` spreads that net over the entry's
 * other lines in proportion to their amount (debit + credit): an entry with
 * one bank payment and three different charges cannot lay the whole payment
 * on each of them. The split stays in SQL numeric, so the caller rounds once
 * and the rounding is the one it always had.
 *
 * Closing entries count and no closing policy is read, as in
 * queryOpeningAndMovement: a closing entry never touches cash. The inner
 * (jel JOIN je) pair, with the range inside the JOIN, keeps draft and void
 * lines out; the entity is bound on the entry's side, the account's and the
 * role's. The tie-break orders by `entry_date::text`, the same expression the
 * GROUP BY holds: Postgres rejects a bare `entry_date` there. The order is
 * total (MNE-001-817): the counterparts of one entry with equal parts tie on
 * effect, date and entry number, and a tie leaves Postgres free to return
 * them in any order, so LIMIT and the caller's cut would keep different rows
 * from one run to the next. The account code, unique per entity, breaks that
 * tie, compared in bytes (`COLLATE "C"`). `limit` is the row limit as given;
 * the caller filters the rows and asks for more than it keeps.
 */
export async function queryEntryEffectByCounterpart(
  entityId: string,
  opts: { accountIds: readonly string[]; startDate: string; endDate: string; limit: number }
): Promise<EntryEffectByCounterpartRow[]> {
  const r = await query<EntryEffectByCounterpartRow>(
    `WITH cash AS (
       SELECT jel.journal_entry_id AS je_id,
              SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)) AS effect
         FROM (journal_entry_lines jel
          JOIN journal_entries je
            ON je.id = jel.journal_entry_id
           AND je.status = 'posted'
           AND je.entity_id = $1
           AND je.entry_date BETWEEN $2 AND $3)
        WHERE jel.account_id = ANY($4::uuid[])
        GROUP BY jel.journal_entry_id
       HAVING SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)) <> 0
     ),
     counterparts AS (
       SELECT e.je_id,
              jel.account_id,
              e.effect * (COALESCE(jel.debit_amount, 0) + COALESCE(jel.credit_amount, 0))
                / NULLIF(SUM(COALESCE(jel.debit_amount, 0) + COALESCE(jel.credit_amount, 0))
                         OVER (PARTITION BY e.je_id), 0) AS effect
         FROM cash e
         JOIN journal_entry_lines jel ON jel.journal_entry_id = e.je_id
        WHERE NOT (jel.account_id = ANY($4::uuid[]))
     )
     SELECT je.entry_number,
            je.entry_date::text AS entry_date,
            je.description,
            SUM(c.effect)::text AS effect,
            a.code AS counterpart_code,
            a.name AS counterpart_name,
            a.account_type AS counterpart_type,
            a.account_subtype AS counterpart_subtype,
            a.fs_category AS counterpart_fs,
            MIN(ar.role) AS counterpart_role
       FROM counterparts c
       JOIN journal_entries je ON je.id = c.je_id AND je.entity_id = $1
       JOIN accounts a ON a.id = c.account_id AND a.entity_id = $1
       LEFT JOIN account_roles ar ON ar.account_id = a.id AND ar.entity_id = $1
      GROUP BY je.entry_number, je.entry_date::text, je.description,
               a.code, a.name, a.account_type, a.account_subtype, a.fs_category
      ORDER BY ABS(SUM(c.effect)) DESC, je.entry_date::text, je.entry_number, a.code COLLATE "C"
      LIMIT $5`,
    [entityId, opts.startDate, opts.endDate, [...opts.accountIds], opts.limit]
  );
  return r.rows;
}

// ------------------------------------------------------------
// FX REVALUATION READS (MNE-001-617, #101)
//
// The two sums the closing revaluation (`revalueForeignBalances`,
// fx-revaluation.ts) reads from the ledger before it posts, on the caller's
// transaction client: the run holds its period FOR UPDATE, and a reading taken
// outside that transaction would not be serialised with a second run of the
// same period. Neither reads a policy, so nothing here leaves the transaction.
// Each keeps inside the statement what decides WHICH lines are summed (the
// receivable, payable, bank and marked scope; the gain and loss accounts left out):
// taking it out would cost a second query.
// ------------------------------------------------------------

export interface ForeignBalanceRow {
  account_id: string;
  code: string;
  currency: string;
  /** Foreign balance, debit positive. */
  foreign: string;
  /** Its functional value in the books, debit positive. */
  book: string;
  /**
   * MNE-001-866: 'revalued', an account the revaluation measures; 'unmarked',
   * a balance-sheet account nobody marked as monetary or not (fx_monetary
   * NULL), listed apart and never revalued.
   */
  scope: 'revalued' | 'unmarked';
}

/**
 * The foreign balances at the period's last day, per account and currency
 * (MNE-001-083): the lines tagged with a currency other than the functional
 * one, on posted entries dated up to the cut. The FX columns give the foreign
 * balance and the functional ones its book value. Revalued: the entity's
 * receivable, payable and bank role accounts, every bank account's GL account
 * and, since MNE-001-866, every account marked monetary (fx_monetary TRUE,
 * migration 369). In the same statement, as 'unmarked': the asset and
 * liability accounts nobody marked (fx_monetary NULL). Income, expense and
 * equity lines carry their document's origin and are not monetary items; an
 * account declared non-monetary (FALSE) is neither.
 */
export async function queryForeignBalancesByAccount(
  entityId: string,
  closingDate: string,
  functional: string,
  client?: pg.PoolClient
): Promise<ForeignBalanceRow[]> {
  const text = `WITH revalued AS (
       SELECT account_id FROM account_roles
        WHERE entity_id = $1 AND role IN ('cxc', 'cxp', 'banco')
       UNION
       SELECT gl_account_id FROM bank_accounts WHERE entity_id = $1
       UNION
       SELECT id FROM accounts WHERE entity_id = $1 AND fx_monetary IS TRUE
     ),
     candidates AS (
       SELECT a.id, a.code, a.id IN (SELECT account_id FROM revalued) AS revalued
         FROM accounts a
        WHERE a.entity_id = $1
          AND (a.id IN (SELECT account_id FROM revalued)
               OR (a.fx_monetary IS NULL AND a.account_type IN ('asset', 'liability', 'contra_asset', 'contra_liability')))
     )
     SELECT l.account_id, c.code, l.currency_code AS currency,
            SUM(COALESCE(l.foreign_debit, 0) - COALESCE(l.foreign_credit, 0))::text AS foreign,
            SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS book,
            CASE WHEN c.revalued THEN 'revalued' ELSE 'unmarked' END AS scope
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN candidates c ON c.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.entry_date <= $2::date
        AND l.currency_code IS NOT NULL AND l.currency_code <> $3
      GROUP BY l.account_id, c.code, l.currency_code, c.revalued
      ORDER BY c.code, l.currency_code`;
  const values = [entityId, closingDate, functional];
  const r = client
    ? await client.query<ForeignBalanceRow>(text, values)
    : await query<ForeignBalanceRow>(text, values);
  return r.rows;
}

export interface RevaluationNetRow {
  account_id: string;
  /** Debit-positive net (debit − credit) of the given entries on the account. */
  net: string;
}

/**
 * Per account, the net the given entries left, leaving out the entity's
 * exchange gain and loss role accounts: those lines are the counterpart, not
 * a revalued balance. It is the ledger side of
 * the revaluation's marker check (`assertMarkerMatchesLedger`, MNE-001-083):
 * the period's `fx_revaluation` entries, read by id from an entity-bound read,
 * must net per account what the marker rows say.
 */
export async function queryRevaluationNetByAccount(
  entityId: string,
  entryIds: readonly string[],
  client?: pg.PoolClient
): Promise<RevaluationNetRow[]> {
  const text = `SELECT account_id, SUM(COALESCE(debit_amount, 0) - COALESCE(credit_amount, 0))::text AS net
         FROM journal_entry_lines
        WHERE journal_entry_id = ANY($1::uuid[])
          AND account_id NOT IN (SELECT account_id FROM account_roles
                                  WHERE entity_id = $2 AND role IN ('utilidad_cambiaria', 'perdida_cambiaria'))
        GROUP BY account_id`;
  const values = [[...entryIds], entityId];
  const r = client
    ? await client.query<RevaluationNetRow>(text, values)
    : await query<RevaluationNetRow>(text, values);
  return r.rows;
}

// ------------------------------------------------------------
// IEPS CASH-BASIS READS (MNE-001-618, #101)
//
// The four sums the IEPS on cash basis (ieps-cash-basis.ts, LIEPS art. 10)
// reads back from the ledger, on the caller's transaction client: a collection,
// an unapply or a cashing reads what the lines it is about to post depend on,
// and a reading taken outside that transaction would not see the lines it has
// just written, nor be held by its locks. None reads a policy, so nothing here
// leaves the transaction. Each keeps inside the statement what decides WHICH
// lines are summed (the role join, the tag under `IEPS_MOVE_TAG`, the posted
// and unreversed entries): taking it out would cost a second query. The tag
// and the roles come from the leaf ieps-roles.ts, which ieps-cash-basis.ts
// re-exports, so the strings are the same and no import cycle is made.
// ------------------------------------------------------------

/**
 * The IEPS the invoice's own posted, unreversed entry parked in the
 * uncollected role (2181), credit − debit, in the functional currency
 * (`iepsParkedByInvoice`, MNE-001-504). '0' when no line was parked; the
 * caller never lets it below zero.
 */
export async function queryIepsParkedByInvoice(
  entityId: string,
  invoiceId: string,
  client?: pg.PoolClient
): Promise<string> {
  const text = `SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::text AS ieps_parked
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN account_roles ar ON ar.account_id = l.account_id
                            AND ar.entity_id = je.entity_id AND ar.qualifier IS NULL
      WHERE je.entity_id = $1 AND je.source_type = 'invoice' AND je.source_id = $2
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND ar.role = $3`;
  const values = [entityId, invoiceId, IEPS_UNCOLLECTED_ROLE];
  const r = client
    ? await client.query<{ ieps_parked: string }>(text, values)
    : await query<{ ieps_parked: string }>(text, values);
  return r.rows[0]?.ieps_parked ?? '0';
}

/**
 * The net IEPS moved out of the uncollected role for an invoice, debit −
 * credit, by every receipt (`paymentId` null) or by one (`iepsMovedForInvoice`):
 * the lines tagged with the invoice on posted entries that are neither
 * reversed nor reversals, so a reversed event moved nothing. Signed as read.
 */
export async function queryIepsMovedForInvoice(
  entityId: string,
  invoiceId: string,
  paymentId: string | null,
  client?: pg.PoolClient
): Promise<string> {
  const text = `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS moved
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN account_roles ar ON ar.account_id = l.account_id
                            AND ar.entity_id = je.entity_id AND ar.qualifier IS NULL
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND je.is_reversal = false
        AND ar.role = $2
        AND l.tags -> '${IEPS_MOVE_TAG}' ->> 'invoice_id' = $3
        AND ($4::text IS NULL OR l.tags -> '${IEPS_MOVE_TAG}' ->> 'payment_id' = $4::text)`;
  const values = [entityId, IEPS_UNCOLLECTED_ROLE, invoiceId, paymentId];
  const r = client
    ? await client.query<{ moved: string }>(text, values)
    : await query<{ moved: string }>(text, values);
  return r.rows[0]?.moved ?? '0';
}

/**
 * The IEPS a receipt's cash on account carries, caused when it was collected
 * (`iepsKeptOnAccount`, MNE-001-590): credit − debit over both IEPS roles on
 * the receipt's tagged lines of posted entries that are neither reversed nor
 * reversals. '0' when none; the caller never lets it below zero.
 */
export async function queryIepsKeptOnAccount(
  entityId: string,
  paymentId: string,
  client?: pg.PoolClient
): Promise<string> {
  const text = `SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::text AS kept
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN account_roles ar ON ar.account_id = l.account_id
                            AND ar.entity_id = je.entity_id AND ar.qualifier IS NULL
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND je.is_reversal = false
        AND ar.role = ANY($2::text[])
        AND l.tags -> '${IEPS_MOVE_TAG}' ->> 'payment_id' = $3`;
  const values = [entityId, [IEPS_UNCOLLECTED_ROLE, IEPS_DUE_ROLE], paymentId];
  const r = client
    ? await client.query<{ kept: string }>(text, values)
    : await query<{ kept: string }>(text, values);
  return r.rows[0]?.kept ?? '0';
}

export interface IepsTakenRow {
  allocation_id: string;
  /** The invoice's share the row's application moved out of 2181, debit − credit. */
  released: string;
  /** Debit − credit over both IEPS roles: the IEPS it took from the cash on account. */
  taken: string;
}

/**
 * Per allocation row, what its application moved, read back from the lines
 * tagged with its `allocation_id` (`iepsTakenByRows`, MNE-001-604): one
 * statement for every row asked, on posted entries that are neither reversed
 * nor reversals. A row written before the tag existed is absent.
 */
export async function queryIepsTakenByRows(
  entityId: string,
  allocationIds: readonly string[],
  client?: pg.PoolClient
): Promise<IepsTakenRow[]> {
  const text = `SELECT l.tags -> '${IEPS_MOVE_TAG}' ->> 'allocation_id' AS allocation_id,
            SUM(CASE WHEN ar.role = $2 THEN COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0) ELSE 0 END)::text AS released,
            SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS taken
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN account_roles ar ON ar.account_id = l.account_id
                            AND ar.entity_id = je.entity_id AND ar.qualifier IS NULL
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND je.is_reversal = false
        AND ar.role = ANY($3::text[])
        AND l.tags -> '${IEPS_MOVE_TAG}' ->> 'allocation_id' = ANY($4::text[])
      GROUP BY 1`;
  const values = [entityId, IEPS_UNCOLLECTED_ROLE, [IEPS_UNCOLLECTED_ROLE, IEPS_DUE_ROLE], [...allocationIds]];
  const r = client ? await client.query<IepsTakenRow>(text, values) : await query<IepsTakenRow>(text, values);
  return r.rows;
}

/**
 * MNE-001-495 · The received IEPS a bill's posted, unreversed entry put on the
 * pending role, and any posted, unreversed entry sourced from that entry (part
 * 4's correction): two hops, as `ivaStillParked` reads the VAT. Debit −
 * credit, in the functional currency (`iepsParkedByBill`); '0' when none.
 */
export async function queryReceivedIepsParkedByBill(
  entityId: string,
  billId: string,
  client?: pg.PoolClient
): Promise<string> {
  const text = `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS ieps_parked
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN account_roles ar ON ar.account_id = l.account_id
                            AND ar.entity_id = je.entity_id AND ar.qualifier IS NULL
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND ar.role = $3
        AND ((je.source_type = 'bill' AND je.source_id = $2)
          OR je.source_id IN (SELECT j2.id FROM journal_entries j2
                               WHERE j2.entity_id = $1 AND j2.source_type = 'bill' AND j2.source_id = $2))`;
  const values = [entityId, billId, RECEIVED_IEPS_PENDING_ROLE];
  const r = client
    ? await client.query<{ ieps_parked: string }>(text, values)
    : await query<{ ieps_parked: string }>(text, values);
  return r.rows[0]?.ieps_parked ?? '0';
}

// ------------------------------------------------------------
// BANK RECONCILIATION AND FEE VAT READS (MNE-001-621, #101)
//
// Two sums the banking services read back from the ledger: the book balance a
// bank reconciliation compares with the statement (`saldoDeLibros`,
// reconciliation-service.ts: `open --baseline` on its transaction client,
// `status` and `run` on the pool, `close` and `approve` on their transaction
// client), and the VAT a bank fee still has parked in 1135 before
// `bank fee post` releases it to 1130 (`releaseFeeVat`, treasury-posting.ts,
// on its transaction client). Each runs on the caller's client when given, so
// a reading inside a transaction still sees what that transaction wrote.
// Neither reads a policy. The fee and release source names are the caller's
// parameters, not imports: importing treasury-posting.ts here would close a
// cycle back to its consumer.
// ------------------------------------------------------------

/**
 * SQL: a bank account's GL line in the account's own currency, debit-positive
 * (`amount`), and the condition that keeps only the lines that count in that
 * currency (`counts`). `line` and `bank` are the aliases of
 * `journal_entry_lines` and `bank_accounts`, `entityParam` the placeholder of
 * the entity id (the functional currency is read in the SQL, as in
 * `bookAmountDueSql`).
 *
 * Decision review #1501 · RCFF art. 33 apartado A fr. IV and apartado B fr.
 * XIV: deposits and withdrawals are reconciled against the bank's statement,
 * and a foreign-currency account's statement is in that currency. Such an
 * account reads its lines' foreign columns in its own currency; a line with no
 * foreign amount in it (the closing revaluation, which moves only the
 * functional book value) is no money the bank moved and is left out. An
 * account in the functional currency reads the functional columns, as before.
 * One expression for the book balance and both book-item readers, so the
 * three never weigh a line differently.
 */
export function bankLineInAccountCurrencySql(
  line: string,
  bank: string,
  entityParam: string
): { amount: string; counts: string } {
  const functional = `(SELECT functional_currency FROM legal_entities WHERE id = ${entityParam})`;
  return {
    amount:
      `CASE WHEN ${bank}.currency_code = ${functional} ` +
      `THEN COALESCE(${line}.debit_amount, 0) - COALESCE(${line}.credit_amount, 0) ` +
      `ELSE COALESCE(${line}.foreign_debit, 0) - COALESCE(${line}.foreign_credit, 0) END`,
    counts: `(${bank}.currency_code = ${functional} OR ${line}.currency_code = ${bank}.currency_code)`,
  };
}

/**
 * The book balance of a bank account up to a date: the posted lines on its
 * GL account, debit-positive and cumulative (not the period's movement, since
 * the bank's balance is cumulative too), closing entries included. In the
 * account's own currency (`bankLineInAccountCurrencySql`, #1501).
 *
 * Both ends are bound to the entity, as in book-items: the link between the
 * bank account and the ledger is `gl_account_id`, and a mis-captured mapping
 * would otherwise turn this sum into a window on another entity's books.
 *
 * COALESCE per side, not over the difference: migration 001 makes
 * `debit_amount` and `credit_amount` mutually exclusive by CHECK, so a credit
 * line has a NULL debit, and `debit − credit` over it is NULL, which SUM
 * skips. An account without posted lines reads as zero; telling that apart
 * from a GL account that is not the entity's is the caller's.
 */
export async function queryBankBookBalanceAsOf(
  entityId: string,
  bankAccountId: string,
  asOf: string,
  client?: pg.PoolClient
): Promise<string> {
  const inAccountCurrency = bankLineInAccountCurrencySql('l', 'ba', '$2');
  const text = `SELECT COALESCE(SUM(${inAccountCurrency.amount}), 0)::text AS balance
                 FROM journal_entry_lines l
                 JOIN journal_entries j ON j.id = l.journal_entry_id
                 JOIN bank_accounts ba ON ba.gl_account_id = l.account_id
                WHERE ba.id = $1 AND ba.entity_id = $2 AND j.entity_id = $2
                  AND j.status = 'posted'
                  AND j.entry_date <= $3::date
                  AND ${inAccountCurrency.counts}`;
  const values = [bankAccountId, entityId, asOf];
  const r = client
    ? await client.query<{ balance: string }>(text, values)
    : await query<{ balance: string }>(text, values);
  return r.rows[0].balance;
}

/**
 * The parameters of `queryFeeVatParked`, in the statement's `$1..$4` order:
 * the entity, the source types whose entries count (the fee and its earlier
 * releases), the movement they are about, and the pending-VAT account (1135).
 * A tuple and not an object, so the consumer keeps the whole list it always
 * bound, which the E1.2 criterion `bank-fee-vat-leaves-1135` reads.
 */
export type FeeVatParkedParams = [entityId: string, sourceTypes: string[], sourceId: string, pendingAccountId: string];

/**
 * What a bank fee movement still has parked on the pending-VAT account: the
 * debit − credit of that account's lines on the posted entries of the given
 * source types for the movement, so the fee's own entry minus what its earlier
 * releases already took out, at the column's four decimals. '0' when no row.
 */
export async function queryFeeVatParked(values: FeeVatParkedParams, client?: pg.PoolClient): Promise<string> {
  const text = `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS parked
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
      WHERE je.entity_id = $1
        AND je.source_type = ANY($2::text[])
        AND je.source_id = $3
        AND je.status = 'posted'
        AND l.account_id = $4`;
  const r = client
    ? await client.query<{ parked: string }>(text, values)
    : await query<{ parked: string }>(text, values);
  return r.rows[0]?.parked ?? '0';
}

// ------------------------------------------------------------
// IVA PAPER BANK FEE AND ISSUED CREDIT NOTE READS (MNE-001-623, #101)
//
// Two statements the IVA workpaper reads once per paper, on its own client:
// the month's bank fee entries with what each moved on 1130 (`feesOfRange`,
// bank-fee-iva.ts, the creditable side), and the month's issued credit notes
// with what each note's entry moved on 2120 and 2125 (`notesOfRange`,
// issued-credit-notes.ts, the charged side). Each sum is a correlated column
// of a statement that reads the document's other figures, and moves with it:
// a read of its own would cost a query per fee or per note. Neither reads a
// policy. The fee and release source names are the caller's parameters, not
// imports: importing treasury-posting.ts here would close a cycle back to it.
// ------------------------------------------------------------

/** The entity's accounts holding one role, as an `IN (…)` subquery bound to `$1`. */
const roleAccountsSql = (role: string): string =>
  `(SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = '${role}')`;

export interface BankFeeVatEntryRow {
  fee_id: string;
  kind: 'release' | 'adjustment';
  entry_id: string;
  entry_number: string;
  entry_date: string;
  mirror_number: string | null;
  mirror_date: string | null;
  /** What the entry moved on the creditable-VAT accounts (1130), debit positive. */
  iva: string;
  /** The movement's standing `bank_fee` entry: its 6310 debit and the IVA it parked in 1135. */
  fee_base: string | null;
  fee_parked: string | null;
}

/**
 * Every fee entry that moves 1130, or whose mirror does, dated in the range
 * (MNE-001-566): the posted `sources.release` entries of `bank fee post` and
 * the posted entries of the entity's fee VAT reconciliation adjustments,
 * each with its posted mirror, what it moved on the creditable-VAT role
 * accounts (1130), and, for a release, its movement's standing
 * `sources.fee` entry's 6310 base and 1135 parked IVA. Scoped by entity
 * throughout; ordered by entry date and number.
 */
export async function queryBankFeeVatEntriesInRange(
  entityId: string,
  from: string,
  through: string,
  sources: { release: string; fee: string },
  client?: pg.PoolClient
): Promise<BankFeeVatEntryRow[]> {
  const text = `WITH fee AS (
       SELECT je.id, 'release'::text AS kind, je.source_id::text AS fee_id
         FROM journal_entries je
        WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_type = $4
       UNION
       SELECT je.id, 'adjustment'::text, ra.id::text
         FROM reconciliation_adjustments ra
         JOIN journal_entries je ON je.entity_id = $1 AND je.status = 'posted'
          AND (je.id = ra.journal_entry_id OR (je.source_type = 'bank_reconciliation' AND je.source_id = ra.id))
        WHERE ra.entity_id = $1 AND ra.tipo = 'iva-comision')
     SELECT f.fee_id, f.kind, je.id::text AS entry_id, je.entry_number, je.entry_date::text AS entry_date,
            m.entry_number AS mirror_number, m.entry_date::text AS mirror_date,
            (SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)
               FROM journal_entry_lines l
              WHERE l.journal_entry_id = je.id AND l.account_id IN ${roleAccountsSql('iva_acreditable')})::text AS iva,
            b.base::text AS fee_base, b.parked::text AS fee_parked
       FROM fee f
       JOIN journal_entries je ON je.id = f.id
       LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1 AND m.status = 'posted'
       LEFT JOIN LATERAL (
         SELECT SUM(l.debit_amount) FILTER (WHERE l.account_id IN ${roleAccountsSql('comision_bancaria')}) AS base,
                SUM(l.debit_amount) FILTER (WHERE l.account_id IN ${roleAccountsSql('iva_pendiente_acreditar')}) AS parked
           FROM journal_entries fe
           JOIN journal_entry_lines l ON l.journal_entry_id = fe.id
          WHERE f.kind = 'release' AND fe.entity_id = $1 AND fe.status = 'posted' AND fe.source_type = $5
            AND fe.source_id = je.source_id AND fe.reversed_by_entry_id IS NULL
       ) b ON true
      WHERE (je.entry_date >= $2::date AND je.entry_date <= $3::date)
         OR (m.entry_date >= $2::date AND m.entry_date <= $3::date)
      ORDER BY je.entry_date, je.entry_number`;
  const values = [entityId, from, through, sources.release, sources.fee];
  const r = client
    ? await client.query<BankFeeVatEntryRow>(text, values)
    : await query<BankFeeVatEntryRow>(text, values);
  return r.rows;
}

export interface IssuedCreditNoteEntryRow {
  id: string;
  credit_note_number: string;
  type: string;
  status: string;
  invoice_id: string | null;
  subtotal: string;
  tax_amount: string;
  total_amount: string;
  entry_id: string;
  entry_number: string;
  entry_date: string;
  mirror_number: string | null;
  mirror_date: string | null;
  /** What the note's entry debited to the charged-VAT accounts (2120), net. */
  iva: string;
  /** What the note's entry debited to the uncollected charged-VAT accounts (2125), net. */
  parked: string;
  invoice_number: string | null;
  invoice_total: string | null;
  invoice_tax: string | null;
  invoice_rate: string | null;
  terms: string | null;
  memo: string | null;
  cfdi_uuid: string | null;
  /** What the invoice still owed on the note's day, before the note; null with no invoice. */
  owed: string | null;
  /** The same, the day before the range and at its end: a receipt undone since makes the invoice owed again. */
  owed_before: string | null;
  owed_end: string | null;
  /** Applied to its own invoice, the day before the range and at its end. */
  own_before: string;
  own_end: string;
  /** Applied to any other invoice. */
  other_before: string;
  other_end: string;
  /** Given back in money (`credit-note refund record`). */
  refunded_before: string;
  refunded_end: string;
}

/**
 * The issued credit notes the IVA paper of the range reads, with their
 * figures, what their entry moved on the charged-VAT (2120) and uncollected
 * charged-VAT (2125) role accounts, and their invoice's (MNE-001-565):
 *
 *   · each one whose posted `credit_note` entry, or its posted mirror, is
 *     dated in the range;
 *   · each earlier one that stands and had something left to give back before
 *     the range or at its end (MNE-001-1308): its VAT may leave the paper in
 *     this range, or still be waiting at the end of it. One settled before
 *     the range and still settled at its end does neither.
 *
 * `zone` dates the applications that state no day. Scoped by entity
 * throughout; ordered by note number.
 */
export async function queryIssuedCreditNoteEntriesInRange(
  entityId: string,
  from: string,
  through: string,
  zone: string,
  client?: pg.PoolClient
): Promise<IssuedCreditNoteEntryRow[]> {
  const dayBefore = '($2::date - 1)';
  const end = '$3::date';
  const standing = (from: string, until: string, day: string) => `${from} <= ${day} AND (${until} IS NULL OR ${until} > ${day})`;
  const applied = (day: string) => standing(noteAppliedOnSql('cna', '$4'), 'cna.unapplied_on', day);
  const refunded = (day: string) => standing('re.entry_date', 'rm.entry_date', day);
  const own = 'cna.invoice_id IS NOT DISTINCT FROM cn.invoice_id';
  // What the invoice owed at the end of a day but for this note: less its receipts, the notes on it before this one, and
  // the other invoices' notes applied to it. One collected on the spot owed nothing.
  const owedOn = (day: string) => `(CASE WHEN ${COLLECTED_ON_THE_SPOT_SQL} THEN 0.0000 ELSE i.total_amount
              - ${collectedAsOfSql(day, '$4')}
              - COALESCE((SELECT SUM(o.total_amount) FROM credit_notes o
                    JOIN journal_entries oe ON oe.id = o.journal_entry_id AND oe.entity_id = $1 AND oe.status = 'posted'
                   WHERE o.entity_id = $1 AND o.invoice_id = i.id AND o.status <> 'void' AND oe.reversed_by_entry_id IS NULL
                     AND (oe.entry_date < je.entry_date OR (oe.entry_date = je.entry_date AND o.credit_note_number < cn.credit_note_number))), 0)
              - COALESCE((SELECT SUM(cna.amount_applied) FROM credit_note_applications cna
                    JOIN credit_notes o ON o.id = cna.credit_note_id AND o.entity_id = $1 AND o.invoice_id IS DISTINCT FROM i.id
                   WHERE cna.invoice_id = i.id AND ${applied(day)}), 0) END)::text`;
  const text = `SELECT cn.id::text, cn.credit_note_number, cn.type, cn.status, cn.invoice_id::text,
            cn.subtotal::text, cn.tax_amount::text, cn.total_amount::text,
            je.id::text AS entry_id, je.entry_number, je.entry_date::text AS entry_date,
            m.entry_number AS mirror_number, m.entry_date::text AS mirror_date,
            (SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)
               FROM journal_entry_lines l
              WHERE l.journal_entry_id = je.id
                AND l.account_id IN (SELECT account_id FROM account_roles
                                      WHERE entity_id = $1 AND role = 'iva_trasladado'))::text AS iva,
            (SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)
               FROM journal_entry_lines l
              WHERE l.journal_entry_id = je.id
                AND l.account_id IN (SELECT account_id FROM account_roles
                                      WHERE entity_id = $1 AND role = 'iva_trasladado_no_cobrado'))::text AS parked,
            i.invoice_number, i.total_amount::text AS invoice_total, i.tax_amount::text AS invoice_tax,
            i.exchange_rate::text AS invoice_rate, i.terms, i.memo, i.cfdi_uuid,
            ${owedOn('je.entry_date')} AS owed, ${owedOn(dayBefore)} AS owed_before, ${owedOn(end)} AS owed_end,
            a.own_before::text, a.own_end::text, a.other_before::text, a.other_end::text,
            r.refunded_before::text, r.refunded_end::text
       FROM credit_notes cn
       JOIN journal_entries je ON je.id = cn.journal_entry_id AND je.entity_id = $1
                              AND je.status = 'posted' AND je.source_type = 'credit_note'
       LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1 AND m.status = 'posted'
       LEFT JOIN invoices i ON i.id = cn.invoice_id AND i.entity_id = $1
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(cna.amount_applied) FILTER (WHERE ${own} AND ${applied(dayBefore)}), 0) AS own_before,
               COALESCE(SUM(cna.amount_applied) FILTER (WHERE ${own} AND ${applied(end)}), 0) AS own_end,
               COALESCE(SUM(cna.amount_applied) FILTER (WHERE NOT (${own}) AND ${applied(dayBefore)}), 0) AS other_before,
               COALESCE(SUM(cna.amount_applied) FILTER (WHERE NOT (${own}) AND ${applied(end)}), 0) AS other_end
          FROM credit_note_applications cna WHERE cna.credit_note_id = cn.id) a
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(re.total_debits) FILTER (WHERE ${refunded(dayBefore)}), 0) AS refunded_before,
               COALESCE(SUM(re.total_debits) FILTER (WHERE ${refunded(end)}), 0) AS refunded_end
          FROM journal_entries re LEFT JOIN journal_entries rm ON rm.id = re.reversed_by_entry_id AND rm.status = 'posted'
         WHERE re.entity_id = $1 AND re.source_type = '${CREDIT_NOTE_REFUND_SOURCE}' AND re.source_id = cn.id AND re.status = 'posted') r
      WHERE cn.entity_id = $1 AND cn.status <> 'draft'
        AND ((je.entry_date >= $2::date AND je.entry_date <= $3::date)
          OR (m.entry_date >= $2::date AND m.entry_date <= $3::date)
          OR (je.entry_date < $2::date AND cn.status <> 'void' AND m.id IS NULL AND cn.type <> 'anticipo'
              AND LEAST(a.own_before + a.other_before + r.refunded_before, a.own_end + a.other_end + r.refunded_end) < cn.total_amount))
      ORDER BY cn.credit_note_number`;
  const values = [entityId, from, through, zone];
  const r = client
    ? await client.query<IssuedCreditNoteEntryRow>(text, values)
    : await query<IssuedCreditNoteEntryRow>(text, values);
  return r.rows;
}

// ------------------------------------------------------------
// GENERAL LEDGER
// ------------------------------------------------------------

export interface LedgerQueryRow {
  account_id: string;
  account_code: string;
  account_name: string;
  journal_entry_id: string;
  entry_number: string;
  entry_date: Date | string;
  entry_type: string;
  entry_description: string | null;
  line_number: number;
  debit_amount: string | null;
  credit_amount: string | null;
  line_description: string | null;
  cost_center_id: string | null;
  project_id: string | null;
  /** MNE-001-1025: the line's foreign origin (NIF B-15), only when asked for (`withOrigin`); null when it has none. */
  currency_code?: string | null;
  foreign_debit?: string | null;
  foreign_credit?: string | null;
  exchange_rate?: string | null;
}

export interface LedgerFilters {
  accountId?: string;
  /** What a person types. Resolved in SQL so no extra round trip is needed. */
  accountCode?: string;
  startDate?: string;
  endDate?: string;
}

function ledgerWhere(entityId: string, filters: LedgerFilters): { where: string; params: unknown[] } {
  let where = "WHERE a.entity_id = $1 AND je.status = 'posted'";
  const params: unknown[] = [entityId];
  let i = 2;
  if (filters.accountId) { where += ` AND a.id = $${i++}`; params.push(filters.accountId); }
  if (filters.accountCode) { where += ` AND a.code = $${i++}`; params.push(filters.accountCode); }
  if (filters.startDate) { where += ` AND je.entry_date >= $${i++}`; params.push(filters.startDate); }
  if (filters.endDate) { where += ` AND je.entry_date <= $${i++}`; params.push(filters.endDate); }
  return { where, params };
}

/** Rows only. The count is a separate call because not every caller pays for it. */
export async function queryLedgerRows(
  entityId: string,
  filters: LedgerFilters & {
    limit: number;
    offset?: number;
    /** MNE-001-1025: also the four FX columns. Opt-in, so the general ledger and the auxiliary keep their shape. */
    withOrigin?: boolean;
  }
): Promise<LedgerQueryRow[]> {
  const { where, params } = ledgerWhere(entityId, filters);
  const i = params.length + 1;
  const origin = filters.withOrigin ? ', jel.currency_code, jel.foreign_debit, jel.foreign_credit, jel.exchange_rate' : '';
  const result = await query<LedgerQueryRow>(
    `SELECT
      a.id as account_id, a.code as account_code, a.name as account_name,
      je.id as journal_entry_id, je.entry_number, je.entry_date, je.entry_type, je.description as entry_description,
      jel.line_number, jel.debit_amount, jel.credit_amount, jel.description as line_description,
      jel.cost_center_id, jel.project_id${origin}
     FROM journal_entry_lines jel
     JOIN journal_entries je ON je.id = jel.journal_entry_id
     JOIN accounts a ON a.id = jel.account_id
     ${where}
     ORDER BY a.code, je.entry_date, je.entry_number, jel.line_number
     LIMIT $${i} OFFSET $${i + 1}`,
    [...params, filters.limit, filters.offset ?? 0]
  );
  return result.rows;
}

export async function countLedgerRows(entityId: string, filters: LedgerFilters): Promise<number> {
  const { where, params } = ledgerWhere(entityId, filters);
  const result = await query<{ count: string }>(
    `SELECT COUNT(*) as count
     FROM journal_entry_lines jel
     JOIN journal_entries je ON je.id = jel.journal_entry_id
     JOIN accounts a ON a.id = jel.account_id
     ${where}`,
    params
  );
  return parseInt(result.rows[0].count, 10);
}

export interface GeneralLedgerReport {
  rows: LedgerQueryRow[];
  /** Movements the filters matched, before limit/offset — the truncation signal. */
  total: number;
  period_debits: string;
  period_credits: string;
}

export async function getGeneralLedger(
  entityId: string,
  filters: LedgerFilters & { limit: number; offset?: number; scale?: number }
): Promise<GeneralLedgerReport> {
  const scale = filters.scale ?? LEDGER_SCALE;
  const total = await countLedgerRows(entityId, filters);
  const rows = await queryLedgerRows(entityId, filters);
  const debits = rows.reduce((s, r) => s.plus(new Decimal(r.debit_amount ?? 0)), new Decimal(0));
  const credits = rows.reduce((s, r) => s.plus(new Decimal(r.credit_amount ?? 0)), new Decimal(0));
  return {
    rows,
    total,
    // Footed over the PAGE, and named so: a general ledger page is a window,
    // not a statement, and pretending otherwise would be the lie.
    period_debits: debits.toFixed(scale),
    period_credits: credits.toFixed(scale),
  };
}

// ------------------------------------------------------------
// AGED RECEIVABLES / PAYABLES
// ------------------------------------------------------------

/**
 * SQL: the book value of a document's open balance in the functional
 * currency. `alias` is the document table's alias, `entityParam` the
 * placeholder of the entity id (the functional currency is read in the SQL).
 *
 * The control account carries an open foreign document at the rate it was
 * born with, because payments book the realised difference against that same
 * rate (MNE-001-112; the why is in fx-revaluation.ts). It lives here so the
 * aging and the reconciliations read one expression.
 *
 * `amountSql` is the balance to weigh: the maintained one unless the caller
 * read the balance of a past day (MNE-001-648), which keeps the same rate.
 */
export function bookAmountDueSql(alias: string, entityParam: string, amountSql = `${alias}.amount_due`): string {
  // MNE-001-862: rounded as the posting is, to the minor unit of the functional
  // currency, and kept at the ledger's scale so the figure prints as before.
  const functional = `(SELECT functional_currency FROM legal_entities WHERE id = ${entityParam})`;
  return (
    `CASE WHEN ${alias}.currency_code IS NULL OR ${alias}.currency_code = ${functional} ` +
    `THEN ${amountSql} ELSE ROUND(${amountSql} * ${alias}.exchange_rate, ${minorUnitDecimalsSql(functional)})::numeric(19,4) END`
  );
}

export interface AgedReceivableRow {
  customer_id: string;
  customer_name: string;
  customer_number: string;
  invoice_id: string;
  invoice_number: string;
  invoice_date: Date | string;
  due_date: Date | string;
  /** The document's currency: `total_amount` and `amount_due` are in it. */
  currency_code: string;
  total_amount: string;
  amount_due: string;
  /** `amount_due` in the functional currency, at the rate the document was posted at (NIF B-15). */
  book_amount_due: string;
  days_overdue: number;
}

export interface AgedPayableRow {
  vendor_id: string;
  vendor_name: string;
  vendor_number: string;
  bill_id: string;
  bill_number: string;
  bill_date: Date | string;
  due_date: Date | string;
  currency_code: string;
  total_amount: string;
  amount_due: string;
  book_amount_due: string;
  days_overdue: number;
}

/** Which order the caller publishes. Both were already in use; neither wins by default. */
export type AgingOrder = 'party' | 'overdue';

export const RECEIVABLE_OPEN_STATUSES = ['sent', 'viewed', 'partially_paid', 'overdue'] as const;
export const PAYABLE_OPEN_STATUSES = ['approved', 'posted', 'partially_paid'] as const;

/**
 * Two readings, and the report says which it gave (`balance_basis`):
 *
 *   CURRENT reads `amount_due` AS IT IS NOW, over the documents open now. The
 *   cutoff only ages the due date: fine for a collections call.
 *
 *   AS OF THE CUTOFF (`reconstruct`, MNE-001-648) reads what each invoice
 *   issued on or before it still owed at the end of that day, by the one
 *   definition `customer show --as-of` binds (`amountDueAsOfSql`), in one
 *   statement. A document voided after the cutoff was a receivable that day
 *   (`voidedAfterSql`). A reversal and a credit-note application are instants,
 *   dated on the entity's calendar (`zona_horaria`, #1504). Payables read the
 *   same way (`queryAgedPayableRows`).
 *
 * MNE-001-647: a row is in its document's currency and says which, and
 * `book_amount_due` is that balance in the functional currency, at the rate
 * the document was posted at, in this same statement. Nothing is revalued.
 */
export async function queryAgedReceivableRows(
  entityId: string,
  opts: { asOfDate: string; order?: AgingOrder; reconstruct?: boolean }
): Promise<AgedReceivableRow[]> {
  const orderBy = opts.order === 'overdue' ? 'days_overdue DESC, c.company_name' : 'c.company_name, i.due_date';
  const columns = `c.id as customer_id, c.company_name as customer_name, c.customer_number,
      i.id as invoice_id, i.invoice_number, i.invoice_date, i.due_date,
      i.currency_code, i.total_amount`;
  if (opts.reconstruct) {
    // OFFSET 0 keeps the balance of the day from being inlined into the
    // filter, the column and the book value: its subqueries run once per invoice.
    const dated = await query<AgedReceivableRow>(
      `SELECT
      ${columns}, d.amount_due,
      ${bookAmountDueSql('i', '$1', 'd.amount_due')} as book_amount_due,
      ($2::date - i.due_date) as days_overdue
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id
    CROSS JOIN LATERAL (SELECT ${amountDueAsOfSql('$2', '$4')} AS amount_due OFFSET 0) d
    WHERE i.entity_id = $1 AND i.invoice_date <= $2::date
      AND (i.status <> ALL($3::text[]) OR (i.status = 'void' AND ${voidedAfterSql('$2')}))
      AND d.amount_due > 0
    ORDER BY ${orderBy}`,
      [entityId, opts.asOfDate, [...NEVER_RECEIVABLE_STATUSES], await zoneForEntity(entityId)]
    );
    return dated.rows;
  }
  const result = await query<AgedReceivableRow>(
    `SELECT
      ${columns}, i.amount_due,
      ${bookAmountDueSql('i', '$1')} as book_amount_due,
      ($2::date - i.due_date) as days_overdue
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id
    WHERE i.entity_id = $1 AND i.status IN ('sent', 'viewed', 'partially_paid', 'overdue')
      AND i.amount_due > 0
    ORDER BY ${orderBy}`,
    [entityId, opts.asOfDate]
  );
  return result.rows;
}

/**
 * The payables twin of `queryAgedReceivableRows`, with the same two readings.
 * AS OF THE CUTOFF (`reconstruct`, MNE-001-649) reads what each bill dated on
 * or before it still owed at the end of that day (`billAmountDueAsOfSql`),
 * and a bill voided after the cutoff at what it owed then, in one statement.
 */
export async function queryAgedPayableRows(
  entityId: string,
  opts: { asOfDate: string; order?: AgingOrder; reconstruct?: boolean }
): Promise<AgedPayableRow[]> {
  const orderBy = opts.order === 'overdue' ? 'days_overdue DESC, v.company_name' : 'v.company_name, b.due_date';
  const columns = `v.id as vendor_id, v.company_name as vendor_name, v.vendor_number,
      b.id as bill_id, b.bill_number, b.bill_date, b.due_date,
      b.currency_code, b.total_amount`;
  if (opts.reconstruct) {
    // OFFSET 0, as for receivables: the balance of the day runs once per bill.
    const dated = await query<AgedPayableRow>(
      `SELECT
      ${columns}, d.amount_due,
      ${bookAmountDueSql('b', '$1', 'd.amount_due')} as book_amount_due,
      ($2::date - b.due_date) as days_overdue
    FROM bills b
    JOIN vendors v ON v.id = b.vendor_id
    CROSS JOIN LATERAL (SELECT ${billAmountDueAsOfSql('$2')} AS amount_due OFFSET 0) d
    WHERE b.entity_id = $1 AND b.bill_date <= $2::date
      AND (b.status <> ALL($3::text[]) OR (b.status = 'void' AND ${voidedAfterSql('$2', 'b')}))
      AND d.amount_due > 0
    ORDER BY ${orderBy}`,
      [entityId, opts.asOfDate, [...NEVER_PAYABLE_STATUSES]]
    );
    return dated.rows;
  }
  const result = await query<AgedPayableRow>(
    `SELECT
      ${columns}, b.amount_due,
      ${bookAmountDueSql('b', '$1')} as book_amount_due,
      ($2::date - b.due_date) as days_overdue
    FROM bills b
    JOIN vendors v ON v.id = b.vendor_id
    WHERE b.entity_id = $1 AND b.status IN ('approved', 'posted', 'partially_paid')
      AND b.amount_due > 0
    ORDER BY ${orderBy}`,
    [entityId, opts.asOfDate]
  );
  return result.rows;
}

export interface AgingReport<Row> {
  entity_id: string;
  as_of_date: string;
  /** Which balances the rows carry: those of `as_of_date`, or today's aged against it. */
  balance_basis: 'as_of_date' | 'current';
  rows: Row[];
  /** Open documents matched, before limit/offset. */
  total: number;
  /** Per currency, over every matched document, never over the page. */
  totals_by_currency: AgingCurrencyTotal[];
  /** Σ book_amount_due: the whole listing in the functional currency. */
  total_book_amount_due: string;
}

export interface AgingCurrencyTotal {
  currency_code: string;
  documents: number;
  /** In `currency_code`. Balances of different currencies are never added. */
  amount_due: string;
  /** In the functional currency. */
  book_amount_due: string;
}

/**
 * The totals of an aged listing (MNE-001-647): what is due in each currency,
 * and the book value of it all in the functional one. One pass over rows
 * already in memory.
 */
export function totalAging(
  rows: Array<Pick<AgedReceivableRow, 'currency_code' | 'amount_due' | 'book_amount_due'>>,
  scale: number = LEDGER_SCALE
): Pick<AgingReport<unknown>, 'totals_by_currency' | 'total_book_amount_due'> {
  const byCurrency = new Map<string, { documents: number; due: Decimal; book: Decimal }>();
  let book = new Decimal(0);
  for (const r of rows) {
    const sum = byCurrency.get(r.currency_code) ?? { documents: 0, due: new Decimal(0), book: new Decimal(0) };
    sum.documents += 1;
    sum.due = sum.due.plus(r.amount_due);
    sum.book = sum.book.plus(r.book_amount_due);
    byCurrency.set(r.currency_code, sum);
    book = book.plus(r.book_amount_due);
  }
  return {
    totals_by_currency: [...byCurrency.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency_code, sum]) => ({
        currency_code,
        documents: sum.documents,
        amount_due: sum.due.toFixed(scale),
        book_amount_due: sum.book.toFixed(scale),
      })),
    total_book_amount_due: book.toFixed(scale),
  };
}

function paginate<T>(rows: T[], limit?: number, offset?: number): T[] {
  const from = offset ?? 0;
  return limit === undefined ? rows.slice(from) : rows.slice(from, from + limit);
}

export interface AgingOptions {
  asOfDate: string;
  order?: AgingOrder;
  limit?: number;
  offset?: number;
  scale?: number;
}

export async function getAgedReceivables(
  entityId: string,
  /** `reconstruct`: read the balances of `asOfDate`; a surface asks for it when its caller stated the date. */
  opts: AgingOptions & { reconstruct?: boolean }
): Promise<AgingReport<AgedReceivableRow>> {
  const all = await queryAgedReceivableRows(entityId, opts);
  return {
    entity_id: entityId,
    as_of_date: opts.asOfDate,
    balance_basis: opts.reconstruct ? 'as_of_date' : 'current',
    rows: paginate(all, opts.limit, opts.offset),
    total: all.length,
    ...totalAging(all, opts.scale),
  };
}

/** The payables aging, and beside it what the vendors owe the entity (MNE-001-898): never netted, so the bills keep tying to accounts payable. */
export interface AgedPayablesReport extends AgingReport<AgedPayableRow> {
  vendor_credits: VendorCreditRow[];
  /** Σ of what is left of them, in the functional currency. */
  total_vendor_credits: string;
}

export async function getAgedPayables(
  entityId: string,
  /** `reconstruct`: read the balances of `asOfDate` (MNE-001-649), as `getAgedReceivables` does. */
  opts: AgingOptions & { reconstruct?: boolean }
): Promise<AgedPayablesReport> {
  const all = await queryAgedPayableRows(entityId, opts);
  const credits = await queryVendorCredits(entityId, opts);
  return {
    entity_id: entityId,
    as_of_date: opts.asOfDate,
    balance_basis: opts.reconstruct ? 'as_of_date' : 'current',
    rows: paginate(all, opts.limit, opts.offset),
    total: all.length,
    vendor_credits: credits,
    total_vendor_credits: totalVendorCredits(credits, opts.scale ?? LEDGER_SCALE),
    ...totalAging(all, opts.scale),
  };
}

// ------------------------------------------------------------
// RECEIVABLE POSTING READS (MNE-001-616, #101)
//
// Two sums the AR posting reads from the ledger before it writes, on the
// caller's transaction client: a reading taken outside the transaction would
// not see the lines it has just written, nor be held by its locks. Neither
// reads a policy, so nothing here leaves the transaction. Each one keeps the
// join to its document table inside the statement: the join decides which
// lines are summed, and taking it out would cost a second query.
// ------------------------------------------------------------

/**
 * The net the invoice's own entry left on one account: the debit its
 * receivable was born with (the sum of its rounded lines, MNE-001-081), read
 * by the tranche that collects a foreign invoice in full (`receivableCredit`,
 * ar-ap-posting.ts) so the receivable ends at exactly zero. The invoice is
 * bound to the entity; its entry is read whatever its status, as it always
 * was. Null when the entry has no line on the account.
 */
export async function queryInvoiceEntryNetOnAccount(
  entityId: string,
  invoiceId: string,
  accountId: string,
  client?: pg.PoolClient
): Promise<string | null> {
  const text = `SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS born
         FROM invoices i
         JOIN journal_entry_lines l ON l.journal_entry_id = i.journal_entry_id
        WHERE i.id = $1 AND i.entity_id = $2 AND l.account_id = $3`;
  const values = [invoiceId, entityId, accountId];
  const r = client
    ? await client.query<{ born: string | null }>(text, values)
    : await query<{ born: string | null }>(text, values);
  return r.rows[0]?.born ?? null;
}

export interface HeldNoteIvaRow {
  payment_id: string;
  payment_number: string;
  invoice_id: string;
  /** What the note's `held_restitution` lines for this receipt took from 2125. */
  iva: string;
  /** The mirror's day, or the cashing's when the mirror is dated before it. */
  day: string;
}

/**
 * Per receipt the bank has cashed, the IVA a reversed credit note took from
 * 2125 on its `held_restitution` lines (`followNoteReversal`, MNE-001-612):
 * the note's entry and its mirror bound to the entity, the receipt completed
 * and cashed, and a live posted cashing entry standing. One statement for
 * the whole note, ordered by receipt number.
 */
export async function queryHeldNoteIvaByCashedReceipt(
  entityId: string,
  entries: { noteEntryId: string; mirrorEntryId: string },
  client?: pg.PoolClient
): Promise<HeldNoteIvaRow[]> {
  const text = `SELECT cp.id::text AS payment_id, cp.payment_number, l.tags -> '${HELD_RESTITUTION_TAG}' ->> 'invoice_id' AS invoice_id,
            SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS iva,
            GREATEST(m.entry_date, cp.check_cashed_date)::text AS day
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.id = $2 AND je.entity_id = $1
       JOIN journal_entries m ON m.id = $3 AND m.entity_id = $1
       JOIN customer_payments cp ON cp.id::text = l.tags -> '${HELD_RESTITUTION_TAG}' ->> 'payment_id' AND cp.entity_id = $1
                                AND cp.status = 'completed' AND cp.check_cashed_tx_id IS NOT NULL
      WHERE l.tags ? '${HELD_RESTITUTION_TAG}'
        -- MNE-001-794: a cashing may post one entry per day, so it is asked for, not joined (a join would sum
        -- the note's lines once per entry), and the day is the bank's, the one every entry of it once carried.
        AND EXISTS (SELECT 1 FROM journal_entries c
                     WHERE c.entity_id = $1 AND c.source_type = 'customer_cheque_cashing' AND c.source_id = cp.id
                       AND c.status = 'posted' AND c.reversed_by_entry_id IS NULL AND c.is_reversal = false)
      GROUP BY cp.id, cp.payment_number, l.tags -> '${HELD_RESTITUTION_TAG}' ->> 'invoice_id', m.entry_date, cp.check_cashed_date
      ORDER BY cp.payment_number`;
  const values = [entityId, entries.noteEntryId, entries.mirrorEntryId];
  const r = client ? await client.query<HeldNoteIvaRow>(text, values) : await query<HeldNoteIvaRow>(text, values);
  return r.rows;
}

// ------------------------------------------------------------
// CUSTOMER ADVANCE READS (MNE-001-624, #101)
//
// The sum `credit-note issue` reads before it posts a note that applies a
// customer advance (`openInvoicedAdvance`, credit-note-service.ts), on the
// issue's own transaction client, after the note and the customer are locked:
// the lock on the customer is what keeps two notes from passing on the same
// advance, so the read stays inside that transaction. It reads the role as
// mapped today, as it always did; a ledger line does not record which role
// chose its account (repointing the role is MNE-001-956's guard). No policy
// is read.
// ------------------------------------------------------------

/**
 * The customer's invoiced advance still open (MNE-001-515): what the own
 * entries of the customer's invoices credited to the customer-advance role,
 * less what the entries of the customer's credit notes debited to it. Each
 * document counts through its own posted, unreversed entry of its own source
 * type; both documents, the entry and the role are bound to the entity. Cash
 * on account and an advance booked by a journal entry name no invoice of the
 * customer, and are left out. The sum as text, credit positive.
 */
export async function queryOpenInvoicedAdvance(
  entityId: string,
  customerId: string,
  client?: pg.PoolClient
): Promise<string> {
  const text = `SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::text AS open
       FROM (
         SELECT journal_entry_id, 'invoice' AS source FROM invoices WHERE entity_id = $1 AND customer_id = $2
         UNION ALL
         SELECT journal_entry_id, 'credit_note' FROM credit_notes WHERE entity_id = $1 AND customer_id = $2
       ) doc
       JOIN journal_entries je ON je.id = doc.journal_entry_id AND je.entity_id = $1
                              AND je.source_type = doc.source
                              AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = $1
                            AND ar.qualifier IS NULL AND ar.role = 'anticipo_clientes'`;
  const values = [entityId, customerId];
  const r = client
    ? await client.query<{ open: string }>(text, values)
    : await query<{ open: string }>(text, values);
  return r.rows[0]?.open ?? '0';
}

// ------------------------------------------------------------
// IVA CASH-BASIS AND OVER-CREDIT READS (MNE-001-619, #101)
//
// Two sums the IVA cash basis reads from the ledger, on the caller's
// transaction client: what an issued invoice's credit notes took from 2125
// (`issuedVatStillParked`, iva-cash-basis.ts), read by the note or the unapply
// that is about to post, and what correction entries already put back in 1135
// for a bill (the over-credit census, vat-overcredit.ts), read again under the
// bill's lock before a correction posts. Neither reads a policy, so nothing
// here leaves the transaction. Each sum is a column of a statement that reads
// the document's other figures, and moves with it: a read of its own would
// cost a query per document, or a second one per run. The sources and roles
// are the callers' parameters, as they always were: importing them here would
// close a cycle back to those modules.
// ------------------------------------------------------------

export interface IssuedInvoiceVatTakenRow {
  /** What the invoice's live collections stored as released from 2125. */
  released: string;
  /** The cash and withholdings of the live collections that stored no release. */
  unknown: string;
  /** Debit-positive net its posted, unreversed credit notes left on the parked-IVA account. */
  notes: string;
  tax: string;
  total: string;
}

/**
 * What an issued invoice's collections and credit notes took from 2125
 * (MNE-001-575): the releases its live allocations stored, the cash of those
 * that stored none (written before MNE-001-459, counted at their pro rata by
 * the caller), and the net its posted, unreversed credit notes left on the
 * entity's parked-IVA role account (`parkedRole`), with the invoice's tax and
 * total. The invoice, the collections and the role are bound to the entity.
 * Undefined when the entity has no such invoice.
 */
export async function queryIssuedInvoiceVatTaken(
  entityId: string,
  invoiceId: string,
  parkedRole: string,
  client?: pg.PoolClient
): Promise<IssuedInvoiceVatTakenRow | undefined> {
  const text = `SELECT COALESCE((SELECT SUM(pa.iva_reclass_amount) FROM payment_allocations pa
                        JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $1
                       WHERE pa.invoice_id = i.id AND pa.unapplied_at IS NULL), 0)::text AS released,
            COALESCE((SELECT SUM(pa.amount_applied + pa.withholding_isr_amount + pa.withholding_iva_amount)
                        FROM payment_allocations pa
                        JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $1
                       WHERE pa.invoice_id = i.id AND pa.unapplied_at IS NULL
                         AND pa.iva_reclass_amount IS NULL), 0)::text AS unknown,
            COALESCE((SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))
                        FROM credit_notes cn
                        JOIN journal_entries je ON je.entity_id = $1 AND je.source_type = 'credit_note'
                                               AND je.source_id = cn.id AND je.status = 'posted'
                                               AND je.reversed_by_entry_id IS NULL
                        JOIN journal_entry_lines l ON l.journal_entry_id = je.id
                        JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = $1
                                             AND ar.role = $3 AND ar.qualifier IS NULL
                       WHERE cn.entity_id = $1 AND cn.invoice_id = i.id), 0)::text AS notes,
            i.tax_amount::text AS tax, i.total_amount::text AS total
       FROM invoices i
      WHERE i.id = $2 AND i.entity_id = $1`;
  const values = [entityId, invoiceId, parkedRole];
  const r = client
    ? await client.query<IssuedInvoiceVatTakenRow>(text, values)
    : await query<IssuedInvoiceVatTakenRow>(text, values);
  return r.rows[0];
}

export interface VatOvercreditBillRow {
  tenant_id: string;
  bill_id: string;
  entity_id: string;
  entity_name: string;
  bill_number: string;
  cfdi_uuid: string | null;
  header: string;
  total: string;
  amount_due: string;
  currency_code: string;
  functional_currency: string | null;
  xml_taxes: string;
  tax_breakdown: unknown;
  has_note: boolean;
  /** Debit-positive net the bill's posted, unreversed corrections left on the pending-VAT account. */
  corrected: string;
  correction_entries: string | null;
  roles: number;
}

/**
 * The bills of the VAT over-credit census (MNE-001-562): per bill made from a
 * received CFDI that transfers a tax other than VAT, of the tenant (one entity
 * and one bill when named), on Mexican books and not void or cancelled, its
 * header and totals, whether a received credit note stands (`noteSource`),
 * what its posted, unreversed corrections (`correctionSource`) put back on the
 * pending-VAT role account (`pendingRole`) and their numbers, and how many of
 * the two roles the correction moves between the entity has.
 *
 * The bill's oldest xml_cfdi pre-registration of its own entity, as migration
 * 328 and the REP linkage read it, and only when its summary lists a transfer
 * that is not VAT: a CFDI with VAT alone and a bill with no CFDI never enter.
 */
export async function queryVatOvercreditBills(
  tenantId: string,
  scope: { entityId: string | null; billId: string | null },
  keys: { noteSource: string; correctionSource: string; pendingRole: string; creditableRole: string },
  client?: pg.PoolClient
): Promise<VatOvercreditBillRow[]> {
  const text = `
SELECT le.tenant_id, b.id AS bill_id, b.entity_id, le.name AS entity_name, b.bill_number, b.cfdi_uuid,
       b.tax_amount::text AS header, b.total_amount::text AS total, b.amount_due::text AS amount_due,
       b.currency_code, le.functional_currency, c.xml_taxes::text AS xml_taxes, c.tax_breakdown,
       EXISTS (SELECT 1 FROM journal_entries n
                WHERE n.entity_id = b.entity_id AND n.source_type = $3 AND n.source_id = b.id
                  AND n.status = 'posted' AND n.reversed_by_entry_id IS NULL) AS has_note,
       COALESCE((SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))
                   FROM journal_entries k
                   JOIN journal_entry_lines l ON l.journal_entry_id = k.id
                   JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = b.entity_id
                                        AND ar.role = $5 AND ar.qualifier IS NULL
                  WHERE k.entity_id = b.entity_id AND k.source_type = $4 AND k.source_id = b.id
                    AND k.status = 'posted' AND k.reversed_by_entry_id IS NULL), 0)::text AS corrected,
       (SELECT string_agg(k.entry_number, ', ' ORDER BY k.entry_date, k.entry_number) FROM journal_entries k
         WHERE k.entity_id = b.entity_id AND k.source_type = $4 AND k.source_id = b.id
           AND k.status = 'posted' AND k.reversed_by_entry_id IS NULL) AS correction_entries,
       (SELECT count(DISTINCT ar.role)::int FROM account_roles ar
         WHERE ar.entity_id = b.entity_id AND ar.qualifier IS NULL AND ar.role IN ($5, $6)) AS roles
  FROM (SELECT DISTINCT ON (p.bill_id) p.bill_id, p.entity_id, p.tax_amount AS xml_taxes, p.tax_breakdown
          FROM pre_registrations p
         WHERE p.source_type = 'xml_cfdi' AND p.bill_id IS NOT NULL
         ORDER BY p.bill_id, p.created_at, p.id) c
  JOIN bills b ON b.id = c.bill_id AND b.entity_id = c.entity_id
  JOIN legal_entities le ON le.id = b.entity_id
 WHERE le.tenant_id = $1
   AND ($2::uuid IS NULL OR le.id = $2::uuid)
   AND ($7::uuid IS NULL OR b.id = $7::uuid)
   AND ${sqlKeepsMexicanBooks('le')}
   AND b.status NOT IN ('void', 'cancelled')
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.tax_breakdown->'traslados') = 'array'
                                                       THEN c.tax_breakdown->'traslados' ELSE '[]'::jsonb END) x
                WHERE lpad(COALESCE(x->>'impuesto', ''), 3, '0') <> '002')
 ORDER BY le.name, b.bill_number, b.id`;
  const values = [
    tenantId, scope.entityId, keys.noteSource, keys.correctionSource, keys.pendingRole, keys.creditableRole, scope.billId,
  ];
  const r = client
    ? await client.query<VatOvercreditBillRow>(text, values)
    : await query<VatOvercreditBillRow>(text, values);
  return r.rows;
}

// ------------------------------------------------------------
// BANK ACCOUNT BOOK BALANCE READS (MNE-001-620, #101)
//
// Two sums bank-account-service.ts reads from the ledger: the book balance
// of each bank account its projection lists (`bank account show` and `list`,
// and the re-read of `create`, `edit` and `set` inside their transaction),
// and the posted lines the remap guard of `bank account set` counts on its
// transaction client. The book balance is a correlated subquery the
// projection composes per row, as `bookAmountDueSql` is: a reader of its own
// would cost a query per listed account, and the projection, whose masked
// columns are that module's control, stays there. Neither reads a policy.
// ------------------------------------------------------------

/**
 * SQL: the lifetime posted balance of one account, debit-positive, closing
 * entries included, as a subquery of one column, which the bank account
 * projection reads by the alias it had there. `accountSql` and `entitySql` are
 * the caller's expressions for the account and the entity the entries belong
 * to (for that projection, `b.gl_account_id` and `b.entity_id`). An account
 * without posted lines reads as zero. With `bankAlias`, the alias of the
 * `bank_accounts` row whose GL account it is, the balance is read in that bank
 * account's currency (`bankLineInAccountCurrencySql`, #1501).
 *
 * COALESCE per side, not over the difference: migration 001 makes
 * `debit_amount` and `credit_amount` mutually exclusive by CHECK, so a credit
 * line has a NULL debit, and `debit − credit` over it is NULL, which SUM
 * skips. Subtracting that way read zero for any account with movements, the
 * worst way to be wrong: it looks like a balance.
 */
export function postedBalanceOnAccountSql(accountSql: string, entitySql: string, bankAlias?: string): string {
  if (bankAlias !== undefined) {
    // #1501: as a bank account's balance, in the account's own currency, the
    // one its statement and `current_balance` are in.
    const inAccountCurrency = bankLineInAccountCurrencySql('l', bankAlias, entitySql);
    return `SELECT COALESCE(SUM(${inAccountCurrency.amount}), 0) AS saldo
        FROM journal_entry_lines l
        JOIN journal_entries j ON j.id = l.journal_entry_id
       WHERE l.account_id = ${accountSql}
         AND j.entity_id = ${entitySql}
         AND j.status = 'posted'
         AND ${inAccountCurrency.counts}`;
  }
  return `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0) AS saldo
        FROM journal_entry_lines l
        JOIN journal_entries j ON j.id = l.journal_entry_id
       WHERE l.account_id = ${accountSql}
         AND j.entity_id = ${entitySql}
         AND j.status = 'posted'`;
}

export interface PostedLinesOnAccountRow {
  /** How many posted lines the account carries. */
  lines: string;
  /** Their debit-positive net, as `postedBalanceOnAccountSql` reads it. */
  balance: string;
}

/**
 * The posted lines of one account and their debit-positive net, closing
 * entries included, bound to the entity the entries belong to: what the
 * remap guard of `bank account set` counts before it moves a bank account to
 * another GL account (`movimientosPosteados`, bank-account-service.ts). Same
 * COALESCE per side as `postedBalanceOnAccountSql`, for the same reason. The
 * two column aliases are English, as new identifiers are; the expressions,
 * joins, predicates and parameters are the ones the guard always read.
 */
export async function queryPostedLinesOnAccount(
  entityId: string,
  accountId: string,
  client?: pg.PoolClient
): Promise<PostedLinesOnAccountRow> {
  const text = `SELECT COUNT(*)::text AS lines,
            COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS balance
       FROM journal_entry_lines l
       JOIN journal_entries j ON j.id = l.journal_entry_id
      WHERE l.account_id = $1 AND j.entity_id = $2 AND j.status = 'posted'`;
  const values = [accountId, entityId];
  const r = client
    ? await client.query<PostedLinesOnAccountRow>(text, values)
    : await query<PostedLinesOnAccountRow>(text, values);
  return r.rows[0];
}

// ------------------------------------------------------------
// FILING WORKPAPER AND PROVISIONAL ISR READS (MNE-001-622, #101)
//
// Three sums the monthly papers read from the ledger, each on the paper's own
// client (the filing workpaper's read-only snapshot, the ISR builder's
// transaction): the entries that move a line's accounts in a range and the
// entries a builder chose, each with what it nets there (filing-workpaper.ts,
// `entriesMoving` and `entriesByIds`), and the ISR withheld per entry and
// account, which `withheldInRange` (provisional-income-tax.ts) classifies.
// The statements are the ones those modules always sent; the empty-list
// guards, the trace's scale and the classification stay with them. None reads
// a policy.
// ------------------------------------------------------------

/** One entry of a paper's trace, with what it nets on the accounts asked for, debit positive. */
export interface EntryNetRow {
  id: string;
  entry_number: string;
  entry_date: string;
  source_type: string | null;
  description: string | null;
  net: string;
}

/**
 * The posted entries that move `accountIds` between two dates, closing
 * entries aside, each with its debit-positive net on those accounts, in date
 * and number order: the filing paper's tie-out and its revenue trace
 * (`entriesMoving`, filing-workpaper.ts). NOTE: journal_entries carries no
 * tenant column; the entity is the boundary, and every builder checks the
 * entity belongs to the tenant before this runs.
 */
export async function queryEntriesMovingAccounts(
  entityId: string,
  accountIds: readonly string[],
  from: string,
  through: string,
  client?: pg.PoolClient
): Promise<EntryNetRow[]> {
  const text = `SELECT je.id, je.entry_number, to_char(je.entry_date, 'YYYY-MM-DD') AS entry_date, je.source_type, je.description,
            SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS net
       FROM journal_entries je
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
      WHERE je.entity_id = $1 AND je.status = 'posted'
        AND je.entry_date >= $2::date AND je.entry_date <= $3::date
        AND l.account_id = ANY($4::uuid[])
        ${predicadoSinCierre()}
      GROUP BY je.id, je.entry_number, je.entry_date, je.source_type, je.description
      ORDER BY je.entry_date, je.entry_number`;
  const values = [entityId, from, through, [...accountIds]];
  const r = client ? await client.query<EntryNetRow>(text, values) : await query<EntryNetRow>(text, values);
  return r.rows;
}

/**
 * Entries of the entity by id, each once, with what it nets on `accountIds`
 * (zero when it has no line there): the entries a builder decided a line
 * rests on (`entriesByIds`, filing-workpaper.ts).
 */
export async function queryEntriesNetOnAccounts(
  entityId: string,
  entryIds: readonly string[],
  accountIds: readonly string[],
  client?: pg.PoolClient
): Promise<EntryNetRow[]> {
  const text = `SELECT je.id, je.entry_number, to_char(je.entry_date, 'YYYY-MM-DD') AS entry_date, je.source_type, je.description,
            COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))
                     FILTER (WHERE l.account_id = ANY($3::uuid[])), 0)::text AS net
       FROM journal_entries je
       LEFT JOIN journal_entry_lines l ON l.journal_entry_id = je.id
      WHERE je.entity_id = $1 AND je.id = ANY($2::uuid[])
      GROUP BY je.id, je.entry_number, je.entry_date, je.source_type, je.description
      ORDER BY je.entry_date, je.entry_number`;
  const values = [entityId, [...new Set(entryIds)], [...accountIds]];
  const r = client ? await client.query<EntryNetRow>(text, values) : await query<EntryNetRow>(text, values);
  return r.rows;
}

/** What one posted entry nets on one withholding account, with what tells a withholding apart. */
export interface WithholdingNetRow {
  entry_id: string;
  source_type: string | null;
  reverses_entry_id: string | null;
  code: string;
  net: string;
}

/**
 * The posted entries on the withholding accounts between two dates, closing
 * entries aside, one row per entry and account code with its debit-positive
 * net: what `withheldInRange` (provisional-income-tax.ts) classifies into the
 * ISR withheld to the entity.
 */
export async function queryWithholdingNetByEntry(
  entityId: string,
  accountIds: readonly string[],
  from: string,
  through: string,
  client?: pg.PoolClient
): Promise<WithholdingNetRow[]> {
  const text = `SELECT je.id AS entry_id, je.source_type, je.reverses_entry_id, a.code,
            SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS net
       FROM journal_entries je
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted'
        AND je.entry_date >= $2::date AND je.entry_date <= $3::date
        AND l.account_id = ANY($4::uuid[])
        ${predicadoSinCierre()}
      GROUP BY je.id, je.source_type, je.reverses_entry_id, a.code
      ORDER BY a.code`;
  const values = [entityId, from, through, accountIds];
  const r = client
    ? await client.query<WithholdingNetRow>(text, values)
    : await query<WithholdingNetRow>(text, values);
  return r.rows;
}

/** MNE-001-914 · What one posted entry of a receipt recorded with an IVA treatment nets on one advance account. */
export interface TreatedAdvanceNetRow {
  account_id: string;
  entry_id: string;
  /** Credit-positive: an advance account is a liability. */
  net: string;
  credit: string;
}

/**
 * MNE-001-914 · The posted entries on the advance accounts between two dates,
 * closing entries aside, whose source (a mirror's, its original's) is one of
 * `sources` on a customer receipt recorded with an IVA treatment: one row per
 * entry and account, with its credit-positive net and its credits alone. What
 * `treatedAdvancesInRange` (provisional-isr-customer-advances.ts) adds to the
 * provisional ISR. The original and the receipt are bound to the entity.
 */
export async function queryTreatedAdvanceNetByEntry(
  entityId: string,
  accountIds: readonly string[],
  sources: readonly string[],
  from: string,
  through: string,
  client?: pg.PoolClient
): Promise<TreatedAdvanceNetRow[]> {
  const text = `SELECT l.account_id, je.id AS entry_id,
            SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0))::text AS net,
            SUM(COALESCE(l.credit_amount, 0))::text AS credit
       FROM journal_entries je
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       LEFT JOIN journal_entries o ON o.id = je.reverses_entry_id AND o.entity_id = $1
       JOIN customer_payments cp ON cp.id = COALESCE(o.source_id, je.source_id) AND cp.entity_id = $1
                                AND cp.advance_factor_type IS NOT NULL
      WHERE je.entity_id = $1 AND je.status = 'posted'
        AND je.entry_date >= $2::date AND je.entry_date <= $3::date
        AND COALESCE(o.source_type, je.source_type) = ANY($5::text[])
        AND l.account_id = ANY($4::uuid[])
        ${predicadoSinCierre()}
      GROUP BY l.account_id, je.id
      ORDER BY je.id`;
  const values = [entityId, from, through, [...accountIds], [...sources]];
  const r = client
    ? await client.query<TreatedAdvanceNetRow>(text, values)
    : await query<TreatedAdvanceNetRow>(text, values);
  return r.rows;
}

// ------------------------------------------------------------
// F01 · AUXILIAR DE CUENTA — saldo inicial → movimientos → final
//
// La forma que pide el XML XC del SAT (Anexo 24): por cuenta y periodo, el
// inicial, cada movimiento y el final.
//
// MNE-001-1302 (#1782) · Both ends come from the ledger, as in the trial
// balance (`conSaldoInicial`). They used to be read from `account_balances`,
// whose beginning only the HARD close of the month before writes: until then
// the view printed 0.00 for an account that held money, and the Código de
// Comercio art. 35 asks for the balance at the end of the period before.
// `inicial_confiable` now says one thing only: whether that figure can still
// change.
// ------------------------------------------------------------

/** The carry of a closed period that does not match the ledger. */
export interface CarryDifference {
  /** The beginning balance the hard close of the month before wrote. */
  carried: string;
  /** What the ledger says, less what was carried. */
  difference: string;
}

/** One account in one period: what it opened with, moved and ended with. */
export interface AccountPeriodBalance {
  fiscal_period_id: string;
  period_number: number;
  period_name: string;
  start_date: string;
  end_date: string;
  period_status: string;
  previous: { period_name: string; status: string } | null;
  beginning: Decimal;
  debits: Decimal;
  credits: Decimal;
  carry_differs: CarryDifference | null;
}

const CLOSED_FOR_GOOD: ReadonlySet<string> = new Set(['hard_close', 'locked']);

/**
 * The balance of an account period by period, opening with everything posted
 * before each one. It is the only reader of that figure for `ledger auxiliary
 * show`, `ledger balance show` and `account balance show`. The report panel's
 * closing criterion does not apply: the movements these views list include the
 * closing entries, so the opening does too.
 *
 * Without a filter, the periods the account moved in or was carried into; with
 * one, the periods asked for, moved or not. The carry is compared only where
 * a hard close wrote it, and only on balance sheet accounts: the close does
 * not carry the others (`carryForwardBalances`).
 */
export async function accountBalancesByPeriod(
  entityId: string,
  accountId: string,
  filter: { periodId?: string; asOf?: string } = {}
): Promise<AccountPeriodBalance[]> {
  const params: unknown[] = [entityId, accountId];
  let which = 'ab.account_id IS NOT NULL';
  if (filter.periodId !== undefined) {
    params.push(filter.periodId);
    which = `fp.id = $${params.length}`;
  }
  if (filter.asOf !== undefined) {
    params.push(filter.asOf);
    const day = `$${params.length}::date`;
    which = `${filter.periodId === undefined ? '' : `${which} AND `}fp.start_date <= ${day} AND fp.end_date >= ${day}`;
  }
  const { rows } = await query<{
    id: string; period_number: number; period_name: string; start_date: string; end_date: string; status: string;
    previous_name: string | null; previous_status: string | null; carries: boolean;
    carried: string; debits: string; credits: string;
  }>(
    `SELECT fp.id, fp.period_number, fp.period_name, fp.status,
            fp.start_date::text AS start_date, fp.end_date::text AS end_date,
            previous.period_name AS previous_name, previous.status AS previous_status,
            a.account_type IN ('asset', 'liability', 'equity',
                               'contra_asset', 'contra_liability', 'contra_equity') AS carries,
            COALESCE(ab.beginning_balance, 0)::text AS carried,
            COALESCE(ab.debit_total, 0)::text AS debits,
            COALESCE(ab.credit_total, 0)::text AS credits
       FROM fiscal_periods fp
       JOIN accounts a ON a.id = $2 AND a.entity_id = $1
       LEFT JOIN account_balances ab ON ab.account_id = a.id AND ab.fiscal_period_id = fp.id
       LEFT JOIN LATERAL (
         SELECT p.period_name, p.status FROM fiscal_periods p
          WHERE p.entity_id = $1 AND (p.start_date, p.period_number) < (fp.start_date, fp.period_number)
          ORDER BY p.start_date DESC, p.period_number DESC LIMIT 1
       ) previous ON true
      WHERE fp.entity_id = $1 AND ${which}
      ORDER BY fp.start_date, fp.period_number`,
    params
  );
  const balances: AccountPeriodBalance[] = [];
  for (const r of rows) {
    const beginning = await ledgerBalanceAt(entityId, accountId, { date: r.start_date, inclusive: false, periodId: r.id });
    const compared = r.carries && r.previous_status !== null && CLOSED_FOR_GOOD.has(r.previous_status);
    balances.push({
      fiscal_period_id: r.id,
      period_number: r.period_number,
      period_name: r.period_name,
      start_date: r.start_date,
      end_date: r.end_date,
      period_status: r.status,
      previous: r.previous_name === null ? null : { period_name: r.previous_name, status: r.previous_status! },
      beginning,
      debits: new Decimal(r.debits),
      credits: new Decimal(r.credits),
      carry_differs: compared && !beginning.equals(r.carried)
        ? { carried: new Decimal(r.carried).toFixed(LEDGER_SCALE), difference: beginning.minus(r.carried).toFixed(LEDGER_SCALE) }
        : null,
    });
  }
  return balances;
}

/** What the ledger says one account held at a cut, closing entries included. */
async function ledgerBalanceAt(
  entityId: string,
  accountId: string,
  cut: { date: string; inclusive: boolean; periodId: string }
): Promise<Decimal> {
  const [row] = await queryAccumulatedBalances(entityId, cut, { ignoreClosingPolicy: true, accountId });
  return new Decimal(row?.balance ?? 0);
}

export interface AuxiliaryView {
  account_code: string;
  account_name: string;
  period_name: string;
  period_status: string;
  inicial: string;
  /** The month before is closed for good, so the opening balance cannot change. */
  inicial_confiable: boolean;
  /** The period before and its status: the one that can still move the opening. */
  periodo_anterior: { period_name: string; status: string } | null;
  movimientos: LedgerQueryRow[];
  /** Movimientos totales del filtro, antes de limit/offset. */
  total_movimientos: number;
  cargos: string;
  abonos: string;
  final: string;
  /** inicial + cargos − abonos, para exhibir cualquier deriva contra account_balances. */
  final_calculado: string;
  /** What the close carried, when it is not what the ledger says; the ledger is what is shown. */
  arrastre_distinto: CarryDifference | null;
}

export async function getAuxiliaryView(
  entityId: string,
  accountCode: string,
  periodName: string,
  opts: { limit?: number; offset?: number } = {}
): Promise<AuxiliaryView> {
  const cuenta = await query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM accounts WHERE entity_id = $1 AND code = $2`,
    [entityId, accountCode]
  );
  if (cuenta.rows.length === 0) throw new NotFoundError('Account', accountCode);

  // The house resolver (#327): uuid, YYYY-MM, or an unambiguous part of the
  // name, refusing an ambiguous one.
  const { id: periodId } = await resolvePeriod(entityId, periodName);
  const accountId = cuenta.rows[0].id;
  const [periodo] = await accountBalancesByPeriod(entityId, accountId, { periodId });
  const final = await ledgerBalanceAt(entityId, accountId, { date: periodo.end_date, inclusive: true, periodId });

  const filtros = {
    accountCode,
    startDate: periodo.start_date,
    endDate: periodo.end_date,
  };
  const total = await countLedgerRows(entityId, filtros);
  const movimientos = await queryLedgerRows(entityId, {
    ...filtros,
    limit: opts.limit ?? total,
    offset: opts.offset,
  });

  // EL INICIAL LO JURA EL PERIODO ANTERIOR, NO EL CONSULTADO: agosto puede estar
  // en cierre duro con julio abierto, y un asiento de julio todavía lo mueve.
  const { previous, beginning, debits, credits } = periodo;
  return {
    account_code: cuenta.rows[0].code,
    account_name: cuenta.rows[0].name,
    period_name: periodo.period_name,
    period_status: periodo.period_status,
    inicial: beginning.toFixed(LEDGER_SCALE),
    inicial_confiable: previous !== null && CLOSED_FOR_GOOD.has(previous.status),
    periodo_anterior: previous,
    movimientos,
    total_movimientos: total,
    cargos: debits.toFixed(LEDGER_SCALE),
    abonos: credits.toFixed(LEDGER_SCALE),
    final: final.toFixed(LEDGER_SCALE),
    final_calculado: beginning.plus(debits).minus(credits).toFixed(LEDGER_SCALE),
    arrastre_distinto: periodo.carry_differs,
  };
}
