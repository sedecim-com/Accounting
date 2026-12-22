import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo, type DatosDeAlta } from '../../src/services/assets/asset-service.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { editAsset } from '../../src/services/assets/asset-edit.js';
import { listAssets, showAsset } from '../../src/services/assets/asset-register.js';
import type { AppError } from '../../src/utils/errors.js';

/**
 * MNE-001-886 (#1069), part 1 · The opening accumulated depreciation is
 * recorded at registration and posted by nobody; `asset list` and `asset show`
 * print cost, accumulated (opening + posted) and book value.
 *
 * THE ISSUE'S CASE, ONE YEAR EARLIER. The fixture's fiscal year is 2026, so
 * the machine of 240,000.00 at 120 months is bought in January 2023 and
 * enters in January 2026 with 72,000.00 (36 months × 2,000.00) already
 * depreciated: the same months, the same figures.
 *
 *   January 2026 posts 2,000.00 → 74,000.00 accumulated, 166,000.00 in books
 *
 * THE DISPOSAL. Computer equipment of 36,000.00 at 36 months (1,000.00 a
 * month) from January 2026 enters with 3,000.00 (January to March); April is
 * posted here; disposed on 15 May (through April, the default):
 *
 *   accumulated 3,000.00 + 1,000.00 = 4,000.00 · loss 36,000.00 − 4,000.00 = 32,000.00
 *   January to March are the opening's: no month is left unposted.
 */

let f: Fixture;
let machine: { id: string; asset_number: string };

const categoryId = async (name: string): Promise<string> =>
  (await query<{ id: string }>('SELECT id FROM asset_categories WHERE entity_id = $1 AND name = $2', [f.entityId, name]))
    .rows[0].id;
const entries = async (): Promise<number> =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n);
const refusal = async (act: Promise<unknown>): Promise<string | undefined> =>
  ((await act.catch((e: unknown) => e)) as AppError).messageKey?.key;

const register = async (over: Partial<DatosDeAlta> = {}) =>
  crearActivo(
    f.entityId,
    {
      asset_name: 'Synthetic lathe',
      category_id: await categoryId('Maquinaria y Equipo'),
      acquisition_date: '2023-01-01',
      acquisition_cost: '240000.00',
      useful_life_months: 120,
      contabilizacion: 'ya_contabilizado',
      opening_accumulated_depreciation: '72000.00',
      ...over,
    },
    f.userId
  );

beforeAll(async () => {
  f = await crearInquilino('MNE-001-886 opening accumulated');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('asset create --opening-accumulated', () => {
  it('records 72,000.00 and posts nothing: the card starts at 168,000.00', async () => {
    const before = await entries();
    const registered = await register();
    machine = { id: registered.id, asset_number: registered.asset_number };
    expect(registered).toMatchObject({ opening_accumulated_depreciation: '72000.0000', current_book_value: '168000.0000' });
    expect(await entries()).toBe(before);
    const card = await query(
      `SELECT opening_accumulated_depreciation::text AS opening, accumulated_depreciation::text AS accumulated,
              current_book_value::text AS book FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
      [registered.id, f.entityId]
    );
    expect(card.rows[0]).toEqual({ opening: '72000.0000', accumulated: '72000.0000', book: '168000.0000' });
  });

  it('is refused above the depreciable base and finer than the cent, and nothing is registered', async () => {
    expect(await refusal(register({ salvage_value: '10000.00', opening_accumulated_depreciation: '230000.01' })))
      .toBe('error.VALIDATION_ERROR.asset.opening_accumulated_exceeds_base');
    expect(await refusal(register({ opening_accumulated_depreciation: '72000.001' })))
      .toBe('error.VALIDATION_ERROR.asset.amount_minor_unit');
    const n = await query('SELECT 1 FROM fixed_assets WHERE entity_id = $1', [f.entityId]);
    expect(n.rows).toHaveLength(1);
  });

  it('asset edit cannot leave the base under the opening it carries', async () => {
    expect(await refusal(editAsset(f.entityId, machine.asset_number, { acquisition_cost: '70000.00' }, 'Typed one zero too many', f.userId)))
      .toBe('error.VALIDATION_ERROR.asset.opening_accumulated_exceeds_base');
  });
});

describe('after the first close', () => {
  it('January posts 2,000.00 and asset show prints 74,000.00 accumulated and 166,000.00 in books', async () => {
    const run = await runMonthlyDepreciation(f.entityId, f.periodos[1], f.userId);
    expect(run.errors).toEqual([]);
    const posted = await query(
      `SELECT ds.depreciation_expense::text AS expense, ds.accumulated_depreciation::text AS accumulated,
              ds.book_value::text AS book
         FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
        WHERE ds.asset_id = $1 AND ds.is_posted`,
      [machine.id, f.entityId]
    );
    expect(posted.rows).toEqual([{ expense: '2000.0000', accumulated: '74000.0000', book: '166000.0000' }]);

    expect(await showAsset(f.entityId, machine.asset_number)).toMatchObject({
      asset_number: machine.asset_number,
      category: 'Maquinaria y Equipo',
      status: 'active',
      cost: '240000.00',
      opening_accumulated: '72000.00',
      posted_accumulated: '2000.00',
      accumulated: '74000.00',
      book_value: '166000.00',
    });
    const card = await query(
      'SELECT accumulated_depreciation::text AS a, current_book_value::text AS b FROM fixed_assets WHERE id = $1 AND entity_id = $2',
      [machine.id, f.entityId]
    );
    expect(card.rows[0]).toEqual({ a: '74000.0000', b: '166000.0000' });
  });

  it('asset list prints the same figures, filters by status, and another entity does not see the asset', async () => {
    const list = await listAssets(f.entityId);
    expect(list.map((a) => [a.asset_number, a.cost, a.accumulated, a.book_value])).toEqual([
      [machine.asset_number, '240000.00', '74000.00', '166000.00'],
    ]);
    expect(await listAssets(f.entityId, { status: 'disposed' })).toEqual([]);
    const sister = await crearEntidadHermana(f, 'MNE-001-886 sister');
    expect(await listAssets(sister.entityId)).toEqual([]);
    await expect(showAsset(sister.entityId, machine.asset_number)).rejects.toMatchObject({ statusCode: 404 });
    await expect(showAsset(sister.entityId, machine.id)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('a disposal cancels the opening with the rest', () => {
  it('cancels 4,000.00 of accumulated depreciation and names no month of the opening as unposted', async () => {
    const registered = await register({
      asset_name: 'Synthetic workstation',
      category_id: await categoryId('Equipo de Cómputo'),
      acquisition_date: '2026-01-01',
      acquisition_cost: '36000.00',
      useful_life_months: 36,
      opening_accumulated_depreciation: '3000.00',
    });
    expect((await runMonthlyDepreciation(f.entityId, f.periodos[4], f.userId)).errors).toEqual([]);
    const d = await disposeAsset(f.entityId, registered.asset_number, '2026-05-15', 'Synthetic scrap', f.userId);
    expect(d).toMatchObject({ cost: '36000.00', accumulated: '4000.00', book_value: '32000.00', unposted: [] });
  });
});
