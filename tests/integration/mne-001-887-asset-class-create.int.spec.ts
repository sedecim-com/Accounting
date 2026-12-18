import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, saldoDe, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createAccount } from '../../src/services/accounting/account-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { createAssetClass, type NewAssetClass } from '../../src/services/assets/asset-class-create.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { DepreciationMethod } from '../../src/types/index.js';
import { ValidationError } from '../../src/utils/errors.js';

/**
 * MNE-001-887 (#1069) · CLASSES OUTSIDE LISR ART. 34.
 *
 * The seed gives six tangible classes and nothing else created one, so a
 * software licence could not be registered and its monthly amortisation was
 * booked by hand. `asset category create` gives a class its life and its
 * three accounts, `asset create` takes it, and the same run amortises it.
 *
 * THE ISSUE'S CASE, BY HAND. A licence of 180,000.00 over 36 months, in
 * service on 1 January 2026, whole months: 180,000.00 / 36 = 5,000.00 a
 * month, debited to the amortisation expense and credited to the accumulated
 * amortisation. With no LISR rate the class runs on its life under either
 * base. Under LISR art. 33 fr. III (15 % for other deferred expenses, text of
 * the Cámara de Diputados, «Última Reforma DOF 13-11-2026») and the tax base:
 * 180,000.00 × 0.15 / 12 = 2,250.00 a month.
 */

let f: Fixture;

/** The three accounts of an intangible class: the base chart has none. */
async function licenceAccounts(on: Fixture): Promise<void> {
  enterTenant(on.tenantId);
  const common = { entity_id: on.entityId, created_by: on.userId };
  await createAccount({
    ...common, code: '1320', name: 'Licencias de software', account_type: 'asset', normal_balance: 'debit',
    parent_id: on.cuentas['1300'], fs_category: 'non_current_assets',
  });
  await createAccount({
    ...common, code: '1329', name: 'Amortización acumulada de intangibles', account_type: 'contra_asset',
    normal_balance: 'credit', parent_id: on.cuentas['1300'], fs_category: 'non_current_assets',
  });
  await createAccount({
    ...common, code: '6150', name: 'Amortización', account_type: 'expense', normal_balance: 'debit',
    parent_id: on.cuentas['6100'], fs_category: 'operating_expenses',
  });
}

const LICENCES: NewAssetClass = {
  name: 'Licencias de software',
  lifeMonths: 36,
  assetAccount: '1320',
  accumulatedAccount: '1329',
  expenseAccount: '6150',
};

async function licence(on: Fixture, classId: string): Promise<{ id: string; tax_rate: string | null }> {
  enterTenant(on.tenantId);
  return crearActivo(
    on.entityId,
    {
      asset_name: 'Synthetic ERP licence',
      category_id: classId,
      acquisition_date: '2026-01-01',
      acquisition_cost: '180000.00',
      contabilizacion: 'ya_contabilizado',
    },
    on.userId
  );
}

async function accountId(on: Fixture, code: string): Promise<string> {
  const r = await query<{ id: string }>('SELECT id FROM accounts WHERE entity_id = $1 AND code = $2', [on.entityId, code]);
  return r.rows[0].id;
}

async function postedRow(assetId: string, periodId: string): Promise<{ expense: string; type: string }[]> {
  const r = await query<{ expense: string; type: string }>(
    `SELECT ds.depreciation_expense::text AS expense, ds.schedule_type AS type
       FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id
      WHERE ds.asset_id = $1 AND ds.fiscal_period_id = $2 AND ds.is_posted = true`,
    [assetId, periodId]
  );
  return r.rows;
}

async function refusal(p: Promise<unknown>, field?: string): Promise<string | undefined> {
  const e = await p.catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ValidationError);
  if (field !== undefined) expect((e as ValidationError).field).toBe(field);
  return (e as ValidationError).messageKey?.key;
}

async function classCount(on: Fixture): Promise<number> {
  const r = await query<{ n: string }>('SELECT count(*)::text AS n FROM asset_categories WHERE entity_id = $1', [on.entityId]);
  return Number(r.rows[0].n);
}

