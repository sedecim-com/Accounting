import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createInventoryItem, showInventoryItem } from '../../src/services/inventory/item-service.js';
import { recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { recordInventoryCount } from '../../src/services/inventory/count-record.js';
import { recordNetRealizableValue } from '../../src/services/inventory/nrv-record.js';
import { approveDraft, getDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import type { AgentContext } from '../../src/ai/context.js';

// ============================================================
// MNE-001-1214 (#1464, part 13 of 14) · A COUNT OF AN ITEM SOLD BY ITS LOTS
// NAMES THE LOT
//
// Lots (MNE-001-1210) and counts (MNE-001-1211) were built apart. Measured on
// their union: a shortage of such an item was refused asking for the lot of a
// SALE, and a surplus opened a lot of its own at the cost of the last receipt.
//
//   · the count names a lot, and is compared with what is left of it;
//   · a shortage leaves that lot at the lot's own cost;
//   · a surplus of a lot is refused: no other unit gives it a cost;
//   · a net realizable value is one figure for all the lots held.
// Synthetic data only.
// ============================================================

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

type Kind = 'opening' | 'receipt' | 'sale' | 'reversal';
async function move(itemId: string, kind: Kind, date: string, quantity: string, over: { value?: string; lot?: string; reverses?: string } = {}) {
  return (await recordInventoryMovements(scope(), f.userId, [
    { itemId, kind, date, quantity, value: over.value, lotMovementId: over.lot, reversesMovementId: over.reverses },
  ])).movements[0].id;
}

/** Two lots: 10 units at 100.00 and 5 at 130.00. */
async function twoLots(code: string) {
  const id = (await createInventoryItem(scope(), { code, name: `Unidad ${code}`, specific: true, userId: f.userId })).id;
  const first = await move(id, 'receipt', '2026-03-01', '10', { value: '1000.00' });
  const second = await move(id, 'receipt', '2026-03-05', '5', { value: '650.00' });
  return { id, first, second };
}

const count = (code: string, counted: string, lot?: string, asOf = '2026-03-31') =>
  recordInventoryCount(scope(), { code, counted, asOf, lot, source: 'Hoja de patio 3' });
const lots = async (code: string) => (await showInventoryItem(scope(), code)).lots!.map((l) => `${l.lot}: ${l.remaining} / ${l.remaining_value}`);
const cache = async (code: string) => {
  const { quantity, value } = await showInventoryItem(scope(), code);
  return `${quantity} / ${value}`;
};
const lineText = (l: { account_code: string; debit?: number; credit?: number }) =>
  `${l.account_code} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`;
const written = async () =>
  (await query<{ n: string }>(
    `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM inventory_movements WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM ai_drafts WHERE entity_id = $1) AS n`,
    [f.entityId]
  )).rows[0].n;

/** The refusal, and the proof that nothing was written. */
async function refused(act: () => Promise<unknown>): Promise<{ code: string; key?: string; en: string; es: string }> {
  const before = await written();
  try {
    await act();
  } catch (e) {
    expect(await written()).toBe(before);
    const err = e as { code: string; messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { code: err.code, key: err.messageKey?.key, en: err.localized?.('en') ?? err.message, es: err.localized?.('es') ?? err.message };
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1214 count by lot');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', 'mne-001-1214@test');
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1214', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email };
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a shortage takes from the lot the count names', () => {
  let ids: Awaited<ReturnType<typeof twoLots>>;
  let draftId = '';

  it('is compared with what is left of that lot, and drafted at the lot\'s own cost', async () => {
    ids = await twoLots('LOT-A');
    expect(await count('LOT-A', '10', '1')).toMatchObject({ lot: '1', booked: '10.0000', difference: '0.0000', draft: null });
    const r = await count('LOT-A', '3', '2');
    expect(r).toMatchObject({ item: 'LOT-A', lot: '2', counted: '3.0000', booked: '5.0000', difference: '-2.0000', value: '-260.00' });
    draftId = r.draft!.id;
    const draft = (await getDraft(ctx, draftId))!;
    expect(draft.payload.lines.map(lineText).sort()).toEqual(['1140 0.00/260.00', '5100 260.00/0.00']);
    expect(draft.payload.description).toContain('LOT-A, lot 2,');
    expect(draft.payload.count).toMatchObject({ lot: '2', counted: '3' });
    expect(await lots('LOT-A')).toEqual(['1: 10.0000 / 1000.00', '2: 5.0000 / 650.00']);
  });

  it('approved, the movement names the lot and only that lot is short', async () => {
    await approveDraft(ctx, draftId, reviewer);
    const { rows } = await query<{ row: string; lot: string | null }>(
      `SELECT m.kind || ' ' || m.quantity::numeric(19,4) || ' ' || m.value::numeric(19,2) AS row, m.lot_movement_id AS lot
         FROM inventory_movements m WHERE m.item_id = $1 AND m.entity_id = $2 ORDER BY m.seq DESC LIMIT 1`,
      [ids.id, f.entityId]
    );
    expect(rows).toEqual([{ row: 'count_adjustment -2.0000 -260.00', lot: ids.second }]);
    expect(await lots('LOT-A')).toEqual(['1: 10.0000 / 1000.00', '2: 3.0000 / 390.00']);
    expect(await cache('LOT-A')).toBe('13.0000 / 1390.00');
    expect(await count('LOT-A', '3', '2')).toMatchObject({ booked: '3.0000', draft: null });
  });

  it('a later sale of more than is left of the lot is refused; a lot whole missing leaves nothing behind', async () => {
    expect((await refused(() => move(ids.id, 'sale', '2026-04-01', '-4', { lot: ids.second }))).code).toBe('INVENTORY_LOT_EXHAUSTED');
    const r = await count('LOT-A', '0', '2', '2026-04-02');
    expect(r.value).toBe('-390.00');
    await approveDraft(ctx, r.draft!.id, reviewer);
    expect(await cache('LOT-A')).toBe('10.0000 / 1000.00');
  });
});

describe('what a count of lots refuses, writing nothing', () => {
  beforeAll(async () => {
    const ids = await twoLots('LOT-B');
    await move(ids.id, 'sale', '2026-04-10', '-9', { lot: ids.first });
    const voided = await move(ids.id, 'receipt', '2026-03-06', '2', { value: '300.00' });
    await move(ids.id, 'reversal', '2026-04-11', '-2', { value: '-300.00', reverses: voided });
    await createInventoryItem(scope(), { code: 'POOL-B', name: 'Intercambiable', userId: f.userId }).then((i) => move(i.id, 'receipt', '2026-03-01', '5', { value: '50.00' }));
  });

  it('a surplus of the lot, saying what to do with the units', async () => {
    const r = await refused(() => count('LOT-B', '6', '2'));
    expect(r).toMatchObject({ code: 'INVENTORY_COUNT_LOT_SURPLUS', key: 'inventory.count.lot_surplus' });
    expect(r.en).toContain('1.0000 more than are left of it');
    expect(r.es).toContain('no admite sobrante');
  });

  it('no lot, a lot on an interchangeable item, and a lot it had not received by the date, or whose purchase was voided', async () => {
    const bare = await refused(() => count('LOT-B', '15'));
    expect(bare.key).toBe('inventory.count.lot_required');
    expect(bare.en).toContain('mnemosine inventory item show LOT-B');
    expect((await refused(() => count('POOL-B', '5', '1'))).key).toBe('inventory.count.lot_not_by_lot');
    for (const [lot, asOf] of [['9', '2026-03-31'], ['3', '2026-03-31'], ['2', '2026-03-04'], ['4', '2026-03-31']] as const) {
      expect(await refused(() => count('LOT-B', '1', lot, asOf))).toMatchObject({ code: 'INVENTORY_LOT_NOT_RECEIVED', key: 'inventory.count.lot_unknown' });
    }
  });

  it('a shortage dated before a sale that took the units it says were missing', async () => {
    const r = await refused(() => count('LOT-B', '3', '1'));
    expect(r.code).toBe('INVENTORY_LOT_EXHAUSTED');
    expect(r.en).toContain('2026-04-10');
    expect(r.en).toContain('lot 1 of LOT-B');
  });
});

describe('the database', () => {
  it('a shortage names a lot; a surplus and a receipt do not', async () => {
    const { id, first } = await twoLots('LOT-C');
    const insert = (kind: string, quantity: string) => query(
      `INSERT INTO inventory_movements (tenant_id, entity_id, item_id, seq, movement_date, kind, quantity, value, lot_movement_id, created_by)
       VALUES ($1, $2, $3, 99, '2026-03-20', $4, $5, 0, $6, $7)`,
      [f.tenantId, f.entityId, id, kind, quantity, first, f.userId]
    );
    await expect(insert('count_adjustment', '1')).rejects.toThrow(/ck_inventory_movements_lot_of_outflow/);
    await expect(insert('receipt', '1')).rejects.toThrow(/ck_inventory_movements_lot_of_outflow/);
  });
});

describe('a net realizable value of an item held by lots', () => {
  const nrv = (code: string, amount: string) => recordNetRealizableValue(scope(), { code, nrv: amount, asOf: '2026-03-31', source: 'Lista de marzo' });

  it('is one figure for all of them, and the draft says it is the sum lot by lot of the lower of cost and value', async () => {
    // Lot 1 costs 1,000.00 and brings 1,200.00; lot 2 costs 650.00 and brings 500.00: 1,000.00 + 500.00.
    await twoLots('LOT-D');
    const r = await nrv('LOT-D', '1500.00');
    expect(r).toMatchObject({ cost: '1650.00', adjustment: '-150.00', credit: 'allowance' });
    const draft = (await getDraft(ctx, r.draft!.id))!;
    expect(draft.ai_reasoning).toContain('lot by lot, of the lower of its cost and its net realizable value');
    expect(draft.ai_reasoning).not.toContain('spread over the lots');
    await approveDraft(ctx, draft.id, reviewer);
    expect(await lots('LOT-D')).toEqual(['1: 10.0000 / 1000.00', '2: 5.0000 / 650.00']);
  });

  it('credited to the inventory, is spread over the lots by their value, and a count then takes the lot\'s lower cost', async () => {
    await twoLots('LOT-E');
    await resolvePolicy(scope(), 'inventory_nrv_writedown_credit', 'direct', 'mne-001-1214@test');
    try {
      const r = await nrv('LOT-E', '1500.00');
      expect((await getDraft(ctx, r.draft!.id))!.ai_reasoning).toContain('spread over the lots by their value');
      await approveDraft(ctx, r.draft!.id, reviewer);
    } finally {
      await reopenPolicy(scope(), 'inventory_nrv_writedown_credit', 'it@example.test');
    }
    expect(await lots('LOT-E')).toEqual(['1: 10.0000 / 909.09', '2: 5.0000 / 590.91']);
    expect((await count('LOT-E', '4', '2', '2026-04-01')).value).toBe('-118.18');
  });
});

describe('the leaf', () => {
  it('takes --lot and names it in what it prints', async () => {
    await twoLots('LOT-F');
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
        await program.parseAsync(['node', 'mnemosine', 'inventory', 'count', 'record', ...argv, '--as-of', '2026-03-31', '--source', 'patio', '--entity', f.entityId, '--tenant', f.tenantId]);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
      return seen;
    };
    const same = await cli('LOT-F', '--counted', '5', '--lot', '2', '--json');
    expect((JSON.parse(same.out) as { rows: unknown[] }).rows).toMatchObject([{ item: 'LOT-F', lot: '2', difference: '0.0000', draft: null }]);
    const short = await cli('LOT-F', '--counted', '9', '--lot', '1');
    expect(short.errors).toEqual([]);
    expect(short.out).toContain('LOT-F, lot 1');
    expect(short.out).toContain('100.00');
  });
});
