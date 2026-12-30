import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import {
  acceptSealOverUnsealedMonths, closeOverEarlierOpenPeriods, crearInquilino, crearEntidadHermana, sealYearWithoutAttestations,
  type Fixture,
} from './helpers/tenant-fixture.js';
import { keepDailySalaryDivisor365 } from './helpers/daily-salary-divisor.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { todayForEntity } from '../../src/services/policy/today.js';
import {
  BENEFIT_CORRECTION_PRODUCER,
  draftBenefitCorrection,
  planBenefitCorrection,
} from '../../src/services/payroll/common/benefit-payment-correction.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { createPayRun, calculatePayRun, approvePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { draftPayRunEntry, postPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import {
  censusBenefitPayments,
  unconsumedVacationProvisions,
} from '../../src/services/payroll/common/benefit-payment-census.js';
import { runMonthlyProvisions } from '../../src/services/accruals/provisions-run.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { reopenClosedPeriod } from '../../src/services/accounting/fiscal-calendar-service.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, rejectDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { t } from '../../src/i18n/index.js';
import { resolveEntity } from '../../src/ai/context.js';
import { queryAccountBalance } from '../../src/services/reporting/report-service.js';

// ============================================================
// MNE-001-878 (#111), part 3 · THE CENSUS OF BENEFITS PAID TO WAGES WHILE
// THEIR PROVISION HELD THEM
//
// An entry of before the rule debited the whole gross to wages. Here it is
// made the one way the system still can: a person corrects the run's draft in
// review and moves the provision's debit to wages. The census must name it
// from what the run paid and what its entry debited, with its month and the
// amount a correction would move, and write nothing.
//
// THE FIGURES ARE WORKED BY HAND. One worker, hired 2024-01-01, 1,000.00 a
// day, sixteen vacation days in 2026 and a premium of 25 %: four days a year.
//
//   six closes (181 days)     1,000 × 4 × 181/365 = 1,983.5616 → 1,983.56
//   seven closes (212 days)   1,000 × 4 × 212/365 = 2,323.2877 → 2,323.29
//
// A month accrues cents (MNE-001-862, part 2b): what the census reads in
// 2204 and what it says a correction would move are the same figure.
// ============================================================

const SIX_CLOSES = '1983.5600';
const SEVEN_CLOSES = '2323.2900';

interface Company {
  f: Fixture;
  employeeId: string;
  scheduleId: string;
}

