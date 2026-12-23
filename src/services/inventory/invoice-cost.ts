import type pg from 'pg';
import Decimal from 'decimal.js';
import { attestEntryAsync, createJournalEntry } from '../accounting/posting.js';
import { JournalEntryType } from '../../types/index.js';
import { ValidationError } from '../../utils/errors.js';
import { writeInventoryMovements, type CostedSale, type WriteResult } from './movement-writer.js';
import { lotsOfLines } from './lots.js';
import type { InventoryScope } from './movement-ledger.js';

// ============================================================
// MNE-001-1207 (#1464, part 6 of 14) · THE COST OF A SALE, AT `invoice issue`
//
// A line of an invoice that names an item (`item=`, REST `item_id`) is a sale
// of that item. When the invoice is issued, in the SAME transaction as its
// revenue entry and dated on the invoice, each such line is written as a
// `sale` movement through the movement writer, which costs it by the item's
// formula (costing.ts), and the cost posts as a second entry of its own:
// Dr cost of sales · Cr inventory, on the item's accounts, one pair per
// costed line, `auto_invoice` with source `invoice_cost` and the invoice
// (plan of #1464, comment 7653987993, §4 «Sale»). A refusal rolls back the
// whole issue, revenue included.
//
// THE NORM, as the corpus states it (the owner's answer 9 of 12 Dec 2026):
// NIF C-4, its summary in the registry manual under src/ai/docs: a sale, besides
// its revenue, debits cost of sales and credits inventory (the matching of
// costs with revenue), by identified cost, average or FIFO. IAS 2, in the
// corpus manual on non-financial assets: when the revenue from the sale is
// recognised, the carrying amount of the inventory goes to cost of sales in
// the same period.
//
// NEGATIVE STOCK IS ALLOWED (the owner's Q3; plan v2, comment 7654736663, §2):
// units the item does not hold are costed at its current cost and wait; the
// purchase that covers them re-costs the sale (movement-writer.ts). An item
// that never had a cost sells at 0.00: no cost posts for that line, and the
// result names it as uncosted.
//
// AN ITEM SOLD BY ITS LOTS (MNE-001-1210) has no negative stock: its line names
// the lot (lots.ts), leaves at that lot's cost, and is refused without one, or
// when the lot is not received by the invoice's date or holds fewer units.
//
// An entity with no item keeps today's issue: the column `item_id` is stored
// and not read, and no query is added for an invoice whose lines name none.
// ============================================================

/** The source a sale from an invoice line carries. */
export const INVOICE_LINE_SOURCE = 'invoice_line';
/** The source of the cost-of-sales entry of an invoice. */
export const INVOICE_COST_SOURCE = 'invoice_cost';

interface SoldLine {
  id: string;
  line_number: number;
  item_id?: string | null;
  quantity: string;
}

export interface InvoiceCostLine {
  line: number;
  item: string;
  quantity: string;
  /** What the line cost, positive, at the cent. */
  cost: string;
  /** Units sold beyond what the item held, at its current cost until a purchase covers them. */
  uncovered: string;
  /** The item never had a cost: the line posted nothing. */
  uncosted: boolean;
}

/** A posted entry of cost of sales, as a result names it. */
export interface CostEntry {
  id: string;
  number: string;
  date: string;
  amount: string;
}

/** What an invoice's sales did: their cost entry, each line, and the re-costing a back-dated sale caused. */
export interface InvoiceCost extends WriteResult {
  scope: InventoryScope;
  /** Null when no line had a cost to post. */
  costEntry: CostEntry | null;
  lines: InvoiceCostLine[];
}

/** The document whose sales or returns post one entry of cost of sales. */
interface CostDocument {
  date: string;
  sourceType: string;
  sourceId: string;
  /** The document's number. */
  reference: string;
  title: string;
  /** The line of the entry's pair for one movement, by the movement's source. */
  lineOf: (sourceId: string) => number;
}

/**
 * The writer's `postSaleCost` for one document: a single entry, one pair per
 * movement with a cost, on its item's accounts. A sale debits cost of sales and
 * credits inventory; a return (MNE-001-1208) is the opposite. `out` holds what
 * it posted and what each movement cost.
 */
