import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import type { BenefitPaymentCensus, BenefitPaymentFinding } from '../../src/services/payroll/common/benefit-payment-census.js';

const { census } = vi.hoisted(() => ({ census: { findings: [] as unknown[] } }));
vi.mock('../../src/services/payroll/common/benefit-payment-census.js', async (original) => ({
  ...(await original<typeof import('../../src/services/payroll/common/benefit-payment-census.js')>()),
  censusBenefitPayments: (scope: { entityId: string }): Promise<BenefitPaymentCensus> =>
    Promise.resolve({ entityId: scope.entityId, findings: census.findings as BenefitPaymentFinding[], provisions: [] }),
}));

import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { ensureFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { createDraft } from '../../src/ai/draft-service.js';
import {
  BENEFIT_CORRECTION_PERIOD_POLICY, BENEFIT_CORRECTION_PRODUCER, draftBenefitCorrection, planBenefitCorrection,
} from '../../src/services/payroll/common/benefit-payment-correction.js';
import { t } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-1300 (#1530) · The correction is dated in the fiscal year it corrects, or not drafted.
//
// 2026 is sealed: its period 13 is hard-closed while December is still open. The census names
// two payments of aguinaldo, 10,000.00 of 15 December 2026 and 4,000.00 of 15 January 2027.
// The first is of a closed year. The second is of 2027, open, and on 31 December 2026 the
// entity's day is still in 2026: dated today it would post after the sweep.
//
// The census is given here, because a January run needs the payroll figures of 2027; what it
// names from the runs themselves is held by mne-001-878-benefit-payment-census.int.spec.ts.
// The calendar, the policy, the accounts and the drafts are the database's.
// ============================================================

let f: Fixture;
const finding = (entryNumber: string, entryDate: string, periodEnd: string, amount: string): BenefitPaymentFinding => ({
  runId: 'run', entryId: 'entry', entryNumber, entryDate, month: entryDate.slice(0, 7), periodEnd,
  benefit: 'aguinaldo', provisionAccount: '2202', paid: amount, debited: '0.00', expensedWhileHeld: amount,
});
const DECEMBER = finding('JE-DEC', '2026-12-15', '2026-12-31', '10000.00');
const JANUARY = finding('JE-JAN', '2027-01-15', '2027-01-31', '4000.00');

const scope = (entityId = f.entityId) => ({ tenantId: f.tenantId, entityId });
const refusalOf = (work: Promise<unknown>) =>
  work.then(
    () => { throw new Error('it was not refused'); },
    (e: unknown) => (e as { messageKey?: { key: string; params: Record<string, unknown> } }).messageKey
  );
const drafts = async () =>
  (await query<{ id: string; status: string; payload: { reference: string; entry_date: string } }>(
    'SELECT id, status, payload FROM ai_drafts WHERE entity_id = $1 ORDER BY created_at', [f.entityId]
  )).rows;
const onNoonOf = (day: string): void => {
  vi.setSystemTime(new Date(`${day}T18:00:00Z`)); // noon in Mexico City
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1300 · the year of the correction');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  await ensureFiscalYear(f.entityId, 2027);
  await query(
    `UPDATE fiscal_periods SET status = 'open' WHERE entity_id = $1 AND start_date IN ('2027-01-01', '2027-02-01')`,
    [f.entityId]
  );
  await query(
    `INSERT INTO fiscal_periods (fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $2, 13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'adjustment', 'hard_close')`,
    [f.fiscalYearId, f.entityId]
  );
}, 240_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  census.findings = [DECEMBER, JANUARY];
});
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await closeDatabase(); });

