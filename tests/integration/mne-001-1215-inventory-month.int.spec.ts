import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { softClosePeriod } from '../../src/services/accounting/period-close.js';
import { approveBill, createBill } from '../../src/services/ap/bill-service.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { createInvoice, issueInvoice, voidInvoice } from '../../src/services/ar/invoice-service.js';
import { recordInventoryCount } from '../../src/services/inventory/count-record.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { costOfSales, showInventoryCard, valueInventory, type CardRow } from '../../src/services/inventory/movement-reports.js';
import { openInventoryItem } from '../../src/services/inventory/movement-writer.js';
import { recordNetRealizableValue } from '../../src/services/inventory/nrv-record.js';
import { reconcileInventory } from '../../src/services/inventory/reconcile.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import { JournalEntryType } from '../../src/types/index.js';
import type { AgentContext } from '../../src/ai/context.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1215 (#1464, part 14 of 14) · A WHOLE MONTH OF THE COST ENGINE, READ
// FROM ITS THREE REPORTS
//
// March 2026 of one entity, entered through the documents (plan of #1464,
// comment 7653987993, §7 and §9; v2, comment 7654736663, §6). By hand:
//
//   SODA, weighted average
//     opening 1 Mar    100 at 10.00                1,000.00
//     bill    5 Mar    100 at 12.00                1,200.00   average 11.00
//     sale   10 Mar     50                           550.00
//     return 15 Mar     10                           110.00
//     bill    8 Mar    100 at 14.00, entered late  1,400.00   average 12.00:
//       the sale should have cost 600.00 (+50.00) and the return 120.00
//       (-10.00): 40.00 more to cost of sales
//     sale   18 Mar     60                           720.00   voided on the 30th
//     count  31 Mar    258 of 260                     24.00 short
//     held: 258 at 12.00 = 3,096.00; net realizable value 3,000.00: 96.00 to 1149
//     cost of sales: 40 units at 12.00 = 480.00
//   TEA, weighted average
//     opening 10 at 10.00; 30 sold on the 12th at 10.00 = 300.00, 20 of them not
//     there; bill of the 16th, 50 at 12.00: those 20 cost 40.00 more
//     held: 30 at 12.00 = 360.00; cost of sales 340.00
//   COFFEE, FIFO
//     100 at 10.00 and 100 at 12.00; 50 sold on the 20th = 500.00; freight of
//     80.00 on the first lot on the 28th: 40.00 to the 50 sold, 40.00 to the 50
//     left
//     held: 50 at 10.80 and 100 at 12.00 = 1,740.00; cost of sales 540.00
//
//   Held 5,196.00, less 96.00 = 5,100.00. Cost of sales 1,360.00; the account
//   holds 1,480.00, with the 24.00 of the shortage and the 96.00 of the
//   write-down.
//
// April: March closes, and a freight of 60.00 on the same lot waits as a draft
// for the 30.00 that belong to the units sold in March.
// Synthetic data only.
// ============================================================

let f: Fixture;
let ctx: AgentContext;
let vendorId: string;
let customerId: string;
let lateBill = '';
let note = '';
const sold: Record<string, string> = {};
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });
const reviewer = () => ({ userId: f.userId, email: 'mne-001-1215@test' });
const today = (date: string) => vi.setSystemTime(new Date(`${date}T18:00:00Z`));

const item = async (code: string) => (await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId })).id;

async function buy(date: string, line: { itemId?: string; landed?: string }, quantity: string, price: string) {
  const draft = await createBill({
    entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: date, due_date: '2026-06-30', currency_code: 'MXN',
    vendor_invoice_number: `F-${uuidv4().slice(0, 8)}`,
    lines: [{ account_id: f.cuentas['1140'], item_id: line.itemId ?? null, landed_bill_line_id: line.landed ?? null, quantity, unit_price: price, tax_amount: '0', vat_regime: '0' }],
  });
  const { inventory } = await approveBill(draft.id, f.userId, { entityId: f.entityId });
  const lineId = (await query<{ id: string }>('SELECT id FROM bill_lines WHERE bill_id = $1', [draft.id])).rows[0].id;
  return { number: draft.bill_number, lineId, drafts: inventory?.drafts ?? [] };
}

async function sell(date: string, itemId: string, quantity: string, lot?: string) {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: '2026-06-30', currency_code: 'MXN', created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], item_id: itemId, lot, quantity, unit_price: '20.00', tax_rate: '16' }],
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return { id: draft.id, number: draft.invoice_number };
}

