import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { assetBookDiff } from '../../src/services/assets/asset-book-diff.js';

/**
 * MNE-001-885 part 2 (#1069): `asset book diff --as-of` compares, per asset,
 * the book that governs (its LIVE rows, what the ledger holds) with the one
 * the panel does not post (its unposted rows, written by part 1), over the
 * same months.
 *
 * THE ISSUE'S CASE, BY HAND. Computer equipment of 62,500.00, a book life of
 * 48 months and the LISR rate of 30 % (art. 34 fr. VII), in service on
 * 1 January 2026, whole months:
 *
 *   book · 62,500.00 × 12 / 48 = 15,625.00 in twelve months
 *          (six months: 62,500.00 × 6 / 48 = 7,812.50)
 *   tax  · 62,500.00 × 0.30 / 12 = 1,562.50 a month; 18,750.00 in twelve
 *          (six months: 9,375.00)
 *   difference, tax − book · 3,125.00 (six months: 1,562.50)
 */

let f: Fixture;

async function register(
  on: Fixture,
  name: string,
  lifeMonths = 48
): Promise<{ id: string; number: string }> {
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
      useful_life_months: lifeMonths,
      tax_rate: '0.3000',
      contabilizacion: 'ya_contabilizado',
    },
    on.userId
  );
  return { id: asset.id, number: asset.asset_number };
}

async function runMonths(on: Fixture, months: number[]): Promise<void> {
  for (const month of months) {
    const run = await runMonthlyDepreciation(on.entityId, on.periodos[month], on.userId);
    expect(run.errors).toEqual([]);
  }
}

const ALL_YEAR = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

async function sister(name: string, base?: 'tasa_lisr'): Promise<Fixture> {
  const g = await crearEntidadHermana(f, name);
  const ctx = { tenantId: g.tenantId, entityId: g.entityId };
  await seedPolicies(ctx);
  if (base) await resolvePolicy(ctx, 'base_depreciacion', base, g.userId);
  return g;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-885 book diff');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the book governs', () => {
  let laptops: { id: string; number: string };

  it('as of 31 December: 15,625.00 on the book, 18,750.00 on the tax book, 3,125.00 between them', async () => {
    laptops = await register(f, 'Synthetic laptop fleet');
    await runMonths(f, ALL_YEAR);

    const diff = await assetBookDiff(f.tenantId, f.entityId, '2026-12-31');
    expect(diff).toMatchObject({ as_of: '2026-12-31', governing_book: 'book', locked: [] });
    expect(diff.rows).toEqual([
      {
        asset_id: laptops.id,
        asset_number: laptops.number,
        asset_name: 'Synthetic laptop fleet',
        months: 12,
        book_amount: '15625.00',
        tax_amount: '18750.00',
        difference_amount: '3125.00',
        missing_months: [],
      },
    ]);
    expect(diff.totals).toEqual({ book_amount: '15625.00', tax_amount: '18750.00', difference_amount: '3125.00' });
  });

  it('as of 30 June it reads the first six months only', async () => {
    const diff = await assetBookDiff(f.tenantId, f.entityId, '2026-06-30');
    expect(diff.rows.map((r) => [r.months, r.book_amount, r.tax_amount, r.difference_amount])).toEqual([
      [6, '7812.50', '9375.00', '1562.50'],
    ]);
  });

  it('a month whose book entry was reversed and not run again leaves both books until it runs', async () => {
    const december = await query<{ entry: string }>(
      `SELECT ds.journal_entry_id AS entry FROM depreciation_schedules ds
         JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
        WHERE ds.asset_id = $1 AND ds.fiscal_period_id = $3 AND ds.schedule_type = 'book'`,
      [laptops.id, f.entityId, f.periodos[12]]
    );
    await reverseJournalEntry(december.rows[0].entry, f.userId, {
      reason: 'posted on the wrong cost',
      reversalDate: new Date('2026-12-31T12:00:00'),
    });

    // Book 15,625.00 − 1,302.08 (December at the cent); tax 18,750.00 − 1,562.50.
    const reversed = await assetBookDiff(f.tenantId, f.entityId, '2026-12-31');
    expect(reversed.rows.map((r) => [r.months, r.book_amount, r.tax_amount, r.difference_amount])).toEqual([
      [11, '14322.92', '17187.50', '2864.58'],
    ]);

    await runMonths(f, [12]);
    const rerun = await assetBookDiff(f.tenantId, f.entityId, '2026-12-31');
    expect(rerun.rows.map((r) => [r.months, r.book_amount, r.tax_amount, r.difference_amount])).toEqual([
      [12, '15625.00', '18750.00', '3125.00'],
    ]);
  });
});

