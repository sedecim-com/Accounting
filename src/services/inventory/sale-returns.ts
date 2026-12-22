import type pg from 'pg';
import Decimal from 'decimal.js';
import { attestEntryAsync, voidJournalEntryInTx } from '../accounting/posting.js';
import type { JournalEntry } from '../../types/index.js';
import { ConflictError, ValidationError } from '../../utils/errors.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { tenantDe } from '../audit/audit-log.js';
import { costPoster, INVOICE_LINE_SOURCE, type CostEntry } from './invoice-cost.js';
import { writeInventoryMovements, type WriteResult } from './movement-writer.js';
import type { InventoryScope } from './movement-ledger.js';

// ============================================================
// MNE-001-1208 (#1464, part 7 of 14) · THE COST OF A SALE, TAKEN BACK
//
// Two documents undo a sale of merchandise (plan of #1464, comment 7653987993,
// §4, «Customer return» and «Void»; plan v2, comment 7654736663, §2 and §6):
//
//   · A CREDIT NOTE of the return type that states the units it returns
//     (`--return <line>=<quantity>`, kept in `credit_note_returns` while the
//     note is a draft). `credit-note issue` writes one `sale_return` per line,
//     in the transaction of the note's entry and dated on the note, at the cost
//     its sale should have had, and posts the opposite of the sale's cost as an
//     entry of its own (`credit_note_cost`): Dr inventory · Cr cost of sales.
//     A note that states no units moves none, as before this part.
//   · THE VOID OF THE INVOICE. The cost entry is mirrored in the transaction of
//     the revenue's mirror and on its day (never before the sale), and each
//     sale is taken back by a `reversal`. What a later document re-costed is
//     given back by the writer, as any other difference. If any of it is
//     refused, nothing is voided.
//
// THE NORM, as the corpus states it (the owner's answer 9 of 12 Dec 2026):
// NIF C-4, its summary in the registry manual under src/ai/docs: a sale debits
// cost of sales and credits inventory. IAS 2, in the corpus manual on
// non-financial assets: the carrying amount goes to cost of sales in the period
// the revenue is recognised. Neither summary states the return; the approved
// plan reads it from them: the cost follows the revenue back, with the entry
// crossed.
//
// UNITS COME BACK ONCE. An invoice with units a note already returned is not
// voided: its void would bring them back again. The way out is to undo the note
// first (`entry reverse` of the note's entry, the only door a note has), which
// takes its units out again (`reverseNoteReturns`), or to return the rest with
// another note. A note drafted before the void is refused at issue.
//
// An invoice issued before part 6, or whose lines name no item, has no sale
// movement: its void and its notes do what they did, after one read.
// ============================================================

/** The source of a return: its row in `credit_note_returns`. */
export const NOTE_RETURN_SOURCE = 'credit_note_return';
/** The source of the entry that takes back the cost of the units a note returned. */
export const NOTE_COST_SOURCE = 'credit_note_cost';

/** Units of one invoice line a note returns, as `credit-note create` states them. */
export interface ReturnedUnits {
  /** The line's number on the invoice. */
  line: number;
  quantity: string;
}

/** What issuing a note with returned units did. */
export interface NoteReturn extends WriteResult {
  scope: InventoryScope;
  /** Null when the units had left at no cost. */
  costEntry: CostEntry | null;
  lines: Array<{ line: number; item: string; quantity: string; cost: string }>;
}

/** What taking movements back did: the mirrors of their cost entries, and the re-costing. */
export interface CostReversal extends WriteResult {
  scope: InventoryScope;
  costReversals: CostEntry[];
}

/** `x` has a reversal row. Takes the alias of an inventory_movements row. */
const reversedSql = (alias: string): string =>
  `EXISTS (SELECT 1 FROM inventory_movements rv WHERE rv.reverses_movement_id = ${alias}.id AND rv.entity_id = ${alias}.entity_id)`;

interface SoldLine {
  line: number;
  lineId: string;
  sale: string;
  item: string;
  code: string;
  sold: string;
  date: string;
  undone: boolean;
}

