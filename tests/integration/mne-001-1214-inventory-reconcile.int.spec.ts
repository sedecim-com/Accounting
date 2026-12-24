import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { getCloseReadiness, listClosablePeriods } from '../../src/ai/close-service.js';
import { approveBill, createBill } from '../../src/services/ap/bill-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { receiveBillLine } from '../../src/services/inventory/bill-receipts.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { openInventoryItem, recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { recordInventoryCount } from '../../src/services/inventory/count-record.js';
import { reconcileInventory } from '../../src/services/inventory/reconcile.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import { JournalEntryType } from '../../src/types/index.js';
import type { AgentContext } from '../../src/ai/context.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1214 (#1464, part 13 of 14) · THE INVENTORY SUBLEDGER AGAINST ITS
// CONTROL ACCOUNT
//
// Case H of the plan of #1464 (comment 7653987993, §9): after case A the
// items are worth 1,650.00; a hand entry of 30.00 on 1140 leaves the control
// at 1,680.00, and the close of the month is blocked by those 30.00. Measured
// on the parent: nothing compared the two, and the month closed.
//
// Each describe has its own tenant: the reconciliation reads the whole entity.
// Synthetic data only.
// ============================================================

const KEY = 'inventory_subledger_difference_at_close';
const CODE = 'inventory-subledger-delta';

interface World { f: Fixture; email: string; vendorId: string; customerId: string; scope: { tenantId: string; entityId: string }; ctx: AgentContext }

async function world(name: string, method = 'perpetuos'): Promise<World> {
  const f = await crearInquilino(`MNE-001-1214 ${name}`);
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope);
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await resolvePolicy(scope, 'lleva_inventarios', method, email);
  const [vendorId, customerId] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1214', 'Mayorista del Norte SA', 'MNO060101AB1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1214', 'Tiendas del Centro SA', 'TCE060101AB1', 'rfc', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  return {
    f, email, vendorId, customerId, scope,
    ctx: { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1214', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' },
  };
}

const item = async (w: World, code: string) => (await createInventoryItem(w.scope, { code, name: `Mercancía ${code}`, userId: w.f.userId })).id;

async function buy(w: World, itemId: string | null, date: string, quantity: string, price: string) {
  const draft = await createBill({
    entity_id: w.f.entityId, vendor_id: w.vendorId, created_by: w.f.userId, bill_date: date, due_date: '2026-06-30', currency_code: 'MXN',
    vendor_invoice_number: `F-${uuidv4().slice(0, 8)}`,
    lines: [{ account_id: w.f.cuentas['1140'], item_id: itemId, quantity, unit_price: price, tax_amount: '0', vat_regime: '0' }],
  });
  return approveBill(draft.id, w.f.userId, { entityId: w.f.entityId });
}

async function sell(w: World, itemId: string, date: string, quantity: string) {
  const draft = await createInvoice({
    entity_id: w.f.entityId, customer_id: w.customerId, invoice_date: date, due_date: '2026-06-30', currency_code: 'MXN', created_by: w.f.userId,
    cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: w.f.cuentas['4100'], item_id: itemId, quantity, unit_price: '20.00', tax_rate: '16' }],
  });
  await issueInvoice(draft.id, w.f.userId, { entityId: w.f.entityId });
  return draft.invoice_number;
}

/** Case A: 100 at 10.00 and 100 at 12.00 bought by bill, 50 sold: 150 left at 1,650.00. */
async function caseA(w: World, code = 'SODA') {
  const id = await item(w, code);
  await buy(w, id, '2026-01-05', '100', '10.00');
  await buy(w, id, '2026-01-06', '100', '12.00');
  await sell(w, id, '2026-01-20', '50');
  return id;
}

/** A posted entry by hand: Dr 1140 · Cr bank. */
const byHand = (w: World, month: number, day: number, amount: string) =>
  createJournalEntry(
    w.f.entityId, fechaEnPeriodo(month, day), JournalEntryType.STANDARD, 'Ajuste a mano del inventario',
    [
      { account_id: w.f.cuentas['1140'], debit_amount: amount, credit_amount: null, description: 'manual' },
      { account_id: w.f.roles.banco, debit_amount: null, credit_amount: amount, description: 'manual' },
    ],
    w.f.userId, { autoPost: true }
  );

