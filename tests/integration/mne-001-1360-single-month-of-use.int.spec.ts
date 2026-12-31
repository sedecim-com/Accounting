import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { assetSaleTaxSchedules, type AssetSaleTaxSchedule } from '../../src/services/fiscal/asset-sale-tax-schedule.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import type { AssetSaleInRange } from '../../src/services/fiscal/provisional-isr-asset-sales.js';
import { investmentDeductionSchedule, type InvestmentDeduction } from '../../src/services/fiscal/investment-deduction-schedule.js';

// ============================================================
// MNE-001-1360 (#1782) · ONE MONTH OF USE IS AN ODD NUMBER OF MONTHS.
//
// LISR art. 31 (Cámara de Diputados, «Última Reforma DOF 13-11-2026»):
// «Cuando sea impar el número de meses comprendidos en el periodo […] se
// considerará como último mes de la primera mitad de dicho periodo el mes
// inmediato anterior al que corresponda la mitad del periodo.» Used only in
// January, that month is December of the year before.
//
// BY HAND. Computers of 60,000.00 at 30 %: 1,500.00 a month. INPC: October 2025
// 125.0000, November 130.5000, December 130.0000; November 2026 140.0000.
//   JAN   acquired 1 October 2025, sold 15 February 2026 for 40,000.00.
//         130.0000 / 125.0000 = 1.0400. The year: 1,500.00 -> 1,560.00.
//         The sale: 60,000.00 - 6,000.00 = 54,000.00 -> 56,160.00; a loss of
//         16,160.00.
//   BELOW acquired 1 November 2025, sold the same day. 130.0000 / 130.5000 =
//         0.9962, taken as 1 (CFF art. 17-A): 1,500.00; 55,500.00 pending.
//   NOV   in use from 20 November 2026: December only. 1.0000, 1,500.00.
//   SAME  acquired 1 January 2026, sold 15 February: the month before its only
//         month is before its acquisition. No time passed to update by (art.
//         6o.), so 1.0000: 1,500.00, and 58,500.00 pending.
//   DEC   acquired 1 December 2026: 1.0000, 1,500.00.
// ============================================================

apartarCatalogos('inpc_serie');

