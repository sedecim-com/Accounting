import type pg from 'pg';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { AccountingError, ConflictError, NotFoundError } from '../../utils/errors.js';
import { replayItem, type CostedMovement, type InventoryCostFormula, type InventoryMovementInput, type ItemReplay } from './costing.js';

// ============================================================
// MNE-001-1205 (#1464, part 4 of 14) · THE ITEM SUBLEDGER, UNDER ITS LOCK
//
// What the movement writer (movement-writer.ts) and the approval of a
// re-costing draft (draft-service.ts) agree on, so the draft service needs no
// import of the writer that imports it (the asset-disposal-link.ts pattern).
//
// The truth is the movement table plus the item's formula: every write locks
// the item, replays its whole history (costing.ts) and settles what changed.
// A movement keeps the cost it posted; a difference is a `recost` row that
// names it and the entry that posted the difference (plan v2 on #1464,
// comment 7654736663, §1-§3). The item's caches and the FIFO layer cache are
// rebuilt from the same replay, under the same lock.
//
// THE NORM (the owner's answer 9 of 12 Dec 2026): NIF C-4, as the corpus
// summarises it (its C-4 section in the registry manual under src/ai/docs):
// a sale debits cost of sales and credits inventory, by identified cost,
// average or FIFO. IAS 2 (its section in the corpus manual on non-financial
// assets): the carrying amount goes to cost of sales in the period the revenue
// is recognised. A later document that changes what an outflow should have
// cost corrects cost of sales by that difference, as its own entry.
// ============================================================

/** What `ai_drafts.ai_model` says produced a re-costing draft. The agent cannot set it. */
export const INVENTORY_RECOST_PRODUCER = 'mnemosine/inventory-recost';
/** The source an automatic re-costing entry carries (an engine's, engine-origin.ts). */
export const INVENTORY_RECOST_SOURCE = 'inventory_recost';

/** The source of a `cost_adjustment` a person approved as a write-down to net realizable value, or its recovery (MNE-001-1212). */
export const INVENTORY_NRV_SOURCE = 'nrv_draft';

/** The reference that ties a re-costing draft to its item. */
export function recostReference(itemId: string): string {
  return `inventory-recost:${itemId}`;
}

const REFERENCE_RE = /^inventory-recost:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The item a draft re-costs, or null. The producer AND the reference must say so. */
export function itemOfRecostDraft(draft: { ai_model: string; payload: { reference?: string } }): string | null {
  if (draft.ai_model !== INVENTORY_RECOST_PRODUCER) return null;
  return REFERENCE_RE.exec(draft.payload.reference ?? '')?.[1] ?? null;
}

/** One movement a draft corrects, and by how much, as the draft stored it. */
export interface RecostLine {
  movement_id: string;
  value: string;
}

export interface InventoryScope {
  tenantId: string;
  entityId: string;
}

export interface LockedItem {
  id: string;
  code: string;
  formula: InventoryCostFormula;
  quantity: string;
  value: string;
  inventoryAccountId: string;
  cogsAccountId: string;
  inventoryCode: string;
  cogsCode: string;
}

/** Locks the items in id order, so two documents that move the same two items cannot deadlock. */
export async function lockItems(client: pg.PoolClient, scope: InventoryScope, ids: readonly string[]): Promise<Map<string, LockedItem>> {
  const r = await client.query<Omit<LockedItem, 'formula'> & { formula: string }>(
    `SELECT i.id, i.item_code AS code, i.costing_method AS formula,
            i.current_quantity::text AS quantity, i.current_value::text AS value,
            i.inventory_account_id AS "inventoryAccountId", i.cogs_account_id AS "cogsAccountId",
            inv.code AS "inventoryCode", cogs.code AS "cogsCode"
       FROM inventory_items i
       JOIN legal_entities le ON le.id = i.entity_id AND le.tenant_id = $3
       JOIN accounts inv ON inv.id = i.inventory_account_id AND inv.entity_id = i.entity_id
       JOIN accounts cogs ON cogs.id = i.cogs_account_id AND cogs.entity_id = i.entity_id
      WHERE i.id = ANY($1::uuid[]) AND i.entity_id = $2
      ORDER BY i.id
        FOR UPDATE OF i`,
    [[...new Set(ids)], scope.entityId, scope.tenantId]
  );
  const found = new Map(r.rows.map((row) => [row.id, row]));
  for (const id of ids) {
    const row = found.get(id);
    if (!row) throw new NotFoundError({ key: 'inventory.item.not_found', params: { code: id } });
    if (row.formula !== 'weighted_average' && row.formula !== 'fifo' && row.formula !== 'specific_identification') {
      throw new AccountingError('INVENTORY_COST_FORMULA_UNKNOWN', {
        key: 'error.INVENTORY_COST_FORMULA_UNKNOWN',
        params: { value: row.formula, options: 'weighted_average, fifo, specific_identification' },
      });
    }
  }
  return found as Map<string, LockedItem>;
}