async function check(w: World, month: number) {
  const period = (await listClosablePeriods(w.ctx)).find((p) => p.id === w.f.periodos[month]);
  if (!period) throw new Error('period is not closable');
  const readiness = await getCloseReadiness(w.ctx, period);
  return { readiness, box: readiness.checklist.find((c) => c.codigo === CODE) };
}

async function cli(w: World, ...argv: string[]) {
  const program = new Command('mnemosine').exitOverride();
  const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
  const same = (text: string) => text;
  registerInventoryCommand(program, {
    palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    // The leaf enters its tenant; inside this scope, so the next world keeps its own.
    await withTenant(w.f.tenantId, () =>
      program.parseAsync(['node', 'mnemosine', 'inventory', 'reconcile', ...argv, '--entity', w.f.entityId, '--tenant', w.f.tenantId])
    );
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('H · a hand entry of 30.00 on 1140', () => {
  let w: World;
  let number = '';
  let entryId = '';
  beforeAll(async () => {
    w = await world('case H');
    await caseA(w);
  }, 240_000);

  it('before it both sides are 1,650.00 and the box is green, with the weight it watches with', async () => {
    expect(await reconcileInventory(w.scope, '2026-01-31')).toEqual({
      as_of: '2026-01-31', applies: true, accounts: [expect.objectContaining({ account: '1140', control: '1650.00', subledger: '1650.00', difference: '0.00' })],
      control: '1650.00', subledger: '1650.00', difference: '0.00', balanced: true,
      causes: [], causes_omitted: 0, waiting: [], uncosted: [], stale_items: [],
    });
    // Each day is read at its end: only the first purchase was in on 5 January.
    expect(await reconcileInventory(w.scope, '2026-01-05')).toMatchObject({ control: '1000.00', subledger: '1000.00', balanced: true });
    const { box } = await check(w, 1);
    expect(box).toMatchObject({ is_complete: true, severity: 'blocking' });
    expect(box!.details).toBeUndefined();
  });

  it('after it the control is 1,680.00, the entry is named, and the close of its month is blocked by default', async () => {
    const entry = await byHand(w, 1, 25, '30.00');
    [number, entryId] = [entry.entry_number, entry.id];
    const r = await reconcileInventory(w.scope, '2026-01-31');
    expect(r).toMatchObject({ control: '1680.00', subledger: '1650.00', difference: '30.00', balanced: false });
    expect(r.causes).toEqual([
      { cause: 'entry', account: '1140', reference: number, date: '2026-01-25', amount: '30.00', description: 'Ajuste a mano del inventario' },
    ]);
    // The day before the entry nothing was apart.
    expect((await reconcileInventory(w.scope, '2026-01-24')).balanced).toBe(true);

    const { readiness, box } = await check(w, 1);
    expect(box).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(box!.details).toBe(
      `1140: control 1680.00 vs subledger 1650.00 · delta 30.00 (inventory reconcile --as-of 2026-01-31 lists the causes); from entry ${number} 2026-01-25 30.00`
    );
    expect(readiness.blockingIssues.join('\n')).toContain('delta 30.00');
    await expect(softClosePeriod(w.f.periodos[1], w.f.entityId, w.f.userId)).rejects.toMatchObject({ code: 'CANNOT_CLOSE_PERIOD' });
    const explained = await explainCloseCheck(w.f.entityId, w.f.periodos[1], CODE);
    expect(explained.total).toBe(1);
    expect(explained.renglones[0]).toMatchObject({ kind: 'cause', reference: number, amount: '30.00' });
  });

  it('the leaf prints both sides and the entry, and exits 4; the machine reads the same object', async () => {
    const human = await cli(w, '--as-of', '2026-01-31');
    expect(human).toMatchObject({ exitCode: 4, errors: [] });
    for (const text of ['1680.00', '1650.00', '30.00', number]) expect(human.out).toContain(text);
    const machine = await cli(w, '--as-of', '2026-01-31', '--json');
    expect(machine.exitCode).toBe(4);
    expect((JSON.parse(machine.out) as { rows: unknown[] }).rows).toMatchObject([{ difference: '30.00', causes: [{ reference: number }] }]);
    expect((await cli(w, '--as-of', '2026-01-24')).exitCode).toBe(0);
    const wrong = await cli(w, '--as-of', '2026-02-30');
    expect(wrong.exitCode).not.toBe(0);
    expect(wrong.errors[0]).toContain('2026-02-30');
  });

  it('answered warn, the same difference warns and the month closes', async () => {
    await resolvePolicy(w.scope, KEY, 'warn', w.email);
    const { readiness, box } = await check(w, 1);
    expect(box).toMatchObject({ is_complete: false, severity: 'warning' });
    expect(readiness.warnings.join('\n')).toContain('delta 30.00');
    expect(readiness.blockingIssues.join('\n')).not.toContain('delta 30.00');
    expect((await softClosePeriod(w.f.periodos[1], w.f.entityId, w.f.userId)).status).toBe('soft_close');
    await reopenPolicy(w.scope, KEY, 'it@example.test');
    await expect(hardClosePeriod(w.f.periodos[1], w.f.entityId, w.f.userId)).rejects.toMatchObject({ code: 'CANNOT_CLOSE_PERIOD' });
    await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1 AND entity_id = $2`, [w.f.periodos[1], w.f.entityId]);
  });

  it('reversed in the next month, January still shows it and February agrees', async () => {
    await reverseJournalEntry(entryId, w.f.userId, { reversalDate: '2026-02-03' });
    const february = await reconcileInventory(w.scope, '2026-02-28');
    const january = await reconcileInventory(w.scope, '2026-01-31');
    expect([february.difference, february.balanced]).toEqual(['0.00', true]);
    expect(january).toMatchObject({ difference: '30.00', causes: [{ reference: number }] });
  });

  it('another tenant reads nothing of it', async () => {
    expect(await reconcileInventory({ tenantId: uuidv4(), entityId: w.f.entityId }, '2026-01-31')).toMatchObject({ applies: false, control: '0.00' });
  });
});

describe('what else it names', () => {
  let w: World;
  // The tenant a hook enters does not reach the tests, so each enters its own.
  const inWorld = (fn: () => Promise<void>) => () => withTenant(w.f.tenantId, fn);
  beforeAll(async () => { w = await world('causes'); }, 240_000);

  it('a purchase sent to 1140 that no item received, until it is', inWorld(async () => {
    await caseA(w);
    const { bill } = await buy(w, null, '2026-01-22', '1', '500.00');
    const r = await reconcileInventory(w.scope, '2026-01-31');
    expect(r).toMatchObject({ difference: '500.00', causes: [{ cause: 'entry', date: '2026-01-22', amount: '500.00' }] });
    await item(w, 'LATE');
    await receiveBillLine(w.scope, { billId: bill.id, line: 1, itemCode: 'LATE', quantity: '5', userId: w.f.userId });
    expect(await reconcileInventory(w.scope, '2026-01-31')).toMatchObject({ balanced: true, control: '2150.00', causes: [] });
  }));

  it('a sale with no cost yet: both sides agree, the box is green and warns of it by its invoice', inWorld(async () => {
    const id = await item(w, 'BARE');
    const invoice = await sell(w, id, '2026-01-21', '5');
    const r = await reconcileInventory(w.scope, '2026-01-31');
    expect(r.balanced).toBe(true);
    expect(r.uncosted).toEqual([{ item: 'BARE', invoice, date: '2026-01-21', quantity: '5.0000' }]);
    const { readiness, box } = await check(w, 1);
    expect(box).toMatchObject({ is_complete: true });
    expect(box!.details).toBe(`1 sale(s) with no cost yet: ${invoice} BARE x 5.0000`);
    expect(readiness.warnings.join('\n')).toContain('with no cost yet');
    expect((await cli(w, '--as-of', '2026-01-31')).exitCode).toBe(0);
    const strict = await cli(w, '--as-of', '2026-01-31', '--strict');
    expect(strict.exitCode).toBe(4);
    expect(strict.out).toContain(invoice);
  }));

  it('a sale somebody voided, and one of units that came in at 0.00, are not sales with no cost', inWorld(async () => {
    const before = (await reconcileInventory(w.scope, '2026-01-31')).uncosted;
    const voided = await item(w, 'VOIDED');
    const sale = await recordInventoryMovements(w.scope, w.f.userId, [{ itemId: voided, kind: 'sale', date: '2026-01-21', quantity: '-1' }]);
    expect((await reconcileInventory(w.scope, '2026-01-31')).uncosted.map((u) => u.item)).toContain('VOIDED');
    await recordInventoryMovements(w.scope, w.f.userId, [
      { itemId: voided, kind: 'reversal', date: '2026-01-25', quantity: '1', value: '0', reversesMovementId: sale.movements[0].id },
    ]);
    const free = await item(w, 'FREE');
    await recordInventoryMovements(w.scope, w.f.userId, [{ itemId: free, kind: 'receipt', date: '2026-01-20', quantity: '3', value: '0' }]);
    await recordInventoryMovements(w.scope, w.f.userId, [{ itemId: free, kind: 'sale', date: '2026-01-21', quantity: '-1' }]);
    expect((await reconcileInventory(w.scope, '2026-01-31')).uncosted).toEqual(before);
  }));

  it('its cost arrives with January closed: the re-costing draft is named, and the sale still is, until a person approves it', inWorld(async () => {
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [w.f.periodos[1], w.f.entityId]);
    try {
      const id = (await query<{ id: string }>(`SELECT id FROM inventory_items WHERE entity_id = $1 AND item_code = 'BARE'`, [w.f.entityId])).rows[0].id;
      await buy(w, id, '2026-02-02', '10', '7.00');
      const r = await reconcileInventory(w.scope, '2026-02-28');
      expect(r).toMatchObject({ balanced: true, uncosted: [{ item: 'BARE' }], waiting: [{ proposes: 'recost', item: 'BARE', amount: '35.00' }] });
      // It corrects the sale of January, so January names it too, though it is dated in February.
      expect((await reconcileInventory(w.scope, '2026-01-31')).waiting).toMatchObject([{ proposes: 'recost', date: '2026-02-02' }]);
      const { box } = await check(w, 2);
      expect(box!.details).toContain('1 re-costing draft(s) not reviewed: BARE 35.00');
      await approveDraft(w.ctx, r.waiting[0].draft, { userId: w.f.userId, email: w.email });
      expect(await reconcileInventory(w.scope, '2026-02-28')).toMatchObject({ balanced: true, waiting: [], uncosted: [] });
    } finally {
      await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1 AND entity_id = $2`, [w.f.periodos[1], w.f.entityId]);
    }
  }));

  it('a count that waits, only from its own date; and an item whose totals somebody wrote apart from its movements', inWorld(async () => {
    const { draft } = await recordInventoryCount(w.scope, { code: 'SODA', counted: '149', asOf: '2026-02-10', source: 'Hoja 1' });
    expect((await reconcileInventory(w.scope, '2026-02-09')).waiting).toEqual([]);
    expect((await reconcileInventory(w.scope, '2026-02-10')).waiting).toEqual([
      { draft: draft!.id, proposes: 'count', item: 'SODA', date: '2026-02-10', amount: '11.00' },
    ]);
    await query(`UPDATE inventory_items SET current_value = current_value + 1 WHERE entity_id = $1 AND item_code = 'SODA'`, [w.f.entityId]);
    const r = await reconcileInventory(w.scope, '2026-02-28');
    expect(r.balanced).toBe(true);
    expect(r.stale_items).toEqual([{ item: 'SODA', quantity: '150.0000', value: '1651.00', movements_quantity: '150.0000', movements_value: '1650.00' }]);
    await query(`UPDATE inventory_items SET current_value = current_value - 1 WHERE entity_id = $1 AND item_code = 'SODA'`, [w.f.entityId]);
  }));

  it('a movement with a value and no entry', inWorld(async () => {
    const id = await item(w, 'LOOSE');
    await recordInventoryMovements(w.scope, w.f.userId, [{ itemId: id, kind: 'receipt', date: '2026-02-12', quantity: '1', value: '9.00' }]);
    const r = await reconcileInventory(w.scope, '2026-02-28');
    expect(r.difference).toBe('-9.00');
    expect(r.causes).toEqual([{ cause: 'movement', account: '1140', reference: 'LOOSE', date: '2026-02-12', amount: '-9.00', description: 'receipt' }]);
  }));

  it('a movement whose entry is dated after the cut', inWorld(async () => {
    const before = (await reconcileInventory(w.scope, '2026-02-28')).difference;
    const entry = await byHand(w, 2, 20, '6.00');
    const id = await item(w, 'EARLY');
    await recordInventoryMovements(w.scope, w.f.userId, [
      { itemId: id, kind: 'receipt', date: '2026-02-15', quantity: '1', value: '6.00', journalEntryId: entry.id },
    ]);
    expect((await reconcileInventory(w.scope, '2026-02-16')).causes).toContainEqual(
      { cause: 'entry', account: '1140', reference: entry.entry_number, date: '2026-02-20', amount: '-6.00', description: 'Ajuste a mano del inventario' }
    );
    expect((await reconcileInventory(w.scope, '2026-02-28')).difference).toBe(before);
  }));
});

