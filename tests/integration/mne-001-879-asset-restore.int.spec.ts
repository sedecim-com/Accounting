import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { retireAsset } from '../../src/services/assets/asset-retire.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { createJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { AppError } from '../../src/utils/errors.js';

/**
 * MNE-001-879 (#1069), part 2 · `asset restore` undoes an approved disposal:
 * the disposal's entry is reversed and the asset is back in the state it had,
 * in ONE transaction, so an asset is never `disposed` with its cost back on
 * the books, nor in use with its cost off them.
 *
 * THE FIGURES, BY HAND. A van of 300,000.00 at 10 months, bought on
 * 2026-01-08, so depreciation starts on 2026-01-01 (`mes_completo`):
 *
 *   300,000.00 / 10                       = 30,000.00 a month
 *   January to May, five months           = 150,000.00 accumulated (1290)
 *   disposed of on 2026-06-15 (through the month before, the default):
 *     DR 1290 150,000.00 · DR 6330 150,000.00 · CR 1230 300,000.00
 *   the purchase put 300,000.00 in 1230, so after the approval
 *     1230 = 0.00 · 1290 = 0.00 · 6330 = 150,000.00
 *   undone on 2026-07-10, the mirror in July:
 *     DR 1230 300,000.00 · CR 1290 150,000.00 · CR 6330 150,000.00
 *     1230 = 300,000.00 · 1290 = −150,000.00 (credit) · 6330 = 0.00
 *   June and July are owed: July's run posts 30,000.00 (1290 −180,000.00),
 *   June's another 30,000.00, and the card holds 210,000.00.
 *
 * AT THE CENT (MNE-001-862 part 2c, which this branch carries). A press of
 * 10,000.00 at 3 months: the accumulated rounds half-up to the cent and the
 * month is the difference, 3,333.33 · 3,333.34 · 3,333.33. January posted,
 * disposed of on 2026-02-15: DR 1290 3,333.33 · DR 6330 6,666.67 ·
 * CR 1230 10,000.00. Undone on 2026-03-10; February posts 3,333.34, and
 * March, the last month, reads the ledger: 10,000.00 − 6,666.67 = 3,333.33.
 * The life adds up to 10,000.00.
 */

const REASON = 'Total loss in a road accident; no insurance';
const UNDO = 'The insurer paid the repair: the van is back in service';
let f: Fixture;
let sister: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let van: { id: string; asset_number: string };
let vanEntry = '';
let trailer: { id: string; asset_number: string };
let trailerEntry = '';

async function register(name: string, cost = '300000.00', months = 10) {
  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`,
    [f.entityId]
  );
  return crearActivo(
    f.entityId,
    {
      asset_name: name, category_id: transport.rows[0].id, acquisition_date: '2026-01-08',
      acquisition_cost: cost, useful_life_months: months, contabilizacion: 'ya_contabilizado',
    },
    f.userId
  );
}

/** Disposes of it on 2026-06-15 and a person approves the draft; returns the entry. */
async function disposed(asset: { asset_number: string }, on = '2026-06-15'): Promise<{ id: string; entry_number: string }> {
  const d = await disposeAsset(f.entityId, asset.asset_number, on, REASON, f.userId);
  const posted = await approveDraft(ctx, d.draft_id, reviewer);
  return (await query<{ id: string; entry_number: string }>(
    'SELECT id, entry_number FROM journal_entries WHERE id = $1 AND entity_id = $2',
    [posted.entryId, f.entityId]
  )).rows[0];
}

/** The ledger balance of an account, debit less credit, over posted entries. */
const balance = async (code: string): Promise<string> =>
  (await query<{ b: string }>(
    `SELECT COALESCE(SUM(l.debit_amount), 0) - COALESCE(SUM(l.credit_amount), 0) AS b
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
       JOIN accounts a ON a.id = l.account_id AND a.entity_id = je.entity_id
      WHERE je.entity_id = $1 AND a.code = $2`,
    [f.entityId, code]
  )).rows[0].b;
const money = async (code: string) => Number(await balance(code)).toFixed(2);

const card = async (id: string) =>
  (await query(
    `SELECT status, disposal_date::text, disposal_amount::text, disposal_method, gain_loss_amount::text,
            accumulated_depreciation::text AS accumulated
       FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];