beforeAll(async () => {
  f = await crearInquilino('MNE-887 classes');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await licenceAccounts(f);
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a software licence of 180,000.00 over 36 months', () => {
  let classId: string;
  let assetId: string;

  it('asset category create gives the class its life and its three accounts, and no LISR rate', async () => {
    const before = await classCount(f);
    const c = await createAssetClass(f.entityId, LICENCES, f.userId);
    classId = c.id;
    expect(c).toMatchObject({
      name: 'Licencias de software',
      life_years: 3,
      life_months: 36,
      method: 'straight_line',
      max_tax_rate: null,
      legal_basis: null,
      macrs_class: null,
      accounts: { asset: '1320', accumulated: '1329', expense: '6150' },
      without_lisr_rate: true,
    });
    const row = await query<Record<string, unknown>>(
      `SELECT ac.default_useful_life_years AS years, ac.default_useful_life_months AS months,
              ac.max_tax_rate, a1.code AS asset, a2.code AS accumulated, a3.code AS expense
         FROM asset_categories ac
         JOIN accounts a1 ON a1.id = ac.default_asset_account_id AND a1.entity_id = ac.entity_id
         JOIN accounts a2 ON a2.id = ac.default_depreciation_account_id AND a2.entity_id = ac.entity_id
         JOIN accounts a3 ON a3.id = ac.default_expense_account_id AND a3.entity_id = ac.entity_id
        WHERE ac.id = $1 AND ac.entity_id = $2`,
      [classId, f.entityId]
    );
    expect(row.rows).toEqual([
      { years: 3, months: 36, max_tax_rate: null, asset: '1320', accumulated: '1329', expense: '6150' },
    ]);
    expect(await classCount(f)).toBe(before + 1);
  });

  it('asset create takes it: 36 months from the class, no tax rate', async () => {
    const a = await licence(f, classId);
    assetId = a.id;
    expect(a).toMatchObject({ useful_life_months: 36, tax_rate: null });
  });

  it('the January run posts 5,000.00 to the amortisation expense against the accumulated amortisation', async () => {
    const run = await runMonthlyDepreciation(f.entityId, f.periodos[1], f.userId);
    expect(run).toMatchObject({ processed: 1, errors: [], skipped: [] });
    expect(await postedRow(assetId, f.periodos[1])).toEqual([{ expense: '5000.0000', type: 'book' }]);
    expect(await saldoDe(await accountId(f, '6150'), f.periodos[1])).toBe(5000);
    expect(await saldoDe(await accountId(f, '1329'), f.periodos[1])).toBe(-5000);
  });

  it('a second class of the same name is refused by key, and nothing is written', async () => {
    const before = await classCount(f);
    expect(await refusal(createAssetClass(f.entityId, { ...LICENCES, name: ' licencias DE software ' }, f.userId)))
      .toBe('error.VALIDATION_ERROR.asset.class_name_taken');
    expect(await classCount(f)).toBe(before);
  });
});

