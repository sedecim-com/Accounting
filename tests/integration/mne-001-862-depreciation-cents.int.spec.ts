import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { insertLegacyPostedEntry } from './helpers/legacy-entry.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { refreshAssetCard, runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { approveDraft, type Reviewer } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * MNE-001-862 (#1066), part 2c · The monthly depreciation posts cents, the
 * last month closes the life against what was POSTED, and a disposal cancels
 * the accumulated depreciation at the cent.
 *
 * THE FIGURES, BY HAND.
 *
 *   A · 10,000.00 over 36 months from January: 277.7777… a month. Cumulative
 *       figures at the cent, 277.78 · 555.56 · 833.33 · 1,111.11, so January
 *       to April post 277.78, 277.78, 277.77, 277.78; after March the card
 *       holds 833.33 and the book value is 9,166.67.
 *   L · 1,000.00 over 3 months from April, whose April was posted before this
 *       part at 333.3333. May is 666.67 − 333.33 = 333.34; June closes against
 *       the ledger: 1,000.00 − 333.3333 − 333.34 = 333.3267, cut down to
 *       333.32. 999.9933 posted; 0.0067 stays for MNE-001-863. Disposed in
 *       July: 999.9933 read at the cent is 999.99, so 1,000.00 leaves the asset,
 *       999.99 the accumulated depreciation, and 0.01 is the loss.
 *   X · 1,200.00 over 3 months from 16 January, by days: 400 × 16/31 =
 *       206.4516 → 206.45. The panel then says whole months: February 400.00,
 *       and March, the last, 1,200.00 − 206.45 − 400.00 = 593.55.
 *   Y · the same asset the other way round: January whole, 400.00; then by
 *       days, February 606.45 − 206.45 = 400.00, March 400.00, and the April
 *       of its tail would be 193.55 but the base is spent: nothing posts.
 */

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let A = '';
let L = { id: '', number: '' };

async function register(on: Fixture, name: string, cost: string, months: number, start: string) {
  enterTenant(on.tenantId);
  const computers = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Cómputo'`,
    [on.entityId]
  );
  return crearActivo(
    on.entityId,
    {
      asset_name: name,
      category_id: computers.rows[0].id,
      acquisition_date: start,
      depreciation_start_date: start,
      acquisition_cost: cost,
      useful_life_months: months,
      contabilizacion: 'ya_contabilizado',
    },
    on.userId
  );
}

const run = async (on: Fixture, month: number) => {
  const r = await runMonthlyDepreciation(on.entityId, on.periodos[month], on.userId);
  expect(r.errors).toEqual([]);
  return r;
};

/** What each month of an asset posted, in order. */
async function months(on: Fixture, assetId: string): Promise<string[]> {
  const r = await query<{ expense: string }>(
    `SELECT ds.depreciation_expense::text AS expense
       FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
      WHERE ds.asset_id = $1 AND ds.is_posted ORDER BY ds.depreciation_date`,
    [assetId, on.entityId]
  );
  return r.rows.map((x) => x.expense);
}

