import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { createInvoice, issueInvoice, voidInvoice } from '../../src/services/ar/invoice-service.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { openInventoryItem, recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1208 (#1464, part 7 of 14) · THE RETURN BY CREDIT NOTE AND THE
// INVOICE VOID THAT REVERSE THE COST OF SALES
//
// Measured on the parent (the branch of MNE-001-1207): a credit note took the
// revenue back and the item never got its units; `invoice void` reversed the
// revenue entry and left the cost entry and the sale standing. The hand
// figures of the plan on #1464 (comment 7653987993, §9, case D; §4, «Void» and
// «Customer return») and of plan v2 (comment 7654736663, §2 and §6, PR 7),
// approved with the owner's answers of 12 Dec 2026 (comment 7654188496):
//
//   · D · 10 of the 50 sold come back: 110.00 at weighted average, 100.00
//     under FIFO, Dr 1140 · Cr 5100; the other 40 take the rest (440.00 and
//     400.00) and the item is whole again;
//   · a return after a re-costing comes back at the cost the sale should have
//     had: 575.00 for 50, so 10 are 115.00;
//   · the void mirrors the cost entry in the revenue mirror's transaction and
//     day, and the item is what it was before the sale.
//
// "Today" is 15 April 2026, so a void has a day of its own. Synthetic data only.
// ============================================================

const TODAY = '2026-04-15';
let f: Fixture;
let email: string;
let customerId: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

async function item(code: string): Promise<string> {
  return (await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId })).id;
}

const receive = (id: string, date: string, quantity: string, value: string) =>
  recordInventoryMovements(scope(), f.userId, [{ itemId: id, kind: 'receipt', date, quantity, value }]);

/** Case A's purchases: 100 @ 10.00 and 100 @ 12.00. */
async function caseA(code: string): Promise<string> {
  const id = await item(code);
  await receive(id, '2026-03-01', '100', '1000.00');
  await receive(id, '2026-03-02', '100', '1200.00');
  return id;
}

/** An issued invoice on 4100 at 16 %, a line per item (null: a line that names none). */
async function sell(lines: Array<{ itemId: string | null; quantity: string }>, date = '2026-03-20') {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: '2026-05-20', currency_code: 'MXN', created_by: f.userId,
    lines: lines.map((l) => ({ revenue_account_id: f.cuentas['4100'], item_id: l.itemId, quantity: l.quantity, unit_price: '20.00', tax_rate: '16' })),
  });
  return { draft, issued: await issueInvoice(draft.id, f.userId, { entityId: f.entityId }) };
}

/** A draft note on the invoice that returns `quantity` units of a line, at 20.00 each. */
const note = (invoiceId: string, quantity: string, over: { line?: number; type?: string; date?: string } = {}) =>
  createCreditNote({
    entity_id: f.entityId, invoice_id: invoiceId, type: over.type ?? 'devolucion', credit_date: over.date ?? '2026-04-01',
    subtotal: (Number(quantity) * 20).toFixed(2), returns: [{ line: over.line ?? 1, quantity }],
  }, f.userId);

const issueNote = (id: string) => issueCreditNote(f.entityId, id, f.userId);
const returnUnits = async (invoiceId: string, quantity: string, over: Parameters<typeof note>[2] = {}) =>
  issueNote((await note(invoiceId, quantity, over)).id);
const annul = (invoiceId: string, dryRun = false) =>
  voidInvoice(invoiceId, f.userId, { entityId: f.entityId, reason: 'Se facturó dos veces', dryRun });

