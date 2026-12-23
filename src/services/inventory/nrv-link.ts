import type pg from 'pg';
import Decimal from 'decimal.js';
import { ConflictError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { replayItem, type InventoryCostFormula } from './costing.js';
import { rowsAt } from './count-link.js';
import { INVENTORY_NRV_SOURCE, loadMovements, lockItems, type InventoryScope, type StoredMovement } from './movement-ledger.js';

// ============================================================
// MNE-001-1212 (#1464, part 11 of 14) · A WRITE-DOWN TO NET REALIZABLE VALUE
// REACHES THE BOOKS WHEN ITS DRAFT IS APPROVED
//
// `inventory nrv record` (nrv-record.ts) leaves a draft in `mnemosine review`.
// When a person approves it, draft-service posts its entry and calls
// `settleApprovedNrv` in the same transaction. This module holds what both
// sides agree on, so the draft service needs no import of the service that
// imports it (the count-link.ts pattern).
//
// THE NORM, as the corpus states it (the owner's answer 9 of 12 Dec 2026).
// NIF C-4, its summary in the registry manual under src/ai/docs: inventory is
// carried at the lower of cost and net realizable value. IAS 2, in the corpus
// manual on non-financial assets: the two are compared at the close of each
// period, item by item or by groups of similar items; a cost above the value
// is charged to results and credited to an allowance or to the inventory; a
// later recovery is mandatory and never exceeds the original cost.
//
// WHAT THE CORPUS DOES NOT STATE, and is this plan's reading (#1464, comment
// 7653987993, §4-§5 and case F): the figure captured is the total for the
// units held, not a price per unit; the write-down needed is recomputed whole
// at each capture, and what is proposed is its change; units that left with a
// write-down no longer need it; a recovery is taken from the allowance first.
//
// AN ITEM SOLD BY ITS LOTS (MNE-001-1210) takes one figure for all the lots it
// holds, as any other item: they are one group of similar items (MNE-001-1214,
// this system's reading). A lot worth more than its cost must not hide the loss
// of another, so the figure to capture is the sum, lot by lot, of the lower of
// its cost and its net realizable value; the write-down is then the loss of the
// lots that have one. With `direct` it is spread over the lots by their value,
// as over FIFO layers: which lot lost it is on the source, not on the item.
//
// WHERE THE WRITE-DOWN STANDS:
//   · `allowance`: on the allowance account. No movement: the item keeps its
//     cost, a later sale leaves at it, and the allowance of the units sold is
//     released by the next capture. It is the sum of the approved drafts.
//   · `direct`: in the item, as a `cost_adjustment` movement the replay
//     carries (costing.ts), so a later sale leaves at the written-down cost
//     and takes its part of the write-down with it.
// ============================================================

/** What `ai_drafts.ai_model` says produced a net realizable value draft. The agent cannot set it. */
export const INVENTORY_NRV_PRODUCER = 'mnemosine/inventory-nrv';

/** Where a write-down is credited: the answers of `inventory_nrv_writedown_credit`, the default first. */
export const NRV_WRITEDOWN_CREDITS = ['allowance', 'direct'] as const;
export type NrvWritedownCredit = (typeof NRV_WRITEDOWN_CREDITS)[number];

/** The reference that ties a net realizable value draft to its item. */
export function nrvReference(itemId: string): string {
  return `inventory-nrv:${itemId}`;
}

const REFERENCE_RE = /^inventory-nrv:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The item a draft writes down, or null. The producer AND the reference must say so. */
export function itemOfNrvDraft(draft: { ai_model: string; payload: { reference?: string } }): string | null {
  if (draft.ai_model !== INVENTORY_NRV_PRODUCER) return null;
  return REFERENCE_RE.exec(draft.payload.reference ?? '')?.[1] ?? null;
}

/**
 * The code of the item whose write-down, or recovery, an entry posted; null
 * for any other entry. posting.ts refuses to reverse or void it alone: the
 * item, or the allowance the next capture starts from, would not follow.
 */
export async function writtenDownItemOfEntry(
  client: pg.PoolClient,
  entry: { id: string; entity_id: string }
): Promise<string | null> {
  const r = await client.query<{ code: string }>(
    `SELECT i.item_code AS code
       FROM ai_drafts d JOIN inventory_items i ON 'inventory-nrv:' || i.id::text = d.payload->>'reference' AND i.entity_id = d.entity_id
      WHERE d.entity_id = $1 AND d.journal_entry_id = $2 AND d.ai_model = $3 AND d.status = 'approved'`,
    [entry.entity_id, entry.id, INVENTORY_NRV_PRODUCER]
  );
  return r.rows[0]?.code ?? null;
}

/** The figures of a capture, at the cent, all as of its date. */
export interface NrvFigures {
  quantity: string;
  /** What the units held cost, before any write-down. */
  cost: string;
  /** The write-downs that stand on them. */
  written_down: string;
  /** What the capture changes on the allowance: below zero, a write-down; above, a recovery. */
  allowance: string;
  /** What it changes on the item, signed the same way. */
  inventory: string;
}

/** What a net realizable value draft stores beside its lines; its date is the draft's entry date. */
export interface CapturedNrv extends NrvFigures {
  /** The net realizable value of the units held, as a person captured it. */
  nrv: string;
  /** Where the figure comes from. */
  source: string;
  credit: NrvWritedownCredit;
  /** The account that carries the allowance, when the draft moves it. */
  allowance_account: string | null;
}

/** What stands on the allowance for one item: the approved captures' sum, the last one's date and the account that carries it. */
export interface StandingAllowance {
  amount: Decimal;
  last: string | null;
  account: string | null;
}

/**
 * What stands on the allowance, by item, at the end of `asOf` (absent: with
 * every capture). The STORED payload of each approved draft says it: the
 * approval refuses a correction that moves it, and its entry is not reversed alone.
 */
export async function standingAllowances(
  client: pg.PoolClient, scope: InventoryScope, at: { itemId?: string; asOf?: string } = {}
): Promise<Map<string, StandingAllowance>> {
  const { rows } = await client.query<{ item: string; amount: string; last: string; account: string | null }>(
    `SELECT split_part(payload->>'reference', ':', 2) AS item, (-SUM((payload->'nrv'->>'allowance')::numeric))::text AS amount,
            MAX(payload->>'entry_date') AS last, MAX(payload->'nrv'->>'allowance_account') AS account
       FROM ai_drafts
      WHERE entity_id = $1 AND tenant_id = $2 AND ai_model = $3 AND status = 'approved'
        AND ($4::text IS NULL OR payload->>'reference' = $4) AND ($5::text IS NULL OR payload->>'entry_date' <= $5)
      GROUP BY 1`,
    [scope.entityId, scope.tenantId, INVENTORY_NRV_PRODUCER, at.itemId ? nrvReference(at.itemId) : null, at.asOf ?? null]
  );
  return new Map(rows.map((r) => [r.item, { amount: new Decimal(r.amount), last: r.last, account: r.account }]));
}

export async function standingAllowance(client: pg.PoolClient, scope: InventoryScope, itemId: string): Promise<StandingAllowance> {
  return (await standingAllowances(client, scope, { itemId })).get(itemId) ?? { amount: new Decimal(0), last: null, account: null };
}

/** Cost against `nrv` at `date`: the write-down needed, less the one that stands, and where the change goes. */
export function nrvFigures(
  formula: InventoryCostFormula,
  rows: readonly StoredMovement[],
  date: string,
  nrv: string,
  allowance: Decimal,
  credit: NrvWritedownCredit
): NrvFigures {
  const held = replayItem(formula, rowsAt(rows, date));
  // Units sold before their purchase are not on the shelf: there is nothing to write down.
  const cost = held.quantity.gt(0) ? held.value.plus(held.writtenDown) : new Decimal(0);
  const standing = allowance.plus(held.writtenDown);
  // Positive, a recovery. `needed` is never below zero, so it never exceeds what stands: the cap.
  const needed = Decimal.max(cost.minus(nrv), 0);
  const change = standing.minus(needed);
  const onAllowance = change.gt(0) ? Decimal.min(change, allowance) : credit === 'allowance' ? change : new Decimal(0);
  return {
    quantity: held.quantity.toFixed(4), cost: cost.toFixed(2), written_down: standing.toFixed(2),
    allowance: onAllowance.toFixed(2), inventory: change.minus(onAllowance).toFixed(2),
  };
}

export const nrvChange = (f: Pick<NrvFigures, 'allowance' | 'inventory'>): Decimal => new Decimal(f.allowance).plus(f.inventory);

interface ApprovedNrv {
  itemId: string;
  scope: InventoryScope;
  userId: string;
  draftId: string;
  entryId: string;
  /** The entry date of the draft as it was proposed. */
  asOf: string;
  /** What the draft stored when it was proposed, from its STORED payload. */
  stored: CapturedNrv;
  /** What is about to post. */
  approved: { entry_date: string; lines: Array<{ account_code: string; debit?: number | null; credit?: number | null }> };
}

/**
 * Called by draft-service when a person approves a net realizable value
 * draft, in the approval's transaction. The comparison runs again under the
 * item lock and the approval is refused, and rolls back, when it no longer
 * gives what the draft proposed (a document changed what was held at that
 * date), or when a correction moves the day, or the amount on the inventory
 * or allowance account; the results side may move. What is credited to the
 * item is written through the writer, naming the entry, and what that
 * re-costs of later sales is settled there. Returns the entries that posted,
 * for the caller to attest after commit.
 */
export async function settleApprovedNrv(client: pg.PoolClient, a: ApprovedNrv): Promise<string[]> {
  const item = (await lockItems(client, a.scope, [a.itemId])).get(a.itemId)!;
  const rows = await loadMovements(client, a.scope, item.id);
  const { amount } = await standingAllowance(client, a.scope, item.id);
  const now = nrvFigures(item.formula, rows, a.asOf, a.stored.nrv, amount, a.stored.credit);
  if ((Object.keys(now) as Array<keyof NrvFigures>).some((k) => now[k] !== a.stored[k])) {
    throw new ConflictError({
      key: 'inventory.nrv.draft_stale',
      params: {
        code: item.code, date: a.asOf, quantity: a.stored.quantity, cost: a.stored.cost, written: a.stored.written_down,
        now_quantity: now.quantity, now_cost: now.cost, now_written: now.written_down,
      },
    });
  }
  const moves = (code: string | null, amountOf: string): boolean =>
    code === null || a.approved.lines
      .filter((l) => l.account_code === code)
      .reduce((s, l) => s.plus(l.debit ?? 0).minus(l.credit ?? 0), new Decimal(0))
      .toDecimalPlaces(2).equals(amountOf);
  if (a.approved.entry_date !== a.asOf || !moves(item.inventoryCode, now.inventory) || !moves(a.stored.allowance_account, now.allowance)) {
    throw new ConflictError({
      key: 'inventory.nrv.correction_moves_writedown',
      params: {
        code: item.code, date: a.asOf, amount: nrvChange(now).abs().toFixed(2),
        account: [a.stored.allowance_account, now.inventory === '0.00' ? null : item.inventoryCode].filter(Boolean).join(', '),
      },
    });
  }

  let posted: string[] = [];
  if (!new Decimal(now.inventory).isZero()) {
    // Loaded on demand: the writer imports the draft service.
    const { writeInventoryMovements } = await import('./movement-writer.js');
    const written = await writeInventoryMovements(client, a.scope, a.userId, [{
      itemId: item.id, kind: 'cost_adjustment', date: a.asOf, quantity: '0', value: now.inventory,
      sourceType: INVENTORY_NRV_SOURCE, sourceId: a.draftId, journalEntryId: a.entryId,
    }]);
    posted = written.entries.map((e) => e.id);
  }
  await registrarAuditoria(client, {
    tenantId: a.scope.tenantId,
    legalEntityId: a.scope.entityId,
    userId: a.userId,
    action: 'update',
    entityType: 'inventory_item',
    entityId: item.id,
    newValues: { item: item.code, date: a.asOf, nrv: a.stored.nrv, credit: a.stored.credit, ...now },
    reason: `inventory net realizable value: ${a.stored.source}`,
  });
  return posted;
}
