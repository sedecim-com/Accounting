import Decimal from 'decimal.js';
import type pg from 'pg';
import type { KeyedText } from '../../utils/errors.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { libroQueRige } from '../assets/asset-lookup.js';
import { booksOf, scheduleRowsThrough } from '../assets/asset-book-diff.js';
import { completeMonthsBeforeSale, scheduleStartSql } from '../assets/tax-months.js';
import { ASSET_DISPOSAL_MONTH_DEPRECIATION_KEY } from '../assets/asset-dispose.js';
import { factorEntrePeriodos } from './inpc/inpc-service.js';
import { ultimoMesDeLaPrimeraMitad } from './inpc/factor.js';
import { compararPeriodos, formatearPeriodo, sumarMeses, type Periodo } from './inpc/periodo.js';
import type { AssetSaleInRange } from './provisional-isr-asset-sales.js';

// ============================================================
// MNE-001-1045 (#1069) · THE TAX GAIN OR LOSS ON THE SALE OF A FIXED ASSET,
// ONE SCHEDULE PER ASSET SOLD. IT POSTS NOTHING.
//
// `asset dispose --proceeds` books the BOOK result. The tax figure is another
// one (LISR, official text of the Chamber of Deputies, last reform DOF
// 13-11-2026; the NIF manual of src/ai/docs quotes the paragraphs):
//
//   original investment (art. 31: the acquisition cost; a car's capped base)
//   − what the tax book deducted through the last month of use
//   = pending deduction (art. 31, the paragraph on a sale)
//   × update factor: INPC of the last month of the first half of the period
//     of use in the year of the sale over the INPC of the month of
//     acquisition (art. 31, the next two paragraphs; art. 6 fr. II divides
//     the most recent index by the oldest), four decimals, never below 1
//     (CFF art. 17-A, the paragraph on a result below 1)
//   = updated pending deduction
//   proceeds without VAT − updated pending deduction = gain, or a loss when
//   negative (art. 18 fr. IV accumulates the gain).
//
// A PARTIALLY DEDUCTIBLE INVESTMENT IS NOT UPDATED (MNE-001-1353). Its gain, in
// the penultimate paragraph of art. 31, is the price less the deductible
// original amount net of the deductions taken on it; and the sixth paragraph,
// whose deduction of the pending part is the one the factor adjusts, excludes
// it by name (section D-1 of the NIF manual). So a car above the cap has no factor, and needs neither a
// month of use nor an INPC.
//
// WHAT THE TAX BOOK DEDUCTED is its column in `asset book diff`
// (`booksOf`): the live rows when the panel posts the tax book, else the
// unposted rows it writes beside the posted book (MNE-001-885). A month that
// neither book ran was not deducted, so it stays pending.
//
// THE PERIOD OF USE IN THE YEAR OF THE SALE runs from January, or from the
// month the asset started to depreciate, through the last month the panel's
// `asset_disposal_month_depreciation` depreciates before a disposal: the
// month before the sale by default, the month of the sale under
// `through_disposal_month`. The deduction of that year covers those same
// months, so the two figures describe one period; the default, whole months
// only, is also the earlier half and so the smaller factor and the larger
// gain (ADR-0006). A row already in the month of the sale puts that month in.
// MNE-001-1354 · On an asset whose tax schedule counts complete months
// (assets/tax-months.ts), the month of the sale is in neither figure unless it
// was sold on its last day, and the first month is the first one used whole.
//
// IT FAILS CLOSED, naming the reason, instead of guessing (`blocked`):
//   · no_month_of_use: the period has no month;
//   · one_month_of_use: it was acquired in the only month it was used, so the
//     month before, where art. 31 ends the update, precedes the acquisition
//     that starts it (MNE-001-1360);
//   · inpc: an index is missing, or the two are on different bases;
//   · tax_book_locked: the asset has live rows on the book the panel does
//     not post;
//   · tax_rows_missing: the posted book ran a month the tax book has no row
//     for (the next run writes it);
//   · prior_deductions: the asset depreciated before the year of the sale
//     and the tax book holds no row for its first month: what earlier
//     returns deducted is not in this system.
// A CAR UNDER THE CAP OF ART. 36 FR. II (MNE-001-1232) is measured on the
// investment the law lets deduct, `fixed_assets.tax_base`, and not on its cost
// (art. 31, the paragraph on the gain of a partially deductible investment).
// The part above the cap was never deductible, so it lowers no gain.
// Not modelled: the partially deductible investments of art. 36 fr. III, and
// the non-deductible ones whose whole price is the gain.
//
// LAND (MNE-001-887, migration 401) is not deducted, so it follows art. 19
// instead (same text, first paragraph, quoted in the corpus): the
// proceeds less the original investment, which may be updated by the factor
// of the period from the month of acquisition to the month immediately
// before the sale. Nothing deducted, no period of use; the update only lowers
// the gain, so it is always taken. Sold in the month it was bought, the
// factor is 1.
//
// Readers: the provisional ISR paper adds each gain, never a loss, to the
// nominal income (provisional-income-tax.ts); the annual paper
// (MNE-001-850) reads the same schedules, losses included.
// ============================================================