async function company(f: Fixture, annualSalary = '365000.00'): Promise<Company> {
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await keepDailySalaryDivisor365(f);
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
  const scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  const employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, annual_salary, riesgo_puesto,
       tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
     VALUES ($1, $2, $3, $5, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX',
       'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '1049.3200', $6, '01',
       '02', $4, 'salary', 'MXN')`,
    [employeeId, f.tenantId, f.entityId, scheduleId, `P-${employeeId.slice(0, 8)}`, annualSalary]
  );
  return { f, employeeId, scheduleId };
}

/** How a run pays each accrued benefit this file books: its earning line and its provision's role. */
const PAID_AS = {
  prima_vacacional: { earning: 'prima_vacacional', clave: '021', role: 'provision_prima_vacacional' },
  aguinaldo: { earning: 'aguinaldo', clave: '002', role: 'provision_aguinaldo' },
} as const;
type Paid = keyof typeof PAID_AS;

/** A run of the first fortnight of a month, paid on the 15th: salary and a benefit, the vacation premium unless named. Approved. */
async function runOfThe15th(c: Company, month: string, premium: number, paid: Paid = 'prima_vacacional'): Promise<string> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
    [periodId, c.f.tenantId, c.scheduleId, `2026-${month}-01`, `2026-${month}-15`]
  );
  const input = {
    tenant_id: c.f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: c.f.userId,
    employee_inputs: [{
      employee_id: c.employeeId,
      earnings: [
        { earning_type: 'salary', amount: 15000, cfdi_clave_sat: '001' },
        { earning_type: PAID_AS[paid].earning, amount: premium, cfdi_clave_sat: PAID_AS[paid].clave },
      ],
    }],
  };
  const scope = entityScope(c.f.tenantId, c.f.entityId);
  const runId = await createPayRun(input, scope);
  await calculatePayRun(runId, input, scope);
  await approvePayRun(runId, c.f.userId, scope);
  return runId;
}

/**
 * The run booked as before the rule: its draft corrected in review so that
 * the whole gross is wages and the provision is not debited. Returns the entry.
 */
async function bookedAsBeforeTheRule(
  c: Company, month: string, premium: number, paid: Paid = 'prima_vacacional'
): Promise<{ runId: string; entryId: string }> {
  const runId = await runOfThe15th(c, month, premium, paid);
  const { draftId } = await draftPayRunEntry(runId, c.f.tenantId, c.f.entityId, 'direct_deposit');
  const ctx = await resolveEntity(c.f.entityId);
  const draft = await getDraft(ctx, draftId);
  if (!draft) throw new Error('test precondition: the draft exists');
  const provision = c.f.roles[PAID_AS[paid].role];
  const code = (await query<{ code: string }>('SELECT code FROM accounts WHERE id = $1', [provision])).rows[0].code;
  const wages = draft.payload.lines.find((l) => l.description?.startsWith('Gross wages'));
  if (!wages) throw new Error('test precondition: the draft has its wages line');
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [c.f.userId])).rows[0].email;
  const posted = await approveDraft(ctx, draftId, await resolveReviewer(c.f.tenantId, email), 'MNE-001-878 spec', undefined, {
    payload: {
      ...draft.payload,
      lines: [
        { ...wages, debit: 15000 + premium },
        // Found by account, as the census finds it: the line the rule wrote to the provision goes.
        ...draft.payload.lines.filter((l) => l !== wages && l.account_code !== code),
      ],
    },
    basedOnHash: canonicalDraftHash(draft.payload, draft.origin ?? null),
  });
  return { runId, entryId: posted.entryId };
}

async function closeMonths(c: Company, from: number, to: number): Promise<void> {
  for (let m = from; m <= to; m++) {
    expect((await runMonthlyProvisions(c.f.entityId, c.f.periodos[m], c.f.userId)).errors).toEqual([]);
  }
}

/** What 2204 holds, credit-positive, from the report layer. */
const held = async (c: Company): Promise<string> =>
  (await queryAccountBalance(c.f.entityId, c.f.roles.provision_prima_vacacional)).negated().toFixed(4);

const census = (c: Company) => censusBenefitPayments({ tenantId: c.f.tenantId, entityId: c.f.entityId });

/** What the census says of each payment, as the report prints it. */
const named = async (c: Company): Promise<string[]> =>
  (await census(c)).findings.map((x) =>
    `${x.month} ${x.benefit} ${x.provisionAccount} paid ${x.paid} debited ${x.debited} expensed while held ${x.expensedWhileHeld}`);

async function written(c: Company): Promise<string> {
  const r = await query<{ entries: string; lines: string; drafts: string }>(
    `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::text AS entries,
            (SELECT count(*) FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
              WHERE e.entity_id = $1)::text AS lines,
            (SELECT count(*) FROM ai_drafts WHERE entity_id = $1)::text AS drafts`,
    [c.f.entityId]
  );
  return JSON.stringify(r.rows[0]);
}

let past: Company;
let clean: Company;
let fix: Company;
let idle: Company;
let july: { runId: string; entryId: string };
let august: { runId: string; entryId: string };

beforeAll(async () => {
  const root = await crearInquilino('MNE-001-878 · entries of before the rule');
  past = await company(root);
  clean = await company(await crearEntidadHermana(root, 'MNE-001-878 · entries of the rule only'));
  fix = await company(await crearEntidadHermana(root, 'MNE-001-878 · the correcting draft'));
  await closeMonths(past, 1, 6);
  await closeMonths(clean, 1, 6);
  await closeMonths(fix, 1, 6);
  idle = await company(await crearEntidadHermana(root, 'MNE-001-878 · vacations never consumed'));
  await closeMonths(idle, 1, 9);
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('two runs booked whole to wages while 2204 held the premium', () => {
  it('names each with its month and what a correction would move, the second only for what the first leaves', async () => {
    // July: 1,500.00 paid, nothing debited, and 2204 holds 1,983.56.
    expect(await held(past)).toBe(SIX_CLOSES);
    july = await bookedAsBeforeTheRule(past, '07', 1500);
    expect(await held(past)).toBe(SIX_CLOSES);
    // The close of July accrues the month whole: what the run paid was not over a provision that held it.
    await closeMonths(past, 7, 7);
    // August: 1,000.00 paid, nothing debited. 2204 holds 2,323.29 at the end of both months.
    august = await bookedAsBeforeTheRule(past, '08', 1000);

    const result = await census(past);
    expect(result.findings.map((x) => [x.entryId, x.runId, x.entryDate])).toEqual([
      [july.entryId, july.runId, '2026-07-15'],
      [august.entryId, august.runId, '2026-08-15'],
    ]);
    // July takes its 1,500.00; August finds 2,323.29 − 1,500.00 = 823.29.
    expect(await named(past)).toEqual([
      '2026-07 prima_vacacional 2204 paid 1500.00 debited 0.00 expensed while held 1500.00',
      '2026-08 prima_vacacional 2204 paid 1000.00 debited 0.00 expensed while held 823.29',
    ]);
    expect(result.provisions).toEqual([
      { benefit: 'prima_vacacional', account: '2204', heldNow: SEVEN_CLOSES, expensedWhileHeld: '2323.29' },
    ]);
  }, 120_000);

  it('writes nothing: the entries, their lines and the drafts are the ones there were', async () => {
    const before = await written(past);
    await census(past);
    await census(past);
    expect(await written(past)).toBe(before);
  });

  it('a later run that consumed 2,000.00 leaves 323.29 to correct, on the oldest entry', async () => {
    const run = await runOfThe15th(past, '09', 2000);
    await postPayRunEntry(run, past.f.userId, past.f.tenantId, past.f.entityId, 'direct_deposit');
    // 2,323.29 − 2,000.00 = 323.29 held today. The September run debited
    // what it paid, so the census does not name it.
    expect(await named(past)).toEqual([
      '2026-07 prima_vacacional 2204 paid 1500.00 debited 0.00 expensed while held 323.29',
    ]);
    expect((await census(past)).provisions).toEqual([
      { benefit: 'prima_vacacional', account: '2204', heldNow: '323.2900', expensedWhileHeld: '323.29' },
    ]);
  }, 120_000);

  it('a reversed run is as if it had not paid: August takes the 323.29', async () => {
    await reverseJournalEntry(july.entryId, past.f.userId, { reason: 'MNE-001-878 spec' });
    expect(await named(past)).toEqual([
      '2026-08 prima_vacacional 2204 paid 1000.00 debited 0.00 expensed while held 323.29',
    ]);
  });
});

describe('an entity whose entries all follow the rule', () => {
  it('a run that paid over its provision is not named: 2,500.00 against 1,983.56 left nothing held', async () => {
    const run = await runOfThe15th(clean, '07', 2500);
    const { entry } = await postPayRunEntry(run, clean.f.userId, clean.f.tenantId, clean.f.entityId, 'direct_deposit');
    // 1,983.56 to 2204 and 516.44 over it: 2204 holds nothing.
    expect(entry.lines.filter((l) => l.account_id === clean.f.roles.provision_prima_vacacional).map((l) => l.debit_amount))
      .toEqual(['1983.56']);
    expect(await census(clean)).toEqual({ entityId: clean.f.entityId, findings: [], provisions: [] });
    // And the other company's entries are not this one's.
    expect((await census(past)).findings.every((x) => x.entryId === august.entryId)).toBe(true);
  }, 120_000);
});

// ============================================================
// PART 4 · THE CORRECTING DRAFT. The same two runs booked whole to wages:
// 1,500.00 in July and 1,000.00 in August, named by the census for 1,500.00
// and 823.29. The draft moves 2,323.29 from wages (6110) to 2204.
// ============================================================
describe('the correcting draft of what the census names', () => {
  const scope = () => ({ tenantId: fix.f.tenantId, entityId: fix.f.entityId });
  const refusal = (e: unknown) => e as { code?: string; messageKey?: { key: string; params: Record<string, unknown> } };
  const refused = (work: Promise<unknown>) => work.then(() => { throw new Error('it was not refused'); }, refusal);
  const drafts = async (): Promise<Array<{ id: string; status: string }>> =>
    (await query<{ id: string; status: string }>(
      'SELECT id, status FROM ai_drafts WHERE entity_id = $1 AND ai_model = $2 ORDER BY created_at',
      [fix.f.entityId, BENEFIT_CORRECTION_PRODUCER]
    )).rows;
  /** The refusal over a draft that waits, dated today in the open year 2026. */
  const draftPending = async (draft: string) => ({
    key: 'payroll.benefit_correction.draft_pending',
    params: { draft, sealed: 'no', date: await todayForEntity(fix.f.entityId), year: 2026 },
  });
  let asNamed: Awaited<ReturnType<typeof census>>;
  let draftId: string;
  let entryId: string;

  beforeAll(async () => {
    await bookedAsBeforeTheRule(fix, '07', 1500);
    await closeMonths(fix, 7, 7);
    await bookedAsBeforeTheRule(fix, '08', 1000);
    asNamed = await census(fix);
  }, 180_000);

  it('the dry run shows the draft, to the cent of the census and dated today, and writes nothing', async () => {
    expect(asNamed.findings.map((x) => x.expensedWhileHeld)).toEqual(['1500.00', '823.29']);
    const before = await written(fix);
    const plan = await planBenefitCorrection(scope());
    expect(plan.period).toBe('current_period');
    expect(plan.payload.entry_date).toBe(await todayForEntity(fix.f.entityId));
    expect(plan.payload.lines.map((l) => [l.account_code, l.debit ?? null, l.credit ?? null])).toEqual([
      ['2204', 2323.29, null],
      ['6110', null, 2323.29],
    ]);
    expect([plan.total, plan.corrects.length, plan.leftOut.length]).toEqual(['2323.29', 2, 0]);
    expect(await written(fix)).toBe(before);
  });

  it('a request without a reason is refused, and writes nothing', async () => {
    expect((await refused(draftBenefitCorrection(scope(), { reason: '  ' }))).messageKey?.key)
      .toBe('payroll.benefit_correction.reason_required');
    expect(await drafts()).toEqual([]);
  });

  it('two requests at once leave one draft: the other is refused and names it', async () => {
    const both = await Promise.allSettled([
      draftBenefitCorrection(scope(), { reason: 'MNE-001-878 spec, first' }),
      draftBenefitCorrection(scope(), { reason: 'MNE-001-878 spec, second' }),
    ]);
    const won = both.filter((r) => r.status === 'fulfilled');
    const lost = both.filter((r) => r.status === 'rejected');
    expect([won.length, lost.length]).toEqual([1, 1]);
    draftId = (won[0] as PromiseFulfilledResult<{ draftId: string }>).value.draftId;
    expect(refusal((lost[0] as PromiseRejectedResult).reason).messageKey)
      .toEqual(await draftPending(draftId));
    expect(await drafts()).toEqual([{ id: draftId, status: 'pending_review' }]);
  });

  it('a second request while the draft awaits review is refused by key, naming the draft that stands', async () => {
    expect((await refused(draftBenefitCorrection(scope(), { reason: 'again' }))).messageKey)
      .toEqual(await draftPending(draftId));
    expect((await refused(planBenefitCorrection(scope()))).messageKey?.key).toBe('payroll.benefit_correction.draft_pending');
    expect(await drafts()).toHaveLength(1);
    // Nothing is posted by the system: the ledger still holds the 2,323.29.
    expect(await held(fix)).toBe(SEVEN_CLOSES);
  });

  it('posted by a person in review, it balances; the census names nothing, and a third request says nothing is left', async () => {
    const ctx = await resolveEntity(fix.f.entityId);
    const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [fix.f.userId])).rows[0].email;
    entryId = (await approveDraft(ctx, draftId, await resolveReviewer(fix.f.tenantId, email), 'MNE-001-878 spec')).entryId;
    const entry = await query<{ status: string; debits: string; credits: string }>(
      'SELECT status, total_debits::text AS debits, total_credits::text AS credits FROM journal_entries WHERE id = $1',
      [entryId]
    );
    expect(entry.rows[0]).toEqual({ status: 'posted', debits: '2323.2900', credits: '2323.2900' });
    // 2,323.29 − 2,323.29: a month accrues cents (MNE-001-862), so the provision gave all it held.
    expect(await held(fix)).toBe('0.0000');
    expect((await census(fix)).findings).toEqual([]);
    expect((await refused(draftBenefitCorrection(scope(), { reason: 'a third time' }))).messageKey).toEqual({
      key: 'payroll.benefit_correction.nothing_left',
      params: { closedYears: 0, closedEntries: '', hasPosted: 'yes', entry: entryId },
    });
    expect(await drafts()).toEqual([{ id: draftId, status: 'approved' }]);
  });

  it('the correction reversed, the census says again what it said', async () => {
    await reverseJournalEntry(entryId, fix.f.userId, { reason: 'MNE-001-878 spec' });
    expect(await census(fix)).toEqual(asNamed);
    expect((await planBenefitCorrection(scope())).total).toBe('2323.29');
  });

  it('last_payment_month dates it 31 August; with August closed it is refused and nothing is written', async () => {
    await resolvePolicy(scope(), 'benefit_payment_correction_period', 'last_payment_month', fix.f.userId, 'MNE-001-878 spec');
    expect((await planBenefitCorrection(scope())).payload.entry_date).toBe('2026-08-31');

    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [fix.f.periodos[8]]);
    const before = await written(fix);
    expect((await refused(draftBenefitCorrection(scope(), { reason: 'into a closed month' }))).messageKey).toEqual({
      key: 'payroll.benefit_correction.period_not_open',
      params: {
        date: '2026-08-31', period: 'Periodo 8/2026', status: 'hard_close',
        key: 'benefit_payment_correction_period', value: 'last_payment_month', closedYears: 0, closedEntries: '',
      },
    });
    expect(await written(fix)).toBe(before);
  });

  it('payments of a sealed fiscal year of twelve periods, whose last is December, are named and not drafted', async () => {
    await query(`UPDATE fiscal_periods SET status = 'hard_close', hard_close_date = NOW() WHERE id = $1`, [fix.f.periodos[12]]);
    const said = (await refused(planBenefitCorrection(scope()))).messageKey!;
    // Its correction was reversed two tests above: it is named as undone, not as the one that stands.
    expect(said).toEqual({
      key: 'payroll.benefit_correction.nothing_left',
      params: { closedYears: 2, closedEntries: asNamed.findings.map((x) => x.entryNumber).join(', '), hasPosted: 'reversed', entry: entryId },
    });
    expect(t(said.key as never, said.params as never, 'en')).toContain(`entry ${entryId}, posted from an earlier draft, was reversed and corrects nothing now`);
    expect(t(said.key as never, said.params as never, 'es')).toContain(`la póliza ${entryId}, contabilizada de un borrador anterior, se revirtió y ya no corrige nada`);
    expect([t(said.key as never, said.params as never, 'en'), t(said.key as never, said.params as never, 'es')].join()).not.toMatch(/that stands|vigente/);
  });

  it('the reversal reversed too, the correction stands again and nothing is left', async () => {
    const mirror = (await query<{ id: string }>('SELECT reversed_by_entry_id AS id FROM journal_entries WHERE id = $1', [entryId])).rows[0].id;
    await query(`UPDATE fiscal_periods SET status = 'open', hard_close_date = NULL WHERE id = $1`, [fix.f.periodos[12]]);
    await reverseJournalEntry(mirror, fix.f.userId, { reason: 'MNE-001-1300 spec' });
    const said = (await refused(planBenefitCorrection(scope()))).messageKey!;
    expect(said).toEqual({
      key: 'payroll.benefit_correction.nothing_left',
      params: { closedYears: 0, closedEntries: '', hasPosted: 'yes', entry: entryId },
    });
    expect(t(said.key as never, said.params as never, 'en')).toContain(`the correction that stands is entry ${entryId}`);
    expect(t(said.key as never, said.params as never, 'es')).toContain(`la corrección vigente es la póliza ${entryId}`);
  });
});

// ============================================================
// PART 5 · THE NOTICE OF A VACATION PROVISION NEVER CONSUMED. Vacations are
// granted within six months of the year of service (LFT art. 81), and this
// firm accrues them day by day through that year: what was accrued more than
// eighteen months ago should have been paid. Sixteen days at 1,000.00:
//
//   seven closes (212 days)   vacations 16,000 × 212/365 = 9,293.15   premium 2,323.29
//   nine closes (273 days)    vacations 16,000 × 273/365 = 11,967.12  premium 2,991.78
//   (each cumulative figure to the cent, MNE-001-862)
// ============================================================
describe('the notice of a vacation provision no pay run has consumed', () => {
  const scope = () => ({ tenantId: idle.f.tenantId, entityId: idle.f.entityId });

  it('eighteen months after July 2026, what was accrued by then and never consumed is named, with the worker it can count', async () => {
    const before = await written(idle);
    expect(await unconsumedVacationProvisions(scope(), '2028-01-31')).toEqual([
      {
        benefit: 'vacaciones', account: '2203', termMonths: 18, accruedBy: '2026-07-31',
        amount: '9293.1500', heldNow: '11967.1200', workersAccrued: 1, workersWithoutPay: 1,
      },
      {
        benefit: 'prima_vacacional', account: '2204', termMonths: 18, accruedBy: '2026-07-31',
        amount: '2323.2900', heldNow: '2991.7800', workersAccrued: 1, workersWithoutPay: 1,
      },
    ]);
    // A notice: it reads, and writes nothing.
    expect(await written(idle)).toBe(before);
  });

  it('before the term has run for anything accrued, there is no notice', async () => {
    // Eighteen months before 30 June 2027 is 31 December 2025: nothing was accrued by then.
    expect(await unconsumedVacationProvisions(scope(), '2027-06-30')).toEqual([]);
  });

  it('a run that pays vacation days and their premium consumes the oldest first: 4,293.15 of vacations stay, the premium is clear', async () => {
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-09-01', '2026-09-15', '2026-09-15', 2026, 'draft')`,
      [periodId, idle.f.tenantId, idle.scheduleId]
    );
    const input = {
      tenant_id: idle.f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: idle.f.userId,
      employee_inputs: [{
        employee_id: idle.employeeId,
        earnings: [
          { earning_type: 'salary', amount: 15000, cfdi_clave_sat: '001' },
          { earning_type: 'vacaciones', amount: 5000, cfdi_clave_sat: '001' },
          { earning_type: 'prima_vacacional', amount: 2500, cfdi_clave_sat: '021' },
        ],
      }],
    };
    const runScope = entityScope(idle.f.tenantId, idle.f.entityId);
    const runId = await createPayRun(input, runScope);
    await calculatePayRun(runId, input, runScope);
    await approvePayRun(runId, idle.f.userId, runScope);
    await postPayRunEntry(runId, idle.f.userId, idle.f.tenantId, idle.f.entityId, 'direct_deposit');

    // Vacations: 9,293.15 accrued by July, 5,000.00 consumed since. Premium:
    // 2,323.29 accrued by July, 2,500.00 consumed since: nothing older is left.
    expect(await unconsumedVacationProvisions(scope(), '2028-01-31')).toEqual([
      {
        benefit: 'vacaciones', account: '2203', termMonths: 18, accruedBy: '2026-07-31',
        amount: '4293.1500', heldNow: '6967.1200', workersAccrued: 1, workersWithoutPay: 0,
      },
    ]);
  }, 120_000);
});

