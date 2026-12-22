import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createAccount } from '../../src/services/accounting/account-service.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { createAssetClass, type NewAssetClass } from '../../src/services/assets/asset-class-create.js';
import { editAsset } from '../../src/services/assets/asset-edit.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';
import { assetSaleTaxSchedules } from '../../src/services/fiscal/asset-sale-tax-schedule.js';
import { ValidationError } from '../../src/utils/errors.js';

/**
 * MNE-001-887 part 2 (#1069) · LAND IS REGISTERED AND NOT DEPRECIATED.
 *
 * IAS 16 in the corpus (niif-activos.md): «el terreno no se deprecia». 003
 * required a life above zero of every asset, so land could not be registered;
 * 401 relaxes it for an asset flagged non-depreciable and keeps it for the
 * rest.
 *
 * BY HAND. Land of 2,000,000.00 bought 2025-06-15 beside a computer of
 * 60,000.00 over 60 months (1,000.00 a month). The January run posts the
 * computer's 1,000.00 and nothing for the land, and reports no error.
 * Sold on 2026-03-10 for 2,500,000.00: LISR art. 19 updates the whole
 * original investment from June 2025 to February 2026, the month before the
 * sale. INPC 110.000000 and 115.500000: factor 1.0500, updated
 * 2,100,000.00, tax gain 400,000.00, nothing deducted. Sold in its month of
 * purchase the factor is 1 and the gain is the price less the cost.
 */

apartarCatalogos('inpc_serie');

let f: Fixture;

const LAND: NewAssetClass = {
  name: 'Terrenos', nonDepreciable: true, assetAccount: '1250', accumulatedAccount: '1290', expenseAccount: '6140',
};

async function landAccount(on: Fixture): Promise<void> {
  enterTenant(on.tenantId);
  await createAccount({
    entity_id: on.entityId, created_by: on.userId, code: '1250', name: 'Terrenos', account_type: 'asset',
    normal_balance: 'debit', parent_id: on.cuentas['1200'], fs_category: 'non_current_assets',
  });
}

async function refusal(p: Promise<unknown>, field?: string): Promise<string | undefined> {
  const e = await p.catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ValidationError);
  if (field !== undefined) expect((e as ValidationError).field).toBe(field);
  return (e as ValidationError).messageKey?.key;
}

const plot = (on: Fixture, classId: string, extra: Record<string, unknown> = {}) =>
  crearActivo(on.entityId, {
    asset_name: 'Synthetic plot of land', category_id: classId, acquisition_date: '2025-06-15',
    acquisition_cost: '2000000.00', contabilizacion: 'ya_contabilizado', ...extra,
  }, on.userId);

