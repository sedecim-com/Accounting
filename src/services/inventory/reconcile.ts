import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import type { DraftPayload } from '../../ai/draft-service.js';
import { isRealCalendarDate, toCalendarDate } from '../../utils/calendar-date.js';
import { ValidationError } from '../../utils/errors.js';
import { getPolicy } from '../policy/policy-service.js';
import { queryAccumulatedBalances, queryEntryMovementsOnAccount } from '../reporting/report-service.js';
import { INVENTORY_COUNT_PRODUCER } from './count-link.js';
import { replayItem, type InventoryCostFormula } from './costing.js';
import { INVENTORY_POLICY_KEY, PERPETUAL } from './item-service.js';
import { INVENTORY_RECOST_PRODUCER, itemBalancesAt, loadMovements, type InventoryScope } from './movement-ledger.js';
import { INVENTORY_NRV_PRODUCER } from './nrv-link.js';

// ============================================================
// MNE-001-1214 (#1464, part 13 of 14) · THE INVENTORY SUBLEDGER AGAINST ITS
// CONTROL ACCOUNT, AT A DATE
//
// Control: what the ledger holds on the inventory accounts of the items (1140)
// at the end of a day. Subledger: the value of every movement dated by then.
// `inventory reconcile` prints both, and the close box
// `inventory-subledger-delta` reads them here too (period-close.ts), so the
// two can never disagree (plan of #1464, comment 7653987993, §7 and case H).
//
// WHERE A DIFFERENCE COMES FROM. A movement names the entry that posted its
// value, so the difference is, to the cent, the sum of three things:
//   · an entry whose amount on the account is not the value of the movements
//     that name it: a hand entry, a bill line sent to the account without
//     `inventory receipt record`, or an entry dated on the other side of the cut;
//   · the opening. `inventory opening record` posts nothing, so the units it
//     loads are compared with what the entries up to the first of them left;
//   · a movement with a value and no entry.
//
// WHAT ELSE IT NAMES, which may move neither side: the drafts of the engine
// that wait for a person, since a re-costing one says the cost of sales is not
// final; each sale still without a cost; and an item whose kept totals are
// not those of its movements.
//
// WHO IT READS. An entity that adopted the engine: perpetual inventories in the
// panel and at least one item. Any other has only its account, and its
// year-end count is MNE-001-884's. A day before the opening is not read either:
// the units were not in the subledger yet. The allowance of a write-down (1149)
// has its own account and is part of neither side.
// ============================================================

/** A part of `control − subledger`, signed. The causes of an account add up to its difference. */
export type InventoryCause = {
  cause: 'entry' | 'opening' | 'movement';
  account: string;
  /** The entry, or the item of a movement; null for the opening. */
  reference: string | null;
  date: string;
  amount: string;
  description: string | null;
};

export type InventoryAccountSide = { account: string; name: string; control: string; subledger: string; difference: string };

export type InventoryReconciliation = {
  as_of: string;
  /** False: the entity keeps no items, or had not loaded them by that day. Nothing below is read. */
  applies: boolean;
  accounts: InventoryAccountSide[];
  control: string;
  subledger: string;
  /** control − subledger. */
  difference: string;
  balanced: boolean;
  /** Only when an account does not agree; the largest first. */
  causes: InventoryCause[];
  /** Causes past the first MAX_CAUSES. */
  causes_omitted: number;
  waiting: Array<{ draft: string; proposes: 'recost' | 'count' | 'net_realizable_value'; item: string; date: string; amount: string }>;
  uncosted: Array<{ item: string; invoice: string | null; date: string; quantity: string }>;
  stale_items: Array<{ item: string; quantity: string; value: string; movements_quantity: string; movements_value: string }>;
};

const MAX_CAUSES = 200;

const ZERO = new Decimal(0);
const sum = (values: readonly Decimal[]): Decimal => values.reduce((s, v) => s.plus(v), ZERO);

