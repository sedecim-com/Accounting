import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { DepreciationMethod } from '../../types/index.js';
import { calculateMACRS, indiceDeCalendario } from './depreciation-math.js';
import { LIVE_ROW, medianocheLocal } from './depreciation.js';

// ============================================================
// MNE-001-989 (#124) · THE MACRS ASSETS ALREADY REGISTERED, AND WHAT THEY
// POSTED AGAINST THE TABLE. A census: it writes nothing.
//
// Before this task every MACRS schedule spread its first percentage over six
// months from the month placed in service, and an asset with no class ran as
// 5-year. What was posted that way stays posted (the task does not correct
// it). This lists, per asset and per tax year, what the live rows posted and
// what Table A-1 gives for the SAME months, so a person sees the difference
// and decides the correction. An asset with no class written has no table to
// compare with: it is named, and its class must be written first.
//
// Two queries per entity: the assets, and their live rows with the fiscal
// year each fell in. Both scoped by entity in the SQL.
// ============================================================

export interface MacrsCensusYear {
  /** The fiscal year, named by the year it ends in. */
  taxYear: number;
  posted: string;
  /** Table A-1 for the months posted in that year; null with no class written. */
  byTable: string | null;
  /** posted − byTable; null with no class written. */
  difference: string | null;
}

export interface MacrsCensusAsset {
  assetId: string;
  assetNumber: string;
  assetName: string;
  status: string;
  macrsClass: string | null;
  inService: string;
  cost: string;
  years: MacrsCensusYear[];
}

export interface MacrsCensus {
  entityId: string;
  assets: MacrsCensusAsset[];
}

const money = (d: Decimal): string => d.toFixed(2);

export async function censusMacrsAssets(entityId: string): Promise<MacrsCensus> {
  const assets = await query<{
    id: string; asset_number: string; asset_name: string; status: string;
    macrs_class: string | null; acquisition_cost: string; in_service: string;
  }>(
    `SELECT id, asset_number, asset_name, status, macrs_class,
            acquisition_cost::text AS acquisition_cost, depreciation_start_date::text AS in_service
       FROM fixed_assets
      WHERE entity_id = $1 AND $2 IN (depreciation_method, book_depreciation_method, tax_depreciation_method)
      ORDER BY asset_number COLLATE "C"`,
    [entityId, DepreciationMethod.MACRS]
  );
  if (assets.rows.length === 0) return { entityId, assets: [] };

  const rows = await query<{
    asset_id: string; expense: string; period_start: string; year_number: number; year_start_month: number;
  }>(
    `SELECT ds.asset_id, ds.depreciation_expense::text AS expense, fp.start_date::text AS period_start,
            fy.year_number, EXTRACT(MONTH FROM fy.end_date + 1)::int AS year_start_month
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $1
       JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id AND fp.entity_id = fa.entity_id
       JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id AND fy.entity_id = fa.entity_id
      WHERE ds.asset_id = ANY($2::uuid[]) AND ${LIVE_ROW}
      ORDER BY fp.start_date`,
    [entityId, assets.rows.map((a) => a.id)]
  );
  const byAsset = new Map<string, typeof rows.rows>();
  for (const r of rows.rows) byAsset.set(r.asset_id, [...(byAsset.get(r.asset_id) ?? []), r]);

  return {
    entityId,
    assets: assets.rows.map((a) => {
      const own = byAsset.get(a.id) ?? [];
      const start = medianocheLocal(a.in_service);
      const table =
        a.macrs_class === null || own.length === 0
          ? null
          : calculateMACRS({
              acquisition_cost: a.acquisition_cost,
              salvage_value: '0',
              useful_life_months: 0,
              depreciation_start_date: start,
              method: DepreciationMethod.MACRS,
              macrs_class: a.macrs_class,
              tax_year_start_month: own[0].year_start_month,
            });
      const years = new Map<number, { posted: Decimal; byTable: Decimal }>();
      for (const r of own) {
        const y = years.get(r.year_number) ?? { posted: new Decimal(0), byTable: new Decimal(0) };
        y.posted = y.posted.plus(r.expense);
        const row = table?.[indiceDeCalendario(start, medianocheLocal(r.period_start))];
        if (row) y.byTable = y.byTable.plus(row.depreciation_expense);
        years.set(r.year_number, y);
      }
      return {
        assetId: a.id,
        assetNumber: a.asset_number,
        assetName: a.asset_name,
        status: a.status,
        macrsClass: a.macrs_class,
        inService: a.in_service,
        cost: money(new Decimal(a.acquisition_cost)),
        years: [...years].map(([taxYear, y]) => ({
          taxYear,
          posted: money(y.posted),
          byTable: table === null ? null : money(y.byTable),
          difference: table === null ? null : money(y.posted.minus(y.byTable)),
        })),
      };
    }),
  };
}
