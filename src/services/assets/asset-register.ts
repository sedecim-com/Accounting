import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { NotFoundError } from '../../utils/errors.js';
import { assetKey } from './asset-edit.js';
import { LIVE_ROW } from './depreciation.js';

// ============================================================
// MNE-001-886 part 1 (#1069) · `asset list` and `asset show`: THE REGISTER,
// AS THE LEDGER HOLDS IT.
//
// NIF C-6 depreciates on the useful life from the day the asset is available
// for use, charging expense and crediting accumulated depreciation (see the
// C-6 row of the NIF manual in src/ai/docs). An asset bought before the entity used
// this system enters with months already depreciated: its opening balance
// carries them (`opening_accumulated_depreciation`, 396). So the accumulated
// depreciation printed is the opening one plus what this system posted, and
// the book value is the cost less both.
//
// WHAT IS POSTED is read from the LIVE rows (`LIVE_ROW`: the ledger still
// backs them), the predicate of the run, the card and the close box: a month
// whose entry was reversed is not counted. Read here, not from the card
// columns, so the figure printed is the ledger's even for a card a reversal
// left behind. Money at the cent, as strings. Scoped by entity in the SQL: an
// asset of another entity is «not found». It writes nothing.
// ============================================================

/** The statuses of 003's CHECK on `fixed_assets.status`. */
export const ASSET_STATUSES = ['active', 'inactive', 'disposed', 'fully_depreciated'] as const;
export type AssetStatusName = (typeof ASSET_STATUSES)[number];

export interface AssetCard {
  id: string;
  asset_number: string;
  asset_name: string;
  category: string;
  status: string;
  acquisition_date: string;
  depreciation_start_date: string;
  useful_life_months: number;
  cost: string;
  salvage: string;
  /** What the asset entered this system with, never posted here. */
  opening_accumulated: string;
  /** The sum of its live depreciation rows. */
  posted_accumulated: string;
  /** opening_accumulated + posted_accumulated. */
  accumulated: string;
  /** cost − accumulated. */
  book_value: string;
  /** The date of its latest live row; null when none. */
  last_depreciation_date: string | null;
}

interface Row {
  id: string;
  asset_number: string;
  asset_name: string;
  category: string;
  status: string;
  acquisition_date: string;
  depreciation_start_date: string;
  useful_life_months: number;
  cost: string;
  salvage: string;
  opening: string;
  posted: string;
  last: string | null;
}

const SELECT = `SELECT fa.id, fa.asset_number, fa.asset_name, ac.name AS category, fa.status,
         fa.acquisition_date::text AS acquisition_date, fa.depreciation_start_date::text AS depreciation_start_date,
         fa.useful_life_months, fa.acquisition_cost::text AS cost, fa.salvage_value::text AS salvage,
         fa.opening_accumulated_depreciation::text AS opening,
         COALESCE(p.posted, 0)::text AS posted, p.last::text AS last
    FROM fixed_assets fa
    JOIN asset_categories ac ON ac.id = fa.category_id AND ac.entity_id = fa.entity_id
    LEFT JOIN LATERAL (
      SELECT SUM(ds.depreciation_expense) AS posted, MAX(ds.depreciation_date) AS last
        FROM depreciation_schedules ds
       WHERE ds.asset_id = fa.id AND ${LIVE_ROW}
    ) p ON true
   WHERE fa.entity_id = $1`;

function cardOf(r: Row): AssetCard {
  const opening = new Decimal(r.opening);
  const accumulated = opening.plus(r.posted);
  return {
    id: r.id,
    asset_number: r.asset_number,
    asset_name: r.asset_name,
    category: r.category,
    status: r.status,
    acquisition_date: r.acquisition_date,
    depreciation_start_date: r.depreciation_start_date,
    useful_life_months: r.useful_life_months,
    cost: new Decimal(r.cost).toFixed(2),
    salvage: new Decimal(r.salvage).toFixed(2),
    opening_accumulated: opening.toFixed(2),
    posted_accumulated: new Decimal(r.posted).toFixed(2),
    accumulated: accumulated.toFixed(2),
    book_value: new Decimal(r.cost).minus(accumulated).toFixed(2),
    last_depreciation_date: r.last,
  };
}

/** The entity's assets, by number; only those in `status` when given. */
export async function listAssets(entityId: string, opts: { status?: AssetStatusName } = {}): Promise<AssetCard[]> {
  const r = await query<Row>(
    `${SELECT} AND ($2::text IS NULL OR fa.status = $2) ORDER BY fa.asset_number COLLATE "C", fa.id`,
    [entityId, opts.status ?? null]
  );
  return r.rows.map(cardOf);
}

/** One asset of the entity, by its number in the register or its id. */
export async function showAsset(entityId: string, ref: string): Promise<AssetCard> {
  const key = ref.trim();
  const r = await query<Row>(`${SELECT} AND fa.${assetKey(key)} = $2`, [entityId, key]);
  if (!r.rows[0]) throw new NotFoundError('Asset', key);
  return cardOf(r.rows[0]);
}