/** Whether the entity keeps items at all: perpetual inventories, and at least one item. */
async function keepsInventoryItems(scope: InventoryScope, client: pg.PoolClient): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM inventory_items i JOIN legal_entities le ON le.id = i.entity_id AND le.tenant_id = $2 WHERE i.entity_id = $1 LIMIT 1`,
    [scope.entityId, scope.tenantId]
  );
  return rows.length > 0 && (await getPolicy(scope, INVENTORY_POLICY_KEY, client)).value === PERPETUAL;
}

interface AccountSide {
  id: string;
  code: string;
  name: string;
  /** The first opening on the account. */
  opened: string | null;
  control: Decimal;
  subledger: Decimal;
  difference: Decimal;
}

export const shownSide = (s: AccountSide): InventoryAccountSide => ({
  account: s.code, name: s.name, control: s.control.toFixed(2), subledger: s.subledger.toFixed(2), difference: s.difference.toFixed(2),
});

/**
 * Each inventory account of the items, the ledger against the movements, at the
 * end of `asOf`. None for an entity that keeps no items, or before it loaded them.
 */
export async function inventoryAccountsAt(client: pg.PoolClient, scope: InventoryScope, asOf: string): Promise<AccountSide[]> {
  if (!(await keepsInventoryItems(scope, client))) return [];
  const accounts = new Map<string, { id: string; code: string; name: string; subledger: Decimal; opened: string | null; moved: boolean }>();
  for (const i of await itemBalancesAt(client, scope, asOf)) {
    const a = accounts.get(i.account_id) ?? { id: i.account_id, code: i.account, name: i.account_name, subledger: ZERO, opened: null, moved: false };
    accounts.set(i.account_id, {
      ...a, subledger: a.subledger.plus(i.value), moved: a.moved || i.moved,
      opened: a.opened === null || (i.opened !== null && i.opened < a.opened) ? i.opened : a.opened,
    });
  }
  // Before its opening an account's units were not in the subledger yet: that day is not this check's.
  const read = [...accounts.values()].filter((a) => a.moved || a.opened === null).sort((a, b) => (a.code < b.code ? -1 : 1));
  if (read.length === 0) return [];
  const balances = new Map((await queryAccumulatedBalances(
    scope.entityId, { date: asOf, inclusive: true }, { ignoreClosingPolicy: true, accountIds: read.map((a) => a.id), client }
  )).map((b) => [b.account_id, b.balance]));
  return read.map((a) => {
    const control = new Decimal(balances.get(a.id) ?? 0);
    return { ...a, control, difference: control.minus(a.subledger).toDecimalPlaces(2) };
  });
}

/** Both sides at the end of `asOf`, and what a person looks at when they differ. Reads only. */
export async function reconcileInventory(scope: InventoryScope, asOf: string): Promise<InventoryReconciliation> {
  if (!isRealCalendarDate(asOf)) throw new ValidationError({ key: 'inventory.reconcile.date_invalid', params: { date: asOf } }, 'asOf');
  return withTransaction(async (client) => {
    const nothing: InventoryReconciliation = {
      as_of: asOf, applies: false, accounts: [], control: '0.00', subledger: '0.00', difference: '0.00', balanced: true,
      causes: [], causes_omitted: 0, waiting: [], uncosted: [], stale_items: [],
    };
    const sides = await inventoryAccountsAt(client, scope, asOf);
    if (sides.length === 0) return nothing;
    const causes: InventoryCause[] = [];
    for (const side of sides) {
      if (!side.difference.isZero()) causes.push(...(await causesOn(client, scope, side, asOf)));
    }
    causes.sort((a, b) => new Decimal(b.amount).abs().cmp(new Decimal(a.amount).abs()));

    const control = sum(sides.map((s) => s.control));
    const subledger = sum(sides.map((s) => s.subledger));
    return {
      as_of: asOf,
      applies: true,
      accounts: sides.map(shownSide),
      control: control.toFixed(2),
      subledger: subledger.toFixed(2),
      difference: control.minus(subledger).toFixed(2),
      balanced: sides.every((s) => s.difference.isZero()),
      causes: causes.slice(0, MAX_CAUSES),
      causes_omitted: Math.max(0, causes.length - MAX_CAUSES),
      waiting: await waitingDrafts(client, scope, asOf),
      uncosted: await uncostedSales(client, scope, asOf),
      stale_items: await staleItems(client, scope),
    };
  });
}

/** The parts of one account's difference: entry by entry, the opening, and the movements no entry posted. */
async function causesOn(
  client: pg.PoolClient,
  scope: InventoryScope,
  account: { id: string; code: string; opened: string | null },
  asOf: string
): Promise<InventoryCause[]> {
  const { rows: moved } = await client.query<{ entry: string | null; kind: string; item: string; date: string; value: string }>(
    `SELECT m.journal_entry_id::text AS entry, m.kind, i.item_code AS item, m.movement_date::text AS date, SUM(m.value)::text AS value
       FROM inventory_movements m JOIN inventory_items i ON i.id = m.item_id AND i.entity_id = m.entity_id
      WHERE m.entity_id = $1 AND m.tenant_id = $2 AND i.inventory_account_id = $3 AND m.movement_date <= $4::date
      GROUP BY 1, 2, 3, 4`,
    [scope.entityId, scope.tenantId, account.id, asOf]
  );
  const named = new Map<string, Decimal>();
  let loaded = ZERO;
  const causes: InventoryCause[] = [];
  for (const m of moved) {
    if (m.entry) named.set(m.entry, (named.get(m.entry) ?? ZERO).plus(m.value));
    else if (m.kind === 'opening') loaded = loaded.plus(m.value);
    else if (!new Decimal(m.value).isZero()) {
      causes.push({
        cause: 'movement', account: account.code, reference: m.item, date: m.date, amount: new Decimal(m.value).neg().toFixed(2), description: m.kind,
      });
    }
  }

  let before = ZERO;
  for (const e of await queryEntryMovementsOnAccount(scope.entityId, account.id, { asOf, client })) {
    const apart = new Decimal(e.amount).minus(named.get(e.journal_entry_id) ?? 0);
    named.delete(e.journal_entry_id);
    if (apart.isZero()) continue;
    const date = toCalendarDate(e.entry_date);
    if (account.opened !== null && date <= account.opened) before = before.plus(apart);
    else causes.push({ cause: 'entry', account: account.code, reference: e.entry_number, date, amount: apart.toFixed(2), description: e.description });
  }
  // What is left was posted after the cut, or is not posted: the movement counts and its entry does not.
  if (named.size > 0) {
    const { rows } = await client.query<{ id: string; number: string; date: string; description: string | null }>(
      `SELECT id::text AS id, entry_number AS number, entry_date::text AS date, description FROM journal_entries WHERE entity_id = $1 AND id = ANY($2::uuid[])`,
      [scope.entityId, [...named.keys()]]
    );
    for (const e of rows) {
      const value = named.get(e.id)!;
      if (!value.isZero()) {
        causes.push({ cause: 'entry', account: account.code, reference: e.number, date: e.date, amount: value.neg().toFixed(2), description: e.description });
      }
    }
  }
  if (account.opened !== null && !before.equals(loaded)) {
    causes.push({ cause: 'opening', account: account.code, reference: null, date: account.opened, amount: before.minus(loaded).toFixed(2), description: null });
  }
  return causes;
}

/** The engine's drafts nobody reviewed. A re-costing one is named whatever its day: it corrects movements that came before it. */
async function waitingDrafts(client: pg.PoolClient, scope: InventoryScope, asOf: string): Promise<InventoryReconciliation['waiting']> {
  const proposes: Record<string, InventoryReconciliation['waiting'][number]['proposes']> = {
    [INVENTORY_RECOST_PRODUCER]: 'recost', [INVENTORY_COUNT_PRODUCER]: 'count', [INVENTORY_NRV_PRODUCER]: 'net_realizable_value',
  };
  const { rows } = await client.query<{ id: string; model: string; item: string; payload: DraftPayload }>(
    `SELECT d.id::text AS id, d.ai_model AS model, i.item_code AS item, d.payload
       FROM ai_drafts d
       JOIN inventory_items i ON i.entity_id = d.entity_id AND i.id::text = split_part(d.payload->>'reference', ':', 2)
      WHERE d.entity_id = $1 AND d.tenant_id = $5 AND d.status = 'pending_review' AND d.ai_model = ANY($2::text[])
        AND (d.ai_model = $3 OR d.payload->>'entry_date' <= $4)
      ORDER BY d.payload->>'entry_date', i.item_code COLLATE "C", d.id`,
    [scope.entityId, Object.keys(proposes), INVENTORY_RECOST_PRODUCER, asOf, scope.tenantId]
  );
  return rows.map((d) => ({
    draft: d.id, proposes: proposes[d.model], item: d.item, date: d.payload.entry_date,
    amount: sum(d.payload.lines.map((l) => new Decimal(l.debit ?? 0))).toFixed(2),
  }));
}

/**
 * The sales dated by the cut that still cost 0.00 and should not: sold before
 * the item ever had a cost and not covered yet, or covered and with that cost
 * waiting in a re-costing draft. Units that really came in at 0.00 are not,
 * nor is a voided sale: the replay asks a cost for neither.
 */
async function uncostedSales(client: pg.PoolClient, scope: InventoryScope, asOf: string): Promise<InventoryReconciliation['uncosted']> {
  const { rows } = await client.query<{ id: string; item_id: string; item: string; formula: InventoryCostFormula; date: string; quantity: string; invoice: string | null }>(
    `SELECT s.id, s.item_id, i.item_code AS item, i.costing_method AS formula, s.movement_date::text AS date,
            abs(s.quantity)::numeric(19,4)::text AS quantity, inv.invoice_number AS invoice
       FROM inventory_movements s
       JOIN inventory_items i ON i.id = s.item_id AND i.entity_id = s.entity_id
       LEFT JOIN invoice_lines il ON il.id = s.source_id AND s.source_type = 'invoice_line'
       LEFT JOIN invoices inv ON inv.id = il.invoice_id AND inv.entity_id = s.entity_id
      WHERE s.entity_id = $1 AND s.tenant_id = $2 AND s.kind = 'sale' AND s.movement_date <= $3::date
        AND s.value + COALESCE((SELECT SUM(r.value) FROM inventory_movements r WHERE r.corrects_movement_id = s.id AND r.entity_id = s.entity_id), 0) = 0
      ORDER BY s.movement_date, i.item_code COLLATE "C", s.seq`,
    [scope.entityId, scope.tenantId, asOf]
  );
  const waits = new Set<string>();
  for (const { item_id: id, item, formula } of new Map(rows.map((r) => [r.item_id, r])).values()) {
    for (const m of replayItem(formula, await loadMovements(client, scope, id), item).movements) {
      if (m.uncoveredQuantity.gt(0) || !m.pendingDifference.isZero()) waits.add(m.id);
    }
  }
  return rows.filter((s) => waits.has(s.id)).map(({ item, invoice, date, quantity }) => ({ item, invoice, date, quantity }));
}

/** Items whose kept units or value are not the sum of their movements: something wrote one without the other. */
async function staleItems(client: pg.PoolClient, scope: InventoryScope): Promise<InventoryReconciliation['stale_items']> {
  const { rows } = await client.query<InventoryReconciliation['stale_items'][number]>(
    `SELECT i.item_code AS item, i.current_quantity::numeric(19,4)::text AS quantity, i.current_value::numeric(19,2)::text AS value,
            COALESCE(m.quantity, 0)::numeric(19,4)::text AS movements_quantity, COALESCE(m.value, 0)::numeric(19,2)::text AS movements_value
       FROM inventory_items i
       LEFT JOIN (SELECT item_id, SUM(quantity) AS quantity, SUM(value) AS value FROM inventory_movements
                   WHERE entity_id = $1 AND tenant_id = $2 GROUP BY item_id) m ON m.item_id = i.id
      WHERE i.entity_id = $1
        AND (i.current_quantity <> COALESCE(m.quantity, 0) OR i.current_value <> COALESCE(m.value, 0))
      ORDER BY i.item_code COLLATE "C"`,
    [scope.entityId, scope.tenantId]
  );
  return rows;
}