describe('the tax rate governs', () => {
  it('the same asset gives the same three figures, the tax book now the posted one', async () => {
    const g = await sister('MNE-885 diff, tax governs', 'tasa_lisr');
    const asset = await register(g, 'Synthetic workstation');
    await runMonths(g, ALL_YEAR);

    const diff = await assetBookDiff(g.tenantId, g.entityId, '2026-12-31');
    expect(diff.governing_book).toBe('tax');
    expect(diff.rows.map((r) => [r.asset_id, r.months, r.book_amount, r.tax_amount, r.difference_amount])).toEqual([
      [asset.id, 12, '15625.00', '18750.00', '3125.00'],
    ]);
  });
});

describe('the months the two books do not share', () => {
  it('past the life of the governing book, the other book keeps counting', async () => {
    // Book: 62,500.00 over 6 months, all of it by June. Tax: 1,562.50 a month
    // for twelve months, the last six with no book row because the book ended.
    const g = await sister('MNE-885 diff, short book life');
    await register(g, 'Synthetic tablets', 6);
    await runMonths(g, ALL_YEAR);

    const diff = await assetBookDiff(g.tenantId, g.entityId, '2026-12-31');
    expect(diff.rows.map((r) => [r.months, r.book_amount, r.tax_amount, r.difference_amount, r.missing_months])).toEqual([
      [12, '62500.00', '18750.00', '-43750.00', []],
    ]);
  });

  it('a month the governing book posted with no row on the other book is named, and the next run fills it', async () => {
    const g = await sister('MNE-885 diff, before part 1');
    const asset = await register(g, 'Synthetic server');
    await runMonths(g, [1, 2, 3]);
    // The state develop left before part 1: posted book rows and nothing on the tax book.
    await query(
      `DELETE FROM depreciation_schedules ds USING fixed_assets fa
        WHERE fa.id = ds.asset_id AND fa.entity_id = $2 AND ds.asset_id = $1 AND ds.is_posted = false`,
      [asset.id, g.entityId]
    );

    const before = await assetBookDiff(g.tenantId, g.entityId, '2026-03-31');
    expect(before.rows.map((r) => [r.months, r.book_amount, r.tax_amount, r.missing_months])).toEqual([
      [3, '3906.25', '0.00', ['2026-01', '2026-02', '2026-03']],
    ]);

    await runMonths(g, [4]);
    const after = await assetBookDiff(g.tenantId, g.entityId, '2026-04-30');
    expect(after.rows.map((r) => [r.months, r.book_amount, r.tax_amount, r.difference_amount, r.missing_months])).toEqual([
      [4, '5208.33', '6250.00', '1041.67', []],
    ]);
  });
});

describe('what it does not compare', () => {
  it('an asset with posted rows on the book the panel no longer posts is named, not compared', async () => {
    const g = await sister('MNE-885 diff, locked');
    const asset = await register(g, 'Synthetic plotter');
    await runMonths(g, [1]);
    await resolvePolicy({ tenantId: g.tenantId, entityId: g.entityId }, 'base_depreciacion', 'tasa_lisr', g.userId);

    const diff = await assetBookDiff(g.tenantId, g.entityId, '2026-12-31');
    expect(diff.governing_book).toBe('tax');
    expect(diff.rows).toEqual([]);
    expect(diff.locked).toEqual([asset.number]);
  });

  it('an asset disposed of by the date is off both books; before it, it is compared', async () => {
    const g = await sister('MNE-885 diff, disposed');
    const asset = await register(g, 'Synthetic scanner');
    await runMonths(g, [1, 2]);
    // A reader's test: the disposal's own flow is proven in mne-001-879.
    await query(
      `UPDATE fixed_assets SET status = 'disposed', disposal_date = '2026-03-15'
        WHERE id = $1 AND entity_id = $2`,
      [asset.id, g.entityId]
    );

    expect((await assetBookDiff(g.tenantId, g.entityId, '2026-03-31')).rows).toEqual([]);
    expect((await assetBookDiff(g.tenantId, g.entityId, '2026-02-28')).rows.map((r) => r.difference_amount)).toEqual([
      '520.83',
    ]);
  });

  it("another entity's assets never appear", async () => {
    const g = await sister('MNE-885 diff, empty sister');
    const diff = await assetBookDiff(g.tenantId, g.entityId, '2026-12-31');
    expect(diff.rows).toEqual([]);
    expect(diff.totals).toEqual({ book_amount: '0.00', tax_amount: '0.00', difference_amount: '0.00' });
  });
});
