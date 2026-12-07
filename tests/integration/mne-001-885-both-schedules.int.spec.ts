import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';

/**
 * MNE-001-885 part 1 (#1069). The run posts the schedule of the base the panel
 * chose (`base_depreciacion`) and writes the other base's row with
 * `is_posted = false`: it never reaches the ledger, and nothing posted moves.
 *
 * THE ISSUE'S CASE, BY HAND. Computer equipment of 62,500.00, a book life of
 * 48 months and the LISR rate of 30 % (art. 34 fr. VII), in service on
 * 1 January 2026, whole months (the panel's defaults):
 *
 *   book · 62,500.00 / 48 = 1,302.0833… a month; at the cent the accumulated
 *          figure is rounded and the month is the difference, so twelve
 *          months are 62,500.00 × 12 / 48 = 15,625.00 exactly
 *   tax  · 62,500.00 × 0.30 / 12 = 1,562.50 a month (art. 31: on the original
 *          investment); twelve months are 18,750.00
 *
 * The 3,125.00 between them is what part 2 (`asset book diff`) prints.
 */

let f: Fixture;

async function register(on: Fixture, name: string): Promise<string> {
  enterTenant(on.tenantId);
  const computers = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Cómputo'`,
    [on.entityId]
  );
  const asset = await crearActivo(
    on.entityId,
    {
      asset_name: name,
      category_id: computers.rows[0].id,
      acquisition_date: '2026-01-01',
      acquisition_cost: '62500.0000',
      useful_life_months: 48,
      tax_rate: '0.3000',
      contabilizacion: 'ya_contabilizado',
    },
    on.userId
  );
  return asset.id;
}

interface Row {
  month: number;
  book: string;
  posted: boolean;
  entry: boolean;
  expense: string;
}

/** Every row of one asset, by month and book. */
async function rowsOf(on: Fixture, assetId: string): Promise<Row[]> {
  const r = await query<Row>(
    `SELECT EXTRACT(MONTH FROM fp.start_date)::int AS month, ds.schedule_type AS book,
            ds.is_posted AS posted, ds.journal_entry_id IS NOT NULL AS entry,
            ds.depreciation_expense::text AS expense
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
       JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id AND fp.entity_id = $2
      WHERE ds.asset_id = $1
      ORDER BY fp.start_date, ds.schedule_type COLLATE "C"`,
    [assetId, on.entityId]
  );
  return r.rows;
}

const sum = (rows: Row[]): string =>
  rows.reduce((s, r) => s + Math.round(Number(r.expense) * 100), 0).toString().replace(/(\d\d)$/, '.$1');