const cache = async (id: string) => {
  const { q, v } = (await query<{ q: string; v: string }>(
    `SELECT current_quantity::numeric(19,4)::text AS q, current_value::numeric(19,2)::text AS v
       FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];
  return `${q} / ${v}`;
};

const movements = async (id: string) =>
  (await query<{ row: string; id: string; source: string | null; entry: string | null; reverses: string | null; returns: string | null }>(
    `SELECT kind || ' ' || movement_date || ' ' || quantity::numeric(19,4) || ' ' || value::numeric(19,2) AS row, id::text AS id,
            source_type AS source, journal_entry_id::text AS entry, reverses_movement_id::text AS reverses, returns_movement_id::text AS returns
       FROM inventory_movements WHERE item_id = $1 AND entity_id = $2 ORDER BY seq`,
    [id, f.entityId]
  )).rows;

const entryLines = async (entryId: string) =>
  (await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY a.code, l.line_number`,
    [entryId]
  )).rows.map((r) => r.line);

/** What the entries the item's movements name left on an account: inventory (1140) ties to the item's value less its receipts. */
const onAccount = async (id: string, code: string) =>
  (await query<{ net: string }>(
    `SELECT COALESCE(sum(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS net
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id AND a.code = $3
      WHERE l.journal_entry_id IN (SELECT journal_entry_id FROM inventory_movements WHERE item_id = $1 AND entity_id = $2)`,
    [id, f.entityId, code]
  )).rows[0].net;

const layers = async (id: string) =>
  (await query<{ l: string }>(
    `SELECT acquired_date || ' ' || remaining_quantity::numeric(19,4) || ' / ' || remaining_value::numeric(19,2) AS l
       FROM inventory_layers WHERE item_id = $1 ORDER BY acquired_date`, [id]
  )).rows.map((r) => r.l);

const entryCount = async () =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n);

const sources = async (docId: string) =>
  (await query<{ s: string }>(
    `SELECT source_type || ' ' || entry_date || CASE WHEN reversed_by_entry_id IS NULL THEN '' ELSE ' reversed' END AS s
       FROM journal_entries WHERE entity_id = $1 AND source_id = $2 ORDER BY source_type COLLATE "C"`,
    [f.entityId, docId]
  )).rows.map((r) => r.s);

async function refusal(p: Promise<unknown>): Promise<{ key?: string; en: string; es: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { key: err.messageKey?.key, en: err.localized?.('en') ?? err.message, es: err.localized?.('es') ?? err.message };
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(`${TODAY}T18:00:00Z`));
  f = await crearInquilino('MNE-001-1208 returns and void');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1208', 'Tiendas del Centro SA', 'TCE060101AB1', 'rfc', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
}, 240_000);

afterAll(async () => {
  vi.useRealTimers();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an invoice issued before the entity had an item', () => {
  it('is voided and credited exactly as before: no cost, no movement, and there are no units to return', async () => {
    const stray = uuidv4();
    const a = await sell([{ itemId: stray, quantity: '5' }]);
    const b = await sell([{ itemId: stray, quantity: '5' }]);
    await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', email);
    await item('LATE-1'); // The entity adopts the engine now.

    const voided = await annul(a.draft.id);
    expect(voided.reversalEntryId).not.toBeNull();
    expect(voided.inventory).toBeNull();
    expect(await sources(a.draft.id)).toEqual(['invoice 2026-03-20 reversed']);

    expect((await refusal(note(b.draft.id, '1'))).key).toBe('inventory.return.no_sale');
    const plain = await createCreditNote({ entity_id: f.entityId, invoice_id: b.draft.id, type: 'devolucion', credit_date: '2026-04-01', subtotal: '20.00' }, f.userId);
    const issued = await issueNote(plain.id);
    expect(issued.inventory).toBeNull();
    expect(await entryLines(issued.journalEntry!.id)).toEqual(['1120 0.00/23.20', '2120 3.20/0.00', '4400 20.00/0.00']);
    expect(await sources(plain.id)).toEqual(['credit_note 2026-04-01']);
    expect((await query('SELECT 1 FROM inventory_movements WHERE entity_id = $1', [f.entityId])).rowCount).toBe(0);
  });
});

