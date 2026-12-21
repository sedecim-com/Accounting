import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft, canonicalDraftHash, type DraftPayload, type Reviewer } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { AppError } from '../../src/utils/errors.js';

/**
 * MNE-001-879 (#1069), part 3 · `asset dispose --proceeds --proceeds-account`
 * records the SALE of an asset: the same draft cancels its cost and its
 * accumulated depreciation, charges what was received to the account the
 * person names, and books the difference with the book value as a gain
 * (role `utilidad_venta_activo`, 4330) or a loss (`perdida_baja_activo`, 6330).
 * Nothing posts until a person approves it; `asset restore` undoes a sale as
 * it undoes any disposal, reversing the whole entry.
 *
 * THE FIGURES, BY HAND. Bought on 2026-01-08, depreciation from 2026-01-01.
 *
 *   The acceptance's van: 489,000.00 at 48 months = 10,187.50 a month.
 *     January to June posted = 61,125.00; book value 427,875.00.
 *     Sold on 2026-07-20 for 400,000.00: 400,000.00 − 427,875.00 = −27,875.00
 *     DR 1111 400,000.00 · DR 1290 61,125.00 · DR 6330 27,875.00 · CR 1230 489,000.00
 *
 *   A van of 300,000.00 at 10 months = 30,000.00 a month.
 *     January to May posted = 150,000.00; book value 150,000.00.
 *     Sold on 2026-06-15 for 180,000.00 (its VAT is not in this entry):
 *     180,000.00 − 150,000.00 = +30,000.00
 *     DR 1111 180,000.00 · DR 1290 150,000.00 · CR 1230 300,000.00 · CR 4330 30,000.00
 *
 *   The same at 150,000.00: no gain and no loss, no fourth line.
 *     DR 1111 150,000.00 · DR 1290 150,000.00 · CR 1230 300,000.00
 *
 *   A spare 489,000.00 van, January to June posted, sold on 2026-07-20 for
 *   500,000.00: 500,000.00 − 427,875.00 = +72,125.00 of gain.
 */

const SOLD = 'Sold to a synthetic buyer';
const UNDO = 'The buyer backed out before delivery';
let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
type Asset = { id: string; asset_number: string };
let acceptance: Asset;
let gain: Asset;
let even: Asset;
let spare: Asset;

async function register(name: string, cost: string, months?: number): Promise<Asset> {
  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`,
    [f.entityId]
  );
  return crearActivo(
    f.entityId,
    {
      asset_name: name, category_id: transport.rows[0].id, acquisition_date: '2026-01-08', acquisition_cost: cost,
      ...(months ? { useful_life_months: months } : {}), contabilizacion: 'ya_contabilizado',
    },
    f.userId
  );
}

/** The stored payload of a pending disposal draft. */
async function stored(draftId: string): Promise<DraftPayload> {
  return (await query<{ payload: DraftPayload }>(
    `SELECT payload FROM ai_drafts WHERE id = $1 AND entity_id = $2 AND status = 'pending_review'
        AND ai_model = 'mnemosine/asset-disposal'`,
    [draftId, f.entityId]
  )).rows[0].payload;
}
/** The lines of a draft, as `code debit/credit`, by code. */
const draftLines = async (draftId: string): Promise<string[]> =>
  (await stored(draftId)).lines
    .map((l) => `${l.account_code} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`)
    .sort();

/** The ledger balance of an account, debit less credit, over posted entries. */
const money = async (code: string): Promise<string> =>
  Number((await query<{ b: string }>(
    `SELECT COALESCE(SUM(l.debit_amount), 0) - COALESCE(SUM(l.credit_amount), 0) AS b
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
       JOIN accounts a ON a.id = l.account_id AND a.entity_id = je.entity_id
      WHERE je.entity_id = $1 AND a.code = $2`,
    [f.entityId, code]
  )).rows[0].b).toFixed(2);
const card = async (id: string) =>
  (await query(
    `SELECT status, disposal_date::text, disposal_amount::text, disposal_method, gain_loss_amount::text
       FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];
