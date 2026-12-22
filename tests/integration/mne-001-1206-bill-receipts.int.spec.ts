import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill, createBill, voidBill } from '../../src/services/ap/bill-service.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { openInventoryItem, recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1206 (#1464, part 5 of 14) · RECEIPTS FROM BILLS, `inventory
// receipt record`, AND THE VOID THAT REVERSES THEM
//
// Measured on the parent (the branch of MNE-001-1205): a bill line that named
// an item was stored and never read, so the purchase that covers a sale made
// on negative stock re-costed nothing, and voiding it took nothing back. The
// hand figures of plan v2 on #1464 (comment 7654736663, §4):
//
//   · N  · 10 on hand at 1,000.00, a sale of 30 posts 3,000.00; the bill of
//     50 at 120.00 covers the 20 waiting units: +400.00, Dr 5100 · Cr 1140,
//     and the pool ends at 30 / 3,600.00. Voiding that bill reverses its
//     receipt, and the reversal re-costs: −400.00, the pool back at
//     −20 / −2,000.00;
//   · N0 · a sale of 5 never costed posts 0.00; the bill of 10 at 40.00
//     makes it cost 200.00: +200.00, and the pool is 5 / 200.00.
//
// The sale's own cost entry is part 6 (invoice issue): here a sale is a
// movement the writer costs. Synthetic data only.
// ============================================================

let f: Fixture;
let email: string;
let vendorId: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

async function item(code: string): Promise<string> {
  return (await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId })).id;
}

/** A bill of one line dated in March, approved unless asked otherwise. */
async function bill(line: { account: string; itemId?: string; quantity: string; price: string; tax: string }, approve = true) {
  const draft = await createBill({
    entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: '2026-03-15', due_date: '2026-04-15',
    currency_code: 'MXN', vendor_invoice_number: `F-${uuidv4().slice(0, 8)}`,
    lines: [{ account_id: f.cuentas[line.account], item_id: line.itemId ?? null, quantity: line.quantity, unit_price: line.price, tax_amount: line.tax, vat_regime: '16' }],
  });
  return { draft, approved: approve ? await approveBill(draft.id, f.userId, { entityId: f.entityId }) : null };
}

