import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo, type DatosDeAlta } from '../../src/services/assets/asset-service.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1043 (#1066) · ASSET CREATE REFUSES A COST FINER THAN THE MINOR UNIT.
//
// Part 2c of MNE-001-862 posts depreciation in cents, but registration took a
// cost of 10,000.005 and stored 10000.0050: a fraction no month can post.
// Against Postgres, a cost or a salvage value finer than the peso's cent is
// refused by key, naming the amount, and no card is written; 10,000.00
// registers as before. Every party is synthetic.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.asset.amount_minor_unit';

let f: Fixture;
let category = '';

const register = (over: Partial<DatosDeAlta>) =>
  crearActivo(
    f.entityId,
    {
      asset_name: 'Servidor sintetico',
      category_id: category,
      acquisition_date: '2026-03-01',
      acquisition_cost: '10000.00',
      contabilizacion: 'ya_contabilizado',
      ...over,
    },
    f.userId
  );

const refusal = (over: Partial<DatosDeAlta>): Promise<AppError> =>
  register(over).then(
    () => { throw new Error('registered'); },
    (e: unknown) => e as AppError
  );

const cards = async (): Promise<number> =>
  Number((await query<{ n: string }>(`SELECT count(*)::text AS n FROM fixed_assets WHERE entity_id = $1`, [f.entityId])).rows[0].n);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1043 asset cost minor unit');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  const r = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Cómputo'`,
    [f.entityId]
  );
  category = r.rows[0].id;
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('asset create against Postgres', () => {
  it('refuses a cost of 10,000.005 by key, naming it, and writes no card', async () => {
    const e = await refusal({ acquisition_cost: '10000.005' });
    expect(e.messageKey).toEqual({
      key: KEY,
      params: { field: 'acquisition_cost', amount: '10000.005', currency: 'MXN', decimals: 2 },
    });
    expect(await cards()).toBe(0);
  });

  it('refuses a salvage value of 100.001 by key', async () => {
    const e = await refusal({ salvage_value: '100.001' });
    expect(e.messageKey).toMatchObject({ key: KEY, params: { field: 'salvage_value', amount: '100.001' } });
    expect(await cards()).toBe(0);
  });

  it('registers 10,000.00 with a salvage of 100.00, as before', async () => {
    const r = await register({ salvage_value: '100.00' });
    expect(r.acquisition_cost).toBe('10000.0000');
    const row = await query<{ cost: string; salvage: string }>(
      `SELECT acquisition_cost::text AS cost, salvage_value::text AS salvage FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
      [r.id, f.entityId]
    );
    expect(row.rows[0]).toEqual({ cost: '10000.0000', salvage: '100.0000' });
    expect(await cards()).toBe(1);
  });
});