describe('the opening', () => {
  it('is compared with what the ledger held that day; the days before it are not this check\'s', async () => {
    const w = await world('opening');
    // Part of it was posted on the very day of the opening.
    await byHand(w, 1, 10, '400.00');
    await byHand(w, 2, 1, '100.00');
    await item(w, 'OLD');
    await openInventoryItem(w.scope, { code: 'OLD', quantity: '10', value: '480.00', asOf: '2026-02-01', source: 'conteo', userId: w.f.userId });
    expect((await reconcileInventory(w.scope, '2026-01-31')).applies).toBe(false);
    expect((await check(w, 1)).box).toBeUndefined();
    const r = await reconcileInventory(w.scope, '2026-02-28');
    expect(r).toMatchObject({ applies: true, control: '500.00', subledger: '480.00', difference: '20.00' });
    expect(r.causes).toEqual([{ cause: 'opening', account: '1140', reference: null, date: '2026-02-01', amount: '20.00', description: null }]);
    await item(w, 'OLD-2');
    await openInventoryItem(w.scope, { code: 'OLD-2', quantity: '2', value: '20.00', asOf: '2026-02-01', source: 'conteo', userId: w.f.userId });
    expect((await reconcileInventory(w.scope, '2026-02-28')).balanced).toBe(true);
  }, 240_000);
});

