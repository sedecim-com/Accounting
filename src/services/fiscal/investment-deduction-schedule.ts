import Decimal from 'decimal.js';
import { query, withTransaction } from '../../database/connection.js';
import { AccountingError, ValidationError, type KeyedText } from '../../utils/errors.js';
import { libroQueRige } from '../assets/asset-lookup.js';
import { booksOf, scheduleRowsThrough, type ScheduleRow } from '../assets/asset-book-diff.js';
import { stratumOfEntity } from '../assets/asset-service.js';
import { calculateDepreciation, inputOnBase, taxBasesStarted, type InvestmentBase } from '../assets/depreciation.js';
import { completeMonthsBeforeSale, firstCompleteMonth, scheduleStartSql } from '../assets/tax-months.js';
import { DepreciationMethod, type FixedAsset } from '../../types/index.js';
import { factorEntrePeriodos } from './inpc/inpc-service.js';
import { ultimoMesDeLaPrimeraMitad } from './inpc/factor.js';
import {
  compararPeriodos,
  exigirPeriodo,
  formatearPeriodo,
  periodosEntre,
  sumarMeses,
  type Periodo,
} from './inpc/periodo.js';

// ============================================================
// MNE-001-917 (#1069) · THE YEAR'S DEDUCTION OF INVESTMENTS, UPDATED BY THE
// INPC (LISR art. 31), ONE ROW PER ASSET. IT POSTS NOTHING AND CHANGES
// NEITHER CALENDAR.
//
//   what the tax calendar deducted in the year
//   × update factor: INPC of the last month of the first half of the period
//     of use in the year over the INPC of the month of acquisition (art. 31;
//     art. 6 fr. II divides the most recent index by the oldest)
//   = updated deduction, at the cent
//
// The paragraphs are quoted, with their source, in the NIF manual that the
// agent reads (src/ai/docs, section C-6).
//
// THE DEDUCTION is the tax column of `asset book diff` (`booksOf`) over the
// months of the year: posted or not, as the panel's book says. The car cap of
// art. 36 fr. II is already in it (MNE-001-916).
//
// THE PERIOD OF USE is the months that calendar deducted in the year. In the
// year the deduction ends, art. 31 measures it by months, as an irregular
// year, so the period ends with the deduction and not in December: that is
// the earlier half.
//
// THE MONTHS ARE THE COMPLETE MONTHS OF USE (MNE-001-1354, assets/tax-months.ts):
// a month in which the asset was put in use, or sold, part way does not count.
// An asset registered before that rule keeps the months it was run with, and
// its row carries, beside them, the months and the deduction of the year under
// the rule when they differ (`complete_months`): shown, never applied.
//
// A FACTOR BELOW 1 IS SHOWN AND NOT APPLIED: the applied one is 1 (CFF
// art. 17-A, the paragraph on a result below 1).
//
// AN ASSET SOLD OR DISPOSED OF IN THE YEAR brings its months of use here;
// what was left to deduct is the sale's schedule (asset-sale-tax-schedule.ts,
// MNE-001-1045), so the two never count the same month.
//
// IT FAILS CLOSED, asset by asset, naming the reason (`blocked`), and the
// total leaves that asset out:
//   · tax_book_locked: live rows on the book the panel does not post;
//   · months_missing: a month of the year the tax calendar owes has no row;
//   · one_month_of_use: it was acquired in the only month it was used, so the
//     month before, where art. 31 ends the update, precedes the acquisition
//     that starts it (MNE-001-1360); used later, one month is updated;
//   · inpc: an index is missing, or the two are on different bases.
// ============================================================

export type DeductionBlock = 'tax_book_locked' | 'months_missing' | 'one_month_of_use' | 'inpc';

export interface InvestmentDeduction {
  asset_id: string;
  asset_number: string;
  asset_name: string;
  acquired: string;
  /** What the tax rate applies to: the cost, or a car's capped base. */
  deductible_investment: string;
  months: number;
  /** YYYY-MM; null when the year has no month to count. */
  use_from: string | null;
  use_through: string | null;
  /** The deduction the tax calendar holds for the year, before updating. */
  deduction: string;
  /** Only on an asset registered before the complete-months rule, when the rule gives another figure. */
  complete_months: number | null;
  complete_months_deduction: string | null;
  /** The month of acquisition and its index. */
  oldest_month: string;
  oldest_index: string | null;
  /** The last month of the first half of the period of use, and its index. */
  latest_month: string | null;
  latest_index: string | null;
  index_base: string | null;
  /** The quotient at four decimals, as it comes out, below 1 included. */
  factor: string | null;
  factor_applied: string | null;
  updated_deduction: string | null;
  blocked: DeductionBlock | null;
  reason: KeyedText | null;
}

export interface InvestmentDeductionSchedule {
  year: number;
  rows: InvestmentDeduction[];
  /** Of the assets computed; the blocked ones are in neither figure. */
  totals: { deduction: string; updated_deduction: string };
  blocked: number;
}

