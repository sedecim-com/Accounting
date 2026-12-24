import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { openInventoryItem, recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1207 (#1464, part 6 of 14) · `invoice issue` POSTS THE COST OF
// SALES, IN THE SAME TRANSACTION AS THE REVENUE, NEGATIVE STOCK ALLOWED
//
// Measured on the parent (the branch of MNE-001-1206): an invoice line that
// named an item was stored and never read, so issuing it posted the revenue
// and no cost, and the item still held what it held. The hand figures of the
// plan on #1464 (comment 7653987993, §9) and of plan v2 (comment 7654736663,
// §4 and §6, PR 6), approved with the owner's answers of 12 Dec 2026
// (comment 7654188496):
//
//   · A · purchases 100 @ 10.00 and 100 @ 12.00, weighted average: a sale of
//     50 costs 550.00, Dr 5100 · Cr 1140, and the item holds 150 / 1,650.00;
//   · B · the same purchases under FIFO: 500.00;
//   · C · purchases 3 for 10.00, 3 for 10.00, 3 for 10.01, weighted average:
//     sales of 4, 4 and 1 cost 13.34, 13.34 and 3.33, and the item ends at
//     0 / 0.00;
//   · N · 10 on hand at 1,000.00, a sale of 30 posts 3,000.00, 20 of them on
//     negative stock (Q3), and the item reads −20 / −2,000.00;
//   · N0 · a sale of an item never costed posts no cost and is named;
//   · an entity with no items issues exactly as before.
//
// Synthetic data only.
// ============================================================

let f: Fixture;
let email: string;
let customerId: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

async function item(code: string): Promise<string> {
  return (await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId })).id;
}

async function purchases(id: string, ...rows: Array<[string, string, string]>) {
  for (const [date, quantity, value] of rows) {
    await recordInventoryMovements(scope(), f.userId, [{ itemId: id, kind: 'receipt', date, quantity, value }]);
  }
}

/** An invoice of one line on 4100, at 16 %, issued unless asked otherwise. */
async function sell(line: { itemId?: string | null; quantity: string; price: string; date?: string }, fx: Fixture = f, customer = customerId) {
  const draft = await createInvoice({
    entity_id: fx.entityId, customer_id: customer, invoice_date: line.date ?? '2026-03-20', due_date: '2026-04-20',
    currency_code: 'MXN', created_by: fx.userId,
    cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: fx.cuentas['4100'], item_id: line.itemId ?? null, quantity: line.quantity, unit_price: line.price, tax_rate: '16' }],
  });
  return { draft, issued: await issueInvoice(draft.id, fx.userId, { entityId: fx.entityId }) };
}

const cache = async (id: string) =>
  (await query<{ q: string; v: string }>(
    `SELECT current_quantity::numeric(19,4)::text AS q, current_value::numeric(19,2)::text AS v
       FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];

const movements = async (id: string) =>
  (await query<{ row: string; source: string | null; entry: string | null }>(
    `SELECT kind || ' ' || movement_date || ' ' || quantity::numeric(19,4) || ' ' || value::numeric(19,2) AS row,
            source_type AS source, journal_entry_id::text AS entry
       FROM inventory_movements WHERE item_id = $1 AND entity_id = $2 ORDER BY seq`,
    [id, f.entityId]
  )).rows;

const entryLines = async (entryId: string) =>
  (await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY a.code`,
    [entryId]
  )).rows.map((r) => r.line);

/** The entries of an invoice, by source: its revenue ('invoice') and its cost ('invoice_cost'). */
const entriesOf = async (fx: Fixture, invoiceId: string) =>
  (await query<{ id: string; source: string; type: string; date: string; status: string }>(
    `SELECT id, source_type AS source, entry_type AS type, entry_date::text AS date, status
       FROM journal_entries WHERE entity_id = $1 AND source_id = $2 ORDER BY source_type`,
    [fx.entityId, invoiceId]
  )).rows;

async function refusal(p: Promise<unknown>): Promise<{ code: string; key?: string; en: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { code: err.code, key: err.messageKey?.key, en: err.localized ? err.localized('en') : err.message };
  }
  throw new Error('expected a refusal');
}

