import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { AccountingError, ValidationError, type KeyedText } from '../../utils/errors.js';
import { libroQueRige } from '../assets/asset-lookup.js';
import { booksOf, scheduleRowsThrough, type ScheduleRow } from '../assets/asset-book-diff.js';
import { stratumOfEntity } from '../assets/asset-service.js';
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
//   · one_month_of_use: the half of one month falls outside it, and
//     factor.ts refuses to choose;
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
              depreciation_start_date::text AS started, COALESCE(tax_base, acquisition_cost)::text AS investment,
              (status = 'inactive' OR (status = 'disposed' AND COALESCE(disposal_date <= $2::date, true))) AS stopped
         FROM fixed_assets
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

  const out: InvestmentDeduction[] = [];
  for (const a of read.assets) {
    const all = byAsset.get(a.id) ?? [];
    const books = booksOf(all, read.governing);
    const inYear = (books?.taxRows ?? []).filter((r) => r.month.startsWith(`${year}-`));
    // A locked asset has no tax column: its tax rows still say when the schedule ends.
    const seen = books ? books.taxRows : all.map((r) => (r.book === 'tax' ? r : { ...r, idx: null, total: null }));
    const owed = monthsOwed(year, a.started, seen, a.stopped);
    // Nothing owed and nothing deducted in the year: the asset is not in it.
    if (inYear.length === 0 && owed === null) continue;

    const acquired = monthOf(a.acquired);
    const deduction = toCents(inYear.reduce((s, r) => s.plus(r.expense), new Decimal(0)));
    const row: InvestmentDeduction = {
      asset_id: a.id, asset_number: a.asset_number, asset_name: a.asset_name, acquired: a.acquired,
      deductible_investment: toCents(a.investment), months: inYear.length,
      use_from: inYear[0]?.month ?? null, use_through: inYear[inYear.length - 1]?.month ?? null, deduction,
      oldest_month: formatearPeriodo(acquired), oldest_index: null, latest_month: null, latest_index: null,
      index_base: null, factor: null, factor_applied: null, updated_deduction: null, blocked: null, reason: null,
    };
    out.push(row);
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
    if (compararPeriodos(from, through) === 0) { block('one_month_of_use', { month: inYear[0].month }); continue; }
    const half = ultimoMesDeLaPrimeraMitad(from, through).mes;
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