const toCents = (d: Decimal.Value): string => new Decimal(d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
const monthOf = (day: string): Periodo => exigirPeriodo(day.slice(0, 7));

/** The deduction times the factor, never below 1, at the cent. */
export function updateDeduction(deduction: string, factor: string): { applied: string; updated: string } {
  const applied = Decimal.max(factor, 1);
  return { applied: applied.toFixed(4), updated: toCents(applied.times(deduction)) };
}

/**
 * The months of the year the tax calendar owes: from January, or the month it
 * starts, through December, or the month its schedule ends. An asset that
 * left use (`stopped`) owes none after its last row. Null: none in the year.
 */
export function monthsOwed(
  year: number,
  started: string,
  taxRows: readonly Pick<ScheduleRow, 'month' | 'idx' | 'total'>[],
  stopped: boolean
): { from: Periodo; through: Periodo } | null {
  const earliest = (a: Periodo, b: Periodo): Periodo => (compararPeriodos(a, b) < 0 ? a : b);
  const start = monthOf(started);
  const january = { anio: year, mes: 1 };
  const from = compararPeriodos(start, january) > 0 ? start : january;
  let through: Periodo = { anio: year, mes: 12 };
  const last = taxRows[taxRows.length - 1];
  if (last && last.idx !== null && last.total !== null) {
    through = earliest(through, sumarMeses(exigirPeriodo(last.month), last.total - 1 - last.idx));
  }
  if (stopped) {
    if (!last) return null;
    through = earliest(through, exigirPeriodo(last.month));
  }
  return compararPeriodos(from, through) > 0 ? null : { from, through };
}

interface AssetRow {
  id: string;
  asset_number: string;
  asset_name: string;
  acquired: string;
  started: string;
  investment: string;
  stopped: boolean;
  complete: boolean;
  sold: string | null;
}

/**
 * The year under the complete-months rule, for an asset registered before it:
 * the same tax schedule, started on the first month used whole, through the
 * last month held (or through December when the old schedule ended in the year).
 */
function underTheRule(
  asset: FixedAsset,
  a: AssetRow,
  year: number,
  taxRows: readonly ScheduleRow[],
  started: InvestmentBase | undefined
): { months: number; deduction: string } {
  const moved = { ...asset, tags: { depreciacion: { tax_start: firstCompleteMonth(a.acquired, a.started) } } };
  // The first-month convention and the tax year's start decide nothing on this schedule.
  const input = inputOnBase(moved, 'tasa_lisr', { base: 'tasa_lisr', baseDefinida: true, convencion: 'mes_completo', convencionDefinida: true }, 1, started);
  const last = taxRows[taxRows.length - 1];
  const ended = !a.stopped && last.idx !== null && last.total !== null && last.idx + 1 >= last.total;
  const months = calculateDepreciation(input).map((r) => ({
    month: formatearPeriodo({ anio: r.period_start_date.getFullYear(), mes: r.period_start_date.getMonth() + 1 }),
    expense: r.depreciation_expense,
  }));
  const counted = completeMonthsBeforeSale(months, a.sold)
    .filter((r) => r.month.startsWith(`${year}-`) && (ended || r.month <= last.month) && !new Decimal(r.expense).isZero());
  return { months: counted.length, deduction: toCents(counted.reduce((s, r) => s.plus(r.expense), new Decimal(0))) };
}

export async function investmentDeductionSchedule(
  tenantId: string,
  entityId: string,
  year: number,
  opts: { base?: string } = {}
): Promise<InvestmentDeductionSchedule> {
  const yearEnd = `${year}-12-31`;
  const read = await withTransaction(async (client) => {
    if ((await stratumOfEntity(client, entityId)).stratum !== 'MX') {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.tax_schedule_not_mexican' }, 'entity');
    }
    const { rows: assets } = await client.query<AssetRow>(
      `SELECT id::text AS id, asset_number, asset_name, acquisition_date::text AS acquired,
              ${scheduleStartSql('fa', 'tax')}::text AS started, COALESCE(tax_base, acquisition_cost)::text AS investment,
              (status = 'inactive' OR (status = 'disposed' AND COALESCE(disposal_date <= $2::date, true))) AS stopped,
              tags->'depreciacion'->>'tax_start' IS NOT NULL AS complete,
              CASE WHEN status = 'disposed' THEN disposal_date::text END AS sold
         FROM fixed_assets fa
        WHERE entity_id = $1 AND depreciation_start_date <= $2::date AND NOT non_depreciable
        ORDER BY asset_number COLLATE "C", id`,
      [entityId, yearEnd]
    );
    const governing = (await libroQueRige(tenantId, entityId, client)).libro;
    const rows = await scheduleRowsThrough(entityId, yearEnd, { assets: assets.map((a) => a.id), client });
    return { assets, governing, rows };
  });

  const byAsset = new Map<string, ScheduleRow[]>();
  for (const row of read.rows) byAsset.set(row.asset_id, [...(byAsset.get(row.asset_id) ?? []), row]);

  // Registered before the rule, and used from the middle of a month.
  const older = read.assets.filter((a) => !a.complete && firstCompleteMonth(a.acquired, a.started).slice(0, 7) !== a.started.slice(0, 7));
  const cards = older.length === 0 ? [] : (await query<FixedAsset>(
    'SELECT * FROM fixed_assets WHERE entity_id = $1 AND id = ANY($2::uuid[]) AND tax_depreciation_method IS DISTINCT FROM $3',
    [entityId, older.map((a) => a.id), DepreciationMethod.MACRS]
  )).rows;
  const cardOf = new Map(cards.map((c) => [c.id, c]));
  const startedBases = cards.length === 0 ? new Map<string, InvestmentBase>() : await taxBasesStarted(entityId);

  const out: InvestmentDeduction[] = [];
  for (const a of read.assets) {
    const all = byAsset.get(a.id) ?? [];
    const books = booksOf(all, read.governing);
    const taxRows = completeMonthsBeforeSale(books?.taxRows ?? [], a.complete ? a.sold : null);
    const inYear = taxRows.filter((r) => r.month.startsWith(`${year}-`));
    // A locked asset has no tax column: its tax rows still say when the schedule ends.
    const seen = books ? taxRows : all.map((r) => (r.book === 'tax' ? r : { ...r, idx: null, total: null }));
    const owed = monthsOwed(year, a.started, seen, a.stopped);
    // Nothing owed and nothing deducted in the year: the asset is not in it.
    if (inYear.length === 0 && owed === null) continue;

    const acquired = monthOf(a.acquired);
    const deduction = toCents(inYear.reduce((s, r) => s.plus(r.expense), new Decimal(0)));
    const row: InvestmentDeduction = {
      asset_id: a.id, asset_number: a.asset_number, asset_name: a.asset_name, acquired: a.acquired,
      deductible_investment: toCents(a.investment), months: inYear.length,
      use_from: inYear[0]?.month ?? null, use_through: inYear[inYear.length - 1]?.month ?? null, deduction,
      complete_months: null, complete_months_deduction: null,
      oldest_month: formatearPeriodo(acquired), oldest_index: null, latest_month: null, latest_index: null,
      index_base: null, factor: null, factor_applied: null, updated_deduction: null, blocked: null, reason: null,
    };
    out.push(row);
    const card = cardOf.get(a.id);
    if (card && inYear.length > 0) {
      const rule = underTheRule(card, a, year, taxRows, startedBases.get(a.id));
      if (rule.months !== row.months || rule.deduction !== deduction) {
        Object.assign(row, { complete_months: rule.months, complete_months_deduction: rule.deduction });
      }
    }
    const block = (code: DeductionBlock, params: Record<string, string | number> = {}): void => {
      row.blocked = code;
      row.reason = { key: `assets.tax_schedule.blocked.${code}`, params };
    };

    if (books === null) { block('tax_book_locked', { book: read.governing }); continue; }
    const held = new Set(inYear.map((r) => r.month));
    const missing = owed ? periodosEntre(owed.from, owed.through).map(formatearPeriodo).filter((m) => !held.has(m)) : [];
    if (missing.length > 0) { block('months_missing', { count: missing.length, months: missing.join(', ') }); continue; }

    const from = exigirPeriodo(inYear[0].month);
    const through = exigirPeriodo(inYear[inYear.length - 1].month);
    const half = ultimoMesDeLaPrimeraMitad(from, through).mes;
    if (compararPeriodos(half, acquired) < 0) { block('one_month_of_use', { month: inYear[0].month }); continue; }
    row.latest_month = formatearPeriodo(half);
    try {
      const f = await factorEntrePeriodos(acquired, half, { base: opts.base });
      const { applied, updated } = updateDeduction(deduction, f.factor);
      Object.assign(row, {
        oldest_index: f.antiguo.valor, latest_index: f.reciente.valor, index_base: f.base,
        factor: f.factor, factor_applied: applied, updated_deduction: updated,
      });
    } catch (e) {
      // Only the refusals of the INPC service; a failed read is not a missing index.
      if (!(e instanceof AccountingError)) throw e;
      block('inpc', { from: row.oldest_month, to: row.latest_month, detail: e.message });
    }
  }

  const computed = out.filter((r) => r.blocked === null);
  const total = (pick: (r: InvestmentDeduction) => string | null): string =>
    toCents(computed.reduce((s, r) => s.plus(pick(r) ?? 0), new Decimal(0)));
  return {
    year,
    rows: out,
    totals: { deduction: total((r) => r.deduction), updated_deduction: total((r) => r.updated_deduction) },
    blocked: out.length - computed.length,
  };
}
