import Decimal from 'decimal.js';
import { query, withTransaction } from '../../database/connection.js';
import { isRealCalendarDate } from '../../utils/calendar-date.js';
import { ValidationError } from '../../utils/errors.js';
import { queryAccumulatedBalances } from '../reporting/report-service.js';
import { showInventoryItem } from './item-service.js';
import { itemBalancesAt, type InventoryScope } from './movement-ledger.js';
import { standingAllowances, type StandingAllowance } from './nrv-link.js';
import { inventoryAccountsAt, shownSide, type InventoryAccountSide } from './reconcile.js';

// ============================================================
// MNE-001-1215 (#1464, part 14 of 14) · THE THREE REPORTS OF THE ENGINE, READ
// FROM ITS MOVEMENTS
//
// The card of an item, the valuation at a date and the cost of sales by item
// and period (plan of #1464, comment 7653987993, §7). All three read what the
// movements posted, never the caches of the item and never a new replay, so
// they say what the ledger says; reads only.
//
// A CORRECTION COUNTS ON ITS OWN DAY. A re-costing row is dated where its entry
// is: in the period of the movement it corrects, or in the first open one when
// that period was closed (plan v2, comment 7654736663, §3). The card SHOWS it
// under the movement it corrects, but what it says was held after each row, the
// valuation and the cost of sales take it from its own date: March does not
// change because of a draft approved in April. A difference that still waits as
// a draft is in none of the three; `inventory reconcile` names it.
//
// THE NORM, as the corpus states it (the owner's answer 9 of 12 Dec 2026).
// NIF C-4, its summary in the registry manual under src/ai/docs: a sale debits
// cost of sales and credits inventory, and inventory is carried at the lower of
// cost and net realizable value. IAS 2, in the corpus manual on non-financial
// assets: the write-down may stand on an allowance, so the valuation prints the
// cost, the allowance and what is left.
// ============================================================

/** One row of a card. Amounts and units as strings; what does not apply is null. */
export type CardRow = {
  /** The order of entry: what `corrects` names, and the number of a lot. */
  number: string;
  date: string;
  kind: string;
  /** A re-costing: the number of the movement it corrects, printed above it. */
  corrects: string | null;
  /** Only for an item sold by its lots: the lot the row took from. */
  lot?: string | null;
  document: string | null;
  entry: string | null;
  units_in: string | null;
  units_out: string | null;
  unit_cost: string | null;
  value: string;
  /** What the item held after this row, by the row's own date. Null for a movement outside the range, shown for its correction. */
  units_held: string | null;
  value_held: string | null;
};

export type InventoryCard = {
  item: string;
  name: string;
  formula: string;
  since: string | null;
  until: string | null;
  opening: { units: string; value: string };
  rows: CardRow[];
  closing: { units: string; value: string };
};

function assertRange(since?: string, until?: string): void {
  for (const date of [since, until]) {
    if (date !== undefined && !isRealCalendarDate(date)) throw new ValidationError({ key: 'inventory.reconcile.date_invalid', params: { date } });
  }
  if (since && until && since > until) throw new ValidationError({ key: 'inventory.report.range_inverted', params: { since, until } });
}