async function card(on: Fixture, assetId: string) {
  const r = await query<{ accumulated: string; book_value: string }>(
    `SELECT accumulated_depreciation::text AS accumulated, current_book_value::text AS book_value
       FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
    [assetId, on.entityId]
  );
  return r.rows[0];
}

/** Depreciation lines of the entity finer than a cent. */
async function finerLines(on: Fixture): Promise<number> {
  const r = await query<{ n: string }>(
    `SELECT count(*)::text AS n
       FROM journal_entry_lines jel JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.entity_id = $1
      WHERE je.source_type = 'depreciation' AND je.description NOT LIKE 'Legacy%'
        AND (COALESCE(jel.debit_amount, 0) <> round(COALESCE(jel.debit_amount, 0), 2)
          OR COALESCE(jel.credit_amount, 0) <> round(COALESCE(jel.credit_amount, 0), 2))`,
    [on.entityId]
  );
  return Number(r.rows[0].n);
}

/** April of L, posted as the engine did before this part: 333.3333. */
async function legacyApril(assetId: string): Promise<void> {
  const accounts = await query<{ expense: string; accumulated: string }>(
    `SELECT depreciation_expense_account_id AS expense, accumulated_depreciation_account_id AS accumulated
       FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
    [assetId, f.entityId]
  );
  const { expense, accumulated } = accounts.rows[0];
  await withTransaction(async (client) => {
    // The engine refuses this line now (part 2g): it is written as it was posted then.
    const je = await insertLegacyPostedEntry({
      entityId: f.entityId, date: '2026-04-30', entryType: JournalEntryType.AUTO_DEPRECIATION,
      description: 'Legacy depreciation April',
      lines: [
        { account_id: expense, debit_amount: '333.3333', credit_amount: null, description: 'Depreciation' },
        { account_id: accumulated, debit_amount: null, credit_amount: '333.3333', description: 'Accumulated Depreciation' },
      ],
      userId: f.userId, sourceType: 'depreciation', sourceId: assetId, client,
    });
    await client.query(
      `INSERT INTO depreciation_schedules (asset_id, fiscal_period_id, depreciation_date, depreciation_expense,
         accumulated_depreciation, book_value, schedule_type, is_posted, journal_entry_id, calculation_metadata)
       VALUES ($1, $2, '2026-04-30', 333.3333, 333.3333, 666.6667, 'book', true, $3, '{}'::jsonb)`,
      [assetId, f.periodos[4], je.id]
    );
    expect(await refreshAssetCard(client, f.entityId, assetId)).toBe(1);
  });
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-862 depreciation cents');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-862', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  A = (await register(f, 'Synthetic workstation', '10000.00', 36, '2026-01-01')).id;
  const l = await register(f, 'Synthetic scanner', '1000.00', 3, '2026-04-01');
  L = { id: l.id, number: l.asset_number };
  await legacyApril(L.id);
  for (const m of [1, 2, 3]) await run(f, m);
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the monthly run posts cents', () => {
  it('10,000.00 over 36 months posts 277.78, 277.78, 277.77, and every line is in cents', async () => {
    expect(await months(f, A)).toEqual(['277.7800', '277.7800', '277.7700']);
    expect(await finerLines(f)).toBe(0);
  });

  it('the row and the card say what the ledger holds: 833.33 and 9,166.67', async () => {
    const row = await query<{ accumulated: string; book_value: string }>(
      `SELECT ds.accumulated_depreciation::text AS accumulated, ds.book_value::text AS book_value
         FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $2
        WHERE ds.asset_id = $1 AND ds.fiscal_period_id = $3 AND ds.is_posted`,
      [A, f.entityId, f.periodos[3]]
    );
    expect(row.rows).toEqual([{ accumulated: '833.3300', book_value: '9166.6700' }]);
    expect(await card(f, A)).toEqual({ accumulated: '833.3300', book_value: '9166.6700' });
  });

  it('the plan of April says the same as the run will: 277.78, 1,111.11, 8,888.89', async () => {
    const plan = await planDeDepreciacion(f.entityId, f.periodos[4]);
    expect(plan.renglones.map((r) => [r.asset_id, r.depreciacion, r.acumulada, r.valor_en_libros])).toEqual([
      [A, '277.7800', '1111.1100', '8888.8900'],
    ]);
    expect(plan.omitidos.map((o) => [o.asset_id, o.motivo])).toEqual([[L.id, 'ya_corrido']]);
  });
});