describe('2026 sealed over an open December, and a payment of January 2027', () => {
  it('on 31 December 2026, current_period refuses naming the payment of 2027, and writes no draft in 2026', async () => {
    onNoonOf('2026-12-31');
    const said = await refusalOf(draftBenefitCorrection(scope(), { reason: 'MNE-001-1300 spec' }));
    expect(said).toEqual({
      key: 'payroll.benefit_correction.year_not_begun',
      params: { count: 1, entries: 'JE-JAN', year: 2027, start: '2027-01-01', date: '2026-12-31', key: BENEFIT_CORRECTION_PERIOD_POLICY, closedYears: 1, closedEntries: 'JE-DEC' },
    });
    // The payment of the sealed year is named in the same refusal, with where its correction goes.
    expect(t(said!.key as never, said!.params as never, 'en')).toMatch(
      /latest payment\. 1 payment of a closed fiscal year, JE-DEC, is named by the census and not drafted here: its correction goes against the results of prior years\.$/);
    expect(t(said!.key as never, said!.params as never, 'es')).toMatch(
      /último pago\. El censo nombra 1 pago de un ejercicio cerrado, JE-DEC, que aquí no se propone: su corrección va contra resultados de ejercicios anteriores\.$/);
    expect(t(said!.key as never, said!.params as never, 'en')).toContain('Payment JE-JAN is of fiscal year 2027, which begins on 2027-01-01');
    expect(t(said!.key as never, said!.params as never, 'es')).toContain('El pago JE-JAN es del ejercicio 2027, que empieza el 2027-01-01');
    expect(await drafts()).toEqual([]);
  });

  it('the same day, last_payment_month dates it on 31 January 2027, inside its year', async () => {
    onNoonOf('2026-12-31');
    await resolvePolicy(scope(), BENEFIT_CORRECTION_PERIOD_POLICY, 'last_payment_month', f.userId, 'MNE-001-1300 spec');
    const plan = await planBenefitCorrection(scope());
    expect([plan.fiscalYear, plan.payload.entry_date, plan.total]).toEqual([2027, '2027-01-31', '4000.00']);
    expect(plan.leftOut.map((x) => x.entryNumber)).toEqual(['JE-DEC']);
    // Nobody has answered it again: the default, current_period.
    await reopenPolicy(scope(), BENEFIT_CORRECTION_PERIOD_POLICY, f.userId);
  });

  it('with February closed, the refusal of the period names it too; with no sealed payment it adds nothing', async () => {
    onNoonOf('2027-02-10');
    await query(`UPDATE fiscal_periods SET status = 'soft_close' WHERE entity_id = $1 AND start_date = '2027-02-01'`, [f.entityId]);
    try {
      const said = await refusalOf(planBenefitCorrection(scope()));
      expect(said).toMatchObject({ key: 'payroll.benefit_correction.period_not_open', params: { closedYears: 1, closedEntries: 'JE-DEC' } });
      expect(t(said!.key as never, said!.params as never, 'en')).toContain('open the period first. 1 payment of a closed fiscal year, JE-DEC,');
      expect(t(said!.key as never, said!.params as never, 'es')).toContain('abre primero el periodo. El censo nombra 1 pago de un ejercicio cerrado, JE-DEC,');
      census.findings = [JANUARY];
      const alone = await refusalOf(planBenefitCorrection(scope()));
      expect(t(alone!.key as never, alone!.params as never, 'en')).toMatch(/open the period first\.$/);
      expect(t(alone!.key as never, alone!.params as never, 'es')).toMatch(/abre primero el periodo\.$/);
    } finally {
      await query(`UPDATE fiscal_periods SET status = 'open' WHERE entity_id = $1 AND start_date = '2027-02-01'`, [f.entityId]);
    }
  });

  it('on 1 January 2027 the year has begun: current_period dates it that day', async () => {
    onNoonOf('2027-01-01');
    const plan = await planBenefitCorrection(scope());
    expect([plan.fiscalYear, plan.payload.entry_date, plan.total]).toEqual([2027, '2027-01-01', '4000.00']);
  });
});

describe('one draft per entity, however its id is typed', () => {
  const written = (id: string): string => `benefit-correction:${id}`;

  it.each([
    ['upper case', 'lower case', (id: string) => id.toUpperCase(), (id: string) => id],
    ['lower case', 'upper case', (id: string) => id, (id: string) => id.toUpperCase()],
    ['braces and no hyphens', 'lower case', (id: string) => `{${id.replaceAll('-', '')}}`, (id: string) => id],
  ])('a draft written with the id in %s is the one a request in %s finds', async (_w, _a, wrote, asks) => {
    onNoonOf('2027-02-10');
    const sister = await crearEntidadHermana(f, `MNE-001-1300 ${_w}`);
    const plan = await planBenefitCorrection(scope());
    const payload = { ...plan.payload, entry_date: '2026-12-31', reference: written(wrote(f.entityId)) };
    const { id } = await createDraft(scope(), { payload, confidence: 1, reasoning: 'MNE-001-1300 spec', model: BENEFIT_CORRECTION_PRODUCER });
    const before = await drafts();
    expect(await refusalOf(draftBenefitCorrection(scope(asks(f.entityId)), { reason: 'MNE-001-1300 spec' }))).toEqual({
      key: 'payroll.benefit_correction.draft_pending',
      params: { draft: id, sealed: 'yes', date: '2026-12-31', year: 2026 },
    });
    // Also when nothing would be left to draft: the draft is still the answer.
    census.findings = [DECEMBER];
    expect((await refusalOf(planBenefitCorrection(scope(asks(f.entityId)))))?.key).toBe('payroll.benefit_correction.draft_pending');
    expect(await drafts()).toEqual(before);
    expect(before.filter((d) => d.status === 'pending_review')).toHaveLength(1);
    // A sister company does not see it.
    expect((await planBenefitCorrection(scope(sister.entityId))).payload.reference).toBe(written(sister.entityId));
    await query(`UPDATE ai_drafts SET status = 'rejected' WHERE id = $1`, [id]);
  });

  it('a new draft writes the id in lower case', async () => {
    onNoonOf('2027-02-10');
    const { draftId } = await draftBenefitCorrection(scope(f.entityId.toUpperCase()), { reason: 'MNE-001-1300 spec' });
    const row = (await drafts()).find((d) => d.id === draftId);
    expect(row?.payload.reference).toBe(written(f.entityId));
  });
});
