import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo, type AutomobileKind } from '../../src/services/assets/asset-service.js';
import { editAsset } from '../../src/services/assets/asset-edit.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';

/**
 * MNE-001-916 (#1069). LISR art. 36 fr. II: «Las inversiones en automóviles
 * sólo serán deducibles hasta por un monto de $175,000.00», and 250,000.00
 * for an electric or hybrid car (official texts and dates in migration 396).
 *
 * THE ACCEPTANCE CASE, BY HAND. A car of 400,000.00 at 25 % (art. 34 fr. VI),
 * in service on 1 January 2026, whole months, a book life of 48 months:
 *   tax, no cap · 400,000.00 × 0.25 = 100,000.00 a year
 *   tax, capped · 175,000.00 × 0.25 =  43,750.00 a year; a full month
 *                 43,750.00 / 12 = 3,645.83 at the cent
 *   book        · 400,000.00 / 48 = 8,333.33 a month, as before
 */

let f: Fixture;

async function transportClass(on: Fixture): Promise<string> {
  const r = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`,
    [on.entityId]
  );
  return r.rows[0].id;
}

async function registerCar(
  on: Fixture,
  name: string,
  cost: string,
  automobile: AutomobileKind | undefined,
  acquired = '2026-01-01'
) {
  enterTenant(on.tenantId);
  return crearActivo(
    on.entityId,
    {
      asset_name: name,
      category_id: await transportClass(on),
      acquisition_date: acquired,
      acquisition_cost: cost,
      contabilizacion: 'ya_contabilizado',
      automobile,
    },
    on.userId
  );
}

/** The stored tax base and the cap row it names. */
async function taxBaseOf(on: Fixture, assetId: string) {
  const r = await query<{ base: string | null; key: string | null; from: string | null; cap: string | null }>(
    `SELECT fa.tax_base::text AS base, lp.key, to_char(lp.effective_from, 'YYYY-MM-DD') AS from, lp.value AS cap
       FROM fixed_assets fa
       LEFT JOIN legal_parameters lp ON lp.id = fa.tax_base_parameter_id
      WHERE fa.id = $1 AND fa.entity_id = $2`,
    [assetId, on.entityId]
  );
  return r.rows[0];
}

/** The rows of one asset in one month, by book. */
async function monthOf(on: Fixture, assetId: string, period: string) {
  const r = await query<{ book: string; posted: boolean; expense: string; base: string }>(
    `SELECT ds.schedule_type AS book, ds.is_posted AS posted, ds.depreciation_expense::text AS expense,
            ds.calculation_metadata->>'base_depreciable' AS base
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
      WHERE ds.asset_id = $1 AND ds.fiscal_period_id = $3
      ORDER BY ds.schedule_type COLLATE "C"`,
    [assetId, on.entityId, period]
  );
  return r.rows;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-916 automobile cap');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('asset create stores the deductible investment of a car and the cap it came from', () => {
  it('a car of 400,000.00: tax base 175,000.00, from the 2016 row of the cap', async () => {
    const car = await registerCar(f, 'Synthetic sedan', '400000.00', 'combustion');
    expect(car.tax_base).toBe('175000.0000');
    expect(await taxBaseOf(f, car.id)).toEqual({
      base: '175000.0000', key: 'income_tax.investment_cap.automobile', from: '2016-01-01', cap: '175000.0000',
    });
  });

  it('an electric car of 300,000.00 deducts up to 250,000.00; a hybrid too', async () => {
    for (const kind of ['electric', 'hybrid'] as const) {
      const car = await registerCar(f, `Synthetic ${kind} car`, '300000.00', kind);
      expect(await taxBaseOf(f, car.id)).toEqual({
        base: '250000.0000', key: 'income_tax.investment_cap.electric_automobile', from: '2017-01-01', cap: '250000.0000',
      });
    }
  });

  it('the cap in force on the acquisition date: 130,000.00 in 2015, and the general one for an electric car of 2016', async () => {
    const old = await registerCar(f, 'Synthetic 2015 sedan', '400000.00', 'combustion', '2015-03-10');
    expect(await taxBaseOf(f, old.id)).toMatchObject({ base: '130000.0000', from: '2014-01-01' });
    const early = await registerCar(f, 'Synthetic 2016 electric', '400000.00', 'electric', '2016-06-01');
    expect(await taxBaseOf(f, early.id)).toMatchObject({
      base: '175000.0000', key: 'income_tax.investment_cap.automobile', from: '2016-01-01',
    });
  });

  it('a car under the cap keeps its cost as tax base, still measured against the cap', async () => {
    const car = await registerCar(f, 'Synthetic compact', '150000.00', 'combustion');
    expect(await taxBaseOf(f, car.id)).toMatchObject({ base: '150000.0000', cap: '175000.0000' });
  });

  it('a truck (no --automobile) stores no tax base, as before', async () => {
    const truck = await registerCar(f, 'Synthetic truck', '400000.00', undefined);
    expect(truck.tax_base).toBeNull();
    expect(await taxBaseOf(f, truck.id)).toEqual({ base: null, key: null, from: null, cap: null });
  });

  it('an unknown kind is refused by key, naming the kinds', async () => {
    await expect(registerCar(f, 'Synthetic cart', '400000.00', 'diesel' as AutomobileKind)).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.asset.automobile_kind_unknown' },
    });
  });
});

describe('the fiscal run of a full month', () => {
  it('the book governs: the ledger posts 8,333.33 and the tax row writes 3,645.83', async () => {
    const g = await crearEntidadHermana(f, 'MNE-916 book governs');
    await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
    const car = await registerCar(g, 'Synthetic sedan', '400000.00', 'combustion');
    const run = await runMonthlyDepreciation(g.entityId, g.periodos[1], g.userId);
    expect(run).toMatchObject({ processed: 1, errors: [], unposted: { written: 1, errors: [] } });
    expect(await monthOf(g, car.id, g.periodos[1])).toEqual([
      { book: 'book', posted: true, expense: '8333.3300', base: '400000.0000' },
      { book: 'tax', posted: false, expense: '3645.8300', base: '175000.0000' },
    ]);
  });

  it('twelve months of the tax book add up to 43,750.00', async () => {
    const g = await crearEntidadHermana(f, 'MNE-916 a year');
    await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
    const car = await registerCar(g, 'Synthetic sedan', '400000.00', 'combustion');
    for (let month = 1; month <= 12; month++) await runMonthlyDepreciation(g.entityId, g.periodos[month], g.userId);
    const r = await query<{ tax: string; book: string }>(
      `SELECT SUM(ds.depreciation_expense) FILTER (WHERE ds.schedule_type = 'tax')::numeric(19,2)::text AS tax,
              SUM(ds.depreciation_expense) FILTER (WHERE ds.schedule_type = 'book')::numeric(19,2)::text AS book
         FROM depreciation_schedules ds
         JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
        WHERE ds.asset_id = $1`,
      [car.id, g.entityId]
    );
    expect(r.rows[0]).toEqual({ tax: '43750.00', book: '100000.00' });
  });

  it('the tax rate governs: the deduction posted is 3,645.83, and the book row is unchanged', async () => {
    const h = await crearEntidadHermana(f, 'MNE-916 tax governs');
    const ctx = { tenantId: h.tenantId, entityId: h.entityId };
    await seedPolicies(ctx);
    await resolvePolicy(ctx, 'base_depreciacion', 'tasa_lisr', h.userId);
    const car = await registerCar(h, 'Synthetic sedan', '400000.00', 'combustion');
    // The plan promises what the run posts: the card's value, and the capped month.
    const plan = await planDeDepreciacion(h.entityId, h.periodos[1]);
    expect(plan.renglones.map((r) => [r.base_inicial, r.depreciacion])).toEqual([['400000.0000', '3645.8300']]);
    await runMonthlyDepreciation(h.entityId, h.periodos[1], h.userId);
    expect(await monthOf(h, car.id, h.periodos[1])).toEqual([
      { book: 'book', posted: false, expense: '8333.3300', base: '400000.0000' },
      { book: 'tax', posted: true, expense: '3645.8300', base: '175000.0000' },
    ]);
  });
});

describe('asset edit measures the corrected car against the cap again', () => {
  it('a cost corrected to 160,000.00 leaves a tax base of 160,000.00; back to 400,000.00 it is 175,000.00', async () => {
    const car = await registerCar(f, 'Synthetic mistyped sedan', '400000.00', 'combustion');
    await editAsset(f.entityId, car.id, { acquisition_cost: '160000.00' }, 'Typed the wrong invoice', f.userId);
    expect(await taxBaseOf(f, car.id)).toMatchObject({ base: '160000.0000', from: '2016-01-01' });
    await editAsset(f.entityId, car.id, { acquisition_cost: '400000.00' }, 'The right invoice', f.userId);
    expect(await taxBaseOf(f, car.id)).toMatchObject({ base: '175000.0000' });
  });

  it('an acquisition date corrected to 2015 takes the cap of 2015', async () => {
    const car = await registerCar(f, 'Synthetic misdated sedan', '400000.00', 'combustion');
    await editAsset(f.entityId, car.id, { acquisition_date: '2015-11-20' }, 'Bought in 2015', f.userId);
    expect(await taxBaseOf(f, car.id)).toMatchObject({ base: '130000.0000', from: '2014-01-01' });
  });
});
