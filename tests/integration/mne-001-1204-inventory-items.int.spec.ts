import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';

import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  createInventoryItem,
  listInventoryItems,
  showInventoryItem,
} from '../../src/services/inventory/item-service.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';

// ============================================================
// MNE-001-1204 (#1464, part 3 of 14) · THE KEY inventory_cost_formula, THE
// LIFO REFUSALS, THE ROLES AND `inventory item create|list|show`
//
// Measured on develop dc7aa0c2: `pending define inventory_cost_formula lifo`
// had no key to answer, and nothing in src wrote an inventory item. Now:
//
//   · a LIFO answer is refused by key on mx_nif and ifrs books citing NIF C-4
//     (the corpus summary) and IAS 2, and on us_gaap books naming release 1.2;
//     a LIFO already stored is refused by the reader when an item is created;
//   · an item is refused under lleva_inventarios = directo or periodico, and
//     a manufacturing type is refused, each by key and writing nothing;
//   · ajuste_inventario (5100) and estimacion_inventario (1149) are born, with
//     costo_ventas reused from migration 382 (one row, on 5100); migration 390
//     gives them to the entities that exist;
//   · an item is born with the panel's formula and its three accounts from
//     the roles inventario, costo_ventas and ingreso, no units and no value.
//
// Synthetic data only.
// ============================================================

// By its name, not its number: the number is the coordinator's at merge time.
const MIGRATIONS = path.resolve('src/database/migrations');
const MIGRATION = path.join(
  MIGRATIONS,
  fs.readdirSync(MIGRATIONS).find((f) => f.endsWith('_an_inventory_adjustment_and_its_allowance_have_roles.sql')) ?? 'missing.sql'
);
const KEY = 'inventory_cost_formula';

let mx: Fixture;
let ifrs: Fixture;
let us: Fixture;
let direct: Fixture;
let periodico: Fixture;
let stored: Fixture;
let roleless: Fixture;

type Ctx = { tenantId: string; entityId: string };
const ctxOf = (f: Fixture): Ctx => ({ tenantId: f.tenantId, entityId: f.entityId });

/** A tenant with its panel seeded for the entity and lleva_inventarios answered. */
async function entity(name: string, inventory: 'perpetuos' | 'periodico' | 'directo', books?: 'mx_nif' | 'ifrs' | 'us_gaap'): Promise<Fixture> {
  const f = await crearInquilino(name, books === 'us_gaap' ? { pais: 'US' } : books ? { norma: books } : {});
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(ctxOf(f));
  await resolvePolicy(ctxOf(f), 'lleva_inventarios', inventory, 'mne-001-1204@test');
  return f;
}

/** The refusal of a promise, as its code and its message in both languages. */
async function refusal(p: Promise<unknown>): Promise<{ code: string; en: string; es: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; localized: (l: 'en' | 'es') => string };
    return { code: err.code, en: err.localized('en'), es: err.localized('es') };
  }
  throw new Error('expected a refusal');
}

const statusOf = async (f: Fixture, entity: boolean): Promise<string | undefined> =>
  (await query<{ status: string }>(
    `SELECT status FROM policy_decisions WHERE tenant_id = $1 AND key = $2 AND entity_id IS NOT DISTINCT FROM $3::uuid`,
    [f.tenantId, KEY, entity ? f.entityId : null]
  )).rows[0]?.status;

const itemCount = async (f: Fixture): Promise<number> =>
  Number((await query<{ n: string }>(`SELECT count(*) AS n FROM inventory_items WHERE entity_id = $1`, [f.entityId])).rows[0].n);

const roleCodes = async (f: Fixture, role: string, client?: { query: typeof query }): Promise<string[]> =>
  (await (client ?? { query }).query<{ code: string }>(
    `SELECT a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id
      WHERE ar.entity_id = $1 AND ar.role = $2 AND ar.qualifier IS NULL`,
    [f.entityId, role]
  )).rows.map((r) => r.code);