/** The sales of an invoice's lines, by line number. */
async function soldLines(client: pg.PoolClient, scope: InventoryScope, invoiceId: string): Promise<Map<number, SoldLine>> {
  const { rows } = await client.query<SoldLine>(
    `SELECT l.line_number AS line, l.id AS "lineId", m.id AS sale, m.item_id AS item, i.item_code AS code,
            (-m.quantity)::text AS sold, m.movement_date::text AS date, ${reversedSql('m')} AS undone
       FROM invoice_lines l
       JOIN inventory_movements m ON m.source_type = $4 AND m.source_id = l.id AND m.kind = 'sale'
        AND m.entity_id = $1 AND m.tenant_id = $2
       JOIN inventory_items i ON i.id = m.item_id AND i.entity_id = m.entity_id
      WHERE l.invoice_id = $3`,
    [scope.entityId, scope.tenantId, invoiceId, INVOICE_LINE_SOURCE]
  );
  return new Map(rows.map((r) => [r.line, r]));
}

/** `credit-note create`: checks the units the draft returns and keeps them. The caller holds the invoice's lock. */
export async function recordNoteReturns(
  client: pg.PoolClient,
  scope: InventoryScope,
  note: { id: string; type: string; date: string; invoice: { id: string; number: string } | null },
  returns: readonly ReturnedUnits[]
): Promise<void> {
  if (returns.length === 0) return;
  if (note.type !== 'devolucion' || !note.invoice) {
    throw new ValidationError({ key: 'inventory.return.needs_devolucion', params: { type: note.type } }, 'returns');
  }
  const invoice = note.invoice.number;
  const sold = await soldLines(client, scope, note.invoice.id);
  const seen = new Set<number>();
  for (const { line, quantity: raw } of returns) {
    if (seen.has(line)) throw new ValidationError({ key: 'inventory.return.line_twice', params: { line } }, 'returns');
    seen.add(line);
    let quantity: Decimal;
    try {
      quantity = new Decimal(raw);
    } catch {
      quantity = new Decimal(NaN);
    }
    if (!quantity.isFinite() || !quantity.gt(0) || quantity.decimalPlaces() > 4) {
      throw new ValidationError({ key: 'inventory.return.quantity_invalid', params: { line, quantity: raw } }, 'returns');
    }
    const sale = sold.get(line);
    if (!sale) throw new ValidationError({ key: 'inventory.return.no_sale', params: { invoice, line } }, 'returns');
    if (sale.undone) throw new ConflictError({ key: 'inventory.return.sale_undone', params: { invoice, line } });
    if (note.date < sale.date) {
      throw new ValidationError({ key: 'inventory.return.before_sale', params: { invoice, line, date: note.date, sold: sale.date } }, 'credit_date');
    }
    // What other notes return, drafts included; a note whose return was taken back no longer counts.
    const { rows: [claimed] } = await client.query<{ q: string }>(
      `SELECT COALESCE(SUM(r.quantity), 0)::text AS q
         FROM credit_note_returns r JOIN credit_notes cn ON cn.id = r.credit_note_id AND cn.entity_id = r.entity_id
        WHERE r.invoice_line_id = $1 AND r.entity_id = $2 AND cn.status <> 'void'
          AND NOT EXISTS (SELECT 1 FROM inventory_movements m
                           WHERE m.source_type = $3 AND m.source_id = r.id AND m.entity_id = r.entity_id AND ${reversedSql('m')})`,
      [sale.lineId, scope.entityId, NOTE_RETURN_SOURCE]
    );
    const left = new Decimal(sale.sold).minus(claimed.q);
    if (quantity.gt(left)) {
      throw new ValidationError({
        key: 'inventory.return.exceeds',
        params: { invoice, line, item: sale.code, quantity: quantity.toString(), sold: new Decimal(sale.sold).toString(), left: left.toString() },
      }, 'returns');
    }
    await client.query(
      `INSERT INTO credit_note_returns (tenant_id, entity_id, credit_note_id, invoice_line_id, quantity) VALUES ($1, $2, $3, $4, $5)`,
      [scope.tenantId, scope.entityId, note.id, sale.lineId, quantity.toString()]
    );
  }
}

