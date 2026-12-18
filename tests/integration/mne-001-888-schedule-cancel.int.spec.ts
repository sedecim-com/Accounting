import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Decimal from 'decimal.js';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { registrarPagoAnticipado, revisionDeAmortizacionAlCierre } from '../../src/services/accruals/prepaid-service.js';
import { runMonthlyAmortization, runMonthlyDeferredRevenue } from '../../src/services/accruals/amortization-run.js';
import { cancelSchedule } from '../../src/services/accruals/schedule-cancellation.js';
import { approveDraft, type Reviewer } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-888 (#111) · A PREPAID OR A DEFERRED REVENUE ENDED EARLY
//
// THE FIGURES, BY HAND (full months, the acceptance's case):
//
//   insurance 12,000.00, January to December 2026     1,000.00 a month
//   cancelled on 30 April, January to April run         4,000.00 accrued
//   the draft: DR expense 8,000.00 · CR 1160 8,000.00   1160 left at 0.00
//   before this task every close kept taking 1,000.00 to expense to December
//
//   rent 6,000.00, January to June, refunded on 31 May, five months run
//   the draft: DR bank 1111 1,000.00 · CR 1160 1,000.00; June then runs
//   before the approval, so the draft no longer matches and is refused
//
//   support contract 12,000.00 credited to 2158, January to December,
//   six months recognized (6,000.00), cancelled on 30 June:
//   recognize → DR 2158 6,000.00 · CR revenue 6,000.00   revenue 12,000.00
// ============================================================

const REASON = 'Policy cancelled by the insurer on 30 April';
let f: Fixture;
let sister: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let insurance = '';
let rent = '';
let support = '';

const at = (date: string): Date => new Date(`${date}T00:00:00`);
const refusal = async (act: Promise<unknown>) => ((await act.catch((e: unknown) => e)) as AppError).messageKey?.key;

async function post(date: string, lines: Array<[string, string | null, string | null]>): Promise<void> {
  enterTenant(f.tenantId);
  await createJournalEntry(
    f.entityId, at(date), JournalEntryType.STANDARD, 'MNE-001-888',
    lines.map(([account_id, debit_amount, credit_amount]) => ({ account_id, debit_amount, credit_amount, description: 'x' })),
    f.userId,
    { autoPost: true }
  );
}

/** Debit-positive posted balance of an account. */
async function balance(accountId: string): Promise<string> {
  const r = await query<{ b: string }>(
    `SELECT COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0)::text AS b
       FROM journal_entry_lines jel JOIN journal_entries je ON je.id = jel.journal_entry_id
      WHERE je.entity_id = $1 AND jel.account_id = $2 AND je.status = 'posted'`,
    [f.entityId, accountId]
  );
  return new Decimal(r.rows[0].b).toFixed(2);
}

/** The lines of a pending draft, as `code debit/credit`, sorted. */
async function draftLines(draftId: string): Promise<string[]> {
  const r = await query<{ payload: { lines: Array<{ account_code: string; debit?: number; credit?: number }> } }>(
    `SELECT payload FROM ai_drafts WHERE id = $1 AND entity_id = $2 AND status = 'pending_review'
        AND ai_model = 'mnemosine/schedule-cancellation'`,
    [draftId, f.entityId]
  );
  return r.rows[0].payload.lines.map((l) => `${l.account_code} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`).sort();
}

const status = async (id: string) =>
  (await query<{ status: string }>('SELECT status FROM prepaid_expenses WHERE id = $1 AND entity_id = $2', [id, f.entityId]))
    .rows[0].status;
const code = (accountId: string) => Object.entries(f.cuentas).find(([, id]) => id === accountId)![0];

beforeAll(async () => {
  f = await crearInquilino('MNE-001-888 schedule cancel');
  sister = await crearEntidadHermana(f, 'MNE-001-888 sister');
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  await seedPolicies(scope);
  await resolvePolicy(scope, 'amortizacion_anticipados_convencion', 'meses_completos', f.userId);
  await resolvePolicy(scope, 'deferred_revenue_recognition_convention', 'meses_completos', f.userId);
  enterTenant(f.tenantId);
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-888', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };

  await post('2026-01-01', [[f.roles.gasto_anticipado, '18000.00', null], [f.roles.banco, null, '18000.00']]);
  await post('2026-01-01', [[f.roles.banco, '12000.00', null], [f.roles.ingreso_cobrado_por_anticipado, null, '12000.00']]);
  const schedule = async (kind: 'prepaid_expense' | 'deferred_revenue', description: string, amount: string, end: string) =>
    (await registrarPagoAnticipado({
      entityId: f.entityId, kind, descripcion: description, importe: amount, inicio: '2026-01-01', fin: end, origen: 'manual', createdBy: f.userId,
    })).anticipo.id;
  insurance = await schedule('prepaid_expense', 'Synthetic fleet insurance', '12000', '2026-12-31');
  rent = await schedule('prepaid_expense', 'Synthetic warehouse rent', '6000', '2026-06-30');
  support = await schedule('deferred_revenue', 'Synthetic support contract', '12000', '2026-12-31');
  for (const m of [1, 2, 3, 4]) await runMonthlyAmortization(f.entityId, f.periodos[m], f.userId);
  for (const m of [1, 2, 3, 4, 5, 6]) await runMonthlyDeferredRevenue(f.entityId, f.periodos[m], f.userId);
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('prepaid cancel: the acceptance case', () => {
  it('four months are run: 4,000.00 to expense, 8,000.00 of the insurance left', async () => {
    // rent ran January to April too, at 1,000.00 a month.
    expect(await balance(f.roles.gasto_anticipado)).toBe('10000.00');
  });

  it('refuses a cancellation dated before a month already run, naming its entry', async () => {
    expect(await refusal(cancelSchedule(f.entityId, 'prepaid_expense', insurance, '2026-03-31', REASON, f.userId)))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_months_after');
  });

  it('refuses --remainder on a prepaid, its own account as the refund account, and another entity', async () => {
    expect(await refusal(cancelSchedule(f.entityId, 'prepaid_expense', insurance, '2026-04-30', REASON, f.userId, { disposition: 'return' })))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_disposition_unused');
    expect(await refusal(cancelSchedule(f.entityId, 'prepaid_expense', insurance, '2026-04-30', REASON, f.userId, { refundAccount: code(f.roles.gasto_anticipado) })))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_account_invalid');
    enterTenant(sister.tenantId);
    await expect(cancelSchedule(sister.entityId, 'prepaid_expense', insurance, '2026-04-30', REASON, sister.userId)).rejects.toThrow(/not found/);
    enterTenant(f.tenantId);
  });

  it('a rehearsal leaves no draft and no audit row', async () => {
    const r = await withTransaction(async (client) => {
      const proposed = await cancelSchedule(f.entityId, 'prepaid_expense', insurance, '2026-04-30', REASON, f.userId, { client });
      throw Object.assign(new Error('rollback'), { proposed });
    }).catch((e: { proposed: unknown }) => e.proposed);
    expect(r).toMatchObject({ remainder: '8000.00', accrued: '4000.00' });
    const drafts = await query(`SELECT 1 FROM ai_drafts WHERE entity_id = $1 AND ai_model = 'mnemosine/schedule-cancellation'`, [f.entityId]);
    expect(drafts.rowCount).toBe(0);
  });

  it('leaves a draft for the 8,000.00 left, to expense, with an audit row; nothing posts', async () => {
    const r = await cancelSchedule(f.entityId, 'prepaid_expense', insurance, '2026-04-30', REASON, f.userId);
    expect(r).toMatchObject({ total: '12000.00', accrued: '4000.00', remainder: '8000.00', disposition: 'expense', balance_account: code(f.roles.gasto_anticipado) });
    expect(await draftLines(r.draft_id)).toEqual([`${code(f.roles.gasto)} 8000.00/0.00`, `${code(f.roles.gasto_anticipado)} 0.00/8000.00`].sort());
    const audit = await query<{ reason: string }>(
      `SELECT reason FROM audit_log WHERE legal_entity_id = $1 AND entity_type = 'ai_drafts' AND entity_id = $2 AND action = 'create'`,
      [f.entityId, r.draft_id]
    );
    expect(audit.rows.map((a) => a.reason)).toEqual([REASON]);
    expect(await status(insurance)).toBe('active');
    expect(await balance(f.roles.gasto_anticipado)).toBe('10000.00');
    expect(await refusal(cancelSchedule(f.entityId, 'prepaid_expense', insurance, '2026-04-30', REASON, f.userId)))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_draft_open');

    await approveDraft(ctx, r.draft_id, reviewer);
    expect(await status(insurance)).toBe('cancelled');
    const changed = await query<{ old_values: { status: string }; new_values: { status: string; remainder: string }; reason: string }>(
      `SELECT old_values, new_values, reason FROM audit_log
        WHERE legal_entity_id = $1 AND entity_type = 'prepaid_expenses' AND entity_id = $2 AND action = 'update'`,
      [f.entityId, insurance]
    );
    expect(changed.rows).toHaveLength(1);
    expect(changed.rows[0]).toMatchObject({ old_values: { status: 'active' }, new_values: { status: 'cancelled', remainder: '8000.00' }, reason: REASON });
  });

  it('once approved the run skips it and the close does not ask for it: May to December take nothing more', async () => {
    const expense = await balance(f.roles.gasto);
    const may = await runMonthlyAmortization(f.entityId, f.periodos[5], f.userId);
    // Only the rent runs in May.
    expect(may).toMatchObject({ processed: 1, total: '1000.0000', errors: [] });
    expect(new Decimal(await balance(f.roles.gasto)).minus(expense).toFixed(2)).toBe('1000.00');
    const box = await revisionDeAmortizacionAlCierre(f.entityId, f.periodos[6]);
    expect(box.pendientes.map((p) => p.id)).toEqual([rent]);
    expect(await refusal(cancelSchedule(f.entityId, 'prepaid_expense', insurance, '2026-04-30', REASON, f.userId)))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_already_cancelled');
  });

  it('a refund goes to the account named; a month run after the draft makes it stale', async () => {
    const r = await cancelSchedule(f.entityId, 'prepaid_expense', rent, '2026-05-31', 'Lease rescinded, rent refunded', f.userId, {
      refundAccount: '1111',
    });
    expect(r).toMatchObject({ remainder: '1000.00', disposition: 'refund', account: '1111' });
    expect(await draftLines(r.draft_id)).toEqual(['1111 1000.00/0.00', `${code(f.roles.gasto_anticipado)} 0.00/1000.00`].sort());
    await runMonthlyAmortization(f.entityId, f.periodos[6], f.userId);
    expect(await refusal(approveDraft(ctx, r.draft_id, reviewer))).toBe('error.RESOURCE_ALREADY_EXISTS.accrual_schedule.cancel_draft_stale');
    expect(await status(rent)).not.toBe('cancelled');
  });
});

describe('deferred-revenue cancel: return or recognize is asked, never defaulted', () => {
  it('refuses without --remainder, a return without its account, and a recognize with one', async () => {
    expect(await refusal(cancelSchedule(f.entityId, 'deferred_revenue', support, '2026-06-30', REASON, f.userId)))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_disposition_required');
    expect(await refusal(cancelSchedule(f.entityId, 'deferred_revenue', support, '2026-06-30', REASON, f.userId, { disposition: 'keep' })))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_disposition_invalid');
    expect(await refusal(cancelSchedule(f.entityId, 'deferred_revenue', support, '2026-06-30', REASON, f.userId, { disposition: 'return' })))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_refund_account_required');
    expect(await refusal(cancelSchedule(f.entityId, 'deferred_revenue', support, '2026-06-30', REASON, f.userId, { disposition: 'recognize', refundAccount: '1111' })))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_refund_account_unused');
    expect(await refusal(cancelSchedule(f.entityId, 'deferred_revenue', support, '2026-06-30', REASON, f.userId, { disposition: 'return', refundAccount: code(f.roles.cxp) })))
      .toBe('error.VALIDATION_ERROR.accrual_schedule.cancel_account_invalid');
    // A prepaid's id is not a deferred revenue.
    await expect(cancelSchedule(f.entityId, 'deferred_revenue', rent, '2026-06-30', REASON, f.userId, { disposition: 'recognize' })).rejects.toThrow(/not found/);
  });

  it('recognize: DR 2158 · CR revenue for the 6,000.00 left; approved, the liability is empty and July takes nothing', async () => {
    const r = await cancelSchedule(f.entityId, 'deferred_revenue', support, '2026-06-30', 'Customer ended the contract; no refund due', f.userId, {
      disposition: 'recognize',
    });
    expect(r).toMatchObject({ accrued: '6000.00', remainder: '6000.00', disposition: 'recognize', account: code(f.roles.ingreso) });
    expect(await draftLines(r.draft_id)).toEqual([`${code(f.roles.ingreso_cobrado_por_anticipado)} 6000.00/0.00`, `${code(f.roles.ingreso)} 0.00/6000.00`].sort());
    await approveDraft(ctx, r.draft_id, reviewer);
    expect(await status(support)).toBe('cancelled');
    expect(await balance(f.roles.ingreso_cobrado_por_anticipado)).toBe('0.00');
    expect(await balance(f.roles.ingreso)).toBe('-12000.00');
    expect(await runMonthlyDeferredRevenue(f.entityId, f.periodos[7], f.userId)).toMatchObject({ processed: 0, skipped: 0 });
  });
});