export interface StoredMovement extends InventoryMovementInput {
  quantity: string;
  value: string;
}

/** Every movement of the item, recost rows included, in replay order. */
export async function loadMovements(client: pg.PoolClient, scope: InventoryScope, itemId: string): Promise<StoredMovement[]> {
  const r = await client.query<{ id: string; seq: string; date: string; kind: StoredMovement['kind']; quantity: string; value: string; corrects: string | null; reverses: string | null; returns: string | null; lot: string | null; source: string | null; lands: string | null }>(
    `SELECT id, seq::text AS seq, movement_date::text AS date, kind, quantity::text AS quantity,
            value::numeric(19,2)::text AS value, corrects_movement_id AS corrects, reverses_movement_id AS reverses,
            returns_movement_id AS returns, lot_movement_id AS lot, source_type AS source, lands_on_movement_id AS lands
       FROM inventory_movements
      WHERE item_id = $1 AND entity_id = $2 AND tenant_id = $3
      ORDER BY movement_date, seq`,
    [itemId, scope.entityId, scope.tenantId]
  );
  return r.rows.map((m) => ({
    id: m.id, seq: Number(m.seq), movementDate: m.date, kind: m.kind,
    quantity: new Decimal(m.quantity).toString(), value: m.value, correctsMovementId: m.corrects, reversesMovementId: m.reverses,
    returnsMovementId: m.returns, lotMovementId: m.lot,
    writedown: m.kind === 'cost_adjustment' && m.source === INVENTORY_NRV_SOURCE,
    landsOnMovementId: m.lands,
  }));
}

/** What one item held at the end of a day: the sum of its movements dated by then, as each was posted. */
export type ItemBalance = {
  id: string;
  item: string;
  name: string;
  formula: string;
  account_id: string;
  account: string;
  account_name: string;
  quantity: string;
  value: string;
  /** The day of its opening, when it had one. */
  opened: string | null;
  /** Whether any movement is dated by that day. */
  moved: boolean;
};

/**
 * Every item of the entity at the end of `asOf`, by code. The one place the
 * subledger is summed at a date: `inventory reconcile`, the close box and
 * `inventory valuation show` read it, so they cannot disagree.
 */
export async function itemBalancesAt(client: pg.PoolClient, scope: InventoryScope, asOf: string): Promise<ItemBalance[]> {
  return (await client.query<ItemBalance>(
    `SELECT i.id, i.item_code AS item, i.item_name AS name, i.costing_method AS formula,
            a.id AS account_id, a.code AS account, a.name AS account_name,
            COALESCE(SUM(m.quantity) FILTER (WHERE m.movement_date <= $3::date), 0)::numeric(19,4)::text AS quantity,
            COALESCE(SUM(m.value) FILTER (WHERE m.movement_date <= $3::date), 0)::numeric(19,2)::text AS value,
            MIN(m.movement_date) FILTER (WHERE m.kind = 'opening')::text AS opened,
            COALESCE(bool_or(m.movement_date <= $3::date), false) AS moved
       FROM inventory_items i
       JOIN legal_entities le ON le.id = i.entity_id AND le.tenant_id = $2
       JOIN accounts a ON a.id = i.inventory_account_id AND a.entity_id = i.entity_id
       LEFT JOIN inventory_movements m ON m.item_id = i.id AND m.entity_id = i.entity_id AND m.tenant_id = $2
      WHERE i.entity_id = $1
      GROUP BY i.id, a.id
      ORDER BY i.item_code COLLATE "C"`,
    [scope.entityId, scope.tenantId, asOf]
  )).rows;
}

export const nextSeq = (rows: readonly StoredMovement[]): number => rows.reduce((max, m) => Math.max(max, m.seq), 0) + 1;

export interface Period {
  id: string;
  start: string;
  end: string;
  status: string;
}

export async function loadPeriods(client: pg.PoolClient, entityId: string): Promise<Period[]> {
  return (await client.query<Period>(
    `SELECT id, start_date::text AS start, end_date::text AS "end", status
       FROM fiscal_periods WHERE entity_id = $1 ORDER BY start_date, period_number`,
    [entityId]
  )).rows;
}