beforeAll(async () => {
  f = await crearInquilino('MNE-887 land');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await landAccount(f);
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a class of land and its asset', () => {
  let classId: string;
  let land: { id: string; asset_number: string };
  let computerId: string;

  it('asset category create --non-depreciable gives a class with no life, no rate and its three accounts', async () => {
    const c = await createAssetClass(f.entityId, LAND, f.userId);
    classId = c.id;
    expect(c).toMatchObject({
      life_years: null, life_months: null, max_tax_rate: null, macrs_class: null,
      non_depreciable: true, without_lisr_rate: false,
      accounts: { asset: '1250', accumulated: '1290', expense: '6140' },
    });
    const row = await query(
      `SELECT non_depreciable, default_useful_life_years AS years, default_useful_life_months AS months
         FROM asset_categories WHERE id = $1 AND entity_id = $2`,
      [classId, f.entityId]
    );
    expect(row.rows).toEqual([{ non_depreciable: true, years: null, months: null }]);
  });

  it('a class of land with a life or a rate is refused by key, naming what was typed', async () => {
    const key = await refusal(
      createAssetClass(f.entityId, { ...LAND, name: 'Otro terreno', lifeMonths: 120, lisrRate: 'deferred_charges' }, f.userId),
      'non_depreciable'
    );
    expect(key).toBe('error.VALIDATION_ERROR.asset.class_non_depreciable_with_life');
    const n = await query(`SELECT 1 FROM asset_categories WHERE entity_id = $1 AND name = 'Otro terreno'`, [f.entityId]);
    expect(n.rows).toEqual([]);
  });

  it('asset create registers the land with no life and no tax rate; a typed life is refused', async () => {
    expect(await refusal(plot(f, classId, { useful_life_months: 120 }), 'useful_life_months'))
      .toBe('error.VALIDATION_ERROR.asset.non_depreciable_with_life');
    // MNE-001-886: land never had depreciation elsewhere either.
    expect(await refusal(plot(f, classId, { opening_accumulated_depreciation: '100.00' }), 'opening_accumulated_depreciation'))
      .toBe('error.VALIDATION_ERROR.asset.non_depreciable_with_life');
    const a = await plot(f, classId);
    land = a;
    expect(a).toMatchObject({ useful_life_years: null, useful_life_months: null, tax_rate: null, non_depreciable: true, avisos: [] });
  });

  it('the schema still refuses a depreciable asset without a life (CHECK of 401)', async () => {
    const computers = (await query<{ id: string }>(
      `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Cómputo'`, [f.entityId])).rows[0].id;
    const c = await crearActivo(f.entityId, {
      asset_name: 'Synthetic computer beside the land', category_id: computers, acquisition_date: '2026-01-01',
      acquisition_cost: '60000.00', useful_life_months: 60, contabilizacion: 'ya_contabilizado',
    }, f.userId);
    computerId = c.id;
    const after = await query(`UPDATE fixed_assets SET useful_life_months = NULL WHERE id = $1 AND entity_id = $2`, [c.id, f.entityId])
      .then(() => null, (x: { code?: string }) => x.code);
    expect(after).toBe('23514');
  });

  it('the January plan and run leave the land out: the computer posts 1,000.00, no error, no skip', async () => {
    const plan = await planDeDepreciacion(f.entityId, f.periodos[1]);
    expect(plan.renglones.map((r) => r.asset_id)).toEqual([computerId]);
    expect(plan.omitidos.map((o) => o.asset_number)).not.toContain(land.asset_number);

    const run = await runMonthlyDepreciation(f.entityId, f.periodos[1], f.userId);
    expect(run).toMatchObject({ processed: 1, errors: [], skipped: [], unposted: { errors: [] } });
    const rows = await query<{ asset_id: string; expense: string }>(
      `SELECT ds.asset_id, ds.depreciation_expense::text AS expense
         FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id
        WHERE fa.entity_id = $1 AND ds.is_posted`,
      [f.entityId]
    );
    expect(rows.rows).toEqual([{ asset_id: computerId, expense: '1000.0000' }]);
    const entries = await query(`SELECT 1 FROM journal_entries WHERE entity_id = $1 AND source_id = $2`, [f.entityId, land.id]);
    expect(entries.rows).toEqual([]);
  });

  it('the close box does not count the land as owing January', async () => {
    const box = (await getPeriodCloseStatus(f.periodos[1], f.entityId)).checklist.find((i) => i.codigo === 'depreciation-posted')!;
    expect(box.is_complete).toBe(true);
  });

  it('asset edit corrects the cost of the land and refuses a life by key', async () => {
    expect(await refusal(editAsset(f.entityId, land.asset_number, { useful_life_years: 10 }, 'Synthetic', f.userId), 'useful_life_years'))
      .toBe('error.VALIDATION_ERROR.asset.non_depreciable_with_life');
    const edited = await editAsset(f.entityId, land.asset_number, { acquisition_cost: '2000500.00' }, 'Synthetic notary fee', f.userId);
    expect(edited.changes.map((c) => c.field)).toEqual(['acquisition_cost']);
    await editAsset(f.entityId, land.asset_number, { acquisition_cost: '2000000.00' }, 'Synthetic undo', f.userId);
  });

  it('a register of land alone has nothing to depreciate: the box is complete', async () => {
    const g = await crearEntidadHermana(f, 'MNE-887 land only');
    await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
    await landAccount(g);
    const c = await createAssetClass(g.entityId, LAND, g.userId);
    await plot(g, c.id);
    const run = await runMonthlyDepreciation(g.entityId, g.periodos[1], g.userId);
    expect(run).toMatchObject({ processed: 0, errors: [], skipped: [] });
    const box = (await getPeriodCloseStatus(g.periodos[1], g.entityId)).checklist.find((i) => i.codigo === 'depreciation-posted')!;
    expect(box.is_complete).toBe(true);
  });

  it('its sale gives the tax gain of LISR art. 19: the whole cost, updated to the month before the sale', async () => {
    await query('DELETE FROM inpc_serie WHERE (anio, mes) IN ((2025, 6), (2026, 2))');
    await query(
      `INSERT INTO inpc_serie (anio, mes, valor, base, fuente) VALUES (2025, 6, 110, 'MNE-887 sintética', 'manual'),
              (2026, 2, 115.5, 'MNE-887 sintética', 'manual')`
    );
    const sale = { assetId: land.id, assetNumber: land.asset_number, assetName: 'Synthetic plot of land', entryNumber: 'X-1', bookResult: '0' };
    const [later, sameMonth] = await withTransaction((client) =>
      assetSaleTaxSchedules(client, { tenantId: f.tenantId, entityId: f.entityId }, [
        { ...sale, date: '2026-03-10', proceeds: '2500000.00' },
        { ...sale, date: '2025-06-20', proceeds: '2100000.00' },
      ])
    );
    expect(later).toMatchObject({
      originalInvestment: '2000000.00', deducted: '0.00', deductedMonths: 0, pending: '2000000.00',
      useFrom: null, updateMonth: '2026-02', factor: '1.0500', updated: '2100000.00', result: '400000.00', blocked: null,
    });
    expect(sameMonth).toMatchObject({ updateMonth: '2025-06', factor: '1.0000', updated: '2000000.00', result: '100000.00' });
  });
});
