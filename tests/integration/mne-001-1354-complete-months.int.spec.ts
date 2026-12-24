import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { crearActivo, type DatosDeAlta } from '../../src/services/assets/asset-service.js';
import { editAsset } from '../../src/services/assets/asset-edit.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { assetBookDiff } from '../../src/services/assets/asset-book-diff.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';
import { DepreciationMethod } from '../../src/types/index.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { assetSaleTaxSchedules } from '../../src/services/fiscal/asset-sale-tax-schedule.js';
import type { AssetSaleInRange } from '../../src/services/fiscal/provisional-isr-asset-sales.js';
import { investmentDeductionSchedule } from '../../src/services/fiscal/investment-deduction-schedule.js';
import { withTransaction } from '../../src/database/connection.js';

// ============================================================
// MNE-001-1354 (#1778) · THE TAX SCHEDULE COUNTS COMPLETE MONTHS OF USE.
//
// LISR art. 31, first paragraph (Cámara de Diputados, «Última Reforma DOF
// 13-11-2026»): «el por ciento que represente el número de meses completos del
// ejercicio en los que el bien haya sido utilizado por el contribuyente,
// respecto de doce meses».
//
// BY HAND. Machines of 120,000.00 at 10 % (1,000.00 a month), book life 120
// months, the year 2026 run whole:
//   MARCH20  in use from 20 March: April to December, 9 months,  9,000.00
//   MARCH1   in use from 1 March:  March to December, 10 months, 10,000.00
//   LATER    bought 10 February, in service 15 March: 9 months,   9,000.00
//   OLD      as MARCH20, registered before the rule: 10 months, 10,000.00,
//            named with 9 and 9,000.00
// The books keep the panel's whole first month: 10,000.00 for all but none.
// ============================================================

apartarCatalogos('inpc_serie');

let f: Fixture;
let tax: Fixture;
const numbers: Record<string, string> = {};