/** `credit-note issue`, after the note's entry and in its transaction. Null when the note returns no units. */
export async function returnNoteUnits(
  client: pg.PoolClient,
  scope: InventoryScope,
  note: { id: string; number: string; date: string; invoiceId: string | null },
  userId: string
): Promise<NoteReturn | null> {
  const { rows } = await client.query<{ id: string; quantity: string; line: number; invoice: string }>(
    `SELECT r.id, r.quantity::text AS quantity, l.line_number AS line, i.invoice_number AS invoice
       FROM credit_note_returns r
       JOIN invoice_lines l ON l.id = r.invoice_line_id
       JOIN invoices i ON i.id = l.invoice_id AND i.entity_id = r.entity_id
      WHERE r.credit_note_id = $1 AND r.entity_id = $2 AND r.tenant_id = $3 AND l.invoice_id = $4
      ORDER BY l.line_number`,
    [note.id, scope.entityId, scope.tenantId, note.invoiceId]
  );
  if (rows.length === 0) return null;
  const sold = await soldLines(client, scope, note.invoiceId!);
  const units = rows.map((r) => ({ ...r, sale: sold.get(r.line)! }));
  const undone = units.find((u) => u.sale.undone);
  if (undone) throw new ConflictError({ key: 'inventory.return.sale_undone', params: { invoice: undone.invoice, line: undone.line } });

  const { out, postSaleCost } = costPoster(client, scope, userId, {
    date: note.date, sourceType: NOTE_COST_SOURCE, sourceId: note.id, reference: note.number,
    title: `Cost of returned units - Credit note ${note.number}`,
    lineOf: (id) => units.find((u) => u.id === id)!.line,
  });
  const written = await writeInventoryMovements(client, scope, userId, units.map((u) => ({
    itemId: u.sale.item, kind: 'sale_return' as const, date: note.date, quantity: new Decimal(u.quantity).toString(),
    returnsMovementId: u.sale.sale, sourceType: NOTE_RETURN_SOURCE, sourceId: u.id,
  })), { postSaleCost });
  return {
    scope, ...written, costEntry: out.entry,
    lines: units.map((u) => ({
      line: u.line, item: u.sale.code, quantity: new Decimal(u.quantity).toFixed(4), cost: new Decimal(out.bySource.get(u.id)!.value).toFixed(2),
    })),
  };
}

interface Standing {
  id: string;
  item: string;
  quantity: string;
  value: string;
  date: string;
  entry: string | null;
}

/** Takes movements back whole: the mirror of each cost entry they name, then one reversal per movement, all on one day. */
async function takeBack(
  client: pg.PoolClient, scope: InventoryScope, rows: readonly Standing[], day: string, memo: string, userId: string
): Promise<CostReversal> {
  // Never before what it takes back: a document dated ahead can be annulled today.
  const date = rows.reduce((max, r) => (r.date > max ? r.date : max), day);
  const mirrors = new Map<string, CostEntry>();
  for (const id of new Set(rows.map((r) => r.entry))) {
    if (!id) continue;
    const { entry, reversal } = await voidJournalEntryInTx(client, id, userId, memo, date);
    if (reversal) mirrors.set(id, { id: reversal.id, number: reversal.entry_number, date, amount: new Decimal(entry.total_debits).toFixed(2) });
  }
  const written = await writeInventoryMovements(client, scope, userId, rows.map((r) => ({
    itemId: r.item, kind: 'reversal' as const, date, quantity: new Decimal(r.quantity).neg().toString(), value: new Decimal(r.value).neg().toFixed(2),
    reversesMovementId: r.id, ...(r.entry ? { journalEntryId: mirrors.get(r.entry)?.id } : {}),
  })));
  return { scope, ...written, costReversals: [...mirrors.values()] };
}