const mirrors = async (entryId: string) =>
  (await query<{ n: number }>(
    'SELECT count(*)::int AS n FROM journal_entries WHERE reverses_entry_id = $1 AND entity_id = $2',
    [entryId, f.entityId]
  )).rows[0].n;
const refusal = async (act: Promise<unknown>) => ((await act.catch((e: unknown) => e)) as AppError).messageKey;
const runMonth = (m: number) => runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
const row = async (assetId: string, m: number) =>
  (await query<{ expense: string }>(
    `SELECT ds.depreciation_expense::text AS expense FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id
      WHERE ds.asset_id = $1 AND fa.entity_id = $2 AND ds.fiscal_period_id = $3 AND ds.is_posted`,
    [assetId, f.entityId, f.periodos[m]]
  )).rows.map((r) => r.expense);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-879 asset restore');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  sister = await crearEntidadHermana(f, 'MNE-001-879 restore sister');
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-879', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  van = await register('Synthetic van');
  await createJournalEntry(
    f.entityId, '2026-01-08', JournalEntryType.STANDARD, 'Purchase of the synthetic van',
    [
      { account_id: f.cuentas['1230'], debit_amount: '300000.00', credit_amount: null, description: 'Van' },
      { account_id: f.cuentas['1110'], debit_amount: null, credit_amount: '300000.00', description: 'Bank' },
    ],
    f.userId, { autoPost: true }
  );
  for (const m of [1, 2, 3, 4, 5]) await runMonth(m);
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('asset restore undoes an approved disposal', () => {
  it('ACCEPTANCE: the entry is reversed in July, the cost and the 150,000.00 are back, the loss is gone, and the asset is in use again', async () => {
    const entry = await disposed(van);
    vanEntry = entry.id;
    expect([await money('1230'), await money('1290'), await money('6330')]).toEqual(['0.00', '0.00', '150000.00']);

    const r = await restoreDisposedAsset(f.entityId, van.asset_number, UNDO, f.userId, { date: '2026-07-10' });
    expect(r).toMatchObject({
      asset_number: van.asset_number, status: 'active', disposal_entry: entry.entry_number, date: '2026-07-10',
      owed: ['Periodo 6/2026', 'Periodo 7/2026'],
    });
    expect([await money('1230'), await money('1290'), await money('6330')]).toEqual(['300000.00', '-150000.00', '0.00']);
    expect(await card(van.id)).toEqual({
      status: 'active', disposal_date: null, disposal_amount: null, disposal_method: null, gain_loss_amount: null,
      accumulated: '150000.0000',
    });

    const mirror = (await query(
      `SELECT entry_number, entry_date::text AS date, reverses_entry_id, status,
              (SELECT fp.period_number FROM fiscal_periods fp WHERE fp.id = je.fiscal_period_id) AS period
         FROM journal_entries je WHERE je.reverses_entry_id = $1 AND je.entity_id = $2`,
      [entry.id, f.entityId]
    )).rows;
    expect(mirror).toEqual([{ entry_number: r.reversal_entry, date: '2026-07-10', reverses_entry_id: entry.id, status: 'posted', period: 7 }]);

    const audit = await query(
      `SELECT old_values->>'status' AS was, new_values->>'status' AS now FROM audit_log
        WHERE entity_type = 'fixed_assets' AND entity_id = $1 AND legal_entity_id = $2 AND action = 'update'
        ORDER BY timestamp`,
      [van.id, f.entityId]
    );
    expect(audit.rows).toEqual([{ was: 'active', now: 'disposed' }, { was: 'disposed', now: 'active' }]);
  }, 120_000);

  it("the run takes it again: July's 30,000.00, then June's, and the card holds 210,000.00", async () => {
    expect((await runMonth(7)).processed).toBe(1);
    expect(await row(van.id, 7)).toEqual(['30000.0000']);
    expect(await money('1290')).toBe('-180000.00');
    await runMonth(6);
    expect(await row(van.id, 6)).toEqual(['30000.0000']);
    expect((await card(van.id)).accumulated).toBe('210000.0000');
  }, 120_000);

  it('the undo is done once: a second one is refused by key, and the reversed entry cannot be reversed again', async () => {
    expect(await refusal(restoreDisposedAsset(f.entityId, van.asset_number, UNDO, f.userId, { date: '2026-07-10' })))
      .toEqual({ key: 'error.VALIDATION_ERROR.asset.restore_not_disposed', params: { asset: van.asset_number, status: 'active' } });
    expect(await refusal(reverseJournalEntry(vanEntry, f.userId, { reason: 'Again' }))).toMatchObject({ key: 'error.ALREADY_REVERSED' });
    expect(await mirrors(vanEntry)).toBe(1);
    // And it can be disposed of again, from what is posted now: January to July.
    const again = await disposeAsset(f.entityId, van.asset_number, '2026-08-05', REASON, f.userId);
    expect(again).toMatchObject({ accumulated: '210000.00', book_value: '90000.00' });
  }, 120_000);

  it('at the cent: the retaken run closes the life against the ledger, 3,333.34 in February and 3,333.33 in March', async () => {
    const press = await register('Synthetic press', '10000.00', 3);
    expect((await runMonth(1)).processed).toBe(1);
    expect(await row(press.id, 1)).toEqual(['3333.3300']);
    const draft = await disposeAsset(f.entityId, press.asset_number, '2026-02-15', REASON, f.userId);
    expect(draft).toMatchObject({ cost: '10000.00', accumulated: '3333.33', book_value: '6666.67' });
    const posted = await approveDraft(ctx, draft.draft_id, reviewer);
    const r = await restoreDisposedAsset(f.entityId, press.asset_number, UNDO, f.userId, { date: '2026-03-10' });
    expect(r).toMatchObject({ status: 'active', owed: ['Periodo 2/2026', 'Periodo 3/2026'] });
    expect(await mirrors(posted.entryId)).toBe(1);
    await runMonth(2);
    await runMonth(3);
    expect([await row(press.id, 2), await row(press.id, 3)]).toEqual([['3333.3400'], ['3333.3300']]);
    expect((await card(press.id)).accumulated).toBe('10000.0000');
  }, 120_000);

  it('a closed month the run would take again is refused, named with its state; nothing is written', async () => {
    const truck = await register('Synthetic truck');
    const entry = await disposed(truck);
    // A trailer retired in February and disposed of in June, for the last case.
    trailer = await register('Synthetic trailer');
    await retireAsset(f.entityId, trailer.asset_number, '2026-02-01', 'Parked', f.userId);
    trailerEntry = (await disposed(trailer)).id;
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [f.periodos[6], f.entityId]);
    expect(await refusal(restoreDisposedAsset(f.entityId, truck.asset_number, UNDO, f.userId, { date: '2026-07-10' }))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.restore_period_closed',
      params: { asset: truck.asset_number, periods: 'Periodo 6/2026 (hard_close)' },
    });
    expect((await card(truck.id)).status).toBe('disposed');
    expect(await mirrors(entry.id)).toBe(0);
  }, 120_000);

  it('a date before the disposal or after today is refused by key', async () => {
    const truck = (await query<{ asset_number: string }>(
      `SELECT asset_number FROM fixed_assets WHERE entity_id = $1 AND asset_name = 'Synthetic truck'`, [f.entityId]
    )).rows[0];
    const said = (date: string, today: string) => ({
      key: 'error.VALIDATION_ERROR.asset.restore_date',
      params: { asset: truck.asset_number, date, disposed: '2026-06-15', today },
    });
    const now = new Date('2026-07-20T18:00:00Z');
    expect(await refusal(restoreDisposedAsset(f.entityId, truck.asset_number, UNDO, f.userId, { date: '2026-06-14', now })))
      .toEqual(said('2026-06-14', '2026-07-20'));
    expect(await refusal(restoreDisposedAsset(f.entityId, truck.asset_number, UNDO, f.userId, { date: '2026-07-25', now })))
      .toEqual(said('2026-07-25', '2026-07-20'));
  });

  it('a retired asset comes back retired: the run does not owe it a month, so a closed June does not stop it', async () => {
    const r = await restoreDisposedAsset(f.entityId, trailer.asset_number, UNDO, f.userId, { date: '2026-07-10' });
    expect(r).toMatchObject({ status: 'inactive', owed: [] });
    expect((await card(trailer.id)).status).toBe('inactive');
    expect(await mirrors(trailerEntry)).toBe(1);
  }, 120_000);

  it("another entity's asset answers as a missing one", async () => {
    const err = await restoreDisposedAsset(sister.entityId, van.asset_number, UNDO, sister.userId).catch((e: unknown) => e);
    expect((err as AppError).statusCode).toBe(404);
  });
});