export function costPoster(client: pg.PoolClient, scope: InventoryScope, userId: string, doc: CostDocument) {
  const out = { entry: null as CostEntry | null, bySource: new Map<string, CostedSale>() };
  const postSaleCost = async (movements: readonly CostedSale[]): Promise<string | null> => {
    for (const s of movements) out.bySource.set(s.movement.sourceId!, s);
    const costed = movements.filter((s) => !new Decimal(s.value).isZero());
    if (costed.length === 0) return null;
    const entryLines = costed.flatMap((s) => {
      const value = new Decimal(s.value);
      const amount = value.abs().toFixed(2);
      const description = `${doc.title} - line ${doc.lineOf(s.movement.sourceId!)}: ${s.item.code}`;
      const [debited, credited] = value.lt(0)
        ? [s.item.cogsAccountId, s.item.inventoryAccountId]
        : [s.item.inventoryAccountId, s.item.cogsAccountId];
      return [
        { account_id: debited, debit_amount: amount, credit_amount: null, description },
        { account_id: credited, debit_amount: null, credit_amount: amount, description },
      ];
    });
    const entry = await createJournalEntry(
      scope.entityId, doc.date, JournalEntryType.AUTO_INVOICE, doc.title, entryLines, userId,
      { sourceType: doc.sourceType, sourceId: doc.sourceId, reference: doc.reference, autoPost: true, client }
    );
    const amount = costed.reduce((s, c) => s.plus(new Decimal(c.value).abs()), new Decimal(0));
    out.entry = { id: entry.id, number: entry.entry_number, date: doc.date, amount: amount.toFixed(2) };
    return entry.id;
  };
  return { out, postSaleCost };
}

/**
 * At `invoice issue`, after the revenue entry, in its transaction. Null when
 * no line names an item of the entity (and the entity has no item at all).
 * CONTRACT: on an entity with items, a line naming none of them is refused (422).
 */
export async function costIssuedInvoice(
  client: pg.PoolClient,
  scope: InventoryScope,
  invoice: { id: string; invoice_number: string; invoice_date: string },
  lines: readonly SoldLine[],
  userId: string
): Promise<InvoiceCost | null> {
  const named = lines.filter((l) => l.item_id);
  if (named.length === 0) return null;
  const { rows: items } = await client.query<{ id: string; code: string; by_lot: boolean }>(
    `SELECT id, item_code AS code, costing_method = 'specific_identification' AS by_lot FROM inventory_items WHERE entity_id = $1 AND id::text = ANY($2::text[])`,
    [scope.entityId, named.map((l) => l.item_id)]
  );
  const codes = new Map(items.map((i) => [i.id, i.code]));
  if (codes.size === 0) {
    const adopted = await client.query('SELECT 1 FROM inventory_items WHERE entity_id = $1 LIMIT 1', [scope.entityId]);
    if (adopted.rowCount === 0) return null; // No engine here: the column keeps having no reader.
  }
  for (const l of named) {
    if (!codes.has(l.item_id!)) {
      throw new ValidationError({ key: 'inventory.invoice.item_unknown', params: { invoice: invoice.invoice_number, line: l.line_number, item: l.item_id! } }, 'item');
    }
    const q = new Decimal(l.quantity);
    if (!q.gt(0) || q.decimalPlaces() > 4) {
      throw new ValidationError({ key: 'inventory.invoice.quantity_invalid', params: { invoice: invoice.invoice_number, line: l.line_number, quantity: l.quantity } }, 'quantity');
    }
  }

  const lots = items.some((i) => i.by_lot) ? await lotsOfLines(client, scope, named.map((l) => l.id)) : new Map<string, string>();
  const date = invoice.invoice_date;
  const { out, postSaleCost } = costPoster(client, scope, userId, {
    date, sourceType: INVOICE_COST_SOURCE, sourceId: invoice.id, reference: invoice.invoice_number,
    title: `Cost of sales - Invoice ${invoice.invoice_number}`,
    lineOf: (id) => named.find((l) => l.id === id)!.line_number,
  });
  const written = await writeInventoryMovements(client, scope, userId, named.map((l) => ({
    itemId: l.item_id!, kind: 'sale' as const, date, quantity: new Decimal(l.quantity).neg().toString(),
    sourceType: INVOICE_LINE_SOURCE, sourceId: l.id, lotMovementId: lots.get(l.id),
  })), { postSaleCost });
  const costLines = named.map((l) => {
    const { value, uncovered } = out.bySource.get(l.id)!;
    return {
      line: l.line_number, item: codes.get(l.item_id!)!, quantity: new Decimal(l.quantity).toFixed(4),
      cost: new Decimal(value).abs().toFixed(2), uncovered, uncosted: new Decimal(value).isZero() && new Decimal(uncovered).gt(0),
    };
  });
  return { scope, ...written, costEntry: out.entry, lines: costLines };
}

/** Attests, after commit, the cost entry and the re-costing entries an issue posted. */
export function attestInvoiceCost(cost: InvoiceCost | null): void {
  if (!cost) return;
  for (const id of [cost.costEntry?.id, ...cost.entries.map((e) => e.id)]) {
    if (id) attestEntryAsync(cost.scope.tenantId, cost.scope.entityId, id);
  }
}
