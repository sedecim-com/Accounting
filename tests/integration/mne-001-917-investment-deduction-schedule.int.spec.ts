import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { createAssetClass } from '../../src/services/assets/asset-class-create.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import { investmentDeductionSchedule } from '../../src/services/fiscal/investment-deduction-schedule.js';
import { t } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-917 (#1069) · THE YEAR'S DEDUCTION OF INVESTMENTS UPDATED BY THE
// INPC (LISR art. 31), AGAINST THE REAL RUN. Synthetic indices.
//
// BY HAND, year 2026:
//   CAR  400,000.00 on 2025-12-10, a combustion car: base 175,000.00 (art.
//        36 fr. II) at 25 % = 43,750.00. Twelve months of use: the first half
//        ends in June. 136.5000 / 130.0000 = 1.0500 -> 45,937.50.
//   SOLD 60,000.00 on 2025-12-10 at 30 % (1,500.00 a month), sold in
//        September: January to August 12,000.00; the half ends in April.
//        133.9000 / 130.0000 = 1.0300 -> 12,360.00. The sale's own schedule
//        has the same month and the same factor.
//   DROP 60,000.00 on 2026-04-10: nine months 13,500.00. Odd: the month
//        before the middle one (August) is July. 133.0000 / 133.9000 =
//        0.9933, shown; 1 is applied -> 13,500.00.
//   GAP  acquired in March 2026: no INPC for March.
//   BASE acquired in May 2026: its half ends in August, on another base.
//   ONE  acquired in December 2026: a single month of use.
// Total of the three computed: 69,250.00 -> 71,797.50.
// ============================================================

apartarCatalogos('inpc_serie');

const BASE = 'MNE-001-917 synthetic';
let f: Fixture;
let ctx: AgentContext;
let december2025: string;
const numbers: Record<string, string> = {};

const schedule = (year = 2026, base?: string) => investmentDeductionSchedule(f.tenantId, f.entityId, year, { base });
const rowOf = async (key: string, year = 2026, base?: string) =>
  (await schedule(year, base)).rows.find((r) => r.asset_number === numbers[key]);
const books = async () =>
  (await query(
    `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::int AS entries,
            (SELECT md5(string_agg(ds.id::text || ds.depreciation_expense || ds.is_posted, ',' ORDER BY ds.id))
               FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id WHERE fa.entity_id = $1) AS calendars`,
    [f.entityId]
  )).rows[0];

beforeAll(async () => {
  f = await crearInquilino('MNE-001-917 investment deduction schedule', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = {
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-917', currency: 'MXN', country: 'MX',
    accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  const year2025 = uuidv4();
  december2025 = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, 2025, '2025-01-01', '2025-12-31', true, 'open')`,
    [year2025, f.entityId]
  );
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
     VALUES ($1, $2, $3, 12, 'Diciembre 2025', '2025-12-01', '2025-12-31', 'open')`,
    [december2025, year2025, f.entityId]
  );
  await query('DELETE FROM inpc_serie WHERE anio IN (2025, 2026)');
  await query(
    `INSERT INTO inpc_serie (anio, mes, valor, base, fuente) VALUES
       (2025, 12, 130, $1, 'manual'), (2026, 4, 133.9, $1, 'manual'), (2026, 5, 135, $1, 'manual'),
       (2026, 6, 136.5, $1, 'manual'), (2026, 7, 133, $1, 'manual'), (2026, 8, 101, 'another base', 'manual')`,
    [BASE]
  );

  const classes = (await query<{ id: string; name: string }>(
    'SELECT id, name FROM asset_categories WHERE entity_id = $1', [f.entityId])).rows;
  const classOf = (name: RegExp) => classes.find((c) => name.test(c.name))!.id;
  const create = async (key: string, acquired: string, car = false) => {
    const a = await crearActivo(f.entityId, {
      asset_name: `Synthetic ${key} of MNE-001-917`, category_id: classOf(car ? /Transporte/ : /C[oó]mputo/),
      acquisition_date: acquired, acquisition_cost: car ? '400000.00' : '60000.00', useful_life_months: 60,
      contabilizacion: 'ya_contabilizado', ...(car ? { automobile: 'combustion' as const } : {}),
    }, f.userId);
    numbers[key] = a.asset_number;
  };
  await create('CAR', '2025-12-10', true);
  await create('SOLD', '2025-12-10');
  await create('GAP', '2026-03-10');
  await create('DROP', '2026-04-10');
  await create('BASE', '2026-05-10');
  await create('ONE', '2026-12-10');

  await runMonthlyDepreciation(f.entityId, december2025, f.userId);
  for (let m = 1; m <= 8; m++) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  const sale = await disposeAsset(f.entityId, numbers.SOLD, '2026-09-15', 'Sold to a synthetic buyer', f.userId, {
    proceeds: '50000.00', proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow',
  });
  await approveDraft(ctx, sale.draft_id, { userId: f.userId, email });
  for (let m = 9; m <= 11; m++) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
}, 600_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the deduction of investments of the year (LISR art. 31)', () => {
  it('with December not run, the asset is named with that month and is not updated', async () => {
    const car = await rowOf('CAR');
    expect(car).toMatchObject({
      deduction: '40104.17', months: 11, blocked: 'months_missing', factor: null, updated_deduction: null,
      reason: { key: 'assets.tax_schedule.blocked.months_missing', params: { count: 1, months: '2026-12' } },
    });
  });

  it('the car: 43,750.00 × 1.0500 = 45,937.50, with its two indices and their base', async () => {
    await runMonthlyDepreciation(f.entityId, f.periodos[12], f.userId);
    const before = await books();
    const s = await schedule();
    expect(s.rows.find((r) => r.asset_number === numbers.CAR)).toMatchObject({
      acquired: '2025-12-10', deductible_investment: '175000.00', months: 12, use_from: '2026-01', use_through: '2026-12',
      deduction: '43750.00', oldest_month: '2025-12', oldest_index: '130.000000', latest_month: '2026-06',
      latest_index: '136.500000', index_base: BASE, factor: '1.0500', factor_applied: '1.0500',
      updated_deduction: '45937.50', blocked: null,
    });
    expect(s.totals).toEqual({ deduction: '69250.00', updated_deduction: '71797.50' });
    expect(s.blocked).toBe(3);
    // Neither calendar nor the ledger moved.
    expect(await books()).toEqual(before);
  });

  it('a factor below 1 is shown and not applied', async () => {
    expect(await rowOf('DROP')).toMatchObject({
      months: 9, latest_month: '2026-07', deduction: '13500.00', factor: '0.9933', factor_applied: '1.0000',
      updated_deduction: '13500.00', blocked: null,
    });
  });

  it('an asset sold in the year brings its months before the sale, on the factor of its sale schedule', async () => {
    const sold = await rowOf('SOLD');
    expect(sold).toMatchObject({
      months: 8, use_through: '2026-08', deduction: '12000.00', latest_month: '2026-04', factor: '1.0300', updated_deduction: '12360.00',
    });
    const paper = await buildProvisionalIncomeTaxWorkpaper({
      tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 9, ptuPaidInYear: '0',
    });
    expect(paper.assetSaleSchedules).toEqual([
      // 60,000.00 less nine months: what this schedule and the 2025 one hold is what the sale takes as deducted.
      expect.objectContaining({ assetNumber: numbers.SOLD, deducted: '13500.00', updateMonth: '2026-04', factor: sold!.factor }),
    ]);
  });

  it('fails closed naming the month: no index, two bases, one month of use', async () => {
    const gap = await rowOf('GAP');
    expect(gap).toMatchObject({ blocked: 'inpc', deduction: '15000.00', latest_month: '2026-07', factor: null, updated_deduction: null });
    expect(t(gap!.reason!.key, gap!.reason!.params, 'en')).toContain('marzo de 2026');
    const bases = await rowOf('BASE');
    expect(bases).toMatchObject({ blocked: 'inpc', latest_month: '2026-08', factor: null });
    expect(t(bases!.reason!.key, bases!.reason!.params, 'en')).toMatch(/mayo de 2026.*agosto de 2026.*another base/);
    expect(await rowOf('ONE')).toMatchObject({ blocked: 'one_month_of_use', months: 1, reason: { params: { month: '2026-12' } } });
  });

  it('a month on two bases is refused until --base says which', async () => {
    await query(`INSERT INTO inpc_serie (anio, mes, valor, base, fuente) VALUES (2026, 6, 99, 'another base', 'manual')`);
    expect(await rowOf('CAR')).toMatchObject({ blocked: 'inpc' });
    expect(await rowOf('CAR', 2026, BASE)).toMatchObject({ factor: '1.0500', updated_deduction: '45937.50' });
  });

  it('a year the asset was not in, and a year after its sale, do not list it', async () => {
    expect((await schedule(2024)).rows).toEqual([]);
    expect(await rowOf('GAP', 2025)).toBeUndefined();
    expect(await rowOf('SOLD', 2027)).toBeUndefined();
  });

  it('an asset with rows on the book the panel no longer posts is named, not mixed', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'base_depreciacion', 'tasa_lisr', f.userId);
    const s = await schedule();
    expect(new Set(s.rows.map((r) => r.blocked))).toEqual(new Set(['tax_book_locked']));
    expect(s.totals).toEqual({ deduction: '0.00', updated_deduction: '0.00' });
  });

  it('land, which is never depreciated, is neither listed nor named as missing its months (MNE-001-887)', async () => {
    const land = await createAssetClass(f.entityId, {
      name: 'Terrenos', nonDepreciable: true, assetAccount: '1210', accumulatedAccount: '1290', expenseAccount: '6140',
    }, f.userId);
    const plot = await crearActivo(f.entityId, {
      asset_name: 'Synthetic plot', category_id: land.id, acquisition_date: '2026-01-10',
      acquisition_cost: '900000.00', contabilizacion: 'ya_contabilizado',
    }, f.userId);
    const s = await schedule();
    expect(JSON.stringify(s)).not.toContain(plot.asset_number);
  });

  it('off Mexican books the update is refused by key', async () => {
    await query(`UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap' WHERE id = $1`, [f.entityId]);
    await expect(schedule()).rejects.toThrow(/LISR art\. 31/);
  });
});