async function giveBack(date: string, invoiceId: string, quantity: string) {
  const draft = await createCreditNote({
    entity_id: f.entityId, invoice_id: invoiceId, type: 'devolucion', credit_date: date,
    subtotal: (Number(quantity) * 20).toFixed(2), returns: [{ line: 1, quantity }],
  }, f.userId);
  await issueCreditNote(f.entityId, draft.id, f.userId);
  return { id: draft.id, number: draft.credit_note_number };
}

/** What the ledger holds on an account at the end of a day, debit less credit, by the source of the entry. */
const ledger = async (code: string, asOf: string, sources: string[] | null = null) =>
  (await query<{ net: string }>(
    `SELECT COALESCE(sum(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS net
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id AND a.code = $2
       JOIN journal_entries e ON e.id = l.journal_entry_id AND e.entity_id = $1 AND e.status IN ('posted', 'reversed') AND e.entry_date <= $3::date
      WHERE $4::text[] IS NULL OR e.source_type = ANY($4)`,
    [f.entityId, code, asOf, sources]
  )).rows[0].net;

const line = (r: CardRow) =>
  [r.kind, r.date, r.units_in ? `+${r.units_in}` : r.units_out ? `-${r.units_out}` : '0', r.value, '=', r.units_held, r.value_held].join(' ');