beforeAll(async () => {
  mx = await entity('MNE-001-1204 mx_nif perpetual', 'perpetuos');
  ifrs = await entity('MNE-001-1204 ifrs perpetual', 'perpetuos', 'ifrs');
  us = await entity('MNE-001-1204 us_gaap perpetual', 'perpetuos', 'us_gaap');
  direct = await entity('MNE-001-1204 directo', 'directo');
  periodico = await entity('MNE-001-1204 periodico', 'periodico');
  stored = await entity('MNE-001-1204 stored lifo', 'perpetuos');
  roleless = await entity('MNE-001-1204 no inventario role', 'perpetuos');
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a LIFO answer to inventory_cost_formula is refused by key', () => {
  it.each([
    ['mx_nif', () => mx],
    ['ifrs', () => ifrs],
  ])('on %s books, citing NIF C-4 and IAS 2, and the row stays pending', async (_books, f) => {
    const r = await refusal(resolvePolicy(ctxOf(f()), KEY, 'lifo', 'mne-001-1204@test'));
    expect(r.code).toBe('INVENTORY_LIFO_NOT_ADMITTED');
    expect(r.en).toMatch(/NIF C-4[\s\S]*UEPS no está permitido[\s\S]*IAS 2/);
    expect(r.es).toMatch(/NIF C-4[\s\S]*NIC 2/);
    expect(await statusOf(f(), true)).toBe('pending');
  });

  it('on us_gaap books, naming release 1.2', async () => {
    const r = await refusal(resolvePolicy(ctxOf(us), KEY, 'lifo', 'mne-001-1204@test'));
    expect(r.code).toBe('INVENTORY_LIFO_NOT_ADMITTED');
    expect(r.en).toMatch(/us_gaap books[\s\S]*release 1\.2/);
    expect(await statusOf(us, true)).toBe('pending');
  });

  it('a tenant answer reads the books of the tenant: 1.2 where every entity keeps US GAAP, C-4 and IAS 2 elsewhere', async () => {
    expect((await refusal(resolvePolicy({ tenantId: us.tenantId }, KEY, 'LIFO', 'mne-001-1204@test'))).en).toMatch(/release 1\.2/);
    expect((await refusal(resolvePolicy({ tenantId: mx.tenantId }, KEY, 'ueps', 'mne-001-1204@test'))).en).toMatch(/NIF C-4/);
    expect(await statusOf(mx, false)).toBe('pending');
  });

  it('a formula outside the options is refused too, and fifo is filed', async () => {
    expect((await refusal(resolvePolicy(ctxOf(ifrs), KEY, 'average', 'mne-001-1204@test'))).code).toBe('INVENTORY_COST_FORMULA_UNKNOWN');
    await resolvePolicy(ctxOf(ifrs), KEY, 'fifo', 'mne-001-1204@test');
    expect(await statusOf(ifrs, true)).toBe('resolved');
  });
});

describe('inventory item create', () => {
  it('under perpetuos, an item is born with the default formula, the role accounts, no units and no value, and an audit row', async () => {
    const item = await createInventoryItem(ctxOf(mx), { code: 'REF-COLA-600', name: 'Refresco de cola 600 ml', userId: mx.userId });
    expect(item).toMatchObject({
      code: 'REF-COLA-600', name: 'Refresco de cola 600 ml', formula: 'weighted_average',
      quantity: '0.0000', value: '0.00', unit_cost: null,
      inventory_account: '1140', cogs_account: '5100', revenue_account: '4100', active: true,
    });
    const audit = await query<{ action: string }>(
      `SELECT action FROM audit_log WHERE entity_type = 'inventory_item' AND entity_id = $1 AND legal_entity_id = $2`,
      [item.id, mx.entityId]
    );
    expect(audit.rows.map((r) => r.action)).toEqual(['create']);
  });

  it('takes the formula the panel answers when it is born: fifo', async () => {
    const item = await createInventoryItem(ctxOf(ifrs), { code: 'AGUA-1L', name: 'Agua natural 1 l', userId: ifrs.userId });
    expect(item.formula).toBe('fifo');
  });

  it('refuses a code the entity already has, naming it', async () => {
    const r = await refusal(createInventoryItem(ctxOf(mx), { code: 'REF-COLA-600', name: 'Otro', userId: mx.userId }));
    expect(r.code).toBe('RESOURCE_ALREADY_EXISTS');
    expect(r.en).toContain('REF-COLA-600');
    expect(await itemCount(mx)).toBe(1);
  });

  it.each([
    ['directo', () => direct],
    ['periodico', () => periodico],
  ])('is refused by key under lleva_inventarios = %s, writing nothing', async (method, f) => {
    const r = await refusal(createInventoryItem(ctxOf(f()), { code: 'X-1', name: 'Mercancía', userId: f().userId }));
    expect(r.code).toBe('INVENTORY_NOT_PERPETUAL');
    expect(r.en).toContain(`lleva_inventarios = ${method}`);
    expect(r.es).toContain(`lleva_inventarios = ${method}`);
    expect(await itemCount(f())).toBe(0);
  });

  it.each(['raw-material', 'finished-good'])('refuses a manufacturing item (%s) by key, writing nothing', async (type) => {
    const r = await refusal(createInventoryItem(ctxOf(mx), { code: 'MP-1', name: 'Resina', type, userId: mx.userId }));
    expect(r.code).toBe('INVENTORY_MANUFACTURING_NOT_SUPPORTED');
    expect(await itemCount(mx)).toBe(1);
  });

  it('refuses a LIFO already stored on the panel, through the reader', async () => {
    await query(
      `UPDATE policy_decisions SET status = 'resolved', resolved_value = 'lifo', resolved_by = 'hand', resolved_at = now()
        WHERE tenant_id = $1 AND entity_id = $2 AND key = $3 AND status = 'pending'`,
      [stored.tenantId, stored.entityId, KEY]
    );
    const r = await refusal(createInventoryItem(ctxOf(stored), { code: 'X-1', name: 'Mercancía', userId: stored.userId }));
    expect(r.code).toBe('POLICY_VALUE_UNKNOWN');
    expect(r.en).toContain('"lifo" is not one of the options of "inventory_cost_formula"');
    expect(await itemCount(stored)).toBe(0);
  });

  it('names a role the entity has not mapped, and writes nothing', async () => {
    await query(`DELETE FROM account_roles WHERE entity_id = $1 AND role = 'inventario'`, [roleless.entityId]);
    const r = await refusal(createInventoryItem(ctxOf(roleless), { code: 'X-1', name: 'Mercancía', userId: roleless.userId }));
    expect(r.code).toBe('MISSING_ROLE_ACCOUNT');
    expect(r.en).toContain('inventario');
    expect(await itemCount(roleless)).toBe(0);
  });
});

