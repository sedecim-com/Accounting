import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill, createBill, setBillLine, voidBill } from '../../src/services/ap/bill-service.js';
import { receiveBillLine } from '../../src/services/inventory/bill-receipts.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { recordNetRealizableValue } from '../../src/services/inventory/nrv-record.js';
import { recordInventoryCount } from '../../src/services/inventory/count-record.js';
import { approveDraft, getDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerBillCommand } from '../../src/cli/bill-command.js';
import type { AgentContext } from '../../src/ai/context.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1213 (#1464, part 12 of 14) · A COST THAT ARRIVES AFTER ITS GOODS
//
// A bill line that says `landed=<bill>:<line>` adds its cost, at approval, to
// the receipt it names. Case G of the plan of #1464 (comment 7653987993, §9):
// 80.00 on L1 (100 units at 1,000.00), 50 of them sold: L1 is left at
// 50 / 540.00 and 40.00 go to cost of sales. Which books take the 40.00
// follows the state of the sale's period (plan v2, comment 7654736663, §3 and
// §5): an entry in an open one, a draft for a closed one.
// Synthetic data only.
// ============================================================

let f: Fixture;
let other: Fixture;
let email: string;
let vendorId: string;
let ctx: AgentContext;
let reviewer: Reviewer;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

const item = async (code: string): Promise<string> =>
  (await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId })).id;

interface Line { account?: string; itemId?: string; landed?: string; quantity?: string; price: string; tax?: string }

async function bill(date: string, lines: Line[], approve = true) {
  const draft = await createBill({
    entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: date, due_date: '2026-06-30',
    currency_code: 'MXN', vendor_invoice_number: `F-${uuidv4().slice(0, 8)}`,
    lines: lines.map((l) => ({
      account_id: f.cuentas[l.account ?? '1140'], item_id: l.itemId ?? null, landed_bill_line_id: l.landed ?? null,
      quantity: l.quantity ?? '1', unit_price: l.price, tax_amount: l.tax ?? '0', vat_regime: (l.tax ? '16' : '0') as '16' | '0',
    })),
  });
  return { ...draft, approved: approve ? await approveBill(draft.id, f.userId, { entityId: f.entityId }) : null };
}

const lineId = async (billId: string, n = 1) =>
  (await query<{ id: string }>('SELECT id FROM bill_lines WHERE bill_id = $1 AND line_number = $2', [billId, n])).rows[0].id;

/** Case B: 100 at 10.00 and 100 at 12.00 bought by bill, 50 sold on 20 March. */
async function goods(code: string, sold = true) {
  const id = await item(code);
  const l1 = await bill('2026-03-01', [{ itemId: id, quantity: '100', price: '10.00', tax: '160.00' }]);
  await bill('2026-03-02', [{ itemId: id, quantity: '100', price: '12.00', tax: '192.00' }]);
  if (sold) await recordInventoryMovements(scope(), f.userId, [{ itemId: id, kind: 'sale', date: '2026-03-20', quantity: '-50' }]);
  return { id, code, billId: l1.id, bill: l1.bill_number, line: await lineId(l1.id) };
}

const layers = async (id: string) =>
  (await query<{ l: string }>(
    `SELECT remaining_quantity::numeric(19,4) || ' / ' || remaining_value::numeric(19,2) AS l
       FROM inventory_layers WHERE item_id = $1 ORDER BY acquired_date`,
    [id]
  )).rows.map((r) => r.l);