async function cli(...argv: string[]) {
  const program = new Command('mnemosine').exitOverride();
  const seen = { out: '', err: '', exitCode: undefined as number | undefined, errors: [] as string[] };
  const same = (text: string) => text;
  registerInventoryCommand(program, {
    palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { seen.err += String(chunk); return true; });
  try {
    await withTenant(f.tenantId, () =>
      program.parseAsync(['node', 'mnemosine', 'inventory', ...argv, '--entity', f.entityId, '--tenant', f.tenantId])
    );
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  today('2026-03-30');
  f = await crearInquilino('MNE-001-1215 a month of inventory');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', reviewer().email);
  [vendorId, customerId] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1215', 'Mayorista del Norte SA', 'MNO060101AB1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1215', 'Tiendas del Centro SA', 'TCE060101AB1', 'rfc', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  ctx = { ...scope(), entityName: 'MNE-001-1215', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };

  const [soda, tea] = [await item('SODA'), await item('TEA')];
  await item('IDLE'); // Never moved: no report has a row for it.
  await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', reviewer().email);
  const coffee = await item('COFFEE');

  // The balance the entity comes with, and the openings that say what it is made of.
  await createJournalEntry(f.entityId, '2026-03-01', JournalEntryType.STANDARD, 'Saldo inicial de inventarios', [
    { account_id: f.cuentas['1140'], debit_amount: '1100.00', credit_amount: null, description: 'inicial' },
    { account_id: f.roles.banco, debit_amount: null, credit_amount: '1100.00', description: 'inicial' },
  ], f.userId, { autoPost: true });
  const open = (code: string, quantity: string, value: string) =>
    openInventoryItem(scope(), { code, quantity, value, asOf: '2026-03-01', source: 'Conteo al 28 feb', userId: f.userId });
  await open('SODA', '100', '1000.00');
  await open('TEA', '10', '100.00');

  await buy('2026-03-05', { itemId: soda }, '100', '12.00');
  const first = await sell('2026-03-10', soda, '50');
  sold.first = first.number;
  note = (await giveBack('2026-03-15', first.id, '10')).number;
  lateBill = (await buy('2026-03-08', { itemId: soda }, '100', '14.00')).number;
  const twice = await sell('2026-03-18', soda, '60');
  sold.twice = twice.number;
  await voidInvoice(twice.id, f.userId, { entityId: f.entityId, reason: 'Se facturó dos veces' });

  await sell('2026-03-12', tea, '30');
  await buy('2026-03-16', { itemId: tea }, '50', '12.00');

  const lot = await buy('2026-03-02', { itemId: coffee }, '100', '10.00');
  sold.lot = lot.lineId;
  await buy('2026-03-03', { itemId: coffee }, '100', '12.00');
  sold.cups = (await sell('2026-03-20', coffee, '50')).id;
  await buy('2026-03-28', { landed: lot.lineId }, '1', '80.00');

  today('2026-03-31');
  const count = await recordInventoryCount(scope(), { code: 'SODA', counted: '258', asOf: '2026-03-31', source: 'Hoja de conteo 7' });
  await approveDraft(ctx, count.draft!.id, reviewer());
  const nrv = await recordNetRealizableValue(scope(), { code: 'SODA', nrv: '3000.00', asOf: '2026-03-31', source: 'Lista de precios de marzo' });
  await approveDraft(ctx, nrv.draft!.id, reviewer());
}, 240_000);

afterAll(async () => {
  vi.useRealTimers();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('March, entered whole', () => {
  it('the card shows each re-costing under the movement it corrects, with its documents and what was held', async () => {
    const card = await showInventoryCard(scope(), 'SODA');
    expect(card.rows.map(line)).toEqual([
      'opening 2026-03-01 +100.0000 1000.00 = 100.0000 1000.00',
      'receipt 2026-03-05 +100.0000 1200.00 = 200.0000 2200.00',
      'receipt 2026-03-08 +100.0000 1400.00 = 300.0000 3600.00',
      'sale 2026-03-10 -50.0000 -550.00 = 250.0000 3050.00',
      'recost 2026-03-15 0 -50.00 = 260.0000 3110.00',
      'sale_return 2026-03-15 +10.0000 110.00 = 260.0000 3160.00',
      'recost 2026-03-15 0 10.00 = 260.0000 3120.00',
      'sale 2026-03-18 -60.0000 -720.00 = 200.0000 2400.00',
      'reversal 2026-03-30 +60.0000 720.00 = 260.0000 3120.00',
      'count_adjustment 2026-03-31 -2.0000 -24.00 = 258.0000 3096.00',
    ]);
    const byKind = (kind: string) => card.rows.filter((r) => r.kind === kind);
    const [sale, returned] = [byKind('sale')[0], byKind('sale_return')[0]];
    expect(byKind('recost').map((r) => r.corrects)).toEqual([sale.number, returned.number]);
    expect(card.rows.map((r) => r.document)).toEqual([
      null, expect.stringMatching(/./), lateBill, sold.first, null, note, null, sold.twice, sold.twice, null,
    ]);
    // Only the opening has no entry: its value was in the account already.
    expect(card.rows.map((r) => r.entry === null)).toEqual([true, ...Array<boolean>(9).fill(false)]);
    expect(card.closing).toEqual({ units: '258.0000', value: '3096.00' });
    expect(card.rows[0]).not.toHaveProperty('lot');

    const half = await showInventoryCard(scope(), 'SODA', { since: '2026-03-16', until: '2026-03-30' });
    expect(half).toMatchObject({ opening: { units: '260.0000', value: '3120.00' }, closing: { units: '260.0000', value: '3120.00' } });
    expect(half.rows.map((r) => r.kind)).toEqual(['sale', 'reversal']);
  });

  it('the valuation at the end of the month is the ledger: 5,196.00 of cost, 96.00 of allowance, 5,100.00', async () => {
    const v = await valueInventory(scope(), '2026-03-31');
    expect(v.items.map((i) => [i.item, i.formula, i.quantity, i.unit_cost, i.value, i.allowance, i.net].join(' '))).toEqual([
      'COFFEE fifo 150.0000 11.6000 1740.00 0.00 1740.00',
      'SODA weighted_average 258.0000 12.0000 3096.00 96.00 3000.00',
      'TEA weighted_average 30.0000 12.0000 360.00 0.00 360.00',
    ]);
    expect(v).toMatchObject({
      applies: true, value: '5196.00', allowance: '96.00', net: '5100.00',
      accounts: [{ account: '1140', control: '5196.00', subledger: '5196.00', difference: '0.00' }],
      allowance_accounts: [{ account: '1149', control: '96.00', subledger: '96.00', difference: '0.00' }],
    });
    expect([await ledger('1140', '2026-03-31'), await ledger('1149', '2026-03-31')]).toEqual(['5196.00', '-96.00']);
  });

  it('at any day of the month it is what the ledger held that day, units sold before their purchase included', async () => {
    const v = await valueInventory(scope(), '2026-03-12');
    expect(v.items.map((i) => `${i.item} ${i.quantity} ${i.unit_cost} ${i.value}`)).toEqual([
      'COFFEE 200.0000 11.0000 2200.00', 'SODA 250.0000 12.2000 3050.00', 'TEA -20.0000 null -240.00',
    ]);
    // March was open, so what the bill of the 16th added to the 20 units is dated on the day they were sold.
    expect(v).toMatchObject({ value: '5010.00', allowance: '0.00', allowance_accounts: [] });
    for (const day of ['2026-03-01', '2026-03-08', '2026-03-12', '2026-03-15', '2026-03-18', '2026-03-21', '2026-03-28', '2026-03-30']) {
      const at = await valueInventory(scope(), day);
      expect([day, at.value, at.accounts[0].difference]).toEqual([day, await ledger('1140', day), '0.00']);
    }
    expect(await valueInventory(scope(), '2026-02-28')).toMatchObject({ value: '0.00', items: [] });
  });

  it('the cost of sales by item is what the engine posted to 5100: 1,360.00', async () => {
    const rows = await costOfSales(scope(), { since: '2026-03-01', until: '2026-03-31' });
    const march = (await query<{ n: string }>('SELECT period_name AS n FROM fiscal_periods WHERE id = $1', [f.periodos[3]])).rows[0].n;
    expect(rows.map((r) => [r.item, r.units, r.sold, r.returned, r.voided, r.recosted, r.cost_of_sales].join(' '))).toEqual([
      'COFFEE 50.0000 500.00 0.00 0.00 40.00 540.00',
      'SODA 40.0000 1270.00 -110.00 -720.00 40.00 480.00',
      'TEA 30.0000 300.00 0.00 0.00 40.00 340.00',
    ]);
    expect(new Set(rows.map((r) => r.period))).toEqual(new Set([march]));
    expect(await ledger('5100', '2026-03-31')).toBe('1480.00');
  });

  it('the subledger agrees with its account and the month closes', async () => {
    expect(await reconcileInventory(scope(), '2026-03-31')).toMatchObject({ balanced: true, control: '5196.00', waiting: [], uncosted: [], stale_items: [] });
    today('2026-04-03');
    for (const month of [1, 2, 3]) await softClosePeriod(f.periodos[month], f.entityId, f.userId);
    const { rows: [march] } = await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [f.periodos[3]]);
    expect(march.status).toBe('soft_close');
  });
});

describe('April, with March closed', () => {
  let draftId = '';

  it('a re-costing that waits as a draft is in none of the three, and reconcile names it', async () => {
    today('2026-04-10');
    const freight = await buy('2026-04-10', { landed: sold.lot }, '1', '60.00');
    expect(freight.drafts).toMatchObject([{ date: '2026-04-10', amount: '30.00' }]);
    draftId = freight.drafts[0].id;
    expect((await showInventoryCard(scope(), 'COFFEE', { since: '2026-04-01' })).rows.map(line))
      .toEqual(['cost_adjustment 2026-04-10 0 60.00 = 150.0000 1800.00']);
    expect(await costOfSales(scope(), { since: '2026-04-01', until: '2026-04-30' })).toEqual([]);
    expect((await reconcileInventory(scope(), '2026-04-30')).waiting).toHaveLength(1);
  });

  it('approved, it is April that takes it: the card prints it under the sale of March, and March does not move', async () => {
    await approveDraft(ctx, draftId, reviewer());
    const april = await showInventoryCard(scope(), 'COFFEE', { since: '2026-04-01' });
    expect(april.opening).toEqual({ units: '150.0000', value: '1740.00' });
    expect(april.rows.map(line)).toEqual([
      'sale 2026-03-20 -50.0000 -500.00 =  ',
      'recost 2026-04-10 0 -30.00 = 150.0000 1770.00',
      'cost_adjustment 2026-04-10 0 60.00 = 150.0000 1800.00',
    ]);
    expect(april.closing).toEqual({ units: '150.0000', value: '1770.00' });

    expect((await valueInventory(scope(), '2026-03-31')).value).toBe('5196.00');
    expect(await valueInventory(scope(), '2026-04-30')).toMatchObject({ value: '5226.00', allowance: '96.00', accounts: [{ difference: '0.00' }] });
    const rows = await costOfSales(scope(), { since: '2026-01-01', until: '2026-04-30' });
    expect(rows.map((r) => `${r.item} ${r.units} ${r.recosted} ${r.cost_of_sales}`)).toEqual([
      'COFFEE 50.0000 40.00 540.00', 'SODA 40.0000 40.00 480.00', 'TEA 30.0000 40.00 340.00', 'COFFEE 0.0000 30.00 30.00',
    ]);
  });
});

describe('a note reversed afterwards', () => {
  it('brings nothing back: its units and their cost leave the return as they came', async () => {
    const april = { since: '2026-04-01', until: '2026-04-30' };
    const cost = async () => (await costOfSales(scope(), april)).map((r) => [r.item, r.units, r.returned, r.recosted, r.cost_of_sales].join(' '));
    const wrong = await giveBack('2026-04-10', sold.cups, '5');
    // 5 of the 50 sold, which cost 500.00, 40.00 and 30.00 of freight: 57.00.
    expect(await cost()).toEqual(['COFFEE -5.0000 -57.00 30.00 -27.00']);
    const { rows: [entry] } = await query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1 AND source_id = $2 AND source_type = 'credit_note'`, [f.entityId, wrong.id]
    );
    await reverseJournalEntry(entry.id, f.userId, { reason: 'La nota era de otro cliente' });
    expect(await cost()).toEqual(['COFFEE 0.0000 0.00 30.00 30.00']);
    const card = await showInventoryCard(scope(), 'COFFEE', { since: '2026-04-01' });
    expect(card.rows.filter((r) => r.document === wrong.number).map((r) => `${r.kind} ${r.value}`)).toEqual(['sale_return 57.00', 'reversal -57.00']);
    expect((await reconcileInventory(scope(), '2026-04-30')).balanced).toBe(true);
  });
});

describe('an item sold by its lots', () => {
  it('says on each row the lot it took from, by the number `inventory item show` gives it', async () => {
    const { id } = await createInventoryItem(scope(), { code: 'CAR', name: 'Sedán', specific: true, userId: f.userId });
    await buy('2026-04-10', { itemId: id }, '1', '250000.00');
    await buy('2026-04-10', { itemId: id }, '1', '262500.00');
    await sell('2026-04-10', id, '1', '2');
    const { rows } = await showInventoryCard(scope(), 'CAR');
    expect(rows.map((r) => [r.number, r.kind, r.lot, r.value, r.value_held].join(' '))).toEqual([
      '1 receipt  250000.00 250000.00', '2 receipt  262500.00 512500.00', '3 sale 2 -262500.00 250000.00',
    ]);
  });
});

describe('the leaves', () => {
  it('print the card, the valuation and the cost of sales; titles and totals stay out of the data', async () => {
    const card = await cli('card', 'show', 'SODA');
    expect(card).toMatchObject({ errors: [] });
    const sale = card.out.split('\n').findIndex((l) => l.includes('Sale') && l.includes('-550.00'));
    expect(card.out.split('\n')[sale + 1]).toMatch(/↳ Re-costing of \d+/);
    expect(card.err).toContain('258.0000');

    const valued = await cli('valuation', 'show', '--as-of', '2026-03-31', '--format', 'csv');
    expect(valued.errors).toEqual([]);
    expect(valued.out.trim().split('\n')).toHaveLength(4);
    for (const text of ['5196.00', '96.00', '5100.00', '1149']) expect(valued.err).toContain(text);

    const cost = await cli('cost-of-sales', 'show', '--period', '2026-03', '--json');
    expect(cost.errors).toEqual([]);
    expect((JSON.parse(cost.out) as { rows: unknown[] }).rows).toMatchObject([{ cost_of_sales: '540.00' }, { cost_of_sales: '480.00' }, { cost_of_sales: '340.00' }]);
    expect(cost.err).toContain('1360.00');
  });

  it('refuse a day that does not exist, a range upside down and a cost of sales with no period', async () => {
    expect((await cli('valuation', 'show', '--as-of', '2026-02-30')).errors[0]).toContain('2026-02-30');
    expect((await cli('card', 'show', 'SODA', '--since', '2026-04-01', '--until', '2026-03-01')).errors[0]).toContain('2026-03-01');
    expect((await cli('cost-of-sales', 'show')).errors[0]).toContain('--period');
    expect((await cli('card', 'show', 'NOPE')).errors[0]).toContain('NOPE');
  });

  it('another tenant reads nothing of it', async () => {
    const other = { tenantId: uuidv4(), entityId: f.entityId };
    await expect(showInventoryCard(other, 'SODA')).rejects.toThrow();
    expect(await valueInventory(other, '2026-03-31')).toMatchObject({ applies: false, items: [], value: '0.00' });
    expect(await costOfSales(other, { since: '2026-01-01', until: '2026-12-31' })).toEqual([]);
  });
});
