import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft, createDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { reverseJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { AppError } from '../../src/utils/errors.js';

/**
 * MNE-001-879 (#1069), part 1 · `asset dispose` takes an asset off the books
 * with no proceeds (scrapped, donated, lost): a DRAFT cancels its cost and
 * its accumulated depreciation and books the rest as a loss; once a person
 * approves it the asset is `disposed` and the run skips it.
 *
 * THE FIGURES, BY HAND. Class "Equipo de Transporte", 48 months; bought on
 * 2026-01-08, so depreciation starts on 2026-01-01 (`mes_completo`):
 *
 *   489,000.00 / 48                      = 10,187.50 a month
 *   January to June, six months          = 61,125.00 accumulated
 *   loss with no proceeds   489,000.00 − 61,125.00 = 427,875.00
 *   with July depreciated first (through_disposal_month):
 *     71,312.50 accumulated, 417,687.50 of loss: 10,187.50 lower
 *   January to May, five months          = 50,937.50
 */

const REASON = 'Total loss in a road accident; no insurance';
let f: Fixture;
let sister: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
const assets: Record<'van' | 'truck' | 'trailer', { id: string; asset_number: string }> = {} as never;
let vanDraft = '';

async function register(name: string) {
  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`,
    [f.entityId]
  );
  return crearActivo(
    f.entityId,
    { asset_name: name, category_id: transport.rows[0].id, acquisition_date: '2026-01-08', acquisition_cost: '489000.00', contabilizacion: 'ya_contabilizado' },
    f.userId
  );
}

/** The lines of a draft, as `code debit/credit`, by code. */
async function draftLines(draftId: string): Promise<string[]> {
  const r = await query<{ payload: { lines: Array<{ account_code: string; debit?: number; credit?: number }> } }>(
    `SELECT payload FROM ai_drafts WHERE id = $1 AND entity_id = $2 AND status = 'pending_review'
        AND ai_model = 'mnemosine/asset-disposal'`,
    [draftId, f.entityId]
  );
  return r.rows[0].payload.lines
    .map((l) => `${l.account_code} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`)
    .sort();
}

const card = async (id: string) =>
  (await query(
    `SELECT status, disposal_date::text, disposal_amount::text, disposal_method, gain_loss_amount::text
       FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];
const refusal = async (act: Promise<unknown>) => ((await act.catch((e: unknown) => e)) as AppError).messageKey;
const runMonth = (m: number) => runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-879 asset dispose', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  sister = await crearEntidadHermana(f, 'MNE-001-879 sister');
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-879', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  assets.van = await register('Synthetic van');
  assets.truck = await register('Synthetic truck');
  assets.trailer = await register('Synthetic trailer');
  for (const m of [1, 2, 3, 4, 5]) await runMonth(m);
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('asset dispose with no proceeds (default: through the previous month)', () => {
  it('a draft taken before June runs is refused at approval once June posts: the figures it holds are stale', async () => {
    const d = await disposeAsset(f.entityId, assets.trailer.asset_number, '2026-06-10', REASON, f.userId);
    expect(await draftLines(d.draft_id)).toEqual(['1230 0.00/489000.00', '1290 50937.50/0.00', '6330 438062.50/0.00']);
    await runMonth(6);
    expect(await refusal(approveDraft(ctx, d.draft_id, reviewer))).toMatchObject({ key: 'error.RESOURCE_ALREADY_EXISTS.asset.dispose_draft_stale' });
    expect((await card(assets.trailer.id)).status).toBe('active');
  }, 120_000);

  it('ACCEPTANCE: the draft cancels the cost and the 61,125.00 accumulated and books 427,875.00 of loss; nothing posts', async () => {
    const d = await disposeAsset(f.entityId, assets.van.asset_number, '2026-07-20', REASON, f.userId);
    vanDraft = d.draft_id;
    expect(d).toMatchObject({ accumulated: '61125.00', book_value: '427875.00', through: '2026-06-30', unposted: [] });
    expect(await draftLines(d.draft_id)).toEqual(['1230 0.00/489000.00', '1290 61125.00/0.00', '6330 427875.00/0.00']);
    expect((await card(assets.van.id)).status).toBe('active');
    expect(await refusal(disposeAsset(f.entityId, assets.van.asset_number, '2026-07-21', REASON, f.userId)))
      .toMatchObject({ key: 'error.VALIDATION_ERROR.asset.dispose_draft_open' });

    // A person approves it: the asset leaves the register, in the same transaction.
    await approveDraft(ctx, d.draft_id, reviewer);
    expect(await card(assets.van.id)).toEqual({
      status: 'disposed', disposal_date: '2026-07-20', disposal_amount: '0.0000', disposal_method: 'no_proceeds', gain_loss_amount: '-427875.0000',
    });
    const audit = await query(
      `SELECT action, new_values->>'status' AS status FROM audit_log
        WHERE entity_type = 'fixed_assets' AND entity_id = $1 AND legal_entity_id = $2 AND action = 'update'`,
      [assets.van.id, f.entityId]
    );
    expect(audit.rows).toEqual([{ action: 'update', status: 'disposed' }]);
  }, 120_000);

  it('the run skips the disposed asset, and the close box names it', async () => {
    const july = await runMonth(7);
    expect(july.processed).toBe(2);
    const posted = await query(
      `SELECT count(*)::int AS n FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id
        WHERE ds.asset_id = $1 AND fa.entity_id = $2 AND ds.fiscal_period_id = $3`,
      [assets.van.id, f.entityId, f.periodos[7]]
    );
    expect(posted.rows[0].n).toBe(0);
    const box = (await getPeriodCloseStatus(f.periodos[7], f.entityId)).checklist.find((i) => i.codigo === 'depreciation-posted')!;
    expect(box.details).toContain(`1 asset(s) disposed: ${assets.van.asset_number}`);
    expect(await refusal(disposeAsset(f.entityId, assets.van.asset_number, '2026-07-20', REASON, f.userId)))
      .toMatchObject({ key: 'error.VALIDATION_ERROR.asset.dispose_already_disposed' });
  }, 120_000);

  it('its entry can be neither reversed nor voided until the undo is built: refused by key, nothing written', async () => {
    const entry = (await query<{ id: string; entry_number: string }>(
      `SELECT je.id, je.entry_number FROM ai_drafts d JOIN journal_entries je ON je.id = d.journal_entry_id
        WHERE d.id = $1 AND d.entity_id = $2 AND je.entity_id = $2`,
      [vanDraft, f.entityId]
    )).rows[0];
    const said = { key: 'error.ASSET_DISPOSAL_NOT_REVERSIBLE', params: { entry: entry.entry_number, asset: assets.van.asset_number } };
    expect(await refusal(reverseJournalEntry(entry.id, f.userId, { reason: 'Sold, not scrapped' }))).toEqual(said);
    expect(await refusal(voidJournalEntry(entry.id, f.userId, 'Sold, not scrapped'))).toEqual(said);
    const after = await query<{ reversed: string | null; mirrors: number }>(
      `SELECT reversed_by_entry_id AS reversed,
              (SELECT count(*)::int FROM journal_entries m WHERE m.reverses_entry_id = je.id AND m.entity_id = $2) AS mirrors
         FROM journal_entries je WHERE je.id = $1 AND je.entity_id = $2`,
      [entry.id, f.entityId]
    );
    expect(after.rows[0]).toEqual({ reversed: null, mirrors: 0 });
    expect((await card(assets.van.id)).status).toBe('disposed');

    // Any other approved draft's entry still reverses.
    const other = await createDraft(ctx, {
      payload: { entry_date: '2026-07-20', description: 'An ordinary draft', lines: [
        { account_code: '6140', debit: 100 }, { account_code: '1290', credit: 100 },
      ] },
      confidence: 1, reasoning: 'test', model: 'test-model',
    });
    const posted = await approveDraft(ctx, other.id, reviewer);
    await expect(reverseJournalEntry(posted.entryId, f.userId, { reason: 'Test' })).resolves.toMatchObject({ reverses_entry_id: posted.entryId });
  });

  it('a month already depreciated past the disposal date is refused, naming its entry', async () => {
    const key = await refusal(disposeAsset(f.entityId, assets.truck.asset_number, '2026-07-20', REASON, f.userId));
    expect(key).toMatchObject({ key: 'error.VALIDATION_ERROR.asset.dispose_months_after' });
    const july = (await query<{ n: string }>(
      `SELECT je.entry_number AS n FROM depreciation_schedules ds JOIN journal_entries je ON je.id = ds.journal_entry_id
        WHERE ds.asset_id = $1 AND je.entity_id = $2 AND ds.fiscal_period_id = $3`,
      [assets.truck.id, f.entityId, f.periodos[7]]
    )).rows[0].n;
    expect((key as unknown as { params: { months: string } }).params.months).toBe(`Periodo 7/2026 (${july})`);
  });

  it("another entity's asset answers as a missing one", async () => {
    const err = await disposeAsset(sister.entityId, assets.truck.asset_number, '2026-07-20', REASON, sister.userId).catch((e: unknown) => e);
    expect((err as AppError).statusCode).toBe(404);
  });
});

describe('through_disposal_month: the month of the disposal is depreciated first', () => {
  it('with July posted the loss is 10,187.50 lower: 71,312.50 accumulated, 417,687.50 of loss', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'asset_disposal_month_depreciation', 'through_disposal_month', 'test@mnemosine');
    const d = await disposeAsset(f.entityId, assets.truck.asset_number, '2026-07-20', REASON, f.userId);
    expect(d).toMatchObject({ accumulated: '71312.50', book_value: '417687.50', through: '2026-07-31' });
    expect(await draftLines(d.draft_id)).toEqual(['1230 0.00/489000.00', '1290 71312.50/0.00', '6330 417687.50/0.00']);
  });

  it('with the month of the disposal not yet posted it is refused, naming the command that posts it', async () => {
    expect(await refusal(disposeAsset(f.entityId, assets.trailer.asset_number, '2026-08-05', REASON, f.userId)))
      .toMatchObject({ key: 'error.VALIDATION_ERROR.asset.dispose_month_unposted' });
  });
});
