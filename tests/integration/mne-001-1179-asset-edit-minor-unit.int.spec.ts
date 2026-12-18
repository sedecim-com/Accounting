import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { editAsset, type AssetChanges } from '../../src/services/assets/asset-edit.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1179 (#1296) · ASSET EDIT REFUSES A COST OR SALVAGE VALUE TYPED
// FINER THAN THE MINOR UNIT, AS ASSET CREATE DOES (MNE-001-1043).
//
// What the builder of MNE-001-1043 left (PR #1246): `asset edit` passed the
// amounts through montosDelAlta, which keeps four decimals, and stored a cost
// of 10,000.005 that registration refuses. Against Postgres: an amount typed
// finer than the peso's cent is refused by the same key, naming it, and the
// card does not move; an asset stored at four decimals before the rule is
// still edited in everything else, because only what is typed is measured.
// Every party is synthetic.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.asset.amount_minor_unit';
const REASON = 'The invoice states another amount';

let f: Fixture;
let category = '';

async function register(): Promise<{ id: string; asset_number: string }> {
  return crearActivo(
    f.entityId,
    {
      asset_name: 'Servidor sintetico',
      category_id: category,
      acquisition_date: '2026-03-01',
      acquisition_cost: '10000.00',
      contabilizacion: 'ya_contabilizado',
    },
    f.userId
  );
}

const edit = (asset: string, changes: AssetChanges) => editAsset(f.entityId, asset, changes, REASON, f.userId);
const refusal = (asset: string, changes: AssetChanges): Promise<AppError> =>
  edit(asset, changes).then(
    () => { throw new Error('edited'); },
    (e: unknown) => e as AppError
  );

async function card(id: string) {
  const r = await query<{ cost: string; salvage: string; years: number; months: number }>(
    `SELECT acquisition_cost::text AS cost, salvage_value::text AS salvage,
            useful_life_years AS years, useful_life_months AS months
       FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  );
  return r.rows[0];
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1179 asset edit minor unit');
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

describe('asset edit against Postgres', () => {
  it('refuses a cost typed as 10,000.005 by the key of asset create, naming it, and the card does not move', async () => {
    const asset = await register();
    const e = await refusal(asset.asset_number, { acquisition_cost: '10000.005' });
    expect(e.messageKey).toEqual({
      key: KEY,
      params: { field: 'acquisition_cost', amount: '10000.005', currency: 'MXN', decimals: 2 },
    });
    expect((await card(asset.id)).cost).toBe('10000.0000');
  });

  it('refuses a salvage value typed as 100.001 by the same key', async () => {
    const asset = await register();
    const e = await refusal(asset.asset_number, { salvage_value: '100.001' });
    expect(e.messageKey).toMatchObject({ key: KEY, params: { field: 'salvage_value', amount: '100.001' } });
    expect((await card(asset.id)).salvage).toBe('0.0000');
  });

  it('takes 12,000.00 with a salvage of 100.00, as before', async () => {
    const asset = await register();
    await edit(asset.asset_number, { acquisition_cost: '12000.00', salvage_value: '100.00' });
    expect(await card(asset.id)).toMatchObject({ cost: '12000.0000', salvage: '100.0000' });
  });

  describe('an asset stored at four decimals before the rule', () => {
    // What registration stored before MNE-001-1043: the fixture writes it, as
    // no door does any more.
    async function storedFine(): Promise<{ id: string; asset_number: string }> {
      const asset = await register();
      const r = await query(
        `UPDATE fixed_assets SET acquisition_cost = 10000.0050, salvage_value = 100.0010,
                current_book_value = 10000.0050
          WHERE id = $1 AND entity_id = $2`,
        [asset.id, f.entityId]
      );
      expect(r.rowCount).toBe(1);
      return asset;
    }

    it('is still edited in its life, and keeps the amounts nobody typed', async () => {
      const asset = await storedFine();
      await edit(asset.asset_number, { useful_life_months: 48 });
      expect(await card(asset.id)).toMatchObject({ cost: '10000.0050', salvage: '100.0010', months: 48 });
    });

    it('takes a cost typed at the cent, with its old salvage value left alone', async () => {
      const asset = await storedFine();
      await edit(asset.asset_number, { acquisition_cost: '10000.00' });
      expect(await card(asset.id)).toMatchObject({ cost: '10000.0000', salvage: '100.0010' });
    });

    it('refuses its own four-decimal cost when it is typed again', async () => {
      const asset = await storedFine();
      const e = await refusal(asset.asset_number, { acquisition_cost: '10000.005', useful_life_months: 48 });
      expect(e.messageKey).toMatchObject({ key: KEY, params: { field: 'acquisition_cost', amount: '10000.005' } });
      expect((await card(asset.id)).months).not.toBe(48);
    });
  });
});
