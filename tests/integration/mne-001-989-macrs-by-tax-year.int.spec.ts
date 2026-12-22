import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { editAsset } from '../../src/services/assets/asset-edit.js';
import { runMonthlyDepreciation, taxYearStartMonth } from '../../src/services/assets/depreciation.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';
import { censusMacrsAssets } from '../../src/services/assets/macrs-census.js';
import { ensureFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { AppError, textIn } from '../../src/utils/errors.js';
import { DepreciationMethod } from '../../src/types/index.js';

/**
 * MNE-001-989 (#124) · MACRS by tax year, with the asset's class written.
 *
 * A United States entity with a calendar tax year. Its asset class is typed
 * here by hand: no class is seeded for it until MNE-001-990, and
 * `asset create` takes any active class of the entity.
 *
 * THE FIGURES, BY HAND (10,000.00, 5-year; IRS Pub. 946 Table A-1: 20 %, 32 %):
 *   placed in service in March, July and November 2026, each posts 2,000.00 in
 *   2026 and 3,200.00 in 2027. March's first month is 200.00 (2,000.00 over
 *   March–December); develop posted 333.33.
 *   The census, after the March asset's class is rewritten as 7-year (14.29 %,
 *   24.49 %): 2026 posted 2,000.00 against 1,429.00, +571.00; 2027 posted
 *   3,200.00 against 2,449.00, +751.00. July's differences are 0.00.
 */

let f: Fixture;
let category = '';
const months2027: Record<number, string> = {};
const ids: Record<string, string> = {};

const asset = (name: string, start: string, over: Record<string, unknown> = {}) =>
  crearActivo(
    f.entityId,
    {
      asset_name: name,
      category_id: category,
      acquisition_date: start,
      depreciation_start_date: start,
      acquisition_cost: '10000.00',
      useful_life_years: 5,
      book_depreciation_method: DepreciationMethod.MACRS,
      macrs_class: '5-year',
      contabilizacion: 'ya_contabilizado',
      asset_account_id: f.cuentas['1210'],
      accumulated_depreciation_account_id: f.cuentas['1290'],
      depreciation_expense_account_id: f.cuentas['6140'],
      ...over,
    },
    f.userId
  );

function keyOf(err: unknown): string | undefined {
  return err instanceof AppError ? err.messageKey?.key : String(err);
}

/** What an asset's live rows posted, by fiscal year. */
async function postedByYear(assetId: string): Promise<Record<number, string>> {
  const r = await query<{ year_number: number; total: string }>(
    `SELECT fy.year_number, sum(ds.depreciation_expense)::numeric(19,2)::text AS total
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
       JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id
       JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE ds.asset_id = $1 AND ds.is_posted
      GROUP BY fy.year_number ORDER BY fy.year_number`,
    [assetId, f.entityId]
  );
  return Object.fromEntries(r.rows.map((x) => [x.year_number, x.total]));
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-989 MACRS', { pais: 'US' });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  category = uuidv4();
  await query(
    `INSERT INTO asset_categories (id, entity_id, name, default_useful_life_years, is_active)
     VALUES ($1, $2, 'Office furniture (synthetic)', 7, true)`,
    [category, f.entityId]
  );
  await ensureFiscalYear(f.entityId, 2027);
  const p = await query<{ id: string; period_number: number }>(
    `UPDATE fiscal_periods fp SET status = 'open'
       FROM fiscal_years fy
      WHERE fy.id = fp.fiscal_year_id AND fy.entity_id = $1 AND fy.year_number = 2027 AND fp.period_number <= 12
      RETURNING fp.id, fp.period_number`,
    [f.entityId]
  );
  for (const r of p.rows) months2027[r.period_number] = r.id;
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-989 · the class is written on the asset', () => {
  it('asset create --method macrs --macrs-class 7-year keeps the class', async () => {
    const created = await asset('Synthetic desk', '2026-03-01', { macrs_class: '7-year' });
    expect(created.macrs_class).toBe('7-year');
    const row = await query<{ macrs_class: string }>(
      'SELECT macrs_class FROM fixed_assets WHERE id = $1 AND entity_id = $2',
      [created.id, f.entityId]
    );
    expect(row.rows[0].macrs_class).toBe('7-year');
    ids.desk = created.id;
  });

  it('without a class it is refused by key, naming the classes, and nothing is registered', async () => {
    const err = await asset('Synthetic chair', '2026-03-01', { macrs_class: undefined }).catch((e: unknown) => e);
    expect(keyOf(err)).toBe('error.VALIDATION_ERROR.asset.macrs_class_missing');
    expect((err as Error).message).toContain('3-year, 5-year, 7-year, 10-year, 15-year, 20-year');
    const n = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM fixed_assets WHERE entity_id = $1 AND asset_name = 'Synthetic chair'`,
      [f.entityId]
    );
    expect(n.rows[0].n).toBe('0');
  });

  it('asset edit rewrites the class of an asset with nothing posted; a class without MACRS is refused', async () => {
    const edit = await editAsset(f.entityId, ids.desk, { macrs_class: '5-year' }, 'Class mistyped', f.userId);
    expect(edit.changes).toEqual([{ field: 'macrs_class', before: '7-year', after: '5-year' }]);
    const err = await editAsset(
      f.entityId, ids.desk,
      { book_depreciation_method: DepreciationMethod.STRAIGHT_LINE, macrs_class: '7-year' },
      'Wrong', f.userId
    ).catch((e: unknown) => e);
    expect(keyOf(err)).toBe('error.VALIDATION_ERROR.asset.macrs_class_without_macrs');
    // The desk leaves the run's way: its months are the next test's subject.
    await query(`UPDATE fixed_assets SET status = 'inactive' WHERE id = $1 AND entity_id = $2`, [ids.desk, f.entityId]);
  });
});

describe('MNE-001-989 · depreciation run gives each tax year its percentage', () => {
  it('March, July and November 2026: 2,000.00 in 2026 and 3,200.00 in 2027, at the cent', async () => {
    ids.march = (await asset('Synthetic server, March', '2026-03-01')).id;
    ids.july = (await asset('Synthetic server, July', '2026-07-01')).id;
    ids.november = (await asset('Synthetic server, November', '2026-11-01')).id;

    expect(await taxYearStartMonth(f.entityId, f.periodos[3])).toBe(1);
    const plan = await planDeDepreciacion(f.entityId, f.periodos[3]);
    expect(plan.renglones.map((r) => [r.asset_id, r.depreciacion])).toEqual([[ids.march, '200.0000']]);

    const periods = [...[3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((m) => f.periodos[m]),
      ...Array.from({ length: 12 }, (_, i) => months2027[i + 1])];
    for (const period of periods) {
      const r = await runMonthlyDepreciation(f.entityId, period, f.userId);
      expect(r.errors).toEqual([]);
    }
    for (const id of [ids.march, ids.july, ids.november]) {
      expect(await postedByYear(id)).toEqual({ 2026: '2000.00', 2027: '3200.00' });
    }
    const first = await query<{ expense: string }>(
      `SELECT ds.depreciation_expense::text AS expense FROM depreciation_schedules ds
         JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
        WHERE ds.asset_id = $1 ORDER BY ds.depreciation_date LIMIT 1`,
      [ids.march, f.entityId]
    );
    expect(first.rows[0].expense).toBe('200.0000');
  }, 300_000);

  it('an asset with MACRS and no class written is refused by the run, named; the others are not touched', async () => {
    // As develop could leave it: `asset create` wrote no class.
    ids.legacy = uuidv4();
    await query(
      `INSERT INTO fixed_assets (id, entity_id, asset_number, asset_name, category_id, acquisition_date,
         acquisition_cost, salvage_value, useful_life_years, useful_life_months, depreciation_method,
         book_depreciation_method, depreciation_start_date, current_book_value, asset_account_id,
         accumulated_depreciation_account_id, depreciation_expense_account_id, status, created_by)
       VALUES ($1, $2, 'AF-LEGACY-989', 'Synthetic legacy truck', $3, '2027-12-01', 10000, 0, 5, 60,
         'macrs', 'macrs', '2027-12-01', 10000, $4, $5, $6, 'active', $7)`,
      [ids.legacy, f.entityId, category, f.cuentas['1210'], f.cuentas['1290'], f.cuentas['6140'], f.userId]
    );
    const r = await runMonthlyDepreciation(f.entityId, months2027[12], f.userId);
    expect(r.processed).toBe(0);
    expect(r.errors).toHaveLength(1);
    const refused = textIn(r.errors[0], 'en');
    expect(refused).toMatch(/^Asset AF-LEGACY-989: MACRS depreciation needs the asset's recovery class/);
    expect(refused).toContain('3-year, 5-year, 7-year, 10-year, 15-year, 20-year');
  });
});

describe('MNE-001-989 · the census writes nothing and names each MACRS asset with its difference', () => {
  it('per tax year: posted, the table for the same months, and the difference', async () => {
    // The March asset was really 7-year: its class is rewritten under the posted months.
    await query(`UPDATE fixed_assets SET macrs_class = '7-year' WHERE id = $1 AND entity_id = $2`, [ids.march, f.entityId]);
    const before = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId]
    );
    const census = await censusMacrsAssets(f.entityId);
    const of = (id: string) => census.assets.find((a) => a.assetId === id);

    expect(of(ids.march)?.years).toEqual([
      { taxYear: 2026, posted: '2000.00', byTable: '1429.00', difference: '571.00' },
      { taxYear: 2027, posted: '3200.00', byTable: '2449.00', difference: '751.00' },
    ]);
    expect(of(ids.july)?.years.map((y) => y.difference)).toEqual(['0.00', '0.00']);
    expect(of(ids.legacy)).toMatchObject({ macrsClass: null, years: [] });
    expect(of(ids.desk)).toMatchObject({ macrsClass: '5-year', status: 'inactive', years: [] });
    const after = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId]
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('the tax year of a fiscal year that starts in July is read as such', async () => {
    const sister = await crearEntidadHermana(f, 'MNE-001-989 July year');
    enterTenant(f.tenantId);
    const fy = uuidv4();
    const period = uuidv4();
    await query(
      `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
       VALUES ($1, $2, 2030, '2029-07-01', '2030-06-30', false, 'open')`,
      [fy, sister.entityId]
    );
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
       VALUES ($1, $2, $3, 1, 'July 2029', '2029-07-01', '2029-07-31', 'open')`,
      [period, fy, sister.entityId]
    );
    expect(await taxYearStartMonth(sister.entityId, period)).toBe(7);
  });
});