/** The period a date books into, as posting.ts picks it: the first that contains it. */
export const periodOf = (periods: readonly Period[], date: string): Period | null =>
  periods.find((p) => p.start <= date && p.end >= date) ?? null;

/**
 * What the replay says each movement should have cost and has not been
 * settled, split by the state of the period it belongs to. Only an `open`
 * period takes the difference as an entry: `soft_close` is treated as closed,
 * because its checklist may already have been reported (plan v2, §3).
 */
export function pendingDifferences(
  replay: ItemReplay,
  periods: readonly Period[]
): { open: Array<CostedMovement & { period: Period }>; closed: CostedMovement[] } {
  const open: Array<CostedMovement & { period: Period }> = [];
  const closed: CostedMovement[] = [];
  for (const m of replay.movements) {
    if (m.pendingDifference.isZero()) continue;
    const period = periodOf(periods, m.movementDate);
    if (period?.status === 'open') open.push({ ...m, period });
    else closed.push(m);
  }
  return { open, closed };
}

/** Writes one recost row per corrected movement, dated `date`, naming the entry that posted it (null: nothing to post). */
export async function insertRecostRows(
  client: pg.PoolClient,
  scope: InventoryScope,
  item: { id: string; seq: number },
  rows: ReadonlyArray<{ movementId: string; value: Decimal }>,
  date: string,
  entryId: string | null,
  userId: string
): Promise<number> {
  let seq = item.seq;
  for (const r of rows) {
    await client.query(
      `INSERT INTO inventory_movements (id, tenant_id, entity_id, item_id, seq, movement_date, kind, quantity, value,
                                        corrects_movement_id, journal_entry_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'recost', 0, $7, $8, $9, $10)`,
      [uuidv4(), scope.tenantId, scope.entityId, item.id, seq++, date, r.value.toFixed(2), r.movementId, entryId, userId]
    );
  }
  return seq;
}

/**
 * The caches the item keeps: units and the sum of every value written (what
 * was posted), so they always tie to the ledger. The UPDATE is guarded by the
 * figures read under the lock (invariant 3). Under FIFO the layer cache is
 * rebuilt from the replay; it is a cache, not a history, so it is replaced. A
 * lot keeps its row, updated in place, because the invoice lines that sell it
 * name it (invoice_line_lots); one whose receipt was voided is left at zero, and
 * one a late cost landed on takes its new cost.
 */
export async function refreshItemCaches(client: pg.PoolClient, scope: InventoryScope, item: LockedItem, replay: ItemReplay): Promise<void> {
  const totals = (await client.query<{ q: string; v: string }>(
    `SELECT COALESCE(sum(quantity), 0)::text AS q, COALESCE(sum(value), 0)::numeric(19,2)::text AS v
       FROM inventory_movements WHERE item_id = $1 AND entity_id = $2`,
    [item.id, scope.entityId]
  )).rows[0];
  const updated = await client.query(
    `UPDATE inventory_items
        SET current_quantity = $3, current_value = $4,
            average_unit_cost = CASE WHEN $3::numeric > 0 THEN round($4::numeric / $3::numeric, 4) END,
            updated_at = NOW()
      WHERE id = $1 AND entity_id = $2 AND current_quantity = $5 AND current_value = $6`,
    [item.id, scope.entityId, totals.q, totals.v, item.quantity, item.value]
  );
  if (updated.rowCount !== 1) {
    throw new ConflictError({ key: 'inventory.movement.item_moved', params: { code: item.code } });
  }
  if (replay.formula === 'weighted_average') return;

  // The layer tables carry no entity: the scope is the item's, inside the SQL (invariant 4).
  const ofItem = `item_id = $1 AND EXISTS (SELECT 1 FROM inventory_items i WHERE i.id = $1 AND i.entity_id = $2)`;
  await client.query(`DELETE FROM inventory_layer_consumption WHERE ${ofItem}`, [item.id, scope.entityId]);
  await client.query(
    replay.formula === 'fifo'
      ? `DELETE FROM inventory_layers WHERE ${ofItem}`
      : `UPDATE inventory_layers SET remaining_quantity = 0, remaining_value = 0 WHERE ${ofItem}`,
    [item.id, scope.entityId]
  );
  // A layer is known by the movement that opened it.
  for (const l of replay.layers) {
    await client.query(
      `INSERT INTO inventory_layers (id, item_id, acquired_date, quantity, remaining_quantity, unit_cost, total_cost,
                                     remaining_value, receipt_movement_id)
       VALUES ($1, $2, $3, $4, $5, round($6::numeric / $4::numeric, 4), $6, $7, $1)
       ON CONFLICT (id) DO UPDATE SET unit_cost = EXCLUDED.unit_cost, total_cost = EXCLUDED.total_cost,
                                      remaining_quantity = EXCLUDED.remaining_quantity, remaining_value = EXCLUDED.remaining_value`,
      [l.movementId, item.id, l.acquiredDate, l.quantity.toString(), l.remainingQuantity.toString(), l.value.toFixed(2),
        l.remainingValue.toFixed(2)]
    );
  }
  for (const c of replay.consumptions) {
    await client.query(
      `INSERT INTO inventory_layer_consumption (layer_id, item_id, quantity_consumed, unit_cost, total_cost, movement_id)
       VALUES ($1, $2, $3, round($4::numeric / $3::numeric, 4), $4, $5)`,
      [c.layerMovementId, item.id, c.quantity.toString(), c.value.toFixed(2), c.movementId]
    );
  }
}