describe('the tax base', () => {
  let g: Fixture;

  beforeAll(async () => {
    g = await crearEntidadHermana(f, 'MNE-887 tax base');
    const ctx = { tenantId: g.tenantId, entityId: g.entityId };
    await seedPolicies(ctx);
    await resolvePolicy(ctx, 'base_depreciacion', 'tasa_lisr', g.userId);
    await licenceAccounts(g);
  }, 120_000);

  it('a class without a LISR rate runs on its life: the same 5,000.00', async () => {
    const c = await createAssetClass(g.entityId, LICENCES, g.userId);
    const a = await licence(g, c.id);
    const run = await runMonthlyDepreciation(g.entityId, g.periodos[1], g.userId);
    expect(run).toMatchObject({ processed: 1, errors: [] });
    expect(await postedRow(a.id, g.periodos[1])).toEqual([{ expense: '5000.0000', type: 'tax' }]);
  });

  it('a class at LISR art. 33 fr. III carries 15 % from legal_parameters, and the tax run posts 2,250.00', async () => {
    const c = await createAssetClass(
      g.entityId,
      { ...LICENCES, name: 'Licencias (art. 33)', lisrRate: 'deferred_expenses', asOf: '2026-01-01' },
      g.userId
    );
    expect(c).toMatchObject({ max_tax_rate: '0.1500', life_months: 36, without_lisr_rate: false });
    expect(c.legal_basis).toMatch(/^LISR art\. 33, fr\. III/);
    const a = await licence(g, c.id);
    expect(a.tax_rate).toBe('0.1500');
    const run = await runMonthlyDepreciation(g.entityId, g.periodos[2], g.userId);
    expect(run.errors).toEqual([]);
    expect(await postedRow(a.id, g.periodos[2])).toEqual([{ expense: '2250.0000', type: 'tax' }]);
  });

  it('fractions I and II read 5 % and 10 %', async () => {
    const charges = await createAssetClass(
      g.entityId, { ...LICENCES, name: 'Cargos diferidos', lifeMonths: 240, lisrRate: 'deferred_charges', asOf: '2026-01-01' }, g.userId
    );
    const preop = await createAssetClass(
      g.entityId, { ...LICENCES, name: 'Gastos preoperativos', lifeMonths: 120, lisrRate: 'preoperative_expenses', asOf: '2026-01-01' }, g.userId
    );
    expect([charges.max_tax_rate, preop.max_tax_rate]).toEqual(['0.0500', '0.1000']);
  });
});

describe('what each law refuses', () => {
  it('a Mexican class takes no MACRS class', async () => {
    const before = await classCount(f);
    expect(await refusal(createAssetClass(f.entityId, { ...LICENCES, name: 'Otra', macrsClass: '15-year' }, f.userId)))
      .toBe('error.VALIDATION_ERROR.asset.class_macrs_not_us');
    expect(await classCount(f)).toBe(before);
  });

  it('an account of another entity, or a header, is refused naming the field', async () => {
    const g = await crearEntidadHermana(f, 'MNE-887 foreign accounts');
    await licenceAccounts(g);
    const foreign = await refusal(
      createAssetClass(g.entityId, { ...LICENCES, assetAccount: await accountId(f, '1320') }, g.userId),
      'asset_account'
    );
    expect(foreign).toBe('error.VALIDATION_ERROR.asset.class_account_unknown');
    expect(await refusal(createAssetClass(g.entityId, { ...LICENCES, expenseAccount: '6000' }, g.userId), 'expense_account'))
      .toBe('error.VALIDATION_ERROR.asset.class_account_unknown');
    expect(await classCount(g)).toBe(6);
  });

  it('a United States class carries its MACRS class and no LISR rate; an asset on MACRS takes it', async () => {
    const u = await crearInquilino('MNE-887 delaware', { pais: 'US' });
    await seedPolicies({ tenantId: u.tenantId, entityId: u.entityId });
    enterTenant(u.tenantId);
    const improvements: NewAssetClass = {
      name: 'Land Improvements', lifeYears: 15, assetAccount: '1240', accumulatedAccount: '1290', expenseAccount: '6140',
    };
    expect(await refusal(createAssetClass(u.entityId, { ...improvements, lisrRate: 'deferred_expenses' }, u.userId)))
      .toBe('error.VALIDATION_ERROR.asset.class_lisr_rate_not_mx');

    const c = await createAssetClass(u.entityId, { ...improvements, macrsClass: '15-year' }, u.userId);
    expect(c).toMatchObject({ life_months: 180, max_tax_rate: null, macrs_class: '15-year', without_lisr_rate: false });

    const a = await crearActivo(
      u.entityId,
      {
        asset_name: 'Synthetic parking lot paving',
        category_id: c.id,
        acquisition_date: '2026-03-01',
        acquisition_cost: '90000.00',
        contabilizacion: 'ya_contabilizado',
        tax_depreciation_method: DepreciationMethod.MACRS,
      },
      u.userId
    );
    expect(a).toMatchObject({ macrs_class: '15-year', useful_life_months: 180, tax_rate: null });
  });
});