/** `inventory card show <code>`: the movements dated in the range, each re-costing row under the movement it corrects. */
export async function showInventoryCard(scope: InventoryScope, code: string, range: { since?: string; until?: string } = {}): Promise<InventoryCard> {
  assertRange(range.since, range.until);
  const item = await showInventoryItem(scope, code);
  // A reversal shows the document of what it takes back; an id names one row of one table.
  const { rows } = await query<Omit<CardRow, 'corrects' | 'lot'> & { id: string; corrects_id: string | null; lot_id: string | null; units_held: string; value_held: string }>(
    `SELECT m.id, m.corrects_movement_id AS corrects_id, m.lot_movement_id AS lot_id, m.seq::text AS number, m.movement_date::text AS date, m.kind,
            COALESCE(b.bill_number, inv.invoice_number, cn.credit_note_number) AS document, e.entry_number AS entry,
            CASE WHEN m.quantity > 0 THEN m.quantity::numeric(19,4)::text END AS units_in,
            CASE WHEN m.quantity < 0 THEN (-m.quantity)::numeric(19,4)::text END AS units_out,
            m.unit_cost::numeric(19,4)::text AS unit_cost, m.value::numeric(19,2)::text AS value,
            (SUM(m.quantity) OVER held)::numeric(19,4)::text AS units_held, (SUM(m.value) OVER held)::numeric(19,2)::text AS value_held
       FROM inventory_movements m
       LEFT JOIN inventory_movements r ON r.id = m.reverses_movement_id AND r.item_id = m.item_id
       LEFT JOIN journal_entries e ON e.id = m.journal_entry_id AND e.entity_id = m.entity_id
       LEFT JOIN bill_lines bl ON bl.id = COALESCE(m.source_id, r.source_id)
       LEFT JOIN bills b ON b.id = bl.bill_id AND b.entity_id = m.entity_id
       LEFT JOIN invoice_lines il ON il.id = COALESCE(m.source_id, r.source_id)
       LEFT JOIN invoices inv ON inv.id = il.invoice_id AND inv.entity_id = m.entity_id
       LEFT JOIN credit_note_returns cr ON cr.id = COALESCE(m.source_id, r.source_id) AND cr.entity_id = m.entity_id
       LEFT JOIN credit_notes cn ON cn.id = cr.credit_note_id AND cn.entity_id = m.entity_id
      WHERE m.item_id = $1 AND m.entity_id = $2 AND m.tenant_id = $3
     WINDOW held AS (ORDER BY m.movement_date, m.seq)
      ORDER BY m.movement_date, m.seq`,
    [item.id, scope.entityId, scope.tenantId]
  );
  const inRange = (r: { date: string }) => (!range.since || r.date >= range.since) && (!range.until || r.date <= range.until);
  const heldBy = (kept: (r: { date: string }) => boolean) => {
    const last = rows.filter(kept).at(-1);
    return { units: last?.units_held ?? '0.0000', value: last?.value_held ?? '0.00' };
  };
  const numbers = new Map(rows.map((r) => [r.id, r.number]));
  const shown = (row: (typeof rows)[number]): CardRow => {
    const { id: _id, corrects_id, lot_id, number, date, kind, units_held, value_held, ...rest } = row;
    const counts = inRange(row);
    return {
      number, date, kind, corrects: corrects_id && numbers.get(corrects_id)!,
      ...(item.formula === 'specific_identification' ? { lot: lot_id && numbers.get(lot_id)! } : {}),
      ...rest, units_held: counts ? units_held : null, value_held: counts ? value_held : null,
    };
  };
  const corrections = new Map<string, typeof rows>();
  for (const r of rows.filter((x) => x.corrects_id && inRange(x))) corrections.set(r.corrects_id!, [...(corrections.get(r.corrects_id!) ?? []), r]);
  return {
    item: item.code, name: item.name, formula: item.formula, since: range.since ?? null, until: range.until ?? null,
    opening: heldBy((r) => range.since !== undefined && r.date < range.since),
    rows: rows
      .filter((r) => !r.corrects_id && (inRange(r) || corrections.has(r.id)))
      .flatMap((r) => [r, ...(corrections.get(r.id) ?? [])])
      .map(shown),
    closing: heldBy((r) => !range.until || r.date <= range.until),
  };
}

export type ValuedItem = {
  item: string;
  name: string;
  formula: string;
  quantity: string;
  /** Null while the units are below zero or none. */
  unit_cost: string | null;
  /** What the inventory account carries for it. */
  value: string;
  /** The write-down that stands on the allowance account. */
  allowance: string;
  net: string;
};

export type InventoryValuation = {
  as_of: string;
  /** False: the entity keeps no items, or had not loaded them by that day (reconcile.ts). */
  applies: boolean;
  items: ValuedItem[];
  value: string;
  allowance: string;
  net: string;
  /** The inventory accounts against these items, as `inventory reconcile` reads them. */
  accounts: InventoryAccountSide[];
  /** The allowance accounts against the captures; empty when no write-down stands on one. */
  allowance_accounts: InventoryAccountSide[];
};

