import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../database/connection.js';
import { dayOrToday } from '../policy/today.js';
import { libroQueRige, type LibroDeDepreciacion } from './asset-lookup.js';
import { LIVE_ROW } from './depreciation.js';
import { scheduleStartSql } from './tax-months.js';

// ============================================================
// MNE-001-885 part 2 · `asset book diff`: THE TWO BOOKS, PER ASSET.
//
// NIF C-6 depreciates on the useful life and LISR arts. 31-35 deduct at a
// maximum rate; the gap between the two figures is a temporary difference
// under NIF D-4 (see the C-6 row of the NIF manual in src/ai/docs). The
// panel says which book is posted; since part 1 every run also writes the
// other book's row with `is_posted = false` and no entry. This reader puts
// the two side by side, per asset, through a date. It writes nothing.
//
// WHICH ROWS. The governing book counts its LIVE rows (`LIVE_ROW`): what the
// ledger holds, the same predicate as the card and the close box. The other
// book counts its unposted rows over the SAME months, so both columns cover
// one span:
//   · a month the governing book has a live row on;
//   · a month after the governing schedule ended (its last live row is the
//     last of its schedule, by the row's own metadata), where the other book
//     still depreciates and the governing one owes nothing.
// A month whose governing row was reversed and not run again is in neither
// column until the run posts it again. A dead posted row of either book is
// never read.
//
// WHAT IT NAMES INSTEAD OF COMPARING.
//   · missing_months: a month the governing book posted with no row on the
//     other book, before that book's schedule ended. A month run before part
//     1 is one; the next run writes it (part 1's backfill).
//     MNE-001-1354 · Not one before the tax schedule starts: a first month used
//     in part is on the books and is not deducted. When the tax book governs,
//     that month is compared all the same: the ledger owed nothing on it.
//   · locked: an asset with live rows on the book the panel does not post
//     (the panel changed after it posted). The run refuses it (`basisLock`),
//     and a figure for it here would mix the two books.
// An asset disposed of by the date is off both books, and so out.
//
// THE SIGN. difference = tax − book: positive while the deduction runs
// ahead of the book expense. Money as strings, at the cent.
// ============================================================

export interface BookDiffRow {
  asset_id: string;
  asset_number: string;
  asset_name: string;
  /** Months compared: the span both columns cover. */
  months: number;
  book_amount: string;
  tax_amount: string;
  /** tax_amount − book_amount. */
  difference_amount: string;
  /** YYYY-MM: the governing book posted, the other book has no row yet. */
  missing_months: string[];
}

export interface BookDiff {
  as_of: string;
  governing_book: LibroDeDepreciacion;
  base: string;
  base_defined: boolean;
  rows: BookDiffRow[];
  totals: { book_amount: string; tax_amount: string; difference_amount: string };
  /** Asset numbers with live rows on the book the panel does not post. */
  locked: string[];
}

export interface ScheduleRow {
  asset_id: string;
  asset_number: string;
  asset_name: string;
  month: string;
  book: LibroDeDepreciacion;
  posted: boolean;
  expense: string;
  idx: number | null;
  total: number | null;
  /** YYYY-MM: the first month the tax schedule deducts (tax-months.ts). */
  tax_from?: string;
}

/** The month after which a book owes nothing: its latest row, when it is the last of its schedule. */
function endOf(rows: readonly ScheduleRow[]): string | null {
  const last = rows[rows.length - 1];
  if (!last || last.idx === null || last.total === null) return null;
  return last.idx + 1 >= last.total ? last.month : null;
}

const sum = (rows: readonly ScheduleRow[]): Decimal =>
  rows.reduce((s, r) => s.plus(r.expense), new Decimal(0));

/**
 * The rows of both books through a date, by asset and month: live posted rows
 * and unposted ones, never a dead posted row. Scoped by entity in both joins.
 * `assets` reads those assets whatever their status (a sold asset's schedule,
 * MNE-001-1045); without it, an asset disposed of by the date is left out.
 */