describe('D · a return at weighted average', () => {
  let id = '';
  let invoice = '';
  let first = '';

  it('10 of the 50 sold come back at 110.00, Dr 1140 · Cr 5100, beside the note\'s own entry', async () => {
    id = await caseA('D-1');
    invoice = (await sell([{ itemId: id, quantity: '50' }])).draft.id;
    const draft = await note(invoice, '10');
    first = draft.id;
    // A draft moves nothing.
    expect(await cache(id)).toBe('150.0000 / 1650.00');

    const issued = await issueNote(draft.id);
    expect(await entryLines(issued.journalEntry!.id)).toEqual(['1120 0.00/232.00', '2120 32.00/0.00', '4400 200.00/0.00']);
    expect(issued.inventory?.costEntry).toMatchObject({ date: '2026-04-01', amount: '110.00' });
    expect(issued.inventory?.lines).toEqual([{ line: 1, item: 'D-1', quantity: '10.0000', cost: '110.00' }]);
    expect(await entryLines(issued.inventory!.costEntry!.id)).toEqual(['1140 110.00/0.00', '5100 0.00/110.00']);
    expect(await sources(draft.id)).toEqual(['credit_note 2026-04-01', 'credit_note_cost 2026-04-01']);

    const rows = await movements(id);
    expect(rows[3]).toMatchObject({
      row: 'sale_return 2026-04-01 10.0000 110.00', source: 'credit_note_return', entry: issued.inventory!.costEntry!.id, returns: rows[2].id,
    });
    expect(await cache(id)).toBe('160.0000 / 1760.00');
  });

  it('issuing the note again posts nothing a second time', async () => {
    const before = await entryCount();
    const again = await issueNote(first);
    expect(again).toMatchObject({ alreadyPosted: true, inventory: null });
    expect(await entryCount()).toBe(before);
    expect(await movements(id)).toHaveLength(4);
  });

  it('no more units come back than were sold, counting the notes still in draft', async () => {
    const r = await refusal(note(invoice, '40.0001'));
    expect(r.key).toBe('inventory.return.exceeds');
    expect(r.en).toContain('40');
    expect((await query(`SELECT 1 FROM credit_notes WHERE invoice_id = $1`, [invoice])).rowCount).toBe(1);
  });

  it('the other 40 take the rest, 440.00, and the item is what it was before the sale', async () => {
    const issued = await returnUnits(invoice, '40');
    expect(issued.inventory?.costEntry?.amount).toBe('440.00');
    expect(await cache(id)).toBe('200.0000 / 2200.00');
    expect(await onAccount(id, '1140')).toBe('0.00');
  });
});