const cache = async (id: string) =>
  (await query<{ q: string; v: string }>(
    `SELECT current_quantity::numeric(19,4)::text AS q, current_value::numeric(19,2)::text AS v
       FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];

const movements = async (id: string) =>
  (await query<{ row: string; source: string | null; entry: string | null; reverses: string | null; id: string }>(
    `SELECT id, kind || ' ' || movement_date || ' ' || quantity::numeric(19,4) || ' ' || value::numeric(19,2) AS row,
            source_type AS source, journal_entry_id::text AS entry, reverses_movement_id::text AS reverses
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

async function refusal(p: Promise<unknown>): Promise<{ code: string; key?: string; en: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { code: err.code, key: err.messageKey?.key, en: err.localized ? err.localized('en') : err.message };
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1206 bill receipts');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', email);
  // The mirror of a void on the bill's own day, so the case does not hang on today's date.
  await resolvePolicy(scope(), 'bill_void_mirror_date', 'bill_date', email);
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1206', 'Abarrotes del Bajío SA', 'ABA060101AB1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('N · the bill that covers a sale made on negative stock', () => {
  let id = '';
  let billId = '';
  let receiptId = '';

  it('approving it receives 50 at 6,000.00 and posts the +400.00 as its own entry dated on the sale', async () => {
    id = await item('N-1');
    await openInventoryItem(scope(), { code: 'N-1', quantity: '10', value: '1000.00', asOf: '2026-03-01', source: 'conteo', userId: f.userId });
    const sold = await recordInventoryMovements(scope(), f.userId, [{ itemId: id, kind: 'sale', date: '2026-03-10', quantity: '-30' }]);
    expect(sold.movements[0]).toMatchObject({ value: '-3000.00', uncovered: '20.0000' });

    const { draft, approved } = await bill({ account: '1140', itemId: id, quantity: '50', price: '120.00', tax: '960.00' });
    billId = draft.id;
    expect(await entryLines(approved!.entry!.id)).toEqual(['1135 960.00/0.00', '1140 6000.00/0.00', '2110 0.00/6960.00']);
    expect(approved!.inventory?.entries).toHaveLength(1);
    expect(approved!.inventory?.entries[0]).toMatchObject({ date: '2026-03-10', amount: '400.00' });
    expect(await entryLines(approved!.inventory!.entries[0].id)).toEqual(['1140 0.00/400.00', '5100 400.00/0.00']);

    const rows = await movements(id);
    expect(rows.map((m) => m.row)).toEqual([
      'opening 2026-03-01 10.0000 1000.00', 'sale 2026-03-10 -30.0000 -3000.00',
      'receipt 2026-03-15 50.0000 6000.00', 'recost 2026-03-10 0.0000 -400.00',
    ]);
    expect(rows[2]).toMatchObject({ source: 'bill_line', entry: approved!.entry!.id });
    receiptId = rows[2].id;
    expect(await cache(id)).toEqual({ q: '30.0000', v: '3600.00' });
  });

  it('voiding the bill reverses its receipt on the mirror, and the reversal re-costs: −400.00, the pool back at −20 / −2,000.00', async () => {
    const voided = await voidBill(billId, f.userId, { entityId: f.entityId, reason: 'El proveedor canceló la factura' });
    expect(voided.mirror).toMatchObject({ date: '2026-03-15', posted: true });
    expect(voided.inventory?.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-10 400.00']);
    expect(await entryLines(voided.inventory!.entries[0].id)).toEqual(['1140 400.00/0.00', '5100 0.00/400.00']);

    const rows = await movements(id);
    expect(rows.slice(4).map((m) => m.row)).toEqual(['reversal 2026-03-15 -50.0000 -6000.00', 'recost 2026-03-10 0.0000 400.00']);
    expect(rows[4]).toMatchObject({ reverses: receiptId, entry: voided.mirror!.id });
    expect(await cache(id)).toEqual({ q: '-20.0000', v: '-2000.00' });
  });
});

describe('N0 · an item sold before it was ever bought', () => {
  it('the sale posts 0.00, and the bill of 10 at 40.00 posts +200.00 and leaves 5 / 200.00', async () => {
    const id = await item('N0-1');
    const sold = await recordInventoryMovements(scope(), f.userId, [{ itemId: id, kind: 'sale', date: '2026-03-10', quantity: '-5' }]);
    expect(sold.movements[0]).toMatchObject({ value: '0.00', uncovered: '5.0000' });

    const { approved } = await bill({ account: '1140', itemId: id, quantity: '10', price: '40.00', tax: '64.00' });
    expect(approved!.inventory?.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-10 200.00']);
    expect(await entryLines(approved!.inventory!.entries[0].id)).toEqual(['1140 0.00/200.00', '5100 200.00/0.00']);
    expect(await cache(id)).toEqual({ q: '5.0000', v: '200.00' });
  });
});

describe('what a bill line that names an item must be', () => {
  it('a line coded to another account than the item\'s inventory account is refused at create, naming both', async () => {
    const id = await item('X-1');
    const before = (await query('SELECT id FROM bills WHERE entity_id = $1', [f.entityId])).rowCount;
    const r = await refusal(bill({ account: '6100', itemId: id, quantity: '1', price: '10.00', tax: '1.60' }));
    expect(r.key).toBe('inventory.bill.item_account');
    expect(r.en).toContain('6100');
    expect(r.en).toContain('1140');
    expect((await query('SELECT id FROM bills WHERE entity_id = $1', [f.entityId])).rowCount).toBe(before);
  });

  it('the dry run of an approval receives nothing', async () => {
    const id = await item('D-1');
    const { draft } = await bill({ account: '1140', itemId: id, quantity: '4', price: '25.00', tax: '16.00' }, false);
    const preview = await approveBill(draft.id, f.userId, { entityId: f.entityId, dryRun: true });
    expect(preview.inventory?.movements.map((m) => m.value)).toEqual(['100.00']);
    expect(await movements(id)).toEqual([]);
  });
});

describe('inventory receipt record', () => {
  const cli = async (...argv: string[]) => {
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
      await program.parseAsync(['node', 'mnemosine', 'inventory', 'receipt', 'record', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return seen;
  };

  it('takes a posted line of the inventory account into the item at what it posted, once', async () => {
    const id = await item('RCV-1');
    const { draft, approved } = await bill({ account: '1140', quantity: '12', price: '15.50', tax: '29.76' });
    expect(approved!.inventory).toBeNull();
    expect(await movements(id)).toEqual([]);

    const ok = await cli('--bill', draft.bill_number, '--line', '1', '--item', 'RCV-1', '--json');
    expect(ok.errors).toEqual([]);
    expect(ok.exitCode).toBe(0);
    expect((JSON.parse(ok.out) as { rows: unknown[] }).rows).toMatchObject([
      { bill: draft.bill_number, line: 1, item: 'RCV-1', quantity: '12', value: '186.00', date: '2026-03-15', entries: [], drafts: [] },
    ]);
    const rows = await movements(id);
    expect(rows.map((m) => m.row)).toEqual(['receipt 2026-03-15 12.0000 186.00']);
    expect(rows[0]).toMatchObject({ source: 'bill_line', entry: approved!.entry!.id });
    expect(await cache(id)).toEqual({ q: '12.0000', v: '186.00' });

    const again = await cli('--bill', draft.bill_number, '--line', '1', '--item', 'RCV-1');
    expect(again.exitCode).not.toBe(0);
    expect(again.errors.join(' ')).toContain('2026-03-15');
    expect(await movements(id)).toHaveLength(1);
  }, 60_000);

  it('refuses a bill not posted yet, writing nothing', async () => {
    const id = await item('RCV-2');
    const { draft } = await bill({ account: '1140', quantity: '1', price: '5.00', tax: '0.80' }, false);
    const r = await cli('--bill', draft.bill_number, '--line', '1', '--item', 'RCV-2');
    expect(r.exitCode).not.toBe(0);
    expect(r.errors.join(' ')).toContain(draft.bill_number);
    expect(await movements(id)).toEqual([]);
  }, 60_000);
});