async function customerOf(fx: Fixture): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, $3, 'Tiendas del Centro SA', 'TCE060101AB1', 'rfc', 'MXN', $4)`,
    [id, fx.entityId, `C-${id.slice(0, 8)}`, fx.userId]
  );
  return id;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1207 invoice cost');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', email);
  customerId = await customerOf(f);
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('A · weighted average', () => {
  it('a sale of 50 posts 550.00, Dr 5100 · Cr 1140, as a second entry in the issue, and the item holds 150 / 1,650.00', async () => {
    const id = await item('A-1');
    await purchases(id, ['2026-03-01', '100', '1000.00'], ['2026-03-02', '100', '1200.00']);
    const { draft, issued } = await sell({ itemId: id, quantity: '50', price: '20.00' });

    // The revenue entry is the one it always was.
    expect(await entryLines(issued.entry!.id)).toEqual(['1120 1160.00/0.00', '2120 0.00/160.00', '4100 0.00/1000.00']);
    expect(issued.inventory?.costEntry).toMatchObject({ date: '2026-03-20', amount: '550.00' });
    expect(await entryLines(issued.inventory!.costEntry!.id)).toEqual(['1140 0.00/550.00', '5100 550.00/0.00']);
    expect(await entriesOf(f, draft.id)).toEqual([
      { id: issued.entry!.id, source: 'invoice', type: 'auto_invoice', date: '2026-03-20', status: 'posted' },
      { id: issued.inventory!.costEntry!.id, source: 'invoice_cost', type: 'auto_invoice', date: '2026-03-20', status: 'posted' },
    ]);
    expect(issued.inventory?.lines).toEqual([{ line: 1, item: 'A-1', quantity: '50.0000', cost: '550.00', uncovered: '0.0000', uncosted: false }]);

    const rows = await movements(id);
    expect(rows.map((m) => m.row)).toEqual([
      'receipt 2026-03-01 100.0000 1000.00', 'receipt 2026-03-02 100.0000 1200.00', 'sale 2026-03-20 -50.0000 -550.00',
    ]);
    expect(rows[2]).toMatchObject({ source: 'invoice_line', entry: issued.inventory!.costEntry!.id });
    expect(await cache(id)).toEqual({ q: '150.0000', v: '1650.00' });
  });
});

describe('C · cents', () => {
  it('sales of 4, 4 and 1 post 13.34, 13.34 and 3.33, and the item ends at 0 / 0.00', async () => {
    const id = await item('C-1');
    await purchases(id, ['2026-03-01', '3', '10.00'], ['2026-03-02', '3', '10.00'], ['2026-03-03', '3', '10.01']);
    const costs: string[] = [];
    for (const [quantity, date] of [['4', '2026-03-04'], ['4', '2026-03-05'], ['1', '2026-03-06']]) {
      const { issued } = await sell({ itemId: id, quantity, price: '9.00', date });
      costs.push(issued.inventory!.costEntry!.amount);
    }
    expect(costs).toEqual(['13.34', '13.34', '3.33']);
    expect(await cache(id)).toEqual({ q: '0.0000', v: '0.00' });
  });
});

describe('negative stock (Q3)', () => {
  it('N · a sale of 30 with 10 on hand posts 3,000.00 and names the 20 units on negative stock', async () => {
    const id = await item('N-1');
    await openInventoryItem(scope(), { code: 'N-1', quantity: '10', value: '1000.00', asOf: '2026-03-01', source: 'conteo', userId: f.userId });
    const { issued } = await sell({ itemId: id, quantity: '30', price: '150.00', date: '2026-03-10' });
    expect(await entryLines(issued.inventory!.costEntry!.id)).toEqual(['1140 0.00/3000.00', '5100 3000.00/0.00']);
    expect(issued.inventory?.lines).toEqual([{ line: 1, item: 'N-1', quantity: '30.0000', cost: '3000.00', uncovered: '20.0000', uncosted: false }]);
    expect(await cache(id)).toEqual({ q: '-20.0000', v: '-2000.00' });
  });

  it('N0 · an item never costed: the sale posts no cost and is named as uncosted; the revenue still posts', async () => {
    const id = await item('N0-1');
    const { draft, issued } = await sell({ itemId: id, quantity: '5', price: '50.00', date: '2026-03-10' });
    expect(issued.entry).not.toBeNull();
    expect(issued.inventory?.costEntry).toBeNull();
    expect(issued.inventory?.lines).toEqual([{ line: 1, item: 'N0-1', quantity: '5.0000', cost: '0.00', uncovered: '5.0000', uncosted: true }]);
    expect((await entriesOf(f, draft.id)).map((e) => e.source)).toEqual(['invoice']);
    expect(await movements(id)).toEqual([{ row: 'sale 2026-03-10 -5.0000 0.00', source: 'invoice_line', entry: null }]);
  });
});

describe('the issue path stays whole', () => {
  it('a line with no item posts no cost, beside a line that has one', async () => {
    const { draft, issued } = await sell({ itemId: null, quantity: '2', price: '100.00' });
    expect(issued.inventory).toBeNull();
    expect((await entriesOf(f, draft.id)).map((e) => e.source)).toEqual(['invoice']);
  });

  it('a line naming no item of the entity is refused, and nothing is issued: no revenue, no cost, no movement', async () => {
    const before = (await query('SELECT id FROM journal_entries WHERE entity_id = $1', [f.entityId])).rowCount;
    const draft = await createInvoice({
      entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-03-20', due_date: '2026-04-20', currency_code: 'MXN', created_by: f.userId,
      cfdi_metodo_pago: 'PUE',
      lines: [{ revenue_account_id: f.cuentas['4100'], item_id: uuidv4(), quantity: '1', unit_price: '10.00', tax_rate: '16' }],
    });
    const r = await refusal(issueInvoice(draft.id, f.userId, { entityId: f.entityId }));
    expect(r.key).toBe('inventory.invoice.item_unknown');
    expect(r.en).toContain(draft.invoice_number);
    expect((await query('SELECT id FROM journal_entries WHERE entity_id = $1', [f.entityId])).rowCount).toBe(before);
    expect((await query<{ status: string }>('SELECT status FROM invoices WHERE id = $1', [draft.id])).rows[0].status).toBe('draft');
  });

  it('the dry run shows the cost and writes no movement', async () => {
    const id = await item('D-1');
    await purchases(id, ['2026-03-01', '4', '100.00']);
    const draft = await createInvoice({
      entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-03-20', due_date: '2026-04-20', currency_code: 'MXN', created_by: f.userId,
      cfdi_metodo_pago: 'PUE',
      lines: [{ revenue_account_id: f.cuentas['4100'], item_id: id, quantity: '1', unit_price: '40.00', tax_rate: '16' }],
    });
    const preview = await issueInvoice(draft.id, f.userId, { entityId: f.entityId, dryRun: true });
    expect(preview.inventory?.costEntry?.amount).toBe('25.00');
    expect((await movements(id)).map((m) => m.row)).toEqual(['receipt 2026-03-01 4.0000 100.00']);
    expect(await entriesOf(f, draft.id)).toEqual([]);
  });

  it('issuing again posts no second cost', async () => {
    const id = await item('R-1');
    await purchases(id, ['2026-03-01', '10', '100.00']);
    const { draft } = await sell({ itemId: id, quantity: '1', price: '20.00' });
    const again = await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
    expect(again.entry).toBeNull();
    expect(again.inventory).toBeNull();
    expect((await entriesOf(f, draft.id)).map((e) => e.source)).toEqual(['invoice', 'invoice_cost']);
    expect(await movements(id)).toHaveLength(2);
  });
});

describe('an entity with no items', () => {
  it('issues exactly as before: a stray item_id is stored and not read, and no cost posts', async () => {
    const g = await crearInquilino('MNE-001-1207 no items');
    const plain = await sell({ itemId: uuidv4(), quantity: '3', price: '100.00' }, g, await customerOf(g));
    expect(plain.issued.inventory).toBeNull();
    const lines = (await query<{ line: string }>(
      `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
         FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY a.code`,
      [plain.issued.entry!.id]
    )).rows.map((r) => r.line);
    expect(lines).toEqual(['1120 348.00/0.00', '2120 0.00/48.00', '4100 0.00/300.00']);
    expect((await entriesOf(g, plain.draft.id)).map((e) => e.source)).toEqual(['invoice']);
    expect((await query('SELECT 1 FROM inventory_movements WHERE entity_id = $1', [g.entityId])).rowCount).toBe(0);
  }, 240_000);
});

describe('the leaves', () => {
  const cli = async (...argv: string[]) => {
    const program = new Command('mnemosine').exitOverride();
    const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
    const same = (text: string) => text;
    registerInvoiceCommand(program, {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['node', 'mnemosine', 'invoice', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return seen;
  };

  it('`invoice create --line "…;item=<code>"` names the item, and `invoice issue --json` answers with the cost', async () => {
    const id = await item('CLI-1');
    await purchases(id, ['2026-03-01', '10', '250.00']);
    const number = (await query<{ customer_number: string }>('SELECT customer_number FROM customers WHERE id = $1', [customerId])).rows[0].customer_number;
    const created = await cli('create', '--customer', number, '--line', 'account=4100;item=CLI-1;qty=2;price=60.00;tax-rate=16',
      '--date', '2026-03-20', '--due-date', '2026-03-31', '--payment-method', 'PUE', '--json');
    expect(created.errors).toEqual([]);
    const invoice = (JSON.parse(created.out) as { rows: Array<{ invoice_number: string; id: string }> }).rows[0];
    expect((await query<{ item_id: string }>('SELECT item_id FROM invoice_lines WHERE invoice_id = $1', [invoice.id])).rows[0].item_id).toBe(id);

    const issued = await cli('issue', invoice.invoice_number, '--yes', '--json');
    expect(issued.errors).toEqual([]);
    expect(issued.exitCode).toBe(0);
    expect((JSON.parse(issued.out) as { rows: unknown[] }).rows).toMatchObject([{
      invoice_number: invoice.invoice_number,
      cost_entry: { date: '2026-03-20', amount: '50.00' },
      cost_lines: [{ line: 1, item: 'CLI-1', quantity: '2.0000', cost: '50.00', uncovered: '0.0000', uncosted: false }],
      inventory_recost: { entries: [], drafts: [] },
    }]);
  }, 60_000);
});

describe('B · first-in first-out', () => {
  it('the same sale of 50 leaves the first layer: 500.00', async () => {
    // Last in the file: the answer stays, and every item created after it would be FIFO.
    await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', email);
    const id = await item('B-1');
    await purchases(id, ['2026-03-01', '100', '1000.00'], ['2026-03-02', '100', '1200.00']);
    const { issued } = await sell({ itemId: id, quantity: '50', price: '20.00' });
    expect(await entryLines(issued.inventory!.costEntry!.id)).toEqual(['1140 0.00/500.00', '5100 500.00/0.00']);
    expect(await cache(id)).toEqual({ q: '150.0000', v: '1700.00' });
  });
});