const machine = async (on: Fixture, data: Partial<DatosDeAlta> & { acquisition_date: string }) => {
  const machinery = (await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name ILIKE 'Maquinaria%'`, [on.entityId])).rows[0].id;
  return crearActivo(on.entityId, {
    asset_name: 'Synthetic machine', category_id: machinery, acquisition_cost: '120000.00', useful_life_months: 120,
    contabilizacion: 'ya_contabilizado', ...data,
  }, on.userId);
};
/** An asset as one registered before this rule: with no tax start of its own. */
const asRegisteredBefore = (number: string) =>
  query(`UPDATE fixed_assets SET tags = tags #- '{depreciacion,tax_start}' WHERE asset_number = $1 AND entity_id = ANY($2::uuid[])`,
    [number, [f.entityId, tax.entityId]]);
const rowOf = async (key: string) =>
  (await investmentDeductionSchedule(f.tenantId, f.entityId, 2026)).rows.find((r) => r.asset_number === numbers[key]);
const taxRows = async (number: string, on = f) =>
  (await query<{ month: string; expense: string }>(
    `SELECT to_char(fp.start_date, 'YYYY-MM') AS month, ds.depreciation_expense::text AS expense
       FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $1
       JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id
      WHERE fa.asset_number = $2 AND ds.schedule_type = 'tax' ORDER BY fp.start_date`, [on.entityId, number])).rows;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1354 complete months');
  tax = await crearInquilino('MNE-001-1354 tax book posted');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await seedPolicies({ tenantId: tax.tenantId, entityId: tax.entityId });
  enterTenant(f.tenantId);
  await query('DELETE FROM inpc_serie WHERE anio = 2026');
  await query(
    `INSERT INTO inpc_serie (anio, mes, valor, base, fuente)
     SELECT 2026, m, 130 + m, 'MNE-001-1354 synthetic', 'manual' FROM generate_series(1, 12) m`
  );
  numbers.MARCH20 = (await machine(f, { acquisition_date: '2026-03-20' })).asset_number;
  numbers.MARCH1 = (await machine(f, { acquisition_date: '2026-03-01' })).asset_number;
  numbers.LATER = (await machine(f, { acquisition_date: '2026-02-10', depreciation_start_date: '2026-03-15' })).asset_number;
  numbers.OLD = (await machine(f, { acquisition_date: '2026-03-20' })).asset_number;
  await asRegisteredBefore(numbers.OLD);
  await runMonthlyDepreciation(f.entityId, f.periodos[3], f.userId);
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the tax schedule of an asset put in use during a month (LISR art. 31)', () => {
  it('March is on the books and is not deducted; no month of the tax book is missing', async () => {
    expect(await taxRows(numbers.MARCH20)).toEqual([]);
    expect(await taxRows(numbers.MARCH1)).toEqual([{ month: '2026-03', expense: '1000.0000' }]);
    const diff = (await assetBookDiff(f.tenantId, f.entityId, '2026-03-31')).rows.find((r) => r.asset_number === numbers.MARCH20);
    expect(diff).toMatchObject({ months: 1, book_amount: '1000.00', tax_amount: '0.00', missing_months: [] });
  });

  it('the year: 9 months and 9,000.00 from 20 March, 10 months and 10,000.00 from 1 March', async () => {
    for (let m = 4; m <= 12; m++) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
    // Nine months, odd: the month before the middle one (August) is July. Ten: July.
    expect(await rowOf('MARCH20')).toMatchObject({
      months: 9, use_from: '2026-04', deduction: '9000.00', latest_month: '2026-07', oldest_month: '2026-03',
      complete_months: null, blocked: null,
    });
    expect(await rowOf('MARCH1')).toMatchObject({ months: 10, use_from: '2026-03', deduction: '10000.00', latest_month: '2026-07', complete_months: null });
    expect(await rowOf('LATER')).toMatchObject({ months: 9, use_from: '2026-04', deduction: '9000.00' });
    const diff = (await assetBookDiff(f.tenantId, f.entityId, '2026-12-31')).rows.find((r) => r.asset_number === numbers.MARCH20);
    expect(diff).toMatchObject({ months: 10, book_amount: '10000.00', tax_amount: '9000.00', difference_amount: '-1000.00', missing_months: [] });
  });

  it('an asset registered before keeps its ten rows and is named with both figures', async () => {
    const before = await taxRows(numbers.OLD);
    expect(before).toHaveLength(10);
    expect(await rowOf('OLD')).toMatchObject({
      months: 10, use_from: '2026-03', deduction: '10000.00', complete_months: 9, complete_months_deduction: '9000.00', blocked: null,
    });
    // A later run finds its rows as they were and rewrites none.
    expect((await runMonthlyDepreciation(f.entityId, f.periodos[12], f.userId)).unposted).toEqual({ written: 0, errors: [] });
    expect(await taxRows(numbers.OLD)).toEqual(before);
  });
});

describe('moving it is an act: asset edit with the date', () => {
  it('the day it was put in use moves the tax schedule of an asset with no posted month, and the change says so', async () => {
    const old = await machine(f, { acquisition_date: '2026-03-01', depreciation_start_date: '2026-03-20' });
    await asRegisteredBefore(old.asset_number);
    const edited = await editAsset(f.entityId, old.asset_number, { depreciation_start_date: '2026-03-20' }, 'In use from 20 March', f.userId);
    expect(edited.changes).toEqual([{ field: 'tax_start', before: '2026-03-20', after: '2026-04-01' }]);
    // The same day again changes nothing, as before.
    await expect(editAsset(f.entityId, old.asset_number, { depreciation_start_date: '2026-03-20' }, 'Again', f.userId)).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.asset.edit_no_change' },
    });
  });
});