const cache = async (id: string) =>
  (await query<{ held: string }>(
    `SELECT current_quantity::numeric(19,4) || ' / ' || current_value::numeric(19,2) AS held
       FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0].held;

const movements = async (id: string) =>
  (await query<{ id: string; row: string; source: string | null; entry: string | null; lands: string | null; reverses: string | null }>(
    `SELECT id, kind || ' ' || movement_date || ' ' || quantity::numeric(19,4) || ' ' || value::numeric(19,2) AS row,
            source_type AS source, journal_entry_id::text AS entry, lands_on_movement_id::text AS lands, reverses_movement_id::text AS reverses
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

/** Every row an attempt could leave: bills, entries, movements, drafts. */
const written = async () =>
  (await query<{ n: string }>(
    `SELECT (SELECT count(*) FROM bills WHERE entity_id = $1) || '/' || (SELECT count(*) FROM journal_entries WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM inventory_movements WHERE entity_id = $1) || '/' || (SELECT count(*) FROM ai_drafts WHERE entity_id = $1) AS n`,
    [f.entityId]
  )).rows[0].n;

const march = (status: 'open' | 'hard_close') =>
  query('UPDATE fiscal_periods SET status = $1 WHERE id = $2 AND entity_id = $3', [status, f.periodos[3], f.entityId]);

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
  f = await crearInquilino('MNE-001-1213 landed cost');
  other = await crearInquilino('MNE-001-1213 other tenant');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', email);
  await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', email);
  await resolvePolicy(scope(), 'inventory_nrv_writedown_credit', 'direct', email);
  // The mirror of a void on the bill's own day, so no case hangs on today's date.
  await resolvePolicy(scope(), 'bill_void_mirror_date', 'bill_date', email);
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1213', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  reviewer = { userId: f.userId, email };
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1213', 'Fletes del Bajío SA', 'FBA060101AB1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('G · freight of 80.00 on goods of which half were sold', () => {
  it('in an open month: 40.00 stay on the layer, 40.00 post to cost of sales on the day of the sale, and the void takes both back', async () => {
    const g = await goods('G-OPEN');
    expect(await layers(g.id)).toEqual(['50.0000 / 500.00', '100.0000 / 1200.00']);
    const freight = await bill('2026-03-28', [{ landed: g.line, price: '80.00', tax: '12.80' }]);
    const { entry, inventory } = freight.approved!;
    expect(await entryLines(entry!.id)).toEqual(['1135 12.80/0.00', '1140 80.00/0.00', '2110 0.00/92.80']);
    expect(inventory!.drafts).toEqual([]);
    expect(inventory!.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-20 40.00']);
    expect(await entryLines(inventory!.entries[0].id)).toEqual(['1140 0.00/40.00', '5100 40.00/0.00']);
    expect(await layers(g.id)).toEqual(['50.0000 / 540.00', '100.0000 / 1200.00']);
    expect(await cache(g.id)).toBe('150.0000 / 1740.00');
    const rows = await movements(g.id);
    expect(rows.slice(3).map((m) => m.row)).toEqual(['cost_adjustment 2026-03-28 0.0000 80.00', 'recost 2026-03-20 0.0000 -40.00']);
    expect(rows[3]).toMatchObject({ source: 'bill_line', entry: entry!.id, lands: rows[0].id });

    const voided = await voidBill(freight.id, f.userId, { entityId: f.entityId, reason: 'El transportista canceló' });
    expect(voided.inventory!.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-20 40.00']);
    expect(await entryLines(voided.inventory!.entries[0].id)).toEqual(['1140 40.00/0.00', '5100 0.00/40.00']);
    const after = await movements(g.id);
    expect(after.slice(5).map((m) => m.row)).toEqual(['reversal 2026-03-28 0.0000 -80.00', 'recost 2026-03-20 0.0000 40.00']);
    expect(after[5]).toMatchObject({ reverses: rows[3].id, entry: voided.mirror!.id });
    expect(await layers(g.id)).toEqual(['50.0000 / 500.00', '100.0000 / 1200.00']);
    // With the freight gone, the goods' own bill can be voided too.
    await voidBill(g.billId, f.userId, { entityId: f.entityId, reason: 'Mercancía devuelta' });
    expect(await cache(g.id)).toBe('50.0000 / 600.00');
  });

  it('in a closed month: nothing posts into it, a draft of 40.00 waits in the open one, and approving it settles the item', async () => {
    const g = await goods('G-CLOSED');
    const inMarch = async () => (await query('SELECT id FROM journal_entries WHERE fiscal_period_id = $1', [f.periodos[3]])).rowCount;
    const before = await inMarch();
    await march('hard_close');
    try {
      const freight = await bill('2026-04-05', [{ landed: g.line, price: '80.00', tax: '12.80' }]);
      expect(freight.approved!.inventory!.entries).toEqual([]);
      const [draft] = freight.approved!.inventory!.drafts;
      expect(draft).toMatchObject({ date: '2026-04-05', amount: '40.00' });
      expect((await getDraft(ctx, draft.id))!.payload.lines).toMatchObject([{ account_code: '1140', credit: 40 }, { account_code: '5100', debit: 40 }]);
      expect(await layers(g.id)).toEqual(['50.0000 / 540.00', '100.0000 / 1200.00']);
      await approveDraft(ctx, draft.id, reviewer);
      expect((await movements(g.id)).slice(3).map((m) => m.row.split(' ').filter((_, i) => i !== 1).join(' ')))
        .toEqual(['cost_adjustment 0.0000 80.00', 'recost 0.0000 -40.00']);
      expect(await cache(g.id)).toBe('150.0000 / 1740.00');

      // The void of the freight after that: the way back is a draft too.
      const voided = await voidBill(freight.id, f.userId, { entityId: f.entityId, reason: 'El transportista canceló' });
      expect(voided.inventory!.drafts).toMatchObject([{ date: '2026-04-05', amount: '40.00' }]);
      expect(await layers(g.id)).toEqual(['50.0000 / 500.00', '100.0000 / 1200.00']);
      expect(await inMarch()).toBe(before);
    } finally {
      await march('open');
    }
  });

  it('under weighted average the pool of both purchases takes it: 20.00 to the 50 sold of 200', async () => {
    await reopenPolicy(scope(), 'inventory_cost_formula', 'it@example.test');
    await resolvePolicy(scope(), 'inventory_cost_formula', 'weighted_average', email);
    try {
      const g = await goods('G-AVG');
      const freight = await bill('2026-03-28', [{ landed: g.line, price: '80.00' }]);
      expect(freight.approved!.inventory!.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-20 20.00']);
      expect(await cache(g.id)).toBe('150.0000 / 1710.00');
    } finally {
      await reopenPolicy(scope(), 'inventory_cost_formula', 'it@example.test');
      await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', email);
    }
  });

  it('one bill receives goods, adds two late costs to others and is previewed without writing', async () => {
    const g = await goods('G-MIX', false);
    const own = await item('G-MIX-2');
    const mixed = await bill('2026-03-28', [
      { landed: g.line, price: '80.00', tax: '12.80' }, { itemId: own, quantity: '10', price: '5.00', tax: '8.00' }, { landed: g.line, price: '20.00', tax: '3.20' },
    ], false);
    const before = await written();
    const preview = await approveBill(mixed.id, f.userId, { entityId: f.entityId, dryRun: true });
    expect(preview.inventory!.movements.map((m) => `${m.kind} ${m.value}`).sort()).toEqual(['cost_adjustment 20.00', 'cost_adjustment 80.00', 'receipt 50.00']);
    expect(await written()).toBe(before);
    await approveBill(mixed.id, f.userId, { entityId: f.entityId });
    expect(await layers(g.id)).toEqual(['100.0000 / 1100.00', '100.0000 / 1200.00']);
    expect(await cache(own)).toBe('10.0000 / 50.00');
    await voidBill(mixed.id, f.userId, { entityId: f.entityId, reason: 'Duplicada' });
    expect([await cache(g.id), await cache(own)]).toEqual(['200.0000 / 2200.00', '0.0000 / 0.00']);
  });
});

describe('beside the drafts of the close', () => {
  it('a write-down stands on the item and a late cost adds to it: neither changes the other', async () => {
    const g = await goods('G-NRV');
    const down = await recordNetRealizableValue(scope(), { code: g.code, nrv: '1530.00', asOf: '2026-03-31', source: 'Lista de precios' });
    expect(down).toMatchObject({ cost: '1700.00', adjustment: '-170.00' });
    await approveDraft(ctx, down.draft!.id, reviewer);
    expect(await layers(g.id)).toEqual(['50.0000 / 450.00', '100.0000 / 1080.00']);
    const freight = await bill('2026-04-05', [{ landed: g.line, price: '80.00' }]);
    expect(freight.approved!.inventory!.entries.map((e) => e.amount)).toEqual(['40.00']);
    expect(await layers(g.id)).toEqual(['50.0000 / 490.00', '100.0000 / 1080.00']);
    // The cost compared at the next close carries the freight; what stands written down does not.
    const next = await recordNetRealizableValue(scope(), { code: g.code, nrv: '1600.00', asOf: '2026-04-30', source: 'Lista de precios' });
    expect(next).toMatchObject({ cost: '1740.00', written_down: '170.00', adjustment: '30.00' });
  });

  it('a count and a write-down proposed before the late cost are refused at approval, since the cost they read has changed', async () => {
    const g = await goods('G-DRAFTS');
    const down = await recordNetRealizableValue(scope(), { code: g.code, nrv: '1600.00', asOf: '2026-03-31', source: 'Lista de precios' });
    const count = await recordInventoryCount(scope(), { code: g.code, counted: '149', asOf: '2026-03-31', source: 'conteo' });
    await bill('2026-04-05', [{ landed: g.line, price: '80.00' }]);
    expect((await refusal(approveDraft(ctx, down.draft!.id, reviewer))).key).toBe('inventory.nrv.draft_stale');
    expect((await refusal(approveDraft(ctx, count.draft!.id, reviewer))).key).toBe('inventory.count.item_moved');
  });
});

describe('what is refused, writing nothing', () => {
  it('at bill create: no such line, another tenant\'s, goods not received, another account, or an item too', async () => {
    const g = await goods('R-1', false);
    const draftGoods = await bill('2026-03-05', [{ itemId: g.id, quantity: '1', price: '9.00' }], false);
    const foreignBill = uuidv4();
    const foreignLine = uuidv4();
    const foreignVendor = uuidv4();
    await query(
      `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
       VALUES ($1, $2, 'V-OTHER', 'Otra SA', 'OTR060101AB1', 'rfc', 'MXN', $3)`,
      [foreignVendor, other.entityId, other.userId]
    );
    await query(
      `INSERT INTO bills (id, entity_id, bill_number, vendor_id, subtotal, tax_amount, total_amount, amount_due, currency_code, bill_date, due_date, status, created_by)
       VALUES ($1, $2, 'BILL-OTHER-1', $3, 10, 0, 10, 10, 'MXN', '2026-03-01', '2026-03-31', 'draft', $4)`,
      [foreignBill, other.entityId, foreignVendor, other.userId]
    );
    await query(
      `INSERT INTO bill_lines (id, bill_id, line_number, account_id, quantity, unit_price, line_amount, tax_amount, total_amount)
       VALUES ($1, $2, 1, $3, 1, 10, 10, 0, 10)`,
      [foreignLine, foreignBill, other.cuentas['1140']]
    );
    const before = await written();
    const tried = async (line: Line) => (await refusal(bill('2026-03-28', [line], false)));
    expect((await tried({ landed: uuidv4(), price: '80.00' })).key).toBe('inventory.landed.line_unknown');
    expect((await tried({ landed: foreignLine, price: '80.00' })).key).toBe('inventory.landed.line_unknown');
    const notYet = await tried({ landed: await lineId(draftGoods.id), price: '80.00' });
    expect(notYet.key).toBe('inventory.landed.not_received');
    expect(notYet.en).toContain(draftGoods.bill_number);
    const coded = await tried({ landed: g.line, account: '6100', price: '80.00' });
    expect(coded.key).toBe('inventory.landed.account');
    for (const text of [coded.en, coded.es]) expect(text).toMatch(/6100.*1140/);
    expect((await tried({ landed: g.line, itemId: g.id, price: '80.00' })).key).toBe('inventory.landed.with_item');
    expect(await written()).toBe(before);
  });

  it('at bill void of goods that carry a late cost, naming its bill; at inventory receipt record of the late cost itself; and at bill approve when the goods were voided since', async () => {
    const g = await goods('R-2', false);
    const late = await bill('2026-03-28', [{ landed: g.line, price: '80.00' }], false);
    await approveBill(late.id, f.userId, { entityId: f.entityId });
    const held = await written();
    const kept = await refusal(voidBill(g.billId, f.userId, { entityId: f.entityId, reason: 'Devuelta' }));
    expect(kept.key).toBe('inventory.landed.void_first');
    expect(kept.en).toContain(late.bill_number);
    expect(await written()).toBe(held);

    // What it posted is on the goods already: it is not received as units.
    expect((await refusal(receiveBillLine(scope(), { billId: late.id, line: 1, itemCode: g.code, userId: f.userId }))).key).toBe('inventory.landed.with_item');

    const another = await bill('2026-03-29', [{ landed: g.line, price: '15.00' }], false);
    await voidBill(late.id, f.userId, { entityId: f.entityId, reason: 'Cancelada' });
    await voidBill(g.billId, f.userId, { entityId: f.entityId, reason: 'Devuelta' });
    expect((await refusal(approveBill(another.id, f.userId, { entityId: f.entityId }))).key).toBe('inventory.landed.not_received');
  });

  it('the goods voided while their freight is approved: one of the two goes through, and the item ties either way', async () => {
    const g = await goods('R-3', false);
    const late = await bill('2026-03-28', [{ landed: g.line, price: '80.00' }], false);
    const done = await Promise.allSettled([
      approveBill(late.id, f.userId, { entityId: f.entityId }),
      voidBill(g.billId, f.userId, { entityId: f.entityId, reason: 'Devuelta' }),
    ]);
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await cache(g.id)).toBe(done[0].status === 'fulfilled' ? '200.0000 / 2280.00' : '100.0000 / 1200.00');
  });
});

describe('the command line', () => {
  const cli = async (...argv: string[]) => {
    const program = new Command('mnemosine').exitOverride();
    const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
    const same = (text: string) => text;
    registerBillCommand(program, {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    } as never);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['node', 'mnemosine', 'bill', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return seen;
  };
  const landedOf = async (id: string) =>
    (await query<{ l: string | null }>('SELECT landed_bill_line_id::text AS l FROM bill_lines WHERE bill_id = $1 AND line_number = 1', [id])).rows[0].l;

  it('bill create reads landed=<bill>:<line>, and refuses what is not that', async () => {
    const g = await goods('CLI-1', false);
    const made = await cli('create', 'V-1213', '--bill-date', '2026-03-28', '--due-date', '2026-04-28', '--json',
      '--line', `account=1140;price=80.00;tax-amount=12.80;vat=16;landed=${g.bill}:1`);
    expect(made.errors).toEqual([]);
    expect(await landedOf((JSON.parse(made.out) as { rows: Array<{ id: string }> }).rows[0].id)).toBe(g.line);
    for (const wrong of [g.bill, `${g.bill}:x`, `${g.bill}:9`]) {
      const r = await cli('create', 'V-1213', '--due-date', '2026-04-28', '--line', `account=1140;price=80.00;vat=0;landed=${wrong}`);
      expect(r.exitCode, wrong).not.toBe(0);
      expect(r.errors.join(' ')).toContain(g.bill);
    }
  }, 60_000);

  it('bill line set --landed adds it to a draft, checks it, and takes it off with an empty value', async () => {
    const g = await goods('CLI-2', false);
    const draft = await bill('2026-03-28', [{ account: '6100', price: '80.00' }], false);
    const refused = await cli('line', 'set', draft.bill_number, '--line', '1', '--landed', `${g.bill}:1`);
    expect(refused.errors.join(' ')).toMatch(/6100.*1140/);
    expect(await landedOf(draft.id)).toBeNull();
    const set = await cli('line', 'set', draft.bill_number, '--line', '1', '--account', '1140', '--landed', `${g.bill}:1`);
    expect(set.errors).toEqual([]);
    expect(await landedOf(draft.id)).toBe(g.line);
    expect((await refusal(setBillLine(draft.id, 1, { account_id: f.cuentas['6100'] }))).key).toBe('inventory.landed.account');
    expect((await cli('line', 'set', draft.bill_number, '--line', '1', '--landed', '')).errors).toEqual([]);
    expect(await landedOf(draft.id)).toBeNull();
  }, 60_000);
});