/** `invoice void`, after the mirror of the revenue and in its transaction. Null when no line of the invoice sold an item. */
export async function reverseInvoiceCost(
  client: pg.PoolClient,
  scope: InventoryScope,
  invoice: { id: string; number: string },
  mirror: { date: string; memo: string },
  userId: string
): Promise<CostReversal | null> {
  const { rows } = await client.query<Standing & { line: number; code: string; notes: string | null }>(
    `SELECT m.id, m.item_id AS item, m.quantity::text AS quantity, m.value::text AS value, m.movement_date::text AS date,
            m.journal_entry_id AS entry, l.line_number AS line, i.item_code AS code,
            (SELECT string_agg(DISTINCT cn.credit_note_number, ', ')
               FROM inventory_movements b
               JOIN credit_note_returns r ON r.id = b.source_id AND r.entity_id = b.entity_id
               JOIN credit_notes cn ON cn.id = r.credit_note_id AND cn.entity_id = r.entity_id
              WHERE b.returns_movement_id = m.id AND b.entity_id = m.entity_id AND NOT ${reversedSql('b')}) AS notes
       FROM invoice_lines l
       JOIN inventory_movements m ON m.source_type = $4 AND m.source_id = l.id AND m.kind = 'sale'
        AND m.entity_id = $1 AND m.tenant_id = $2
       JOIN inventory_items i ON i.id = m.item_id AND i.entity_id = m.entity_id
      WHERE l.invoice_id = $3 AND NOT ${reversedSql('m')}
      ORDER BY l.line_number`,
    [scope.entityId, scope.tenantId, invoice.id, INVOICE_LINE_SOURCE]
  );
  if (rows.length === 0) return null;
  const returned = rows.find((r) => r.notes);
  if (returned) {
    throw new ConflictError({
      key: 'inventory.void.units_returned',
      params: { invoice: invoice.number, line: returned.line, item: returned.code, notes: returned.notes! },
    });
  }
  return takeBack(client, scope, rows, mirror.date, mirror.memo, userId);
}

/**
 * The reversal of a credit note's entry (`entry reverse`, `entry void`), in its
 * transaction: the units the note brought back leave again, and the entry of
 * their cost is mirrored. Returns what it posted, for the caller to attest;
 * nothing when the note returned no units.
 */
export async function reverseNoteReturns(
  client: pg.PoolClient, note: JournalEntry, mirror: JournalEntry, userId: string
): Promise<JournalEntry[]> {
  if (!note.source_id) return [];
  const { rows } = await client.query<Standing>(
    `SELECT m.id, m.item_id AS item, m.quantity::text AS quantity, m.value::text AS value, m.movement_date::text AS date, m.journal_entry_id AS entry
       FROM credit_note_returns r
       JOIN inventory_movements m ON m.source_type = $3 AND m.source_id = r.id AND m.entity_id = r.entity_id
      WHERE r.credit_note_id = $1 AND r.entity_id = $2 AND NOT ${reversedSql('m')}
      ORDER BY m.item_id, m.seq`,
    [note.source_id, note.entity_id, NOTE_RETURN_SOURCE]
  );
  if (rows.length === 0) return [];
  const scope = { tenantId: await tenantDe(client, note.entity_id), entityId: note.entity_id };
  const back = await takeBack(client, scope, rows, toCalendarDate(mirror.entry_date), `the credit note's entry ${note.entry_number} was reversed`, userId);
  const posted = await client.query<JournalEntry>(
    'SELECT * FROM journal_entries WHERE entity_id = $1 AND id = ANY($2::uuid[])',
    [note.entity_id, [...back.costReversals, ...back.entries].map((e) => e.id)]
  );
  return posted.rows;
}

/** Attests, after commit, every entry a return or a taken-back cost posted. */
export function attestReturns(done: NoteReturn | CostReversal | null): void {
  if (!done) return;
  const own = 'costReversals' in done ? done.costReversals : done.costEntry ? [done.costEntry] : [];
  for (const e of [...own, ...done.entries]) attestEntryAsync(done.scope.tenantId, done.scope.entityId, e.id);
}