export type AssetSaleBlock =
  | 'no_month_of_use'
  | 'one_month_of_use'
  | 'inpc'
  | 'tax_book_locked'
  | 'tax_rows_missing'
  | 'prior_deductions';

export interface AssetSaleTaxSchedule {
  assetId: string;
  assetNumber: string;
  assetName: string;
  date: string;
  entryNumber: string;
  acquired: string;
  originalInvestment: string;
  deducted: string;
  /** Months the tax column counted. */
  deductedMonths: number;
  pending: string;
  /** YYYY-MM, the period of use in the year of the sale; null with no month. */
  useFrom: string | null;
  useThrough: string | null;
  /** Null while blocked, and on a partially deductible investment: it takes no factor. */
  updateMonth: string | null;
  factor: string | null;
  updated: string | null;
  proceeds: string;
  /** proceeds − updated: a gain positive, a loss negative; null while blocked. */
  result: string | null;
  blocked: AssetSaleBlock | null;
  reason: KeyedText | null;
}

const toCents = (d: Decimal): string => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
const periodOf = (day: string): Periodo => ({ anio: Number(day.slice(0, 4)), mes: Number(day.slice(5, 7)) });

/**
 * The period of use in the year of the sale: from January, or the month the
 * asset started to depreciate, through the month before the sale, or the
 * month of the sale when the panel depreciates it. Null when it has no month.
 */
export function useInYearOfSale(
  sale: string,
  depreciationStart: string,
  throughSaleMonth: boolean
): { from: Periodo; through: Periodo } | null {
  const sold = periodOf(sale);
  const started = periodOf(depreciationStart);
  const january = { anio: sold.anio, mes: 1 };
  const from = compararPeriodos(started, january) > 0 ? started : january;
  const through = throughSaleMonth ? sold : sumarMeses(sold, -1);
  return compararPeriodos(from, through) > 0 ? null : { from, through };
}

/** The pending deduction, updated by the factor (never below 1; null is no update), and the result, at the cent. */
export function settleAssetSale(a: { originalInvestment: string; deducted: string; factor: string | null; proceeds: string }): {
  pending: string;
  updated: string;
  result: string;
} {
  const pending = new Decimal(a.originalInvestment).minus(a.deducted);
  const updated = new Decimal(toCents(pending.times(Decimal.max(a.factor ?? 1, 1))));
  return { pending: toCents(pending), updated: updated.toFixed(2), result: toCents(new Decimal(a.proceeds).minus(updated)) };
}

interface AssetRow {
  id: string;
  acquired: string;
  /** The first month its tax schedule deducts. */
  started: string;
  /** Its tax schedule counts complete months (MNE-001-1354). */
  complete: boolean;
  /** What the law lets deduct: the cost, or a car's capped base (MNE-001-1232). */
  investment: string;
  /** The cap leaves part of the cost out (art. 36 fr. II). */
  partial: boolean;
  land: boolean;
}

/** MNE-001-887 · The sale of land: LISR art. 19, on the whole original investment. */
async function landSale(a: AssetRow, sale: AssetSaleInRange): Promise<AssetSaleTaxSchedule> {
  const acquired = periodOf(a.acquired);
  const before = sumarMeses(periodOf(sale.date), -1);
  const through = compararPeriodos(before, acquired) < 0 ? acquired : before;
  const record: AssetSaleTaxSchedule = {
    assetId: a.id, assetNumber: sale.assetNumber, assetName: sale.assetName, date: sale.date,
    entryNumber: sale.entryNumber, acquired: a.acquired, originalInvestment: toCents(new Decimal(a.investment)),
    deducted: '0.00', deductedMonths: 0, pending: toCents(new Decimal(a.investment)), useFrom: null, useThrough: null,
    updateMonth: formatearPeriodo(through), factor: null, updated: null, proceeds: sale.proceeds, result: null,
    blocked: null, reason: null,
  };
  let factor = '1.0000';
  if (compararPeriodos(through, acquired) > 0) {
    try {
      factor = (await factorEntrePeriodos(acquired, through)).factor;
    } catch (e) {
      const params = { from: formatearPeriodo(acquired), to: formatearPeriodo(through), detail: (e as Error).message };
      return { ...record, blocked: 'inpc', reason: { key: 'filing.workpaper.isr.asset_sale_blocked.inpc', params } };
    }
  }
  return { ...record, ...settleAssetSale({ originalInvestment: a.investment, deducted: '0', factor, proceeds: sale.proceeds }), factor };
}