/** `inventory valuation show`: what each item is worth at the end of `asOf`. Items with nothing held and nothing written down are left out. */
export async function valueInventory(scope: InventoryScope, asOf: string): Promise<InventoryValuation> {
  assertRange(asOf);
  return withTransaction(async (client) => {
    const accounts = await inventoryAccountsAt(client, scope, asOf);
    const allowances = accounts.length > 0 ? await standingAllowances(client, scope, { asOf }) : new Map<string, StandingAllowance>();
    const items = (accounts.length > 0 ? await itemBalancesAt(client, scope, asOf) : [])
      .map((i): ValuedItem => {
        const allowance = new Decimal(allowances.get(i.id)?.amount ?? 0);
        const [quantity, value] = [new Decimal(i.quantity), new Decimal(i.value)];
        return {
          item: i.item, name: i.name, formula: i.formula, quantity: i.quantity,
          unit_cost: quantity.gt(0) ? value.div(quantity).toFixed(4) : null,
          value: i.value, allowance: allowance.toFixed(2), net: value.minus(allowance).toFixed(2),
        };
      })
      .filter((i) => [i.quantity, i.value, i.allowance].some((n) => !new Decimal(n).isZero()));
    const total = (column: 'value' | 'allowance' | 'net') => items.reduce((s, i) => s.plus(i[column]), new Decimal(0)).toFixed(2);

    const standing = [...allowances.values()].filter((a) => a.account !== null);
    const { rows: carried } = await client.query<{ id: string; code: string; name: string }>(
      'SELECT id, code, name FROM accounts WHERE entity_id = $1 AND code = ANY($2::text[]) ORDER BY code COLLATE "C"',
      [scope.entityId, standing.map((a) => a.account)]
    );
    // An allowance is a credit balance: shown as a positive figure, as the items show it.
    const credit = new Map((carried.length === 0 ? [] : await queryAccumulatedBalances(
      scope.entityId, { date: asOf, inclusive: true }, { ignoreClosingPolicy: true, accountIds: carried.map((a) => a.id), client }
    )).map((b) => [b.account_id, new Decimal(0).minus(b.balance)]));
    return {
      as_of: asOf, applies: accounts.length > 0, items, value: total('value'), allowance: total('allowance'), net: total('net'),
      accounts: accounts.map(shownSide),
      allowance_accounts: carried.map((a) => {
        const control = credit.get(a.id) ?? new Decimal(0);
        const subledger = standing.filter((s) => s.account === a.code).reduce((s, x) => s.plus(x.amount), new Decimal(0));
        return shownSide({ ...a, opened: null, control, subledger, difference: control.minus(subledger) });
      }),
    };
  });
}

/** What an item cost in a period: a cost is positive, and what was given back is negative. */
export type CostOfSalesRow = {
  period: string | null;
  item: string;
  name: string;
  /** Units sold, less those returned and those of voided invoices. */
  units: string;
  sold: string;
  /** Units a credit note brought back, less those of notes reversed afterwards. */
  returned: string;
  /** Invoices voided. */
  voided: string;
  /** What a later document corrected, on the day of its entry. */
  recosted: string;
  cost_of_sales: string;
};

/**
 * `inventory cost-of-sales show`: by fiscal period and item, over the movements
 * dated in the range. It is what the engine's own entries left on the items'
 * cost-of-sales accounts: `invoice_cost`, `credit_note_cost`, their mirrors, and
 * the re-costing, the one of a count's shortage included, which posts there too.
 * The shortage itself and a write-down are not a cost of sales.
 */
export async function costOfSales(scope: InventoryScope, range: { since: string; until: string }): Promise<CostOfSalesRow[]> {
  assertRange(range.since, range.until);
  const cost = (which: string) => `COALESCE(-SUM(m.value) FILTER (WHERE ${which}), 0)::numeric(19,2)::text`;
  return (await query<CostOfSalesRow>(
    `SELECT p.period_name AS period, i.item_code AS item, i.item_name AS name,
            (-SUM(m.quantity))::numeric(19,4)::text AS units,
            ${cost("m.kind = 'sale'")} AS sold,
            ${cost("m.kind = 'sale_return' OR r.kind = 'sale_return'")} AS returned,
            ${cost("r.kind = 'sale'")} AS voided,
            ${cost("m.kind = 'recost'")} AS recosted,
            ${cost('true')} AS cost_of_sales
       FROM inventory_movements m
       JOIN inventory_items i ON i.id = m.item_id AND i.entity_id = m.entity_id
       LEFT JOIN inventory_movements r ON r.id = m.reverses_movement_id AND r.item_id = m.item_id
       LEFT JOIN LATERAL (SELECT f.id, f.period_name, f.start_date, f.period_number FROM fiscal_periods f
                           WHERE f.entity_id = m.entity_id AND m.movement_date BETWEEN f.start_date AND f.end_date
                           ORDER BY f.start_date, f.period_number LIMIT 1) p ON true
      WHERE m.entity_id = $1 AND m.tenant_id = $2 AND m.movement_date BETWEEN $3::date AND $4::date
        AND (m.kind IN ('sale', 'sale_return', 'recost') OR r.kind IN ('sale', 'sale_return'))
      GROUP BY p.id, p.period_name, p.start_date, p.period_number, i.id
      ORDER BY p.start_date, p.period_number, i.item_code COLLATE "C"`,
    [scope.entityId, scope.tenantId, range.since, range.until]
  )).rows;
}
