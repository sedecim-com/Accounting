import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { createAssetClass } from '../../src/services/assets/asset-class-create.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';

/**
 * MNE-001-1231 (#1069). LISR art. 35: «Para la maquinaria y equipo distintos
 * de los señalados en el artículo anterior, se aplicarán, de acuerdo a la
 * actividad en que sean utilizados, los por cientos siguientes: I. 5% en la
 * generación, conducción, transformación y distribución de electricidad [...]
 * VIII. 12% en la industria minera [...] XIV. 10% en otras actividades no
 * especificadas en este artículo.» (texts and dates in migration 416).
 *
 * THE ACCEPTANCE CASE, BY HAND. A machine of 1,000,000.00 in service on
 * 1 January 2026, whole months, a book life of 120 months:
 *   the seeded class  · 1,000,000.00 × 0.10 = 100,000.00 a year of deduction
 *   a power company   · 1,000,000.00 × 0.05 =  50,000.00
 *   a mine            · 1,000,000.00 × 0.12 = 120,000.00
 *   book              · 1,000,000.00 / 120 × 12 = 100,000.00, whatever the class
 */

let f: Fixture;

const MACHINERY = { lifeMonths: 120, assetAccount: '1260', accumulatedAccount: '1290', expenseAccount: '6140' };

async function machine(on: Fixture, classId: string): Promise<string> {
  enterTenant(on.tenantId);
  const a = await crearActivo(
    on.entityId,
    {
      asset_name: 'Synthetic machine',
      category_id: classId,
      acquisition_date: '2026-01-01',
      acquisition_cost: '1000000.00',
      contabilizacion: 'ya_contabilizado',
    },
    on.userId
  );
  return a.id;
}

/** The two books of one asset over the twelve months of 2026. */
async function yearOf(on: Fixture, assetId: string): Promise<{ tax: string; book: string }> {
  const r = await query<{ tax: string; book: string }>(
    `SELECT SUM(ds.depreciation_expense) FILTER (WHERE ds.schedule_type = 'tax')::numeric(19,2)::text AS tax,
            SUM(ds.depreciation_expense) FILTER (WHERE ds.schedule_type = 'book')::numeric(19,2)::text AS book
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
      WHERE ds.asset_id = $1`,
    [assetId, on.entityId]
  );
  return r.rows[0];
}

async function seededMachinery(on: Fixture): Promise<{ id: string; rate: string }> {
  const r = await query<{ id: string; rate: string }>(
    `SELECT id, max_tax_rate::text AS rate FROM asset_categories WHERE entity_id = $1 AND name = 'Maquinaria y Equipo'`,
    [on.entityId]
  );
  return r.rows[0];
}

beforeAll(async () => {
  f = await crearInquilino('MNE-1231 arts. 34 and 35');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a machine of 1,000,000.00 deducts at the rate of its activity', () => {
  it('50,000.00 a year in a power company and 120,000.00 in a mine; the seeded class stays at 100,000.00', async () => {
    const g = await crearEntidadHermana(f, 'MNE-1231 a year');
    await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
    const seeded = await seededMachinery(g);
    const old = await machine(g, seeded.id);

    const power = await createAssetClass(
      g.entityId, { ...MACHINERY, name: 'Synthetic power plant', lisrRate: 'machinery_electricity_and_milling', asOf: '2026-01-01' }, g.userId
    );
    const mine = await createAssetClass(
      g.entityId, { ...MACHINERY, name: 'Synthetic mine', lisrRate: 'machinery_mining_and_road_transport', asOf: '2026-01-01' }, g.userId
    );
    expect(power).toMatchObject({ max_tax_rate: '0.0500', legal_basis: 'LISR art. 35, fr. I', without_lisr_rate: false });
    expect(mine).toMatchObject({ max_tax_rate: '0.1200', legal_basis: 'LISR art. 35, fr. VIII', without_lisr_rate: false });
    const turbine = await machine(g, power.id);
    const drill = await machine(g, mine.id);

    for (let month = 1; month <= 12; month++) {
      const run = await runMonthlyDepreciation(g.entityId, g.periodos[month], g.userId);
      expect(run.errors).toEqual([]);
    }
    expect(await yearOf(g, turbine)).toEqual({ tax: '50000.00', book: '100000.00' });
    expect(await yearOf(g, drill)).toEqual({ tax: '120000.00', book: '100000.00' });
    expect(await yearOf(g, old)).toEqual({ tax: '100000.00', book: '100000.00' });
    // Creating the two classes changed nothing of the one that was there.
    expect(await seededMachinery(g)).toEqual(seeded);
  }, 120_000);
});

describe('art. 34, by kind of good', () => {
  it('a vessel at 6 %, and a renewable plant at 100 %', async () => {
    const vessel = await createAssetClass(
      f.entityId, { ...MACHINERY, name: 'Synthetic vessels', lisrRate: 'vessels', asOf: '2026-01-01' }, f.userId
    );
    const solar = await createAssetClass(
      f.entityId, { ...MACHINERY, name: 'Synthetic solar plant', lisrRate: 'renewable_energy', asOf: '2026-01-01' }, f.userId
    );
    expect([vessel.max_tax_rate, solar.max_tax_rate]).toEqual(['0.0600', '1.0000']);
    expect(vessel.legal_basis).toBe('LISR art. 34, fr. IV');
  });

  it('a fraction added in 2022 has no rate the year before, and nothing is written', async () => {
    const usufruct = { ...MACHINERY, name: 'Synthetic usufruct', lisrRate: 'real_estate_usufruct' };
    await expect(createAssetClass(f.entityId, { ...usufruct, asOf: '2021-12-31' }, f.userId)).rejects.toThrow(/real_estate_usufruct/);
    const there = await query('SELECT 1 FROM asset_categories WHERE entity_id = $1 AND name = $2', [f.entityId, usufruct.name]);
    expect(there.rows).toEqual([]);
    expect(await createAssetClass(f.entityId, { ...usufruct, asOf: '2022-01-01' }, f.userId)).toMatchObject({ max_tax_rate: '0.0500' });
  });
});