/** One schedule per sale, read on the caller's client. Writes nothing. */
export async function assetSaleTaxSchedules(
  client: pg.PoolClient,
  ctx: PolicyContext & { entityId: string },
  sales: readonly AssetSaleInRange[]
): Promise<AssetSaleTaxSchedule[]> {
  if (sales.length === 0) return [];
  const { entityId } = ctx;
  const ids = [...new Set(sales.map((s) => s.assetId))];
  const { rows: assets } = await client.query<AssetRow>(
    `SELECT id::text AS id, acquisition_date::text AS acquired, ${scheduleStartSql('fa', 'tax')}::text AS started,
            tags->'depreciacion'->>'tax_start' IS NOT NULL AS complete,
            COALESCE(tax_base, acquisition_cost)::text AS investment,
            COALESCE(tax_base < acquisition_cost, false) AS partial, non_depreciable AS land
       FROM fixed_assets fa WHERE entity_id = $1 AND id = ANY($2::uuid[])`,
    [entityId, ids]
  );
  const asset = new Map(assets.map((a) => [a.id, a]));
  const governing = (await libroQueRige(ctx.tenantId, entityId, client)).libro;
  const throughSaleMonth =
    (await getPolicy(ctx, ASSET_DISPOSAL_MONTH_DEPRECIATION_KEY, client)).value === 'through_disposal_month';

  const out: AssetSaleTaxSchedule[] = [];
  for (const sale of sales) {
    const a = asset.get(sale.assetId) as AssetRow;
    if (a.land) {
      out.push(await landSale(a, sale));
      continue;
    }
    const sold = periodOf(sale.date);
    const monthEnd = new Date(Date.UTC(sold.anio, sold.mes, 0)).toISOString().slice(0, 10);
    const books = booksOf(await scheduleRowsThrough(entityId, monthEnd, { assets: [a.id], client }), governing);
    // A row in the month of the sale means that month was depreciated, and so
    // used, whatever the panel says today.
    const saleMonthRun = books?.taxRows.some((r) => r.month === formatearPeriodo(sold)) ?? false;
    const taxRows = completeMonthsBeforeSale(books?.taxRows ?? [], a.complete ? sale.date : null);
    const saleMonthLeftOut = a.complete && completeMonthsBeforeSale([{ month: formatearPeriodo(sold) }], sale.date).length === 0;
    const use = useInYearOfSale(sale.date, a.started, !saleMonthLeftOut && (throughSaleMonth || saleMonthRun));
    const deducted = taxRows.reduce((s, r) => s.plus(r.expense), new Decimal(0));
    const base: AssetSaleTaxSchedule = {
      assetId: a.id, assetNumber: sale.assetNumber, assetName: sale.assetName, date: sale.date,
      entryNumber: sale.entryNumber, acquired: a.acquired, originalInvestment: toCents(new Decimal(a.investment)),
      deducted: toCents(deducted), deductedMonths: taxRows.length,
      pending: toCents(new Decimal(a.investment).minus(deducted)),
      useFrom: use ? formatearPeriodo(use.from) : null, useThrough: use ? formatearPeriodo(use.through) : null,
      updateMonth: null, factor: null, updated: null, proceeds: sale.proceeds, result: null, blocked: null, reason: null,
    };
    const block = (code: AssetSaleBlock, params: Record<string, string> = {}): void => {
      out.push({ ...base, blocked: code, reason: { key: `filing.workpaper.isr.asset_sale_blocked.${code}`, params } });
    };
    const year = sale.date.slice(0, 4);
    if (books === null) { block('tax_book_locked', { book: governing }); continue; }
    if (books.missing.length > 0) { block('tax_rows_missing', { months: books.missing.join(', ') }); continue; }
    if (a.started.slice(0, 4) < year && !books.taxRows.some((r) => r.idx === 0)) {
      block('prior_deductions', { started: a.started.slice(0, 7), first: books.taxRows[0]?.month ?? '-' });
      continue;
    }
    if (a.partial) {
      out.push({ ...base, ...settleAssetSale({ originalInvestment: a.investment, deducted: deducted.toString(), factor: null, proceeds: sale.proceeds }) });
      continue;
    }
    if (!use) { block('no_month_of_use', { year }); continue; }
    const half = ultimoMesDeLaPrimeraMitad(use.from, use.through).mes;
    const acquired = periodOf(a.acquired);
    if (compararPeriodos(half, acquired) < 0) {
      block('one_month_of_use', { year, month: formatearPeriodo(use.from) });
      continue;
    }
    let factor: string;
    try {
      factor = (await factorEntrePeriodos(acquired, half)).factor;
    } catch (e) {
      block('inpc', { from: formatearPeriodo(acquired), to: formatearPeriodo(half), detail: (e as Error).message });
      continue;
    }
    const settled = settleAssetSale({ originalInvestment: a.investment, deducted: deducted.toString(), factor, proceeds: sale.proceeds });
    out.push({ ...base, ...settled, updateMonth: formatearPeriodo(half), factor });
  }
  return out;
}