describe('inventory item list and show', () => {
  it('list reads the entity\'s items by code, with their total', async () => {
    await createInventoryItem(ctxOf(mx), { code: 'AGUA-500', name: 'Agua 500 ml', userId: mx.userId });
    const { rows, total } = await listInventoryItems(ctxOf(mx));
    expect(rows.map((r) => r.code)).toEqual(['AGUA-500', 'REF-COLA-600']);
    expect(total).toBe(2);
    expect((await listInventoryItems(ctxOf(mx), { limit: 1 })).total).toBe(2);
    expect((await listInventoryItems(ctxOf(mx), { active: false })).rows).toEqual([]);
  });

  it('show reads one item, and an item of another tenant is not found', async () => {
    expect((await showInventoryItem(ctxOf(mx), 'REF-COLA-600')).cogs_account).toBe('5100');
    expect((await refusal(showInventoryItem(ctxOf(ifrs), 'REF-COLA-600'))).code).toBe('RESOURCE_NOT_FOUND');
    expect((await refusal(showInventoryItem({ tenantId: ifrs.tenantId, entityId: mx.entityId }, 'REF-COLA-600'))).code).toBe('RESOURCE_NOT_FOUND');
  });
});

describe('the roles of the engine', () => {
  it('a new entity has ajuste_inventario on 5100, estimacion_inventario on 1149, and the one costo_ventas of 382 on 5100', async () => {
    expect(await roleCodes(mx, 'ajuste_inventario')).toEqual(['5100']);
    expect(await roleCodes(mx, 'estimacion_inventario')).toEqual(['1149']);
    expect(await roleCodes(mx, 'costo_ventas')).toEqual(['5100']);
  });

  it('migration 390 gives them to an entity that exists, skips a 1149 that is not a contra-asset, and a second run inserts nothing', async () => {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM account_roles WHERE entity_id = ANY($1::uuid[]) AND role IN ('ajuste_inventario', 'estimacion_inventario')`,
        [[mx.entityId, direct.entityId]]
      );
      await client.query(`UPDATE accounts SET code = '1148' WHERE entity_id = $1 AND code = '1149'`, [direct.entityId]);
      const sql = fs.readFileSync(MIGRATION, 'utf-8');
      await client.query(sql);
      expect(await roleCodes(mx, 'ajuste_inventario', client as never)).toEqual(['5100']);
      expect(await roleCodes(mx, 'estimacion_inventario', client as never)).toEqual(['1149']);
      expect(await roleCodes(direct, 'ajuste_inventario', client as never)).toEqual(['5100']);
      expect(await roleCodes(direct, 'estimacion_inventario', client as never)).toEqual([]);
      await client.query(sql);
      expect(await roleCodes(mx, 'estimacion_inventario', client as never)).toEqual(['1149']);
      expect(await roleCodes(mx, 'costo_ventas', client as never)).toEqual(['5100']);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }, 60_000);
});

describe('the leaves', () => {
  /** The real leaves under `inventory item`, as a person runs them: what they printed and their exit code. */
  async function cli(f: Fixture, ...argv: string[]): Promise<{ out: string; exitCode?: number; errors: string[] }> {
    const email = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email;
    const program = new Command('mnemosine').exitOverride();
    const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
    const id = (text: string) => text;
    registerInventoryCommand(program, {
      palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['node', 'mnemosine', 'inventory', 'item', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return seen;
  }

  it('create, list and show answer through the CLI, and create under directo exits with the refusal', async () => {
    const created = await cli(ifrs, 'create', 'JUGO-1L', '--name', 'Jugo de naranja 1 l', '--json');
    expect(created.exitCode).toBe(0);
    expect((JSON.parse(created.out) as { rows: unknown[] }).rows).toMatchObject([{ code: 'JUGO-1L', formula: 'fifo', inventory_account: '1140' }]);

    const listed = await cli(ifrs, 'list', '--json');
    expect(listed.exitCode).toBe(0);
    expect((JSON.parse(listed.out) as { rows: Array<{ code: string }> }).rows.map((r) => r.code)).toEqual(['AGUA-1L', 'JUGO-1L']);

    const shown = await cli(ifrs, 'show', 'JUGO-1L', '--json');
    expect(shown.exitCode).toBe(0);
    expect((JSON.parse(shown.out) as { rows: unknown[] }).rows).toMatchObject([{ code: 'JUGO-1L', cogs_account: '5100', revenue_account: '4100' }]);

    const refused = await cli(direct, 'create', 'X-1', '--name', 'Mercancía');
    expect(refused.exitCode).not.toBe(0);
    expect(refused.errors.join(' ')).toContain('lleva_inventarios = directo');
  }, 60_000);
});