let f: Fixture;
const numbers: Record<string, string> = {};
let sales: Record<string, AssetSaleTaxSchedule>;
let year: Record<string, InvestmentDeduction>;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1360 single month of use');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  const ctx: AgentContext = {
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1360', currency: 'MXN', country: 'MX',
    accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  const year2025 = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, 2025, '2025-01-01', '2025-12-31', true, 'open')`, [year2025, f.entityId]);
  const periods2025: string[] = [];
  for (const m of [10, 11, 12]) {
    const id = uuidv4();
    periods2025.push(id);
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [id, year2025, f.entityId, m, `Periodo ${m}/2025`, `2025-${m}-01`, new Date(Date.UTC(2025, m, 0)).toISOString().slice(0, 10)]);
  }
  await query('DELETE FROM inpc_serie WHERE anio IN (2025, 2026)');
  await query(
    `INSERT INTO inpc_serie (anio, mes, valor, base, fuente) VALUES
       (2025, 10, 125, 'MNE-001-1360', 'manual'), (2025, 11, 130.5, 'MNE-001-1360', 'manual'),
       (2025, 12, 130, 'MNE-001-1360', 'manual'), (2026, 1, 131, 'MNE-001-1360', 'manual'),
       (2026, 11, 140, 'MNE-001-1360', 'manual'), (2026, 12, 141, 'MNE-001-1360', 'manual')`);

  const computers = (await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Cómputo'`, [f.entityId])).rows[0].id;
  const create = async (key: string, acquired: string) => {
    numbers[key] = (await crearActivo(f.entityId, {
      asset_name: `Synthetic ${key} of MNE-001-1360`, category_id: computers, acquisition_date: acquired,
      acquisition_cost: '60000.00', useful_life_months: 60, contabilizacion: 'ya_contabilizado',
    }, f.userId)).asset_number;
  };
  await create('JAN', '2025-10-01');
  await create('BELOW', '2025-11-01');
  await create('SAME', '2026-01-01');
  for (const period of [...periods2025, f.periodos[1]]) await runMonthlyDepreciation(f.entityId, period, f.userId);

  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  const sold: AssetSaleInRange[] = [];
  for (const key of ['JAN', 'BELOW', 'SAME']) {
    const sale = await disposeAsset(f.entityId, numbers[key], '2026-02-15', 'Sold to a synthetic buyer', f.userId, {
      proceeds: '40000.00', proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow',
    });
    await approveDraft(ctx, sale.draft_id, { userId: f.userId, email });
    const id = (await query<{ id: string }>(
      'SELECT id FROM fixed_assets WHERE asset_number = $1 AND entity_id = $2', [numbers[key], f.entityId])).rows[0].id;
    sold.push({ assetId: id, assetNumber: key, assetName: key, entryNumber: key, date: '2026-02-15', proceeds: '40000.00', bookResult: '0.00' });
  }
  await create('NOV', '2026-11-20');
  await create('DEC', '2026-12-01');
  for (const m of [11, 12]) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);

  const schedules = await withTransaction((client) =>
    assetSaleTaxSchedules(client, { tenantId: f.tenantId, entityId: f.entityId }, sold));
  sales = Object.fromEntries(schedules.map((s) => [s.assetNumber, s]));
  const keyOf = Object.fromEntries(Object.entries(numbers).map(([key, number]) => [number, key]));
  year = Object.fromEntries((await investmentDeductionSchedule(f.tenantId, f.entityId, 2026)).rows.map((r) => [keyOf[r.asset_number], r]));
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('an asset used one month only in the year (LISR art. 31)', () => {
  it('used only in January, the deduction of the year is updated to December of the year before', () => {
    expect(year.JAN).toMatchObject({
      months: 1, use_from: '2026-01', use_through: '2026-01', deduction: '1500.00', latest_month: '2025-12',
      factor: '1.0400', factor_applied: '1.0400', updated_deduction: '1560.00', blocked: null,
    });
  });

  it('and so is what is pending when it is sold', () => {
    expect(sales.JAN).toMatchObject({
      deducted: '6000.00', pending: '54000.00', updateMonth: '2025-12', factor: '1.0400', updated: '56160.00',
      result: '-16160.00', blocked: null,
    });
  });

  it('a factor below 1 is taken as 1, in both schedules', () => {
    expect(year.BELOW).toMatchObject({ factor: '0.9962', factor_applied: '1.0000', updated_deduction: '1500.00', blocked: null });
    expect(sales.BELOW).toMatchObject({ factor: '0.9962', pending: '55500.00', updated: '55500.00', result: '-15500.00', blocked: null });
  });

  it('the filing workpaper prints the factor applied to each sale, and the quotient beside it only when it was below 1', async () => {
    const paper = await generateFilingWorkpaper({
      tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 2, forms: ['isr'], ptuPaidInYear: '0' });
    const schedules = paper.sections[0].inputs.asset_sale_fiscal_gain.schedules;
    expect(schedules).toContain(`${numbers.BELOW}:60000.00-4500.00=55500.00x1.0000(INPC 0.9962 < 1, CFF 17-A)=55500.00;40000.00-55500.00=-15500.00`);
    expect(schedules).toContain(`${numbers.JAN}:60000.00-6000.00=54000.00x1.0400=56160.00;40000.00-56160.00=-16160.00`);
  });

  it('put in use on 20 November, its only complete month is December, and the update ends in November', () => {
    expect(year.NOV).toMatchObject({
      months: 1, use_from: '2026-12', latest_month: '2026-11', factor: '1.0000', updated_deduction: '1500.00', blocked: null,
    });
  });

  it('acquired in the only month it was used, there is nothing to update: factor 1, and its month is deducted', () => {
    for (const [key, month] of [['SAME', '2026-01'], ['DEC', '2026-12']]) {
      expect(year[key]).toMatchObject({
        months: 1, latest_month: month, factor: '1.0000', updated_deduction: '1500.00', blocked: null,
      });
    }
    expect(sales.SAME).toMatchObject({
      updateMonth: '2026-01', factor: '1.0000', pending: '58500.00', updated: '58500.00', result: '-18500.00', blocked: null,
    });
  });
});