const drafts = async () =>
  (await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ai_drafts WHERE entity_id = $1 AND ai_model = 'mnemosine/asset-disposal'`,
    [f.entityId]
  )).rows[0].n;
const refusal = async (act: Promise<unknown>) => ((await act.catch((e: unknown) => e)) as AppError).messageKey;
const runMonth = (m: number) => runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
const sell = (a: Asset, on: string, proceeds: string, proceedsAccount = '1111') =>
  // Decision review #1505: on Mexican books a sale by proceeds declares its VAT treatment; a van's CFDI is still to come.
  disposeAsset(f.entityId, a.asset_number, on, SOLD, f.userId, { proceeds, proceedsAccount, vatTreatment: 'cfdi_to_follow' });

beforeAll(async () => {
  f = await crearInquilino('MNE-001-879 asset sale');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-879 sale', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  acceptance = await register('Synthetic van of the acceptance', '489000.00');
  gain = await register('Synthetic van sold at a gain', '300000.00', 10);
  even = await register('Synthetic van sold at book value', '300000.00', 10);
  spare = await register('Synthetic spare van', '489000.00');
  for (const m of [1, 2, 3, 4, 5]) await runMonth(m);
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('asset dispose --proceeds: the sale of an asset, as a draft', () => {
  it('a gain: 180,000.00 for a book value of 150,000.00 credits 30,000.00 to 4330; approved, the card says sale', async () => {
    const d = await sell(gain, '2026-06-15', '180000.0000');
    expect(d).toMatchObject({
      cost: '300000.00', accumulated: '150000.00', book_value: '150000.00', proceeds: '180000.00',
      proceeds_account: '1111', gain_loss: '30000.00', through: '2026-05-31',
    });
    expect(await draftLines(d.draft_id)).toEqual(['1111 180000.00/0.00', '1230 0.00/300000.00', '1290 150000.00/0.00', '4330 0.00/30000.00']);
    expect(await card(gain.id)).toMatchObject({ status: 'active', disposal_amount: null });

    await approveDraft(ctx, d.draft_id, reviewer);
    expect(await card(gain.id)).toEqual({
      status: 'disposed', disposal_date: '2026-06-15', disposal_amount: '180000.0000', disposal_method: 'sale', gain_loss_amount: '30000.0000',
    });
    expect([await money('1111'), await money('4330')]).toEqual(['180000.00', '-30000.00']);
    const audit = await query(
      `SELECT new_values FROM audit_log
        WHERE entity_type = 'fixed_assets' AND entity_id = $1 AND legal_entity_id = $2 AND action = 'update'`,
      [gain.id, f.entityId]
    );
    expect(audit.rows).toEqual([{ new_values: {
      status: 'disposed', disposal_date: '2026-06-15', disposal_amount: '180000.0000', disposal_method: 'sale', gain_loss_amount: '30000.0000',
    } }]);
  }, 120_000);

  it('neither gain nor loss: sold at its book value, the draft has no fourth line', async () => {
    const d = await sell(even, '2026-06-15', '150000.00');
    expect(d).toMatchObject({ book_value: '150000.00', proceeds: '150000.00', gain_loss: '0.00' });
    expect(await draftLines(d.draft_id)).toEqual(['1111 150000.00/0.00', '1230 0.00/300000.00', '1290 150000.00/0.00']);
    await approveDraft(ctx, d.draft_id, reviewer);
    expect(await card(even.id)).toMatchObject({ disposal_amount: '150000.0000', disposal_method: 'sale', gain_loss_amount: '0.0000' });
  }, 120_000);

  it('asset restore undoes a sale whole: the proceeds and the gain go back with the cost, and the card is cleared', async () => {
    const r = await restoreDisposedAsset(f.entityId, gain.asset_number, UNDO, f.userId, { date: '2026-07-10' });
    expect(r).toMatchObject({ status: 'active', proceeds: '180000.00', owed: ['Periodo 6/2026', 'Periodo 7/2026'] });
    // 1111 keeps the 150,000.00 of the sale at book value; the 180,000.00 went back.
    expect([await money('1111'), await money('4330')]).toEqual(['150000.00', '0.00']);
    expect(await card(gain.id)).toEqual({
      status: 'active', disposal_date: null, disposal_amount: null, disposal_method: null, gain_loss_amount: null,
    });
  }, 120_000);

  it('ACCEPTANCE: sold for 400,000.00 after six months, the draft books 27,875.00 of loss; approved, the asset is disposed', async () => {
    await runMonth(6);
    const d = await sell(acceptance, '2026-07-20', '400000.00');
    expect(d).toMatchObject({
      cost: '489000.00', accumulated: '61125.00', book_value: '427875.00', proceeds: '400000.00', gain_loss: '-27875.00', unposted: [],
    });
    expect(await draftLines(d.draft_id)).toEqual(['1111 400000.00/0.00', '1230 0.00/489000.00', '1290 61125.00/0.00', '6330 27875.00/0.00']);
    await approveDraft(ctx, d.draft_id, reviewer);
    expect(await card(acceptance.id)).toEqual({
      status: 'disposed', disposal_date: '2026-07-20', disposal_amount: '400000.0000', disposal_method: 'sale', gain_loss_amount: '-27875.0000',
    });
    expect([await money('1111'), await money('6330')]).toEqual(['550000.00', '27875.00']);
  }, 120_000);
});

describe('the refusals of a sale, by key, writing nothing', () => {
  it('an account of the proceeds that is not an active detail asset account of the entity, or is the asset\'s own', async () => {
    const before = await drafts();
    for (const account of ['9999', '1230', '1290', '4100']) {
      expect(await refusal(sell(spare, '2026-07-20', '500000.00', account)), account).toEqual({
        key: 'error.VALIDATION_ERROR.asset.dispose_proceeds_account_invalid', params: { asset: spare.asset_number, account },
      });
    }
    expect(await refusal(sell(spare, '2026-07-20', '500000.00', '1120'))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.dispose_proceeds_account_receivables', params: { asset: spare.asset_number, account: '1120' },
    });
    expect(await drafts()).toBe(before);
  });

  it('proceeds of nothing, or below the cent', async () => {
    for (const proceeds of ['0.00', '100000.005']) {
      expect(await refusal(sell(spare, '2026-07-20', proceeds)), proceeds).toEqual({
        key: 'error.VALIDATION_ERROR.asset.dispose_proceeds_invalid', params: { asset: spare.asset_number, proceeds },
      });
    }
  });

  it('a gain with no account mapped to utilidad_venta_activo', async () => {
    const said = await withTransaction(async (client) => {
      await client.query(`DELETE FROM account_roles WHERE entity_id = $1 AND role = 'utilidad_venta_activo'`, [f.entityId]);
      const key = await refusal(disposeAsset(f.entityId, spare.asset_number, '2026-07-20', SOLD, f.userId, {
        proceeds: '500000.00', proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow', client,
      }));
      // Thrown so the transaction rolls back and the role comes back.
      throw Object.assign(new Error('rollback'), { key });
    }).catch((e: { key?: unknown }) => e.key);
    expect(said).toEqual({ key: 'error.VALIDATION_ERROR.asset.dispose_no_gain_account', params: { asset: spare.asset_number, role: 'utilidad_venta_activo' } });
  });

  it('an approval whose correction moves or changes the proceeds is refused, and the asset stays in use', async () => {
    const d = await sell(spare, '2026-07-20', '500000.00');
    expect(d).toMatchObject({ book_value: '427875.00', gain_loss: '72125.00' });
    expect(await draftLines(d.draft_id)).toEqual(['1111 500000.00/0.00', '1230 0.00/489000.00', '1290 61125.00/0.00', '4330 0.00/72125.00']);
    const payload = await stored(d.draft_id);
    const moved = { ...payload, lines: payload.lines.map((l) => (l.account_code === '1111' ? { ...l, account_code: '1112' } : l)) };
    expect(await refusal(approveDraft(ctx, d.draft_id, reviewer, 'Moved', undefined, { payload: moved, basedOnHash: canonicalDraftHash(payload) })))
      .toEqual({ key: 'error.VALIDATION_ERROR.asset.dispose_proceeds_changed', params: { asset: spare.asset_number, proceeds: '500000.00', account: '1111' } });
    expect((await card(spare.id)).status).toBe('active');
  }, 120_000);
});
