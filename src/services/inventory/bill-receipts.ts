import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { attestEntryAsync } from '../accounting/posting.js';
import { AccountingError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { writeInventoryMovements, type NewMovement, type WriteResult } from './movement-writer.js';
import type { InventoryScope } from './movement-ledger.js';

// ============================================================
// MNE-001-1206 (#1464, part 5 of 14) · RECEIPTS FROM BILLS, AND THE VOID
// THAT TAKES THEM BACK
//
// A purchase of merchandise enters the item subledger from the bill that
// recognised it (plan of #1464, §4, «Purchase»; plan v2, §6, PR 5):
//
//   · `bill approve`: a line that names an item (`item=`) and posts to that
//     item's inventory account becomes a receipt, in the approval's
//     transaction, dated on the bill's entry, valued at THE LINE'S POSTED
//     DEBIT: its price at the bill's rate, recoverable VAT left out (it has its
//     own line), the tax spread into it where the entity's tax is a cost.
//     NIF C-4, as the corpus summarises it (the registry manual under
//     src/ai/docs, its C-4 section): inventory is valued at acquisition cost.
//     IAS 2, as its IFRS manual carries it: the purchase price and the costs
//     to bring the goods to their present location, recoverable taxes out.
//   · `inventory receipt record`: a bill already posted (an inbox CFDI answered as
//     inventory) whose line posted to the item's account; nothing posts, the
//     value is already in the inventory account.
//   · `bill void`: every receipt of the bill is taken back by a reversal row,
//     dated and tied to the mirror. The purchase did not happen, so the replay
//     costs every later movement as if it never arrived (costing.ts).
//
// A LATE COST (MNE-001-1213, part 12; §4, «Late cost»): a line that says
// `landed=<bill>:<line>`, freight or duties billed after the goods, is no
// receipt of its own. `bill approve` adds what the line posted to the receipt
// of the line it names; the units already sold bear their share in cost of
// sales, by the same re-costing. `bill void` of the freight takes it back, and
// a bill of goods is not voided while a late cost stands on its receipt.
//
// Either way the writer replays the item, so a receipt that covers units sold
// on negative stock (cases N and N0 of plan v2, §4: +400.00 and +200.00), or a
// reversal that uncovers them again, re-costs what was sold: an entry in an
// open period, a draft for a closed one (movement-writer.ts).
//
// The link is the movement's source (`bill_line`, the line's id); no bill
// line is rewritten. A bill line's `item_id` had no reader before this part,
// and old rows may hold any UUID: an entity with no item keeps today's
// behaviour on every path.
// ============================================================

/** The source a receipt from a bill line carries. */
export const BILL_LINE_SOURCE = 'bill_line';

/** What a bill's movements did, with the scope its re-costing entries are attested under. */
export interface BillInventory extends WriteResult {
  scope: InventoryScope;
}

interface ItemRow {
  id: string;
  code: string;
  inventoryAccountId: string;
  inventoryCode: string;
}

interface LineRef {
  id?: string;
  line_number: number;
  account_id: string;
  item_id?: string | null;
  landed_bill_line_id?: string | null;
}

/** The standing receipt a late cost lands on. */
interface LandedReceipt {
  receiptId: string;
  itemId: string;
}

/**
 * The receipts the lines' late costs land on, checked, by the id of the line
 * each names: a line of a bill of the entity, whose goods stand received, and
 * the late cost is coded to their inventory account. Read at `bill create`, at
 * `bill line set` and again at `bill approve`; if the goods are voided at the
 * same moment, the replay refuses the second of the two under the item's lock.
 * CONTRACT: POST /v1/bills and its approve answer 422 for such a line (catalog-info.yaml).
 */
export async function checkLandedLines(client: pg.PoolClient, entityId: string, lines: readonly LineRef[]): Promise<Map<string, LandedReceipt>> {
  const landed = lines.filter((l) => l.landed_bill_line_id);
  const out = new Map<string, LandedReceipt>();
  if (landed.length === 0) return out;
  const { rows } = await client.query<{
    id: string; bill: string; line: number; receipt: string | null; item: string | null; code: string | null; account: string | null; inventory: string | null;
  }>(
    `SELECT l.id, b.bill_number AS bill, l.line_number AS line, m.id AS receipt, i.id AS item, i.item_code AS code,
            i.inventory_account_id AS account, a.code AS inventory
       FROM bill_lines l
       JOIN bills b ON b.id = l.bill_id AND b.entity_id = $1
       LEFT JOIN inventory_movements m ON m.entity_id = b.entity_id AND m.source_type = $3 AND m.source_id = l.id AND m.kind = 'receipt'
             AND NOT EXISTS (SELECT 1 FROM inventory_movements r WHERE r.reverses_movement_id = m.id AND r.entity_id = m.entity_id)
       LEFT JOIN inventory_items i ON i.id = m.item_id AND i.entity_id = b.entity_id
       LEFT JOIN accounts a ON a.id = i.inventory_account_id AND a.entity_id = i.entity_id
      WHERE l.id::text = ANY($2::text[])`,
    [entityId, landed.map((l) => l.landed_bill_line_id), BILL_LINE_SOURCE]
  );
  const goods = new Map(rows.map((r) => [r.id, r]));
  for (const l of landed) {
    if (l.item_id) throw new ValidationError({ key: 'inventory.landed.with_item', params: { line: l.line_number } }, 'landed');
    const target = goods.get(l.landed_bill_line_id!);
    if (!target) {
      throw new ValidationError({ key: 'inventory.landed.line_unknown', params: { line: l.line_number, target: l.landed_bill_line_id! } }, 'landed');
    }
    if (!target.receipt || !target.item) {
      throw new ValidationError({
        key: 'inventory.landed.not_received', params: { line: l.line_number, bill: target.bill, goods: target.line },
      }, 'landed');
    }
    if (target.account !== l.account_id) {
      throw new ValidationError({
        key: 'inventory.landed.account',
        params: { line: l.line_number, code: target.code!, account: await accountCode(client, entityId, l.account_id), inventory: target.inventory! },
      }, 'landed');
    }
    out.set(target.id, { receiptId: target.receipt, itemId: target.item });
  }
  return out;
}

async function accountCode(client: pg.PoolClient, entityId: string, accountId: string): Promise<string> {
  const { rows } = await client.query<{ code: string }>('SELECT code FROM accounts WHERE id = $1 AND entity_id = $2', [accountId, entityId]);
  return rows[0]?.code ?? accountId;
}

/**
 * The items the lines name, checked: each is an item of the entity, and the
 * line posts to that item's inventory account (refused naming the line and
 * both accounts). Read at `bill create` and again at `bill approve`.
 * CONTRACT: POST /v1/bills and its approve answer 422 for such a line (catalog-info.yaml).
 */
export async function checkItemLines(client: pg.PoolClient, entityId: string, lines: readonly LineRef[]): Promise<Map<string, ItemRow>> {
  const named = lines.filter((l) => l.item_id);
  if (named.length === 0) return new Map();
  const r = await client.query<ItemRow>(
    `SELECT i.id, i.item_code AS code, i.inventory_account_id AS "inventoryAccountId", a.code AS "inventoryCode"
       FROM inventory_items i JOIN accounts a ON a.id = i.inventory_account_id AND a.entity_id = i.entity_id
      WHERE i.entity_id = $1 AND i.id::text = ANY($2::text[])`,
    [entityId, named.map((l) => l.item_id)]
  );
  const items = new Map(r.rows.map((row) => [row.id, row]));
  if (items.size === 0) {
    const adopted = await client.query('SELECT 1 FROM inventory_items WHERE entity_id = $1 LIMIT 1', [entityId]);
    if (adopted.rowCount === 0) return items; // No engine here: the column keeps having no reader.
  }
  for (const l of named) {
    const item = items.get(l.item_id!);
    if (!item) throw new ValidationError({ key: 'inventory.bill.item_unknown', params: { line: l.line_number, item: l.item_id! } }, 'item');
    if (item.inventoryAccountId !== l.account_id) {
      throw new ValidationError({
        key: 'inventory.bill.item_account',
        params: { line: l.line_number, code: item.code, account: await accountCode(client, entityId, l.account_id), inventory: item.inventoryCode },
      }, 'item');
    }
  }
  return items;
}

/**
 * What each line debited in the bill's entry, in the functional currency.
 * postBillEntry writes the payable first and then one debit per line in line
 * order; an entry of any other shape (an inbox draft) still tells it when one
 * line alone posts to the account. Otherwise the line is absent.
 */
async function postedCosts(client: pg.PoolClient, entityId: string, entryId: string, lines: readonly LineRef[]): Promise<Map<string, string>> {
  const { rows } = await client.query<{ line_number: number; account_id: string; debit: string | null; credit: string | null; source: string }>(
    `SELECT l.line_number, l.account_id, l.debit_amount::numeric(19,2)::text AS debit,
            l.credit_amount::numeric(19,2)::text AS credit, e.source_type AS source
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE e.id = $1 AND e.entity_id = $2 ORDER BY l.line_number`,
    [entryId, entityId]
  );
  const out = new Map<string, string>();
  for (const [i, l] of lines.entries()) {
    const own = rows[0]?.source === 'bill' ? rows.find((r) => r.line_number === i + 2) : undefined;
    if (own && own.account_id === l.account_id && own.debit) {
      out.set(l.id!, own.debit);
    } else if (lines.filter((x) => x.account_id === l.account_id).length === 1) {
      const net = rows.filter((r) => r.account_id === l.account_id)
        .reduce((s, r) => s.plus(r.debit ?? 0).minus(r.credit ?? 0), new Decimal(0));
      if (net.gt(0)) out.set(l.id!, net.toFixed(2));
    }
  }
  return out;
}

function receiptQuantity(raw: string, line: number): string {
  const q = new Decimal(raw);
  if (!q.gt(0) || q.decimalPlaces() > 4) throw new ValidationError({ key: 'inventory.receive.quantity_invalid', params: { quantity: raw, line } }, 'quantity');
  return q.toString();
}

/** `bill approve`: one receipt per line that names an item and one late cost per line that names a receipt, in the approval's transaction. Null when no line names either. */
export async function receiveApprovedBill(
  client: pg.PoolClient,
  scope: InventoryScope,
  bill: { entry: { id: string; entry_date: string }; lines: ReadonlyArray<LineRef & { id: string; quantity: string }> },
  userId: string
): Promise<BillInventory | null> {
  const items = await checkItemLines(client, scope.entityId, bill.lines);
  const landed = await checkLandedLines(client, scope.entityId, bill.lines);
  if (items.size === 0 && landed.size === 0) return null;
  const costs = await postedCosts(client, scope.entityId, bill.entry.id, bill.lines);
  const cost = (l: LineRef & { id: string }): string => {
    const value = costs.get(l.id);
    if (value === undefined) throw new AccountingError('INVENTORY_RECEIPT_UNPRICED', { key: 'inventory.receive.value_required', params: { line: l.line_number } });
    return value;
  };
  const receipts: NewMovement[] = bill.lines.filter((l) => l.item_id && items.has(l.item_id)).map((l) => ({
    itemId: l.item_id!, kind: 'receipt', date: bill.entry.entry_date, quantity: receiptQuantity(l.quantity, l.line_number), value: cost(l),
    sourceType: BILL_LINE_SOURCE, sourceId: l.id, journalEntryId: bill.entry.id,
  }));
  const lateCosts: NewMovement[] = bill.lines.filter((l) => l.landed_bill_line_id).map((l) => {
    const { receiptId, itemId } = landed.get(l.landed_bill_line_id!)!;
    return {
      itemId, kind: 'cost_adjustment', date: bill.entry.entry_date, quantity: '0', value: cost(l), landsOnMovementId: receiptId,
      sourceType: BILL_LINE_SOURCE, sourceId: l.id, journalEntryId: bill.entry.id,
    };
  });
  return { scope, ...(await writeInventoryMovements(client, scope, userId, [...receipts, ...lateCosts])) };
}

/**
 * `bill void`: every receipt and late cost of the bill still standing is
 * reversed, dated and tied to the mirror. Null when it had none. Refused while
 * a late cost of another bill stands on one of its receipts: that cost would
 * belong to goods that never came in, so its bill is voided first.
 */
export async function reverseBillReceipts(
  client: pg.PoolClient,
  scope: InventoryScope,
  billId: string,
  mirror: { id: string; date: string },
  userId: string
): Promise<BillInventory | null> {
  const { rows } = await client.query<{ id: string; item: string; quantity: string; value: string }>(
    `SELECT m.id, m.item_id AS item, (-m.quantity)::text AS quantity, (-m.value)::numeric(19,2)::text AS value
       FROM inventory_movements m JOIN bill_lines l ON l.id = m.source_id AND l.bill_id = $3
      WHERE m.entity_id = $1 AND m.tenant_id = $2 AND m.source_type = $4 AND m.kind IN ('receipt', 'cost_adjustment')
        AND NOT EXISTS (SELECT 1 FROM inventory_movements r WHERE r.reverses_movement_id = m.id AND r.entity_id = $1)
      ORDER BY l.line_number`,
    [scope.entityId, scope.tenantId, billId, BILL_LINE_SOURCE]
  );
  if (rows.length === 0) return null;
  const { rows: [standing] } = await client.query<{ bill: string; bills: string | null }>(
    `SELECT (SELECT bill_number FROM bills WHERE id = $3 AND entity_id = $1) AS bill,
            string_agg(DISTINCT b.bill_number, ', ' ORDER BY b.bill_number) AS bills
       FROM inventory_movements m
       JOIN bill_lines l ON l.id = m.source_id
       JOIN bills b ON b.id = l.bill_id AND b.entity_id = m.entity_id
      WHERE m.entity_id = $1 AND m.lands_on_movement_id = ANY($2::uuid[])
        AND NOT EXISTS (SELECT 1 FROM inventory_movements r WHERE r.reverses_movement_id = m.id AND r.entity_id = $1)`,
    [scope.entityId, rows.map((r) => r.id), billId]
  );
  if (standing.bills) throw new ConflictError({ key: 'inventory.landed.void_first', params: { bill: standing.bill, bills: standing.bills } });
  const reversals: NewMovement[] = rows.map((r) => ({
    itemId: r.item, kind: 'reversal', date: mirror.date, quantity: new Decimal(r.quantity).toString(), value: r.value,
    reversesMovementId: r.id, journalEntryId: mirror.id,
  }));
  return { scope, ...(await writeInventoryMovements(client, scope, userId, reversals)) };
}

/** Attests, after commit, the re-costing entries a bill's movements posted. */
export function attestBillInventory(inventory: BillInventory | null): void {
  for (const e of inventory?.entries ?? []) attestEntryAsync(inventory!.scope.tenantId, inventory!.scope.entityId, e.id);
}

export interface ReceiveInput {
  billId: string;
  line: number;
  itemCode: string;
  /** Absent: the line's own quantity (the quantity its CFDI states). */
  quantity?: string;
  /** Only when the bill's entry does not tell what the line posted. */
  value?: string;
  userId: string;
}

export interface ReceiveResult extends BillInventory {
  bill: string;
  line: number;
  item: string;
  quantity: string;
  value: string;
  date: string;
}

/**
 * `inventory receipt record`: a line of a posted bill that went to an item's
 * inventory account without naming it (the inbox writes no item) becomes a
 * receipt. Nothing posts for the receipt: its value is already in the account.
 */
export async function receiveBillLine(scope: InventoryScope, input: ReceiveInput): Promise<ReceiveResult> {
  const result = await withTransaction(async (client) => {
    const { rows: [bill] } = await client.query<{ number: string; status: string; entry: string | null; day: string | null }>(
      `SELECT b.bill_number AS number, b.status, b.journal_entry_id AS entry, to_char(e.entry_date, 'YYYY-MM-DD') AS day
         FROM bills b JOIN legal_entities le ON le.id = b.entity_id AND le.tenant_id = $3
         LEFT JOIN journal_entries e ON e.id = b.journal_entry_id AND e.entity_id = b.entity_id
        WHERE b.id = $1 AND b.entity_id = $2
          FOR UPDATE OF b`,
      [input.billId, scope.entityId, scope.tenantId]
    );
    if (!bill) throw new NotFoundError('Bill', input.billId);
    if (!bill.entry || !bill.day || bill.status === 'void') {
      throw new ConflictError({ key: 'inventory.receive.bill_not_posted', params: { bill: bill.number, status: bill.status } });
    }
    const lines = (await client.query<LineRef & { id: string; quantity: string }>(
      'SELECT id, line_number, account_id, item_id, landed_bill_line_id, quantity::text AS quantity FROM bill_lines WHERE bill_id = $1 ORDER BY line_number',
      [input.billId]
    )).rows;
    const line = lines.find((l) => l.line_number === input.line);
    if (!line) throw new NotFoundError('Bill line', `${bill.number} line ${input.line}`);
    const item = (await client.query<{ id: string }>(
      'SELECT id FROM inventory_items WHERE entity_id = $1 AND item_code = $2', [scope.entityId, input.itemCode.trim()]
    )).rows[0];
    if (!item) throw new NotFoundError({ key: 'inventory.item.not_found', params: { code: input.itemCode.trim() } });
    if (line.item_id && line.item_id !== item.id) {
      throw new ConflictError({ key: 'inventory.receive.other_item', params: { bill: bill.number, line: input.line, code: input.itemCode.trim() } });
    }
    await checkItemLines(client, scope.entityId, [{ ...line, item_id: item.id }]);
    // A late cost is already in the item, on the receipt it names: received as units it would count twice.
    await checkLandedLines(client, scope.entityId, [{ ...line, item_id: item.id }]);
    const before = await client.query<{ day: string }>(
      `SELECT movement_date::text AS day FROM inventory_movements
        WHERE entity_id = $1 AND source_type = $2 AND source_id = $3 AND kind = 'receipt'`,
      [scope.entityId, BILL_LINE_SOURCE, line.id]
    );
    if (before.rows[0]) {
      throw new ConflictError({ key: 'inventory.receive.already', params: { bill: bill.number, line: input.line, date: before.rows[0].day } });
    }
    const posted = (await postedCosts(client, scope.entityId, bill.entry, lines)).get(line.id);
    const given = input.value === undefined ? undefined : new Decimal(input.value.trim() || 'NaN');
    if (given && (!given.isFinite() || given.lt(0) || given.decimalPlaces() > 2)) {
      throw new ValidationError({ key: 'inventory.opening.value_invalid', params: { value: input.value! } }, 'value');
    }
    if (posted && given && !given.eq(posted)) {
      throw new ConflictError({ key: 'inventory.receive.value_differs', params: { bill: bill.number, line: input.line, posted, value: given.toFixed(2) } });
    }
    const value = posted ?? given?.toFixed(2);
    if (value === undefined) throw new AccountingError('INVENTORY_RECEIPT_UNPRICED', { key: 'inventory.receive.value_required', params: { line: input.line } });
    const quantity = receiptQuantity(input.quantity ?? line.quantity, input.line);
    const written = await writeInventoryMovements(client, scope, input.userId, [{
      itemId: item.id, kind: 'receipt', date: bill.day, quantity, value,
      sourceType: BILL_LINE_SOURCE, sourceId: line.id, journalEntryId: bill.entry,
    }]);
    await registrarAuditoria(client, {
      tenantId: scope.tenantId, legalEntityId: scope.entityId, userId: input.userId, action: 'create',
      entityType: 'inventory_movement', entityId: written.movements[0].id,
      newValues: { item: input.itemCode.trim(), kind: 'receipt', bill: bill.number, line: input.line, date: bill.day, quantity, value },
      reason: `inventory receipt record: ${bill.number} line ${input.line}`,
    });
    return { scope, ...written, bill: bill.number, line: input.line, item: input.itemCode.trim(), quantity, value, date: bill.day };
  });
  attestBillInventory(result);
  return result;
}
