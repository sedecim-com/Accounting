import type { FixedAsset } from '../../types/index.js';

// ============================================================
// MNE-001-1354 (#1778) · THE FIRST MONTH THE MEXICAN TAX SCHEDULE DEDUCTS.
//
// LISR art. 31, first paragraph (last reform DOF 13-11-2026) deducts by
// the number of complete months of the year in which the asset was used, over
// twelve, and measures the year the use begins by that same rule (section C-6
// of the NIF manual quotes it). A month used in part does not count: in use
// from 20 March, the first month is April; from day 1, March counts. The
// panel's first-month convention rules the books only.
//
// ONE DEFINITION, `firstCompleteMonth`. Registration and `asset edit` write
// its answer in the asset's tags (`tax_start`); every reader of the tax
// schedule takes that day. An asset without it follows its book start: one
// registered before this rule (`asset tax-schedule export` names it, with the
// figure under the rule), or one the LISR does not govern.
// ============================================================

/** The first day of the first month used whole. Used from: the later of its acquisition and its start. */
export function firstCompleteMonth(acquired: string, started: string): string {
  const used = acquired > started ? acquired : started;
  if (used.slice(8, 10) === '01') return used;
  return new Date(Date.UTC(Number(used.slice(0, 4)), Number(used.slice(5, 7)), 1)).toISOString().slice(0, 10);
}

/** The first tax month written on the asset, or null when it follows its book start. */
export function taxStartOf(asset: Pick<FixedAsset, 'tags'>): string | null {
  const written = (asset.tags?.depreciacion as { tax_start?: string | null } | undefined)?.tax_start;
  return written ?? null;
}

/** SQL: the day the asset's schedule starts on a book. `asset` is the alias of `fixed_assets`. */
export function scheduleStartSql(asset: string, book: 'book' | 'tax'): string {
  const started = `${asset}.depreciation_start_date`;
  return book === 'tax' ? `COALESCE((${asset}.tags->'depreciacion'->>'tax_start')::date, ${started})` : started;
}

/**
 * The tax rows without the month the asset was sold in, unless it was sold on
 * its last day: that month was not used whole either. The books may depreciate
 * it (`asset_disposal_month_depreciation`).
 */
export function completeMonthsBeforeSale<R extends { month: string }>(rows: R[], sold: string | null): R[] {
  if (sold === null) return rows;
  const dayAfter = new Date(Date.UTC(Number(sold.slice(0, 4)), Number(sold.slice(5, 7)) - 1, Number(sold.slice(8, 10)) + 1));
  return dayAfter.getUTCDate() === 1 ? rows : rows.filter((r) => r.month !== sold.slice(0, 7));
}
