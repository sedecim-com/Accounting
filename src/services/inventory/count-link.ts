import type pg from 'pg';
import Decimal from 'decimal.js';
import { ConflictError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { replayItem, share, type InventoryCostFormula } from './costing.js';
import { loadMovements, lockItems, nextSeq, type InventoryScope, type StoredMovement } from './movement-ledger.js';

// ============================================================
// MNE-001-1211 (#1464, part 10 of 14) · A PHYSICAL COUNT REACHES THE BOOKS
// WHEN ITS DRAFT IS APPROVED, NOT WHEN IT IS RECORDED
//
// `inventory count record` (count-record.ts) leaves a draft in `mnemosine
// review`; the item stays as it was. When a person approves it, draft-service
// posts its entry and calls `settleApprovedCount` in the same transaction,
// which writes the `count_adjustment` movement. This module holds what both
// sides agree on, so the draft service needs no import of the service that
// imports it (the asset-disposal-link.ts pattern).
//
// THE UNITS AT THE DATE are those of the movements dated on or before the
// count, by the replay (costing.ts). A purchase that was voided leaves with
// its reversal whatever the date of either: it never was on the shelf.
//
// THE VALUE (plan of #1464, comment 7653987993, §4 and §9 case E): a shortage
// leaves like a sale of those units would, by the item's formula; a surplus
// comes in at the item's current unit cost (plan v2, comment 7654736663, §2:
// the pool's average, or the last receipt's under FIFO).
//
// AN ITEM SOLD BY ITS LOTS (MNE-001-1210) is counted lot by lot: the count names
// one, is compared with what is left of that lot at the date, and its shortage
// leaves that lot at the lot's own cost. A surplus is refused (count-record.ts):
// the current unit cost is the average of units that can be exchanged for one
// another, and a lot's cannot. The plan gives no other cost for units nobody
// recorded, so they come in by the document that explains them.
//
// THE NORM, as the corpus states it (the owner's answer 9 of 12 Dec 2026):
// NIF C-4, its summary in the registry manual under src/ai/docs, admits
// identified cost, average and FIFO; IAS 2, in the corpus manual on
// non-financial assets, takes abnormal waste to results and never to the
// inventory. The VAT of a shortage is out of release 1.0, and the draft says so.
// ============================================================

/** What `ai_drafts.ai_model` says produced a count draft. The agent cannot set it. */
export const INVENTORY_COUNT_PRODUCER = 'mnemosine/inventory-count';
/** The source of a movement a person approved as a draft. */
const DRAFT_SOURCE = 'draft';

/** The reference that ties a count draft to its item. */
export function countReference(itemId: string): string {
  return `inventory-count:${itemId}`;
}

const REFERENCE_RE = /^inventory-count:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The item a draft counts, or null. The producer AND the reference must say so. */
export function itemOfCountDraft(draft: { ai_model: string; payload: { reference?: string } }): string | null {
  if (draft.ai_model !== INVENTORY_COUNT_PRODUCER) return null;
  return REFERENCE_RE.exec(draft.payload.reference ?? '')?.[1] ?? null;
}

/**
 * The code of the item an entry adjusted, when a `count_adjustment` movement
 * names it; null for any other entry. Only that kind: a purchase, a sale, a
 * return and a re-costing keep their own ways back. posting.ts refuses to
 * reverse or void the entry alone, since no movement would follow it.
 */
export async function countedItemOfEntry(
  client: pg.PoolClient,
  entry: { id: string; entity_id: string }
): Promise<string | null> {
  const r = await client.query<{ code: string }>(
    `SELECT i.item_code AS code FROM inventory_movements m JOIN inventory_items i ON i.id = m.item_id AND i.entity_id = m.entity_id
      WHERE m.entity_id = $1 AND m.journal_entry_id = $2 AND m.kind = 'count_adjustment'`,
    [entry.entity_id, entry.id]
  );
  return r.rows[0]?.code ?? null;
}

/** What a count draft stores beside its lines; its date is the draft's entry date. */
export interface CountedUnits {
  counted: string;
  /** The number of the lot counted, for an item sold by its lots. */
  lot?: string;
  /** Where the figure comes from: the count sheet. */
  source: string;
  /** The item's last movement when the draft was made: a later one makes the draft stale. */
  last_seq: number;
}

/** A recost row moves no unit: it settles what a movement should have cost. */
const movesUnits = (m: StoredMovement): boolean => m.kind !== 'recost';

export const lastUnitSeq = (rows: readonly StoredMovement[]): number => nextSeq(rows.filter(movesUnits)) - 1;

/**
 * The movements the shelf held by `date`, placed as the replay places them: a
 * late cost goes with its receipt, and a reversal with the movement it takes
 * back. Only a sale's reversal keeps its own day: its units left with the sale
 * and came back when the invoice was voided (MNE-001-1208).
 */
export function rowsAt(rows: readonly StoredMovement[], date: string): StoredMovement[] {
  const byId = new Map(rows.map((m) => [m.id, m]));
  const placed = (m: StoredMovement): string => {
    const target = byId.get(m.reversesMovementId ?? m.landsOnMovementId ?? '');
    return target && target.kind !== 'sale' ? placed(target) : m.movementDate;
  };
  return rows.filter((m) => movesUnits(m) && placed(m) <= date);
}

/** The movement that opened lot `lot`, when the item had received it by `date` and its purchase stands. */
export function lotAt(rows: readonly StoredMovement[], date: string, lot: string): string | null {
  const until = rowsAt(rows, date);
  const opened = until.find((m) => String(m.seq) === lot && (m.kind === 'opening' || m.kind === 'receipt'));
  return opened && !until.some((m) => m.reversesMovementId === opened.id) ? opened.id : null;
}

export interface CountDifference {
  booked: Decimal;
  /** counted − booked: below zero, a shortage. */
  difference: Decimal;
  /** Signed like the difference, at the cent; zero when there is no cost to value it at. */
  value: Decimal;
}

/** What `counted` units at `date` differ by from the units the movements hold then, or lot `opened` alone, and what that is worth. */
export function countDifference(
  formula: InventoryCostFormula,
  rows: readonly StoredMovement[],
  date: string,
  counted: string,
  opened: string | null = null
): CountDifference {
  const until = rowsAt(rows, date);
  const books = replayItem(formula, until);
  const booked = opened === null ? books.quantity : books.layers.find((l) => l.movementId === opened)!.remainingQuantity;
  const difference = new Decimal(counted).minus(booked);
  if (difference.isZero()) return { booked, difference, value: new Decimal(0) };
  if (difference.gt(0)) {
    const cost = books.currentCost;
    return { booked, difference, value: cost ? share(cost.value, difference, cost.quantity) : new Decimal(0) };
  }
  const shortage = countMovement(rows, date, difference, '0', opened);
  const costed = replayItem(formula, [...until, shortage]);
  return { booked, difference, value: costed.movements.find((m) => m.id === shortage.id)!.shouldValue };
}

/** The adjustment as the replay reads it, before it has a row. */
export function countMovement(
  rows: readonly StoredMovement[], date: string, quantity: Decimal, value: string, lotMovementId: string | null = null
): StoredMovement {
  return { id: 'count', seq: nextSeq(rows), movementDate: date, kind: 'count_adjustment', quantity: quantity.toString(), value, lotMovementId };
}

interface ApprovedCount {
  itemId: string;
  scope: InventoryScope;
  userId: string;
  draftId: string;
  entryId: string;
  /** The day of the count: the entry date of the draft as it was proposed. */
  countedOn: string;
  /** What the draft stored when it was proposed, from its STORED payload. */
  stored: CountedUnits;
  /** What is about to post. */
  approved: { entry_date: string; lines: Array<{ account_code: string; debit?: number | null; credit?: number | null }> };
}

/**
 * Called by draft-service when a person approves a count draft, in the
 * approval's transaction. The approval is refused, and rolls back, when the
 * item moved after the draft (plan of #1464, §4: whatever the date of that
 * movement) or when a correction changed the day of the count or the amount
 * on the inventory account; the other side of the entry may move. Otherwise
 * the movement is written through the writer, naming the entry; what it
 * re-costs of later movements is settled there. Returns the entries that
 * posted, for the caller to attest after commit.
 */
export async function settleApprovedCount(client: pg.PoolClient, a: ApprovedCount): Promise<string[]> {
  const item = (await lockItems(client, a.scope, [a.itemId])).get(a.itemId)!;
  const rows = await loadMovements(client, a.scope, item.id);
  const moved = rows.filter((m) => movesUnits(m) && m.seq > a.stored.last_seq).sort((x, y) => x.seq - y.seq)[0];
  if (moved) {
    throw new ConflictError({
      key: 'inventory.count.item_moved',
      params: { code: item.code, date: a.countedOn, kind: moved.kind, quantity: moved.quantity, moved: moved.movementDate },
    });
  }
  const opened = a.stored.lot === undefined ? null : lotAt(rows, a.countedOn, a.stored.lot);
  const { difference, value } = countDifference(item.formula, rows, a.countedOn, a.stored.counted, opened);
  const onInventory = a.approved.lines
    .filter((l) => l.account_code === item.inventoryCode)
    .reduce((s, l) => s.plus(l.debit ?? 0).minus(l.credit ?? 0), new Decimal(0));
  if (a.approved.entry_date !== a.countedOn || !onInventory.toDecimalPlaces(2).equals(value)) {
    throw new ConflictError({
      key: 'inventory.count.correction_moves_inventory',
      params: { code: item.code, date: a.countedOn, amount: value.abs().toFixed(2), account: item.inventoryCode },
    });
  }

  // Loaded on demand: the writer imports the draft service.
  const { writeInventoryMovements } = await import('./movement-writer.js');
  const written = await writeInventoryMovements(client, a.scope, a.userId, [{
    itemId: item.id, kind: 'count_adjustment', date: a.countedOn, quantity: difference.toString(), value: value.toFixed(2),
    sourceType: DRAFT_SOURCE, sourceId: a.draftId, journalEntryId: a.entryId, lotMovementId: opened ?? undefined,
  }]);
  await registrarAuditoria(client, {
    tenantId: a.scope.tenantId,
    legalEntityId: a.scope.entityId,
    userId: a.userId,
    action: 'create',
    entityType: 'inventory_movement',
    entityId: written.movements[0].id,
    newValues: {
      item: item.code, kind: 'count_adjustment', date: a.countedOn, lot: a.stored.lot, counted: a.stored.counted,
      quantity: difference.toFixed(4), value: value.toFixed(2),
    },
    reason: `inventory count: ${a.stored.source}`,
  });
  return written.entries.map((e) => e.id);
}