/** What the ledger carries on the asset's accumulated-depreciation account: credits less debits. */
async function accumulatedInLedger(on: Fixture, assetId: string): Promise<string> {
  const r = await query<{ net: string }>(
    `SELECT COALESCE(SUM(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0)), 0)::text AS net
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.entity_id = $2
      WHERE je.status = 'posted'
        AND jel.account_id = (SELECT accumulated_depreciation_account_id FROM fixed_assets
                               WHERE id = $1 AND entity_id = $2)`,
    [assetId, on.entityId]
  );
  return r.rows[0].net;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-885 both schedules');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the book governs: the tax row is written and never posted', () => {
  let asset: string;

  it('twelve months: 15,625.00 posted on the book, 18,750.00 written on the tax book', async () => {
    asset = await register(f, 'Synthetic laptop fleet');
    for (let month = 1; month <= 12; month++) {
      const run = await runMonthlyDepreciation(f.entityId, f.periodos[month], f.userId);
      expect(run).toMatchObject({ processed: 1, errors: [], skipped: [], unposted: { written: 1, errors: [] } });
    }

    const rows = await rowsOf(f, asset);
    const book = rows.filter((r) => r.book === 'book');
    const tax = rows.filter((r) => r.book === 'tax');
    expect(book.map((r) => r.month)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(book.every((r) => r.posted && r.entry)).toBe(true);
    expect(sum(book)).toBe('15625.00');
    expect(tax.map((r) => r.month)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(tax.every((r) => !r.posted && !r.entry && r.expense === '1562.5000')).toBe(true);
    expect(sum(tax)).toBe('18750.00');
  });

  it('nothing posted changes: the ledger and the card carry the book only', async () => {
    expect(await accumulatedInLedger(f, asset)).toBe('15625.0000');
    const card = await query<{ accumulated: string }>(
      'SELECT accumulated_depreciation::text AS accumulated FROM fixed_assets WHERE id = $1 AND entity_id = $2',
      [asset, f.entityId]
    );
    expect(card.rows[0].accumulated).toBe('15625.0000');
  });

  it('the unposted row records the base it was computed on and the one that governs', async () => {
    const meta = await query<{ m: Record<string, unknown> }>(
      `SELECT ds.calculation_metadata AS m FROM depreciation_schedules ds
         JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
        WHERE ds.asset_id = $1 AND ds.schedule_type = 'tax' AND ds.fiscal_period_id = $3`,
      [asset, f.entityId, f.periodos[1]]
    );
    expect(meta.rows[0].m).toMatchObject({
      base: 'tasa_lisr',
      tipo_calendario: 'tax',
      investment_base: 'original_investment',
      governing_book: 'book',
      politicas: { base_depreciacion: { valor: 'vida_util_nif' } },
    });
  });

  it('running a month again posts nothing and rewrites nothing', async () => {
    const run = await runMonthlyDepreciation(f.entityId, f.periodos[12], f.userId);
    expect(run).toMatchObject({ processed: 0, errors: [], unposted: { written: 0, errors: [] } });
    expect(await accumulatedInLedger(f, asset)).toBe('15625.0000');
  });
});

describe('the months already run before this change', () => {
  it('the next run writes the tax row of every month the book posted', async () => {
    const g = await crearEntidadHermana(f, 'MNE-885 backfill');
    await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
    const asset = await register(g, 'Synthetic server');
    for (const month of [1, 2, 3]) await runMonthlyDepreciation(g.entityId, g.periodos[month], g.userId);
    // The state develop left: posted book rows and nothing on the tax book.
    await query(
      `DELETE FROM depreciation_schedules ds USING fixed_assets fa
        WHERE fa.id = ds.asset_id AND fa.entity_id = $2 AND ds.asset_id = $1 AND ds.is_posted = false`,
      [asset, g.entityId]
    );
    expect((await rowsOf(g, asset)).filter((r) => r.book === 'tax')).toEqual([]);

    const run = await runMonthlyDepreciation(g.entityId, g.periodos[4], g.userId);
    expect(run).toMatchObject({ processed: 1, errors: [], unposted: { written: 4, errors: [] } });
    const tax = (await rowsOf(g, asset)).filter((r) => r.book === 'tax');
    expect(tax.map((r) => [r.month, r.posted, r.expense])).toEqual([
      [1, false, '1562.5000'],
      [2, false, '1562.5000'],
      [3, false, '1562.5000'],
      [4, false, '1562.5000'],
    ]);
    expect(await accumulatedInLedger(g, asset)).toBe('5208.3300');
  });
});

describe('the tax rate governs: the book row is written and never posted', () => {
  it('January posts 1,562.50 on the tax book and writes 1,302.08 on the book', async () => {
    const h = await crearEntidadHermana(f, 'MNE-885 tax governs');
    const ctx = { tenantId: h.tenantId, entityId: h.entityId };
    await seedPolicies(ctx);
    await resolvePolicy(ctx, 'base_depreciacion', 'tasa_lisr', h.userId);
    const asset = await register(h, 'Synthetic workstation');

    const run = await runMonthlyDepreciation(h.entityId, h.periodos[1], h.userId);
    expect(run).toMatchObject({ processed: 1, errors: [], unposted: { written: 1, errors: [] } });
    expect((await rowsOf(h, asset)).map((r) => [r.book, r.posted, r.entry, r.expense])).toEqual([
      ['book', false, false, '1302.0800'],
      ['tax', true, true, '1562.5000'],
    ]);
    expect(await accumulatedInLedger(h, asset)).toBe('1562.5000');
  });
});
