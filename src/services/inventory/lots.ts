import type pg from 'pg';
import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { AccountingError, ValidationError } from '../../utils/errors.js';

// ============================================================
// MNE-001-1210 (#1464, part 9 of 14) · THE LOTS OF AN ITEM COSTED BY SPECIFIC
// IDENTIFICATION
//
// An item that is not interchangeable (`inventory item create --specific`) is
// costed by identified cost: NIF C-4, as the corpus summarises it (its section in
// the registry manual under src/ai/docs), admits it, and IAS 2, as the corpus
// manual on non-financial assets carries it, makes it mandatory for such items.
// Its opening or each of its receipts opens a lot, and a sale names the lot it
// sells (plan of #1464, comment 7653987993, §2 and §3 «M3»).
//
// HOW A PERSON NAMES A LOT. The plan writes `lot=` and does not say what goes in
// it. A lot is known by its number: the order of entry (`seq`) of the movement
// that opened it, unique in the item and never reused, since the ledger only
// grows. `inventory item show` lists the lots with the bill each came from and
// the text of its line, where a serial number can be written.
//
// WHERE THE NAME LIVES. On the document, one row of `invoice_line_lots` per line,
// written with the draft invoice (`lot=`) or by `inventory sale assign --lot`. The
// sale movement keeps the same lot, and that is what the replay reads
// (costing.ts), which refuses a lot not received by the sale's date and one with
// fewer units than the sale takes: a lot never goes negative. A count's shortage
// names its lot by the same number and on the same column (MNE-001-1214).
// ============================================================

/** One lot as `inventory item show` prints it: amounts as strings. */
export type LotView = {
  lot: string;
  received: string;
  /** Null for the opening, or a receipt with no bill. */
  bill: string | null;
  description: string | null;
  quantity: string;
  remaining: string;
  unit_cost: string;
  remaining_value: string;
};

/** The lots of an item, sold ones included, in the order they were entered. */
export async function listLots(scope: { tenantId: string; entityId: string }, itemId: string): Promise<LotView[]> {
  return (await query<LotView>(
    `SELECT m.seq::text AS lot, y.acquired_date::text AS received, b.bill_number AS bill, bl.description,
            y.quantity::numeric(19,4)::text AS quantity, y.remaining_quantity::numeric(19,4)::text AS remaining,
            y.unit_cost::numeric(19,4)::text AS unit_cost, y.remaining_value::numeric(19,2)::text AS remaining_value
       FROM inventory_layers y
       JOIN inventory_movements m ON m.id = y.receipt_movement_id AND m.item_id = y.item_id
       LEFT JOIN bill_lines bl ON bl.id = m.source_id
       LEFT JOIN bills b ON b.id = bl.bill_id AND b.entity_id = m.entity_id
      WHERE y.item_id = $1 AND m.entity_id = $2 AND m.tenant_id = $3
      ORDER BY m.seq`,
    [itemId, scope.entityId, scope.tenantId]
  )).rows;
}

/** A line of a sale as it is about to be kept, with the lot the person named. */
export interface LotLine {
  id: string;
  line_number: number;
  item_id?: string | null;
  lot?: string | number | null;
  quantity: string;
}

/**
 * Keeps the lot each line sells, in the transaction that writes the line. A line
 * of an item sold by its lots needs one, and no other line takes one. Whether
 * the lot still holds the units is the sale's to answer, when it is written.
 * CONTRACT: POST /v1/invoices answers 422 for either (catalog-info.yaml).
 */
export async function recordLineLots(client: pg.PoolClient, entityId: string, lines: readonly LotLine[]): Promise<void> {
  const asked = lines.map((l) => ({ ...l, lot: String(l.lot ?? '').trim() })).filter((l) => l.item_id || l.lot);
  if (asked.length === 0) return;
  const { rows } = await client.query<{ id: string; code: string }>(
    `SELECT id, item_code AS code FROM inventory_items
      WHERE entity_id = $1 AND costing_method = 'specific_identification' AND id::text = ANY($2::text[])`,
    [entityId, asked.map((l) => l.item_id ?? '')]
  );
  const byLot = new Map(rows.map((i) => [i.id, i.code]));
  for (const l of asked) {
    const item = byLot.get(l.item_id ?? '');
    if (item === undefined) {
      if (l.lot) throw new ValidationError({ key: 'inventory.lot.not_by_lot', params: { line: l.line_number, lot: l.lot } }, 'lot');
      continue;
    }
    if (!l.lot) throw new AccountingError('INVENTORY_LOT_REQUIRED', { key: 'inventory.lot.required', params: { item } });
    if (!new Decimal(l.quantity).gt(0)) {
      throw new ValidationError({ key: 'inventory.lot.quantity_invalid', params: { line: l.line_number, quantity: l.quantity } }, 'quantity');
    }
    const kept = await client.query(
      `INSERT INTO invoice_line_lots (tenant_id, entity_id, invoice_line_id, item_id, layer_id, quantity)
       SELECT m.tenant_id, m.entity_id, $4::uuid, y.item_id, y.id, $5::numeric
         FROM inventory_layers y
         JOIN inventory_movements m ON m.id = y.receipt_movement_id AND m.item_id = y.item_id
        WHERE y.item_id = $1 AND m.entity_id = $2 AND m.seq::text = $3`,
      [l.item_id, entityId, l.lot, l.id, l.quantity]
    );
    if (kept.rowCount !== 1) throw new AccountingError('INVENTORY_LOT_NOT_RECEIVED', { key: 'inventory.lot.unknown', params: { item, lot: l.lot } });
  }
}

/** The movement that opened the lot each line sells, by line. */
export async function lotsOfLines(
  client: pg.PoolClient, scope: { tenantId: string; entityId: string }, lineIds: readonly string[]
): Promise<Map<string, string>> {
  const { rows } = await client.query<{ line: string; opened: string }>(
    `SELECT l.invoice_line_id AS line, y.receipt_movement_id AS opened
       FROM invoice_line_lots l JOIN inventory_layers y ON y.id = l.layer_id AND y.item_id = l.item_id
      WHERE l.entity_id = $1 AND l.tenant_id = $2 AND l.invoice_line_id = ANY($3::uuid[])`,
    [scope.entityId, scope.tenantId, lineIds]
  );
  return new Map(rows.map((r) => [r.line, r.opened]));
}