/** Replays the item as it stands in the table. */
export async function replayStored(client: pg.PoolClient, scope: InventoryScope, item: LockedItem): Promise<{ rows: StoredMovement[]; replay: ItemReplay }> {
  const rows = await loadMovements(client, scope, item.id);
  return { rows, replay: replayItem(item.formula, rows, item.code) };
}

/** The closed-period differences as a draft stores them, sorted, to compare a draft with the replay. */
export const recostLines = (closed: readonly CostedMovement[]): RecostLine[] =>
  closed
    .map((m) => ({ movement_id: m.id, value: m.pendingDifference.toFixed(2) }))
    .sort((a, b) => (a.movement_id < b.movement_id ? -1 : a.movement_id > b.movement_id ? 1 : 0));

interface ApprovedRecost {
  itemId: string;
  scope: InventoryScope;
  userId: string;
  entryId: string;
  /** The entry date of the draft as it was proposed. */
  proposedDate: string;
  /** What the draft stored when it was proposed, from its STORED payload. */
  stored: readonly RecostLine[];
  /** What is about to post. */
  approved: { entry_date: string; lines: Array<{ account_code: string; debit?: number | null; credit?: number | null }> };
}

/**
 * Called by draft-service when a person approves a re-costing draft, in the
 * approval's transaction: the replay runs again under the item lock and the
 * approval is refused if what it would correct is not what the draft proposed
 * (a period reopened, a document written in between), or if the correction
 * moved the day or the amount the inventory account takes. Otherwise the
 * recost rows are written now, dated on the draft's entry date, naming its entry.
 */
export async function settleApprovedRecost(client: pg.PoolClient, a: ApprovedRecost): Promise<void> {
  const item = (await lockItems(client, a.scope, [a.itemId])).get(a.itemId)!;
  const { rows, replay } = await replayStored(client, a.scope, item);
  const { closed } = pendingDifferences(replay, await loadPeriods(client, a.scope.entityId));
  const now = recostLines(closed);
  const total = now.reduce((s, l) => s.plus(l.value), new Decimal(0));
  const onInventory = a.approved.lines
    .filter((l) => l.account_code === item.inventoryCode)
    .reduce((s, l) => s.plus(l.debit ?? 0).minus(l.credit ?? 0), new Decimal(0));
  if (
    // As stored, JSONB has its own key order: compared field by field, by movement.
    JSON.stringify(now) !== JSON.stringify(
      [...a.stored].sort((x, y) => (x.movement_id < y.movement_id ? -1 : 1)).map((l) => ({ movement_id: l.movement_id, value: l.value }))
    ) ||
    a.approved.entry_date !== a.proposedDate ||
    !onInventory.toDecimalPlaces(2).equals(total)
  ) {
    throw new ConflictError({
      key: 'inventory.recost.draft_stale',
      params: { code: item.code, proposed: a.stored.reduce((s, l) => s.plus(l.value), new Decimal(0)).abs().toFixed(2), now: total.abs().toFixed(2) },
    });
  }
  await insertRecostRows(client, a.scope, { id: item.id, seq: nextSeq(rows) },
    closed.map((m) => ({ movementId: m.id, value: m.pendingDifference })), a.proposedDate, a.entryId, a.userId);
  await refreshItemCaches(client, a.scope, item, replay);
}