describe('a return after a re-costing', () => {
  it('comes back at the cost the sale should have had: 115.00, and the rest at 460.00', async () => {
    const id = await item('R-1');
    await receive(id, '2026-03-03', '100', '1000.00');
    const { draft, issued } = await sell([{ itemId: id, quantity: '50' }]);
    expect(issued.inventory?.costEntry?.amount).toBe('500.00');
    expect((await receive(id, '2026-03-10', '100', '1300.00')).entries[0].amount).toBe('75.00'); // The sale should cost 575.00.

    expect((await returnUnits(draft.id, '10')).inventory?.costEntry?.amount).toBe('115.00');
    expect(await cache(id)).toBe('160.0000 / 1840.00');
    expect((await returnUnits(draft.id, '40')).inventory?.costEntry?.amount).toBe('460.00');
    expect(await cache(id)).toBe('200.0000 / 2300.00');
    expect(await onAccount(id, '5100')).toBe('0.00');
  });

  it('a purchase that arrives after the return re-costs the sale and the return: +75.00 in March, −15.00 in April', async () => {
    const id = await item('R-2');
    await receive(id, '2026-03-03', '100', '1000.00');
    const { draft } = await sell([{ itemId: id, quantity: '50' }]);
    expect((await returnUnits(draft.id, '10')).inventory?.costEntry?.amount).toBe('100.00');
    const late = await receive(id, '2026-03-10', '100', '1300.00');
    expect(late.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-20 75.00', '2026-04-01 15.00']);
    expect(await entryLines(late.entries[1].id)).toEqual(['1140 15.00/0.00', '5100 0.00/15.00']);
    // 40 units stay sold: 575.00 − 115.00.
    expect(await onAccount(id, '5100')).toBe('460.00');
    expect(await cache(id)).toBe('160.0000 / 1840.00');
  });
});

describe('the void of an invoice reverses its cost', () => {
  it('both entries are mirrored on the day of the void, and the item is what it was; a second void posts nothing', async () => {
    const id = await caseA('V-1');
    const { draft, issued } = await sell([{ itemId: id, quantity: '50' }, { itemId: null, quantity: '1' }]);
    const voided = await annul(draft.id);
    expect(await entryLines(voided.reversalEntryId!)).toEqual(['1120 0.00/1183.20', '2120 163.20/0.00', '4100 1000.00/0.00', '4100 20.00/0.00']);
    expect(voided.inventory?.costReversals).toHaveLength(1);
    expect(voided.inventory!.costReversals[0]).toMatchObject({ date: TODAY, amount: '550.00' });
    expect(await entryLines(voided.inventory!.costReversals[0].id)).toEqual(['1140 550.00/0.00', '5100 0.00/550.00']);
    expect(voided.inventory?.entries).toEqual([]);
    expect(await sources(draft.id)).toEqual(['invoice 2026-03-20 reversed', 'invoice_cost 2026-03-20 reversed']);
    const mirrored = await query<{ m: string }>('SELECT reversed_by_entry_id::text AS m FROM journal_entries WHERE id = $1', [issued.inventory!.costEntry!.id]);
    expect(mirrored.rows[0].m).toBe(voided.inventory!.costReversals[0].id);

    const rows = await movements(id);
    expect(rows[3]).toMatchObject({ row: `reversal ${TODAY} 50.0000 550.00`, entry: voided.inventory!.costReversals[0].id, reverses: rows[2].id });
    expect(await cache(id)).toBe('200.0000 / 2200.00');
    expect(await onAccount(id, '1140')).toBe('0.00');

    const before = await entryCount();
    await expect(annul(draft.id)).rejects.toThrow();
    expect(await entryCount()).toBe(before);
    expect(await movements(id)).toHaveLength(4);
  });

  it('a sale re-costed after it was issued leaves nothing behind: the mirror of 500.00 and the 75.00 of its re-costing', async () => {
    const id = await item('V-2');
    await receive(id, '2026-03-03', '100', '1000.00');
    const { draft } = await sell([{ itemId: id, quantity: '50' }]);
    await receive(id, '2026-03-10', '100', '1300.00');
    const voided = await annul(draft.id);
    expect(voided.inventory?.costReversals.map((r) => r.amount)).toEqual(['500.00']);
    expect(voided.inventory?.entries.map((e) => `${e.date} ${e.amount}`)).toEqual([`${TODAY} 75.00`]);
    expect(await entryLines(voided.inventory!.entries[0].id)).toEqual(['1140 75.00/0.00', '5100 0.00/75.00']);
    expect(await cache(id)).toBe('200.0000 / 2300.00');
    expect(await onAccount(id, '5100')).toBe('0.00');
  });

  it('N · a sale on negative stock: the units it never had stop waiting, and the next purchase re-costs nothing', async () => {
    const id = await item('V-3');
    await openInventoryItem(scope(), { code: 'V-3', quantity: '10', value: '1000.00', asOf: '2026-03-01', source: 'conteo', userId: f.userId });
    const { draft } = await sell([{ itemId: id, quantity: '30' }]);
    expect(await cache(id)).toBe('-20.0000 / -2000.00');
    await annul(draft.id);
    expect(await cache(id)).toBe('10.0000 / 1000.00');
    expect(await receive(id, '2026-04-16', '50', '6000.00')).toMatchObject({ entries: [], drafts: [] });
    expect(await cache(id)).toBe('60.0000 / 7000.00');
    expect(await onAccount(id, '5100')).toBe('0.00');
  });

  it('N0 · a sale never costed: no cost entry to mirror, and what a purchase re-costed is given back', async () => {
    const id = await item('V-4');
    const { draft } = await sell([{ itemId: id, quantity: '5' }]);
    expect((await receive(id, '2026-03-25', '10', '400.00')).entries[0].amount).toBe('200.00');
    const voided = await annul(draft.id);
    expect(voided.inventory?.costReversals).toEqual([]);
    expect(voided.inventory?.entries.map((e) => e.amount)).toEqual(['200.00']);
    expect(await cache(id)).toBe('10.0000 / 400.00');
    expect(await onAccount(id, '5100')).toBe('0.00');
  });

  it('a sale whose month is closed: the mirror is posted today and nothing enters the closed month', async () => {
    const id = await caseA('V-5');
    const { draft } = await sell([{ itemId: id, quantity: '50' }]);
    const march = () => query('SELECT id FROM journal_entries WHERE entity_id = $1 AND fiscal_period_id = $2', [f.entityId, f.periodos[3]]);
    const before = (await march()).rowCount;
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [f.periodos[3], f.entityId]);
    try {
      const voided = await annul(draft.id);
      expect(voided.inventory?.drafts).toEqual([]);
      expect((await march()).rowCount).toBe(before);
      expect(await cache(id)).toBe('200.0000 / 2200.00');
    } finally {
      await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1 AND entity_id = $2`, [f.periodos[3], f.entityId]);
    }
  });

  it('a sale of a closed month whose re-costing waits as a draft: the void withdraws the draft and leaves nothing to recognise', async () => {
    const id = await item('V-8');
    await openInventoryItem(scope(), { code: 'V-8', quantity: '10', value: '1000.00', asOf: '2026-03-01', source: 'conteo', userId: f.userId });
    const { draft } = await sell([{ itemId: id, quantity: '30' }]);
    const setMarch = (status: string) => query('UPDATE fiscal_periods SET status = $3 WHERE id = $1 AND entity_id = $2', [f.periodos[3], f.entityId, status]);
    await setMarch('hard_close');
    try {
      const covering = await receive(id, '2026-04-02', '50', '6000.00');
      expect(covering.drafts.map((d) => d.amount)).toEqual(['400.00']);
      const voided = await annul(draft.id);
      expect(voided.inventory?.costReversals.map((r) => r.amount)).toEqual(['3000.00']);
      expect(voided.inventory).toMatchObject({ entries: [], drafts: [] });
      expect((await query<{ status: string }>('SELECT status FROM ai_drafts WHERE id = $1', [covering.drafts[0].id])).rows[0].status).toBe('rejected');
      expect((await movements(id)).slice(-2).map((m) => `${m.row} ${m.entry}`)).toEqual([
        `recost ${TODAY} 0.0000 -400.00 null`, `recost ${TODAY} 0.0000 400.00 null`,
      ]);
      expect(await cache(id)).toBe('60.0000 / 7000.00');
      expect(await onAccount(id, '5100')).toBe('0.00');
    } finally {
      await setMarch('open');
    }
  });

  it('the dry run shows the mirror of the cost and writes nothing', async () => {
    const id = await caseA('V-6');
    const { draft } = await sell([{ itemId: id, quantity: '50' }]);
    const before = await entryCount();
    const preview = await annul(draft.id, true);
    expect(preview.inventory?.costReversals[0].amount).toBe('550.00');
    expect(await entryCount()).toBe(before);
    expect(await cache(id)).toBe('150.0000 / 1650.00');
  });

  it('the cost entry is not reversed alone: the refusal names `invoice void`', async () => {
    const id = await caseA('V-7');
    const { issued } = await sell([{ itemId: id, quantity: '1' }]);
    const r = await refusal(reverseJournalEntry(issued.inventory!.costEntry!.id, f.userId, { reason: 'a mano' }));
    expect(r.key).toBe('error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR');
    expect(r.en).toContain('mnemosine invoice void');
  });
});

describe('an invoice whose units a note brought back', () => {
  let id = '';
  let invoice = '';
  let noteId = '';

  it('is not voided, revenue included, and the refusal names the note', async () => {
    id = await caseA('W-1');
    invoice = (await sell([{ itemId: id, quantity: '50' }])).draft.id;
    const draft = await note(invoice, '10');
    noteId = draft.id;
    await issueNote(draft.id);
    const before = await entryCount();
    const r = await refusal(annul(invoice));
    expect(r.key).toBe('inventory.void.units_returned');
    expect(r.en).toContain(draft.credit_note_number);
    expect(await entryCount()).toBe(before);
    expect((await query<{ status: string }>('SELECT status FROM invoices WHERE id = $1', [invoice])).rows[0].status).toBe('sent');
    expect(await cache(id)).toBe('160.0000 / 1760.00');
  });

  it('the return\'s cost entry is not reversed alone; reversing the note\'s entry takes the units and their cost back', async () => {
    const entries = (await query<{ id: string; source: string }>(
      'SELECT id, source_type AS source FROM journal_entries WHERE entity_id = $1 AND source_id = $2', [f.entityId, noteId]
    )).rows;
    const cost = entries.find((e) => e.source === 'credit_note_cost')!;
    const r = await refusal(reverseJournalEntry(cost.id, f.userId, { reason: 'a mano' }));
    expect(r.key).toBe('error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR.credit_note_cost');

    await reverseJournalEntry(entries.find((e) => e.source === 'credit_note')!.id, f.userId, { reason: 'La nota era de otro cliente' });
    expect(await sources(noteId)).toEqual(['credit_note 2026-04-01 reversed', 'credit_note_cost 2026-04-01 reversed']);
    expect((await movements(id)).at(-1)).toMatchObject({ row: `reversal ${TODAY} -10.0000 -110.00` });
    expect(await cache(id)).toBe('150.0000 / 1650.00');
  });

  it('and then the void goes through, and the item is whole', async () => {
    const voided = await annul(invoice);
    expect(voided.inventory?.costReversals.map((x) => x.amount)).toEqual(['550.00']);
    expect(await cache(id)).toBe('200.0000 / 2200.00');
    expect(await onAccount(id, '1140')).toBe('0.00');
  });

  it('a note drafted before the void cannot bring back units the void already did', async () => {
    const other = await caseA('W-2');
    const { draft } = await sell([{ itemId: other, quantity: '50' }]);
    const pending = await note(draft.id, '10');
    await annul(draft.id);
    const before = await entryCount();
    expect((await refusal(issueNote(pending.id))).key).toBe('inventory.return.sale_undone');
    expect(await entryCount()).toBe(before);
    expect(await cache(other)).toBe('200.0000 / 2200.00');
  });
});

describe('what a return refuses at `credit-note create`', () => {
  it('a note of another type, a line that sold no item, a line named twice, a bad quantity and a date before the sale', async () => {
    const id = await caseA('X-1');
    const { draft } = await sell([{ itemId: id, quantity: '5' }, { itemId: null, quantity: '5' }]);
    const notes = async () => (await query('SELECT 1 FROM credit_notes WHERE invoice_id = $1', [draft.id])).rowCount;
    expect((await refusal(note(draft.id, '1', { type: 'descuento' }))).key).toBe('inventory.return.needs_devolucion');
    expect((await refusal(note(draft.id, '1', { line: 2 }))).key).toBe('inventory.return.no_sale');
    expect((await refusal(note(draft.id, '1', { line: 9 }))).key).toBe('inventory.return.no_sale');
    expect((await refusal(note(draft.id, '1.00001'))).key).toBe('inventory.return.quantity_invalid');
    expect((await refusal(note(draft.id, '1', { date: '2026-03-19' }))).key).toBe('inventory.return.before_sale');
    expect((await refusal(createCreditNote({
      entity_id: f.entityId, invoice_id: draft.id, type: 'devolucion', subtotal: '40.00', returns: [{ line: 1, quantity: '1' }, { line: 1, quantity: '1' }],
    }, f.userId))).key).toBe('inventory.return.line_twice');
    expect(await notes()).toBe(0);
  });
});

describe('the leaves', () => {
  const same = (text: string) => text;
  const cli = async (...argv: string[]) => {
    const program = new Command('mnemosine').exitOverride();
    const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
    const deps = {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    };
    registerInvoiceCommand(program, deps);
    registerCreditNoteCommand(program, deps);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['node', 'mnemosine', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return seen;
  };

  it('`credit-note create --return <line>=<qty>`, `credit-note issue --json` and `invoice void --json` answer with the cost', async () => {
    const id = await caseA('CLI-1');
    const { draft } = await sell([{ itemId: id, quantity: '50' }]);
    const bad = await cli('credit-note', 'create', '--type', 'devolucion', '--invoice', draft.invoice_number, '--amount', '200.00', '--return', '10');
    expect(bad.exitCode).toBe(2);

    const created = await cli('credit-note', 'create', '--type', 'devolucion', '--invoice', draft.invoice_number, '--amount', '200.00',
      '--date', '2026-04-01', '--return', '1=10', '--json');
    expect(created.errors).toEqual([]);
    const cn = (JSON.parse(created.out) as { rows: Array<{ credit_note_number: string }> }).rows[0].credit_note_number;

    const issued = await cli('credit-note', 'issue', cn, '--yes', '--json');
    expect(issued.errors).toEqual([]);
    expect((JSON.parse(issued.out) as { rows: unknown[] }).rows).toMatchObject([{
      credit_note_number: cn, cost_entry: { date: '2026-04-01', amount: '110.00' },
      return_lines: [{ line: 1, item: 'CLI-1', quantity: '10.0000', cost: '110.00' }], inventory_recost: { entries: [], drafts: [] },
    }]);

    const other = await sell([{ itemId: id, quantity: '16' }]);
    const voided = await cli('invoice', 'void', other.draft.invoice_number, '--reason', 'duplicada', '--yes', '--json');
    expect(voided.errors).toEqual([]);
    expect((JSON.parse(voided.out) as { rows: unknown[] }).rows).toMatchObject([{
      invoice_number: other.draft.invoice_number, status: 'void', cost_reversals: [{ date: TODAY, amount: '176.00' }],
    }]);
  }, 60_000);
});

describe('D · the same return under first-in first-out', () => {
  it('10 come back at 100.00 onto the layer they left, and the other 40 at 400.00', async () => {
    // Last in the file: the answer stays, and every item created after it is FIFO.
    await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', email);
    const id = await caseA('F-1');
    const { draft, issued } = await sell([{ itemId: id, quantity: '50' }]);
    expect(issued.inventory?.costEntry?.amount).toBe('500.00');
    const back = await returnUnits(draft.id, '10');
    expect(await entryLines(back.inventory!.costEntry!.id)).toEqual(['1140 100.00/0.00', '5100 0.00/100.00']);
    expect(await layers(id)).toEqual(['2026-03-01 60.0000 / 600.00', '2026-03-02 100.0000 / 1200.00']);
    expect((await returnUnits(draft.id, '40')).inventory?.costEntry?.amount).toBe('400.00');
    expect(await layers(id)).toEqual(['2026-03-01 100.0000 / 1000.00', '2026-03-02 100.0000 / 1200.00']);
  });

  it('a void puts each unit back on the layer it left at the cost it left at, and a later sale keeps what it posted', async () => {
    const id = await caseA('F-2');
    const { draft } = await sell([{ itemId: id, quantity: '120' }]); // 1,000.00 + 240.00
    await sell([{ itemId: id, quantity: '30' }], '2026-03-25'); // 360.00 of the second layer
    const voided = await annul(draft.id);
    expect(voided.inventory?.costReversals.map((r) => r.amount)).toEqual(['1240.00']);
    expect(voided.inventory?.entries).toEqual([]);
    expect(await layers(id)).toEqual(['2026-03-01 100.0000 / 1000.00', '2026-03-02 70.0000 / 840.00']);
    expect(await cache(id)).toBe('170.0000 / 1840.00');
  });
});