// ============================================================
// Decision review #1502 · A CORRECTION OF AN EARLIER YEAR IS DATED IN THAT
// YEAR. An error of the year in course is corrected in that year, against the
// original accounts (NIF B-1, as the register of entries carries it). A
// fiscal year is closed once its last period is sealed (MNE-001-1300), so from
// January to March, as a rule, the prior year is still open; dated today, its
// correction would land in the new year and move the new year's wages.
//
// One worker at 500.00 a day (182,500.00 a year) and 15 days of aguinaldo:
// the twelve closes of 2026 accrue 15 × 500 = 7,500.00 to 2202. The run of
// 15 December 2026 pays the 7,500.00 and is booked whole to wages, so the
// aguinaldo is expensed twice. Corrected on 10 February 2027, with the
// default answer, the draft is dated 31 December 2026: the last day of the
// last open regular period of 2026. Wages of 2027 do not move.
// ============================================================
describe('a correction of an earlier fiscal year still unsealed is dated in that year', () => {
  let prior: Company;
  const scope = () => ({ tenantId: prior.f.tenantId, entityId: prior.f.entityId });
  const refusal = (e: unknown) => e as { messageKey?: { key: string; params: Record<string, unknown> } };
  const refused = (work: Promise<unknown>) => work.then(() => { throw new Error('it was not refused'); }, refusal);
  /** What wages (6110) carry, debit-positive, per fiscal year of the period each posted entry is in. */
  const wagesByYear = async (): Promise<Record<string, string>> =>
    Object.fromEntries((await query<{ year: string; net: string }>(
      `SELECT fy.year_number::text AS year, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS net
         FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id
         JOIN fiscal_periods p ON p.id = e.fiscal_period_id
         JOIN fiscal_years fy ON fy.id = p.fiscal_year_id
        WHERE e.entity_id = $1 AND l.account_id = $2 AND e.status = 'posted'
        GROUP BY fy.year_number`,
      [prior.f.entityId, prior.f.cuentas['6110']]
    )).rows.map((r) => [r.year, r.net]));
  let entryNumber: string;

  beforeAll(async () => {
    prior = await company(await crearEntidadHermana(fix.f, 'Decision review #1502 · aguinaldo of 2026'), '182500.00');
    await closeMonths(prior, 1, 12);
    const { entryId } = await bookedAsBeforeTheRule(prior, '12', 7500, 'aguinaldo');
    entryNumber = (await query<{ entry_number: string }>('SELECT entry_number FROM journal_entries WHERE id = $1', [entryId]))
      .rows[0].entry_number;
    // 2027 opens: its twelve months, all open. 2026 is not sealed: it is `open`.
    const yearId = uuidv4();
    await query(
      `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
       VALUES ($1, $2, 2027, '2027-01-01', '2027-12-31', true, 'open')`,
      [yearId, prior.f.entityId]
    );
    for (let m = 1; m <= 12; m++) {
      await query(
        `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
         VALUES ($1, $2, $3, $4, $5, $6::date, ($6::date + interval '1 month' - interval '1 day')::date, 'open')`,
        [uuidv4(), yearId, prior.f.entityId, m, `Periodo ${m}/2027`, `2027-${String(m).padStart(2, '0')}-01`]
      );
    }
  }, 300_000);

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 10 February 2027, noon in Mexico City. */
  const onTheTenthOfFebruary2027 = (): void => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-02-10T18:00:00Z'));
  };

  it('the census names the 7,500.00 of December 2026 that went to wages while 2202 held it', async () => {
    expect((await census(prior)).findings.map((x) => [x.month, x.benefit, x.provisionAccount, x.expensedWhileHeld]))
      .toEqual([['2026-12', 'aguinaldo', '2202', '7500.00']]);
  });

  it('with no regular period of 2026 open, it refuses naming the payment and the year, and writes nothing', async () => {
    const regular = Object.values(prior.f.periodos);
    await query(`UPDATE fiscal_periods SET status = 'soft_close' WHERE id = ANY($1::uuid[])`, [regular]);
    onTheTenthOfFebruary2027();
    const before = await written(prior);
    expect((await refused(draftBenefitCorrection(scope(), { reason: 'Decision review #1502' }))).messageKey).toEqual({
      key: 'payroll.benefit_correction.earlier_year_not_open',
      params: { count: 1, entries: entryNumber, year: 2026, closedYears: 0, closedEntries: '' },
    });
    expect(await written(prior)).toBe(before);
    vi.useRealTimers();
    await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = ANY($1::uuid[])`, [regular]);
  });

  it('on 10 February 2027, with the default answer, the draft is dated 31 December 2026 and wages of 2027 do not move', async () => {
    onTheTenthOfFebruary2027();
    const plan = await planBenefitCorrection(scope());
    expect(plan.period).toBe('current_period');
    expect([plan.fiscalYear, plan.payload.entry_date, plan.total]).toEqual([2026, '2026-12-31', '7500.00']);
    expect(plan.payload.lines.map((l) => [l.account_code, l.debit ?? null, l.credit ?? null])).toEqual([
      ['2202', 7500, null],
      ['6110', null, 7500],
    ]);

    const wagesBefore = await wagesByYear();
    const { draftId } = await draftBenefitCorrection(scope(), { reason: 'Decision review #1502' });
    const ctx = await resolveEntity(prior.f.entityId);
    const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [prior.f.userId])).rows[0].email;
    const { entryId } = await approveDraft(ctx, draftId, await resolveReviewer(prior.f.tenantId, email), 'Decision review #1502');
    vi.useRealTimers();

    const booked = await query<{ entry_date: string; year: number }>(
      `SELECT e.entry_date::text AS entry_date, fy.year_number AS year
         FROM journal_entries e JOIN fiscal_periods p ON p.id = e.fiscal_period_id
         JOIN fiscal_years fy ON fy.id = p.fiscal_year_id WHERE e.id = $1`,
      [entryId]
    );
    expect(booked.rows[0]).toEqual({ entry_date: '2026-12-31', year: 2026 });
    const wagesAfter = await wagesByYear();
    // 2027 has no wage line, before or after: the correction did not land there.
    expect([wagesBefore['2027'], wagesAfter['2027']]).toEqual([undefined, undefined]);
    expect(Number(wagesBefore['2026']) - Number(wagesAfter['2026'])).toBe(7500);
  }, 120_000);
});

// ============================================================
// MNE-001-1300 (#1530) · A YEAR IS CLOSED WHEN ITS LAST PERIOD IS SEALED, NOT
// WHEN ITS ROW SAYS SO. Under `year_seal_with_unsealed_months` =
// accept_unsealed the hard close of period 13 sweeps 2026 into equity while
// December is still open, and fiscal_years.status stays `open`. A correction
// dated 31 December would then post after the sweep.
//
// One worker at 1,000.00 a day and 15 days of aguinaldo: the twelve closes of
// 2026 accrue 15,000.00 to 2202. The run of 15 December
// pays 10,000.00, booked whole to wages. Asked for on 10 February 2027.
// ============================================================
describe('a fiscal year is closed for the correction when its last period is sealed', () => {
  let late: Company;
  let period13: string;
  let entryNumber: string;
  let asBefore: Awaited<ReturnType<typeof planBenefitCorrection>>;
  const scope = () => ({ tenantId: late.f.tenantId, entityId: late.f.entityId });
  const refusalOf = (work: Promise<unknown>) =>
    work.then(
      () => { throw new Error('it was not refused'); },
      (e: unknown) => (e as { messageKey?: { key: string; params: Record<string, unknown> } }).messageKey
    );
  const draftsOf = async () =>
    (await query<{ id: string; status: string; payload: unknown }>(
      'SELECT id, status, payload FROM ai_drafts WHERE entity_id = $1 AND ai_model = $2 ORDER BY created_at',
      [late.f.entityId, BENEFIT_CORRECTION_PRODUCER]
    )).rows;
  const statusOf = async () =>
    (await query<{ year: string; december: string; last: string }>(
      `SELECT fy.status AS year, d.status AS december, p.status AS last FROM fiscal_years fy
         JOIN fiscal_periods d ON d.id = $2 JOIN fiscal_periods p ON p.id = $3 WHERE fy.id = $1`,
      [late.f.fiscalYearId, late.f.periodos[12], period13]
    )).rows[0];
  const seal = async (): Promise<void> => {
    await softClosePeriod(period13, late.f.entityId, late.f.userId);
    await hardClosePeriod(period13, late.f.entityId, late.f.userId, 'MNE-001-1300 spec');
  };
  const reviewer = async () => resolveReviewer(
    late.f.tenantId, (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [late.f.userId])).rows[0].email
  );
  /** What a request answers once 2026 is sealed: the payment named, and nothing to draft. */
  const named = () => ({
    key: 'payroll.benefit_correction.nothing_left',
    params: { closedYears: 1, closedEntries: entryNumber, hasPosted: 'no', entry: '' },
  });

  beforeAll(async () => {
    late = await company(await crearEntidadHermana(fix.f, 'MNE-001-1300 · a year sealed over an open December'));
    period13 = uuidv4();
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
       VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'adjustment', 'open')`,
      [period13, late.f.fiscalYearId, late.f.entityId]
    );
    await acceptSealOverUnsealedMonths(late.f);
    await sealYearWithoutAttestations(late.f);
    await closeOverEarlierOpenPeriods(late.f);
    await closeMonths(late, 1, 12);
    const { entryId } = await bookedAsBeforeTheRule(late, '12', 10000, 'aguinaldo');
    entryNumber = (await query<{ entry_number: string }>('SELECT entry_number FROM journal_entries WHERE id = $1', [entryId]))
      .rows[0].entry_number;
    // The run's payment also awaits a person, and December does not close over it.
    const payment = await query<{ id: string }>(
      `SELECT id FROM ai_drafts WHERE entity_id = $1 AND status = 'pending_review'`, [late.f.entityId]
    );
    expect(payment.rowCount).toBe(1);
    await approveDraft(await resolveEntity(late.f.entityId), payment.rows[0].id, await reviewer(), 'MNE-001-1300 spec');
  }, 300_000);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-02-10T18:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('with period 13 open, the 10,000.00 enters a draft of 31 December 2026, as before', async () => {
    expect((await census(late)).findings.map((x) => [x.entryNumber, x.month, x.expensedWhileHeld]))
      .toEqual([[entryNumber, '2026-12', '10000.00']]);
    asBefore = await planBenefitCorrection(scope());
    expect([asBefore.fiscalYear, asBefore.payload.entry_date, asBefore.total, asBefore.leftOut])
      .toEqual([2026, '2026-12-31', '10000.00', []]);
  }, 120_000);

  it('period 13 sealed over an open December: the payment is named as of a closed year and enters no draft', async () => {
    await seal();
    expect(await statusOf()).toEqual({ year: 'open', december: 'open', last: 'hard_close' });
    const before = await written(late);
    const said = await refusalOf(draftBenefitCorrection(scope(), { reason: 'MNE-001-1300 spec' }));
    expect(said).toEqual(named());
    expect(t('payroll.benefit_correction.nothing_left', said!.params as never, 'en')).toContain(`1 payment of a closed fiscal year, ${entryNumber},`);
    expect(t('payroll.benefit_correction.nothing_left', said!.params as never, 'es')).toContain(`1 pago de un ejercicio cerrado, ${entryNumber},`);
    expect(await written(late)).toBe(before);
  }, 120_000);

  it('a draft the rule of before wrote into that sealed year is left as it is, and named with its date and its year', async () => {
    // What the request wrote before MNE-001-1300: the plan of an open year, over a year already sealed.
    const { id } = await createDraft(scope(), {
      payload: asBefore.payload, confidence: 1, reasoning: 'MNE-001-1300 spec', model: BENEFIT_CORRECTION_PRODUCER,
    });
    const before = await draftsOf();
    expect(before.map((d) => [d.id, d.status])).toEqual([[id, 'pending_review']]);
    const said = await refusalOf(draftBenefitCorrection(scope(), { reason: 'MNE-001-1300 spec' }));
    expect(said).toEqual({
      key: 'payroll.benefit_correction.draft_pending',
      params: { draft: id, sealed: 'yes', date: '2026-12-31', year: 2026 },
    });
    expect(t('payroll.benefit_correction.draft_pending', said!.params as never, 'en'))
      .toContain('It is dated 2026-12-31, in fiscal year 2026, which is already sealed');
    expect(t('payroll.benefit_correction.draft_pending', said!.params as never, 'es'))
      .toContain('Está fechado el 2026-12-31, en el ejercicio 2026, que ya está sellado');
    expect(await draftsOf()).toEqual(before);

    await rejectDraft(await resolveEntity(late.f.entityId), id, await reviewer(), 'MNE-001-1300 spec');
    expect(await refusalOf(planBenefitCorrection(scope()))).toEqual(named());
  }, 120_000);

  it('period 13 reopened, the year is not sealed and the payment enters the draft again', async () => {
    await reopenClosedPeriod(late.f.entityId, period13, late.f.userId, 'MNE-001-1300 spec');
    const plan = await planBenefitCorrection(scope());
    expect([plan.payload.entry_date, plan.total, plan.leftOut]).toEqual(['2026-12-31', '10000.00', []]);
  }, 120_000);

  it('with the key at its default and every month sealed: named, not drafted', async () => {
    await reopenPolicy(scope(), 'year_seal_with_unsealed_months', late.f.userId);
    await resolvePolicy(scope(), 'year_seal_with_unsealed_months', 'require_hard_close', late.f.userId, 'MNE-001-1300 spec');
    for (let m = 1; m <= 12; m++) {
      await softClosePeriod(late.f.periodos[m], late.f.entityId, late.f.userId);
      await hardClosePeriod(late.f.periodos[m], late.f.entityId, late.f.userId);
    }
    await seal();
    expect(await statusOf()).toEqual({ year: 'closed', december: 'hard_close', last: 'hard_close' });
    expect(await refusalOf(planBenefitCorrection(scope()))).toEqual(named());
  }, 240_000);
});