describe('two inventory accounts', () => {
  it('differences that cancel each other are still a difference: each account is judged apart', async () => {
    const w = await world('two accounts');
    await item(w, 'ONE');
    const two = await item(w, 'TWO');
    const { rows: [second] } = await query<{ id: string; code: string }>(
      `SELECT id, code FROM accounts WHERE entity_id = $1 AND code LIKE '11%' AND is_active AND NOT is_header AND id <> ALL($2::uuid[]) ORDER BY code DESC LIMIT 1`,
      [w.f.entityId, [w.f.cuentas['1140'], w.f.roles.banco]]
    );
    await query('UPDATE inventory_items SET inventory_account_id = $1 WHERE id = $2 AND entity_id = $3', [second.id, two, w.f.entityId]);
    await createJournalEntry(
      w.f.entityId, fechaEnPeriodo(1, 10), JournalEntryType.STANDARD, 'De una cuenta a otra',
      [
        { account_id: w.f.cuentas['1140'], debit_amount: '30.00', credit_amount: null, description: 'manual' },
        { account_id: second.id, debit_amount: null, credit_amount: '30.00', description: 'manual' },
      ],
      w.f.userId, { autoPost: true }
    );
    const r = await reconcileInventory(w.scope, '2026-01-31');
    expect(r).toMatchObject({ difference: '0.00', balanced: false });
    expect(r.causes.map((c) => `${c.account} ${c.amount}`).sort()).toEqual(['1140 30.00', `${second.code} -30.00`].sort());
    expect((await check(w, 1)).box).toMatchObject({ is_complete: false });
  }, 240_000);
});

describe('an entity that did not adopt the engine', () => {
  it.each([['perpetuos with no item', 'perpetuos'], ['directo', 'directo']])('%s has no box, and the leaf says whose its year-end count is', async (name, method) => {
    const w = await world(name, method);
    await byHand(w, 1, 10, '500000.00');
    expect(await reconcileInventory(w.scope, '2026-01-31')).toMatchObject({ applies: false, balanced: true, accounts: [] });
    expect((await check(w, 1)).box).toBeUndefined();
    const said = await cli(w, '--as-of', '2026-01-31');
    expect(said).toMatchObject({ exitCode: 0, errors: [] });
    expect(said.out).toContain('mnemosine annual inventory close');
  }, 240_000);
});
