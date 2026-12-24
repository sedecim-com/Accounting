import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../database/connection.js';
import { queryAccumulatedBalances } from '../reporting/report-service.js';
import { dayOrToday } from '../policy/today.js';

// ============================================================
// MNE-001-886 part 2 (#1069) · `asset reconcile`: THE REGISTER AGAINST ITS
// CONTROL ACCOUNTS, AT A DATE.
//
// NIF C-6 depreciates on the useful life, charging expense and crediting
// accumulated depreciation, a contra-asset (see the C-6 row of the NIF
// manual in src/ai/docs). So the asset register explains two balances of
// the ledger: the cost of what it holds, on each asset account, and the
// accumulated depreciation of the same assets, on each accumulated-
// depreciation account. This reader puts the two side by side, per account,
// and says where they differ. It writes nothing.
//
// THE ACCOUNTS. Those the register posts to: each asset's own asset and
// accumulated-depreciation accounts, and the ones its classes give a new
// asset. A class account with no asset on it still counts: a balance there
// is one the register does not explain (an asset never registered).
//
// THE REGISTER AT THE DATE. An asset is on it from its acquisition date
// until its disposal date (the date of the entry that took it off the
// books, set when that entry was approved). Its accumulated depreciation is
// the opening one it entered with (MNE-001-886 part 1) plus each posted row
// whose entry the ledger held at the date: the entry posted and dated on or
// before it, and not reversed by an entry dated on or before it. That is
// `LIVE_ROW` read at a date instead of today, so a month reversed after the
// date still counts at the date, as the ledger does.
//
// THE LEDGER AT THE DATE. Every posted entry dated on or before it, closing
// entries included (these accounts are balance-sheet accounts, the year's
// closing entry does not touch them).
//
// THE SIGN. Each account in its natural balance: debit for an asset
// account, credit for an accumulated-depreciation one. An account the
// register uses for both (a chart that nets them) is read as an asset
// account, cost less accumulated. difference = ledger − register.
//
// Scoped by entity inside every query. Money at the cent, as strings.
// ============================================================

export type ControlRole = 'cost' | 'accumulated';

export interface RegisterTieRow {
  account_id: string;
  code: string;
  name: string;
  role: ControlRole;
  /** Assets on the register at the date that post to this account. */
  assets: number;
  register: string;
  ledger: string;
  /** ledger − register. */
  difference: string;
}

export interface RegisterTie {
  as_of: string;
  rows: RegisterTieRow[];
  /** Every control account agrees with the register. */
  balanced: boolean;
}

/** What `assets.asset.reconcile.differs` prints of an account: every surface that names one says the same. */
export const tieParams = (r: RegisterTieRow): Record<string, string> => ({
  account: r.code, role: r.role, register: r.register, ledger: r.ledger, difference: r.difference,
});

/** A posted row the ledger held at `$2`: its entry dated by then, and no reversal dated by then. */
const HELD_AT = `ds.is_posted = true AND EXISTS (
        SELECT 1 FROM journal_entries je_o
         WHERE je_o.id = ds.journal_entry_id
           AND je_o.entity_id = fa.entity_id
           AND je_o.status = 'posted'
           AND je_o.entry_date <= $2::date
           AND NOT EXISTS (
                 SELECT 1 FROM journal_entries je_r
                  WHERE je_r.id = je_o.reversed_by_entry_id
                    AND je_r.entity_id = fa.entity_id
                    AND je_r.status = 'posted'
                    AND je_r.entry_date <= $2::date))`;

interface Row {
  account_id: string;
  code: string;
  name: string;
  holds_cost: boolean;
  cost: string;
  accumulated: string;
  assets: string;
}

const REGISTER_BY_ACCOUNT = `
  WITH alive AS (
    SELECT fa.asset_account_id, fa.accumulated_depreciation_account_id, fa.acquisition_cost,
           fa.opening_accumulated_depreciation + COALESCE((
             SELECT SUM(ds.depreciation_expense) FROM depreciation_schedules ds
              WHERE ds.asset_id = fa.id AND ${HELD_AT}), 0) AS accumulated
      FROM fixed_assets fa
     WHERE fa.entity_id = $1
       AND fa.acquisition_date <= $2::date
       AND (fa.disposal_date IS NULL OR fa.disposal_date > $2::date)
  ),
  control AS (
    SELECT fa.asset_account_id AS account_id, true AS holds_cost FROM fixed_assets fa WHERE fa.entity_id = $1
    UNION SELECT fa.accumulated_depreciation_account_id, false FROM fixed_assets fa WHERE fa.entity_id = $1
    UNION SELECT ac.default_asset_account_id, true FROM asset_categories ac
           WHERE ac.entity_id = $1 AND ac.default_asset_account_id IS NOT NULL
    UNION SELECT ac.default_depreciation_account_id, false FROM asset_categories ac
           WHERE ac.entity_id = $1 AND ac.default_depreciation_account_id IS NOT NULL
  )
  SELECT a.id AS account_id, a.code, a.name, bool_or(c.holds_cost) AS holds_cost,
         (SELECT COALESCE(SUM(al.acquisition_cost), 0) FROM alive al WHERE al.asset_account_id = a.id)::text AS cost,
         (SELECT COALESCE(SUM(al.accumulated), 0) FROM alive al
           WHERE al.accumulated_depreciation_account_id = a.id)::text AS accumulated,
         (SELECT COUNT(*) FROM alive al
           WHERE al.asset_account_id = a.id OR al.accumulated_depreciation_account_id = a.id)::text AS assets
    FROM control c
    JOIN accounts a ON a.id = c.account_id AND a.entity_id = $1
   GROUP BY a.id, a.code, a.name
   ORDER BY a.code COLLATE "C"`;

/**
 * The register against its control accounts at `asOf` (today, in the entity's
 * zone, when absent). With `client`, as the caller's transaction sees both.
 */
export async function reconcileAssetRegister(
  tenantId: string,
  entityId: string,
  asOf?: string,
  client?: pg.PoolClient
): Promise<RegisterTie> {
  const date = await dayOrToday({ tenantId, entityId }, asOf);
  const params = [entityId, date];
  const accounts = (await (client ? client.query<Row>(REGISTER_BY_ACCOUNT, params) : query<Row>(REGISTER_BY_ACCOUNT, params))).rows;
  if (accounts.length === 0) return { as_of: date, rows: [], balanced: true };
  const ledger = new Map(
    (await queryAccumulatedBalances(
      entityId,
      { date, inclusive: true },
      { ignoreClosingPolicy: true, accountIds: accounts.map((a) => a.account_id), ...(client ? { client } : {}) }
    )).map((b) => [b.account_id, new Decimal(b.balance)])
  );
  const rows = accounts.map((a): RegisterTieRow => {
    // Debit-positive first, then each account in its natural balance.
    const sign = a.holds_cost ? 1 : -1;
    const register = new Decimal(a.cost).minus(a.accumulated).times(sign);
    const held = (ledger.get(a.account_id) ?? new Decimal(0)).times(sign);
    return {
      account_id: a.account_id,
      code: a.code,
      name: a.name,
      role: a.holds_cost ? 'cost' : 'accumulated',
      assets: Number(a.assets),
      register: register.toFixed(2),
      ledger: held.toFixed(2),
      difference: held.minus(register).toFixed(2),
    };
  });
  return { as_of: date, rows, balanced: rows.every((r) => new Decimal(r.difference).isZero()) };
}
