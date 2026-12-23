import type pg from 'pg';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../../database/connection.js';
import { createDraft } from '../../ai/draft-service.js';
import { attestEntryAsync, createJournalEntry } from '../accounting/posting.js';
import { JournalEntryType } from '../../types/index.js';
import { AccountingError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { replayItem } from './costing.js';
import { showInventoryItem, type InventoryItemView } from './item-service.js';
import {
  INVENTORY_RECOST_PRODUCER,
  INVENTORY_RECOST_SOURCE,
  insertRecostRows,
  loadMovements,
  loadPeriods,
  lockItems,
  nextSeq,
  pendingDifferences,
  recostLines,
  recostReference,
  refreshItemCaches,
  type InventoryScope,
  type LockedItem,
  type Period,
} from './movement-ledger.js';

// ============================================================
// MNE-001-1205 (#1464, part 4 of 14) · THE MOVEMENT WRITER AND THE
// RE-COSTING POSTER
//
// Every movement of an item goes through `writeInventoryMovements`, in the
// transaction of the document that causes it (plan v2 on #1464, comment
// 7654736663, §2-§3):
//
//   1. the items are locked in id order and each gets the next `seq`;
//   2. a sale is costed by the replay of the item's whole history (costing.ts)
//      and keeps that cost, and so is a return, at what its sale should have
//      cost; any other inbound movement is a fact and keeps its own;
//   3. the replay runs again with the new rows, and whatever an EARLIER
//      movement should now cost differently (a back-dated document, a
//      receipt that covers units sold on negative stock: the owner's Q3 and
//      Q4 of 12 Dec 2026, or a late cost on goods already sold) is settled without touching what it posted:
//        · in an `open` period, one entry per period for this write, dated
//          on the latest corrected movement of that period, Dr/Cr cost of
//          sales against inventory per item, and one recost row per corrected
//          movement naming it;
//        · in any other period, nothing posts into it: the item's difference
//          waits as a draft in `mnemosine review`, dated in the first open
//          period on or after this write. A pending draft of the item is
//          withdrawn first and the new one carries the whole difference; its
//          recost rows are written when a person approves it
//          (movement-ledger.ts, `settleApprovedRecost`).
//   4. the item caches and the FIFO layer cache are rebuilt from the replay.
//
// The entry is automatic for the same reason the cost of a sale is: it is
// the formula applied to a document a person just wrote. NIF C-4 (the corpus
// summary) and IAS 2 (the corpus manual on non-financial assets) put a sale's
// cost in cost of sales against inventory; a posted entry is never rewritten.
//
// A sale's OWN cost entry is the document's (MNE-001-1207, invoice-cost.ts):
// `postSaleCost` is called once every sale of the write is costed and before
// any row is inserted, so each sale's movement names the entry that posted it.
// A return's is its credit note's, through the same call (MNE-001-1208).
// ============================================================

/** The kinds the writer takes. A `cost_adjustment` is a write-down (MNE-001-1212) or a late cost (MNE-001-1213). */
export type WrittenKind = 'opening' | 'receipt' | 'sale' | 'sale_return' | 'reversal' | 'count_adjustment' | 'cost_adjustment';

export interface NewMovement {
  itemId: string;
  kind: WrittenKind;
  /** YYYY-MM-DD. */
  date: string;
  /** Signed as the table keeps it: a sale is negative. Up to four decimals. */
  quantity: string;
  /** Its cost at the cent, signed: an inbound's own, a reversal's the negative of what it takes back, a late cost's what its line posted, a count's or a write-down's as its draft was approved. A sale or a return is costed by the writer. */
  value?: string;
  /** A reversal: the receipt (MNE-001-1206), the sale or the return (MNE-001-1208), or the late cost (MNE-001-1213) it takes back whole. */
  reversesMovementId?: string;
  /** A return: the sale its units left with (MNE-001-1208). */
  returnsMovementId?: string;
  /** A sale (MNE-001-1210), or a count's shortage (MNE-001-1214), under specific identification: the movement that opened the lot it takes from. */
  lotMovementId?: string;
  /** A late cost: the receipt it belongs to (MNE-001-1213). Without it a `cost_adjustment` is a write-down. */
  landsOnMovementId?: string;
  sourceType?: string;
  sourceId?: string;
  /** The entry the document posted for this movement, when it posted one. */
  journalEntryId?: string;
}

export interface WriteResult {
  movements: Array<{ id: string; itemId: string; kind: WrittenKind; value: string; uncovered: string }>;
  /** The automatic re-costing entries, one per open period. The caller attests them after commit. */
  entries: Array<{ id: string; number: string; date: string; amount: string }>;
  /** The re-costing drafts left for review, one per item, with the draft each one withdrew. */
  drafts: Array<{ id: string; itemId: string; date: string; amount: string; withdrawn: string | null }>;
}

/** The two lines that move `difference` (signed as a recost row) between inventory and cost of sales. */
function recostPair(item: LockedItem, difference: Decimal, description: string) {
  const amount = difference.abs().toFixed(2);
  const up = difference.gt(0); // the outflow should have cost less: inventory takes it back
  return [
    { account_id: item.inventoryAccountId, code: item.inventoryCode, debit: up ? amount : null, credit: up ? null : amount, description },
    { account_id: item.cogsAccountId, code: item.cogsCode, debit: up ? null : amount, credit: up ? amount : null, description },
  ];
}

const sum = (values: readonly Decimal[]) => values.reduce((s, v) => s.plus(v), new Decimal(0));

/** The first open period that ends on or after `date`, and the day in it a draft takes. */
function firstOpenOnOrAfter(periods: readonly Period[], date: string): string | null {
  const p = periods.find((x) => x.status === 'open' && x.end >= date);
  return p ? (p.start > date ? p.start : date) : null;
}

/** The kinds whose cost is the replay's, not the document's. */
const costedByReplay = (kind: WrittenKind): boolean => kind === 'sale' || kind === 'sale_return';

/** A sale or a return of this write, costed by the replay, before its row is inserted. */
export interface CostedSale {
  item: LockedItem;
  movement: NewMovement;
  /** Signed at the cent: what the sale posts, negative; a return's is positive. */
  value: string;
  /** Units no inbound movement covers yet (negative stock). */
  uncovered: string;
}

export interface WriteOptions {
  /** The document posts the cost of its sales or returns and answers with that entry, which the costed sales' movements name. */
  postSaleCost?: (sales: readonly CostedSale[]) => Promise<string | null>;
}

export async function writeInventoryMovements(
  client: pg.PoolClient,
  scope: InventoryScope,
  userId: string,
  input: readonly NewMovement[],
  opts: WriteOptions = {}
): Promise<WriteResult> {
  const items = await lockItems(client, scope, input.map((m) => m.itemId));
  const periods = await loadPeriods(client, scope.entityId);
  const result: WriteResult = { movements: [], entries: [], drafts: [] };
  const openDiffs: Array<{ item: LockedItem; movementId: string; date: string; period: Period; value: Decimal }> = [];
  const seqs = new Map<string, number>();
  const replays = new Map<string, ReturnType<typeof replayItem>>();

  // The cost of a sale is what the replay says as of its place in the history.
  const planned = [];
  const sales: CostedSale[] = [];
  for (const item of [...items.values()]) {
    const stored = await loadMovements(client, scope, item.id);
    let seq = nextSeq(stored);
    const fresh = input.filter((m) => m.itemId === item.id).map((m) => ({
      ...m,
      id: uuidv4(),
      seq: seq++,
      movementDate: m.date,
      writedown: m.kind === 'cost_adjustment' && !m.landsOnMovementId,
      value: costedByReplay(m.kind) ? '0' : (m.value ?? ''),
    }));
    const costed = replayItem(item.formula, [...stored, ...fresh], item.code);
    const uncovered = new Map(costed.movements.map((c) => [c.id, c.uncoveredQuantity.toFixed(4)]));
    for (const m of fresh) {
      if (!costedByReplay(m.kind)) continue;
      m.value = costed.movements.find((x) => x.id === m.id)!.shouldValue.toFixed(2);
      sales.push({ item, movement: m, value: m.value, uncovered: uncovered.get(m.id)! });
    }
    planned.push({ item, stored, fresh, seq, uncovered });
  }
  const costEntry = opts.postSaleCost && sales.length > 0 ? await opts.postSaleCost(sales) : null;

  for (const { item, stored, fresh, seq, uncovered } of planned) {
    for (const m of fresh) {
      if (costEntry && costedByReplay(m.kind) && !new Decimal(m.value).isZero()) m.journalEntryId = costEntry;
      await client.query(
        `INSERT INTO inventory_movements (id, tenant_id, entity_id, item_id, seq, movement_date, kind, quantity, value, unit_cost,
                                          source_type, source_id, journal_entry_id, created_by, reverses_movement_id, returns_movement_id,
                                          lot_movement_id, lands_on_movement_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, round(abs($9::numeric) / NULLIF(abs($8::numeric), 0), 4), $10, $11, $12, $13, $14, $15, $16, $17)`,
        [m.id, scope.tenantId, scope.entityId, item.id, m.seq, m.date, m.kind, m.quantity, m.value,
          m.sourceType ?? null, m.sourceId ?? null, m.journalEntryId ?? null, userId, m.reversesMovementId ?? null, m.returnsMovementId ?? null,
          m.lotMovementId ?? null, m.landsOnMovementId ?? null]
      );
      result.movements.push({ id: m.id, itemId: item.id, kind: m.kind, value: m.value, uncovered: uncovered.get(m.id)! });
    }

    const replay = replayItem(item.formula, [...stored, ...fresh]);
    replays.set(item.id, replay);
    const pending = pendingDifferences(replay, periods);
    // MNE-001-1208: a voided sale and its reversal differ by one amount, crossed. When the sale's month is
    // closed and the void's is not, nothing is left to recognise: both rows settle it, with no entry and no draft.
    const saleOf = new Map([...stored, ...fresh].filter((m) => m.kind === 'reversal').map((m) => [m.id, m.reversesMovementId]));
    const crossed = pending.open.flatMap((o) => {
      const sale = pending.closed.find((c) => c.id === saleOf.get(o.id) && c.pendingDifference.eq(o.pendingDifference.neg()));
      return sale ? [sale, o] : [];
    });
    const open = pending.open.filter((m) => !crossed.includes(m));
    const closed = pending.closed.filter((m) => !crossed.includes(m));
    for (const m of open) openDiffs.push({ item, movementId: m.id, date: m.movementDate, period: m.period, value: m.pendingDifference });

    // At most one pending re-costing draft per item: a later write withdraws it.
    const withdrawn = (await client.query<{ id: string }>(
      `UPDATE ai_drafts SET status = 'rejected', reviewed_by = $3, reviewed_at = NOW(),
              review_notes = 'Withdrawn: a later movement of the item re-costed it again; the new draft carries the whole difference.'
        WHERE entity_id = $1 AND ai_model = $3 AND payload->>'reference' = $2 AND status = 'pending_review'
        RETURNING id`,
      [scope.entityId, recostReference(item.id), INVENTORY_RECOST_PRODUCER]
    )).rows[0]?.id ?? null;
    const trigger = fresh.reduce((max, m) => (m.date > max ? m.date : max), fresh[0].date);
    const settled = crossed.map((m) => ({ movementId: m.id, value: m.pendingDifference }));
    seqs.set(item.id, await insertRecostRows(client, scope, { id: item.id, seq }, settled, trigger, null, userId));
    if (closed.length === 0) continue;
    const difference = sum(closed.map((m) => m.pendingDifference));
    if (difference.isZero()) {
      // Differences that cancel move no account: their rows settle them at once.
      const rows = closed.map((m) => ({ movementId: m.id, value: m.pendingDifference }));
      seqs.set(item.id, await insertRecostRows(client, scope, { id: item.id, seq: seqs.get(item.id)! }, rows, trigger, null, userId));
      continue;
    }
    const date = firstOpenOnOrAfter(periods, trigger);
    if (!date) throw new AccountingError('INVENTORY_RECOST_NO_OPEN_PERIOD', { key: 'inventory.recost.no_open_period', params: { code: item.code, date: trigger } });
    const description = `Inventory re-costing of ${item.code}: movements in closed periods, recognised in the first open one`;
    const lines = recostPair(item, difference, description).map((l) => ({
      account_code: l.code, description, ...(l.debit ? { debit: Number(l.debit) } : { credit: Number(l.credit) }),
    }));
    const draft = await createDraft(scope, {
      payload: { entry_date: date, description, reference: recostReference(item.id), lines, recost: recostLines(closed) },
      confidence: 1,
      reasoning:
        `Item ${item.code} should have cost ${difference.abs().toFixed(2)} ${difference.lt(0) ? 'more' : 'less'} on movements ` +
        `whose periods are no longer open (${closed.map((m) => m.movementDate).join(', ')}). Nothing is posted into them: ` +
        `the difference is recognised on ${date}. When this draft is approved the recost rows are written.`,
      model: INVENTORY_RECOST_PRODUCER,
    }, client);
    result.drafts.push({ id: draft.id, itemId: item.id, date, amount: difference.abs().toFixed(2), withdrawn });
  }

  // One automatic entry per open period, a line pair per item.
  for (const period of [...new Map(openDiffs.map((d) => [d.period.id, d.period])).values()]) {
    const here = openDiffs.filter((d) => d.period.id === period.id);
    const date = here.reduce((max, d) => (d.date > max ? d.date : max), here[0].date);
    const description = `Inventory re-costing: cost of sales corrected by a later document (${period.start} to ${period.end})`;
    const lines = [...new Set(here.map((d) => d.item))].flatMap((item) => {
      const net = sum(here.filter((d) => d.item === item).map((d) => d.value));
      return net.isZero() ? [] : recostPair(item, net, `${description}: ${item.code}`).map(({ code: _c, ...l }) => ({
        account_id: l.account_id, debit_amount: l.debit, credit_amount: l.credit, description: l.description,
      }));
    });
    const entry = lines.length === 0 ? null : await createJournalEntry(
      scope.entityId, date, JournalEntryType.ADJUSTING, description, lines, userId,
      { sourceType: INVENTORY_RECOST_SOURCE, sourceId: result.movements[0].id, autoPost: true, client, fiscalPeriodId: period.id }
    );
    for (const item of [...new Set(here.map((d) => d.item))]) {
      const rows = here.filter((d) => d.item === item).map((d) => ({ movementId: d.movementId, value: d.value }));
      seqs.set(item.id, await insertRecostRows(client, scope, { id: item.id, seq: seqs.get(item.id)! }, rows, date, entry?.id ?? null, userId));
    }
    if (entry) {
      const amount = sum(lines.map((l) => new Decimal(l.debit_amount ?? 0)));
      result.entries.push({ id: entry.id, number: entry.entry_number, date, amount: amount.toFixed(2) });
    }
  }

  for (const item of items.values()) await refreshItemCaches(client, scope, item, replays.get(item.id)!);
  return result;
}

/** `writeInventoryMovements` in a transaction of its own, attesting its entries once committed. */
export async function recordInventoryMovements(scope: InventoryScope, userId: string, input: readonly NewMovement[]): Promise<WriteResult> {
  const result = await withTransaction((client) => writeInventoryMovements(client, scope, userId, input));
  for (const e of result.entries) attestEntryAsync(scope.tenantId, scope.entityId, e.id);
  return result;
}

export interface OpeningInput {
  code: string;
  quantity: string;
  value: string;
  /** YYYY-MM-DD. */
  asOf: string;
  /** Where the figure comes from: a count, the opening balance. Kept in the audit row. */
  source: string;
  userId: string;
}

/**
 * `inventory opening`: the units an item holds when the entity adopts the
 * engine, at their cost. Posts nothing: that value is already in the
 * inventory account from the opening balance (plan of #1464, §4). Once per
 * item, before its first movement, so every later cost replays from it.
 */
export async function openInventoryItem(scope: InventoryScope, input: OpeningInput): Promise<InventoryItemView> {
  const quantity = new Decimal(input.quantity.trim() || 'NaN');
  const value = new Decimal(input.value.trim() || 'NaN');
  if (!quantity.isFinite() || quantity.lte(0) || quantity.decimalPlaces() > 4) {
    throw new ValidationError({ key: 'inventory.opening.quantity_invalid', params: { quantity: input.quantity } }, 'quantity');
  }
  if (!value.isFinite() || value.lt(0) || value.decimalPlaces() > 2) {
    throw new ValidationError({ key: 'inventory.opening.value_invalid', params: { value: input.value } }, 'value');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.asOf) || Number.isNaN(Date.parse(input.asOf))) {
    throw new ValidationError({ key: 'inventory.opening.date_invalid', params: { date: input.asOf } }, 'asOf');
  }
  if (!input.source.trim()) throw new ValidationError({ key: 'inventory.opening.source_required' }, 'source');
  const { id } = await showInventoryItem(scope, input.code);

  await withTransaction(async (client) => {
    await lockItems(client, scope, [id]);
    const first = (await loadMovements(client, scope, id))[0];
    if (first) {
      throw new AccountingError('INVENTORY_OPENING_REFUSED', {
        key: 'inventory.opening.after_movements',
        params: { code: input.code.trim(), date: first.movementDate, kind: first.kind },
      });
    }
    const written = await writeInventoryMovements(client, scope, input.userId, [
      { itemId: id, kind: 'opening', date: input.asOf, quantity: quantity.toString(), value: value.toFixed(2) },
    ]);
    await registrarAuditoria(client, {
      tenantId: scope.tenantId,
      legalEntityId: scope.entityId,
      userId: input.userId,
      action: 'create',
      entityType: 'inventory_movement',
      entityId: written.movements[0].id,
      newValues: { item: input.code.trim(), kind: 'opening', date: input.asOf, quantity: quantity.toString(), value: value.toFixed(2) },
      reason: `inventory opening: ${input.source.trim()}`,
    });
  });
  return showInventoryItem(scope, input.code);
}