export async function scheduleRowsThrough(
  entityId: string,
  through: string,
  opts: { assets?: string[]; client?: pg.PoolClient } = {}
): Promise<ScheduleRow[]> {
  const which = opts.assets
    ? 'fa.id = ANY($3::uuid[])'
    : `NOT (fa.status = 'disposed' AND COALESCE(fa.disposal_date <= $2::date, true))`;
  const sql = `SELECT fa.id AS asset_id, fa.asset_number, fa.asset_name,
            to_char(fp.start_date, 'YYYY-MM') AS month,
            ds.schedule_type AS book, ds.is_posted AS posted,
            ds.depreciation_expense::text AS expense,
            (ds.calculation_metadata->>'indice_calendario')::int AS idx,
            (ds.calculation_metadata->>'periodos_totales')::int AS total,
            to_char(${scheduleStartSql('fa', 'tax')}, 'YYYY-MM') AS tax_from
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $1
       JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id AND fp.entity_id = $1
      WHERE fp.end_date <= $2::date
        AND ds.schedule_type IN ('book', 'tax')
        AND (ds.is_posted = false OR (${LIVE_ROW}))
        AND ${which}
      ORDER BY fa.asset_number COLLATE "C", fa.id, fp.start_date`;
  const params = opts.assets ? [entityId, through, opts.assets] : [entityId, through];
  return (opts.client ? await opts.client.query<ScheduleRow>(sql, params) : await query<ScheduleRow>(sql, params)).rows;
}

/** One asset's two columns, as the header says. */
export interface AssetBooks {
  months: number;
  book: Decimal;
  tax: Decimal;
  /** The rows the tax column counted. */
  taxRows: ScheduleRow[];
  missing: string[];
}

/** `null` when the asset is locked: it has live rows on the book the panel does not post. */
export function booksOf(all: readonly ScheduleRow[], governing: LibroDeDepreciacion): AssetBooks | null {
  if (all.some((x) => x.posted && x.book !== governing)) return null;
  const taxFrom = all[0]?.tax_from ?? '';
  const posted = all.filter((x) => x.posted && x.book === governing);
  // An unposted tax row before that month was written before `asset edit` moved it.
  const other = all.filter((x) => !x.posted && x.book !== governing && (x.book === 'book' || x.month >= taxFrom));
  const postedMonths = new Set(posted.map((x) => x.month));
  const governingEnd = endOf(posted);
  const compared = other.filter(
    (x) => postedMonths.has(x.month) || (governingEnd !== null && x.month > governingEnd) ||
      (governing === 'tax' && x.month < taxFrom)
  );
  const otherMonths = new Set(other.map((x) => x.month));
  const otherEnd = endOf(other);
  const missing = [...postedMonths].filter(
    (m) => !otherMonths.has(m) && !(otherEnd !== null && m > otherEnd) && (governing === 'tax' || m >= taxFrom)
  );
  const months = new Set([...postedMonths, ...compared.map((x) => x.month)]).size;
  const governingSum = sum(posted);
  const otherSum = sum(compared);
  return {
    months,
    book: governing === 'book' ? governingSum : otherSum,
    tax: governing === 'tax' ? governingSum : otherSum,
    taxRows: governing === 'tax' ? posted : compared,
    missing,
  };
}

export async function assetBookDiff(tenantId: string, entityId: string, asOf?: string): Promise<BookDiff> {
  const day = await dayOrToday({ tenantId, entityId }, asOf);
  const panel = await libroQueRige(tenantId, entityId);
  const governing = panel.libro;

  // One read; ordered by asset and month so each asset's rows arrive together
  // and in time.
  const byAsset = new Map<string, ScheduleRow[]>();
  for (const row of await scheduleRowsThrough(entityId, day)) {
    byAsset.set(row.asset_id, [...(byAsset.get(row.asset_id) ?? []), row]);
  }

  const rows: BookDiffRow[] = [];
  const locked: string[] = [];
  const totals = { book: new Decimal(0), tax: new Decimal(0) };
  for (const all of byAsset.values()) {
    const { asset_id, asset_number, asset_name } = all[0];
    const books = booksOf(all, governing);
    if (books === null) {
      locked.push(asset_number);
      continue;
    }
    if (books.months === 0) continue;
    const { book, tax } = books;
    totals.book = totals.book.plus(book);
    totals.tax = totals.tax.plus(tax);
    rows.push({
      asset_id,
      asset_number,
      asset_name,
      months: books.months,
      book_amount: book.toFixed(2),
      tax_amount: tax.toFixed(2),
      difference_amount: tax.minus(book).toFixed(2),
      missing_months: books.missing,
    });
  }

  return {
    as_of: day,
    governing_book: governing,
    base: panel.base,
    base_defined: panel.definida,
    rows,
    totals: {
      book_amount: totals.book.toFixed(2),
      tax_amount: totals.tax.toFixed(2),
      difference_amount: totals.tax.minus(totals.book).toFixed(2),
    },
    locked,
  };
}