describe('with the tax book posted (base_depreciacion = tasa_lisr)', () => {
  let ctx: AgentContext;
  let mid: string;
  let end: string;

  beforeAll(async () => {
    enterTenant(tax.tenantId);
    const scope = { tenantId: tax.tenantId, entityId: tax.entityId };
    await resolvePolicy(scope, 'base_depreciacion', 'tasa_lisr', tax.userId);
    await resolvePolicy(scope, 'asset_disposal_month_depreciation', 'through_disposal_month', tax.userId);
    ctx = { ...scope, entityName: 'MNE-001-1354', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
    mid = (await machine(tax, { acquisition_date: '2026-03-20' })).asset_number;
    end = (await machine(tax, { acquisition_date: '2026-03-20' })).asset_number;
  }, 60_000);

  it('March posts nothing, the plan says from when, and the close is owed nothing', async () => {
    const plan = await planDeDepreciacion(tax.entityId, tax.periodos[3]);
    expect(plan.omitidos.map((o) => [o.motivo, o.pendiente])).toEqual([['aun_no_en_servicio', false], ['aun_no_en_servicio', false]]);
    expect(await runMonthlyDepreciation(tax.entityId, tax.periodos[3], tax.userId)).toMatchObject({ processed: 0, errors: [] });
    const box = async (month: number) =>
      (await getPeriodCloseStatus(tax.periodos[month], tax.entityId)).checklist.find((i) => i.codigo === 'depreciation-posted');
    expect((await box(3))?.is_complete).toBe(true);
    expect((await explainCloseCheck(tax.entityId, tax.periodos[3], 'depreciation-posted', { limit: 10 })).total).toBe(0);
    expect((await box(4))?.is_complete).toBe(false);
  });

  it('the March the books charge is compared, though the ledger posted nothing in it', async () => {
    await runMonthlyDepreciation(tax.entityId, tax.periodos[4], tax.userId);
    const diff = (await assetBookDiff(tax.tenantId, tax.entityId, '2026-04-30')).rows.find((r) => r.asset_number === mid);
    expect(diff).toMatchObject({ book_amount: '2000.00', tax_amount: '1000.00', missing_months: [] });
  });

  it('sold on 15 June with June posted, the tax schedule stops in May; sold on 30 June, June counts', async () => {
    for (const m of [5, 6]) await runMonthlyDepreciation(tax.entityId, tax.periodos[m], tax.userId);
    const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [tax.userId])).rows[0].email;
    const sales: AssetSaleInRange[] = [];
    for (const [number, date] of [[mid, '2026-06-15'], [end, '2026-06-30']] as const) {
      const sale = await disposeAsset(tax.entityId, number, date, 'Sold to a synthetic buyer', tax.userId, {
        proceeds: '100000.00', proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow',
      });
      await approveDraft(ctx, sale.draft_id, { userId: tax.userId, email });
      const id = (await query<{ id: string }>('SELECT id FROM fixed_assets WHERE asset_number = $1 AND entity_id = $2', [number, tax.entityId])).rows[0].id;
      sales.push({ assetId: id, assetNumber: number, assetName: 'x', date, entryNumber: 'x', proceeds: '100000.00', bookResult: '0.00' });
    }
    const [a, b] = await withTransaction((client) =>
      assetSaleTaxSchedules(client, { tenantId: tax.tenantId, entityId: tax.entityId }, sales));
    expect(a).toMatchObject({ deducted: '2000.00', deductedMonths: 2, pending: '118000.00', useFrom: '2026-04', useThrough: '2026-05', updateMonth: '2026-04' });
    expect(b).toMatchObject({ deducted: '3000.00', deductedMonths: 3, pending: '117000.00', useFrom: '2026-04', useThrough: '2026-06', updateMonth: '2026-04' });
    const year = (await investmentDeductionSchedule(tax.tenantId, tax.entityId, 2026)).rows;
    expect(year.map((r) => [r.asset_number, r.months, r.deduction, r.blocked])).toEqual([[mid, 2, '2000.00', null], [end, 3, '3000.00', null]]);
  });
});

describe('off Mexican books', () => {
  it('no tax start is written: a MACRS schedule, and any other, follows the book start as before', async () => {
    const us = await crearInquilino('MNE-001-1354 US', { pais: 'US' });
    enterTenant(us.tenantId);
    await seedPolicies({ tenantId: us.tenantId, entityId: us.entityId });
    const category = (await query<{ id: string }>('SELECT id FROM asset_categories WHERE entity_id = $1 ORDER BY name LIMIT 1', [us.entityId])).rows[0].id;
    for (const method of [DepreciationMethod.MACRS, DepreciationMethod.STRAIGHT_LINE]) {
      const desk = await crearActivo(us.entityId, {
        asset_name: 'Synthetic desk', category_id: category, acquisition_date: '2026-03-20', acquisition_cost: '10000.00',
        useful_life_months: 84, contabilizacion: 'ya_contabilizado', tax_depreciation_method: method,
        ...(method === DepreciationMethod.MACRS ? { macrs_class: '7-year' } : {}),
      }, us.userId);
      expect(desk).toMatchObject({ depreciation_start_date: '2026-03-01', tax_start_date: null });
    }
  });
});