describe('an asset begun at four decimals closes against the ledger', () => {
  it('May posts 333.34 and June 333.32: 999.9933 in all, and 0.0067 stays', async () => {
    for (const m of [4, 5, 6]) await run(f, m);
    expect(await months(f, L.id)).toEqual(['333.3333', '333.3400', '333.3200']);
    expect(await card(f, L.id)).toEqual({ accumulated: '999.9933', book_value: '0.0067' });
    expect(await finerLines(f)).toBe(0);
  });

  it('its disposal cancels 999.99 of accumulated depreciation and books 0.01 of loss, in cents', async () => {
    const d = await disposeAsset(f.entityId, L.number, '2026-07-10', 'Synthetic scrap', f.userId);
    expect(d).toMatchObject({ cost: '1000.00', accumulated: '999.99', book_value: '0.01' });
    const draft = await query<{ lines: Array<{ account_code: string; debit?: number; credit?: number }> }>(
      `SELECT payload->'lines' AS lines FROM ai_drafts WHERE id = $1 AND entity_id = $2`,
      [d.draft_id, f.entityId]
    );
    const codes = await query<{ asset: string; accumulated: string }>(
      `SELECT (SELECT code FROM accounts WHERE id = fa.asset_account_id AND entity_id = fa.entity_id) AS asset,
              (SELECT code FROM accounts WHERE id = fa.accumulated_depreciation_account_id AND entity_id = fa.entity_id) AS accumulated
         FROM fixed_assets fa WHERE fa.id = $1 AND fa.entity_id = $2`,
      [L.id, f.entityId]
    );
    const { asset, accumulated } = codes.rows[0];
    expect(draft.rows[0].lines.map((l) => [l.account_code, l.debit ?? 0, l.credit ?? 0])).toEqual([
      [asset, 0, 1000],
      [accumulated, 999.99, 0],
      ['6330', 0.01, 0],
    ]);

    await approveDraft(ctx, d.draft_id, reviewer);
    const disposed = await query<{ status: string; gain_loss: string }>(
      `SELECT status, gain_loss_amount::text AS gain_loss FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
      [L.id, f.entityId]
    );
    expect(disposed.rows[0]).toEqual({ status: 'disposed', gain_loss: '-0.0100' });
  }, 120_000);
});

describe('the last month reads what was posted when the panel changed the first month', () => {
  /** The panel's answer changes as an accountant changes it: reopened, then defined. */
  async function answer(on: Fixture, value: 'mes_completo' | 'proporcional_dias'): Promise<void> {
    await reopenPolicy({ tenantId: on.tenantId, entityId: on.entityId }, 'convencion_primer_mes', 'it@example.test');
    await resolvePolicy({ tenantId: on.tenantId, entityId: on.entityId }, 'convencion_primer_mes', value, on.userId);
  }

  async function sister(name: string, first: 'mes_completo' | 'proporcional_dias'): Promise<{ on: Fixture; id: string }> {
    const on = await crearEntidadHermana(f, name);
    await seedPolicies({ tenantId: on.tenantId, entityId: on.entityId });
    await resolvePolicy({ tenantId: on.tenantId, entityId: on.entityId }, 'convencion_primer_mes', first, on.userId);
    const asset = await register(on, 'Synthetic printer', '1200.00', 3, '2026-01-16');
    return { on, id: asset.id };
  }

  it('by days first (206.45), then whole months: February 400.00 and March 593.55, the life is 1,200.00', async () => {
    const { on, id } = await sister('MNE-001-862 days first', 'proporcional_dias');
    await run(on, 1);
    await answer(on, 'mes_completo');
    for (const m of [2, 3, 4]) await run(on, m);
    expect(await months(on, id)).toEqual(['206.4500', '400.0000', '593.5500']);
    expect(await card(on, id)).toEqual({ accumulated: '1200.0000', book_value: '0.0000' });
  }, 120_000);

  it('whole months first (400.00), then by days: the tail posts nothing and the life is 1,200.00', async () => {
    const { on, id } = await sister('MNE-001-862 whole first', 'mes_completo');
    await run(on, 1);
    await answer(on, 'proporcional_dias');
    for (const m of [2, 3, 4]) await run(on, m);
    expect(await months(on, id)).toEqual(['400.0000', '400.0000', '400.0000']);
    expect(await card(on, id)).toEqual({ accumulated: '1200.0000', book_value: '0.0000' });
  }, 120_000);
});
