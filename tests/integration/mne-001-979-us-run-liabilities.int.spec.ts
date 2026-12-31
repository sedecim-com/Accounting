import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { whileUncommitted } from './helpers/interleave.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { approvePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { acumularPasivoPatronal } from '../../src/services/payroll/common/employer-liability-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-979 (#1084), part 1 · AN APPROVED US RUN BOOKS WHAT IT OWES, WITH ITS DEPOSIT DATE
//
// IRS Publication 15 (2026) §11 and §14 (https://www.irs.gov/publications/p15,
// read 2026-12-02). The runs are written by hand —paychecks and their
// `paycheck_taxes`, status 'calculated'— so the figures are the ones below and
// not a calculator's; the approval is the real one.
//
// Hand figures, written before the code:
//  · Wages 6,000.00 paid Friday 31 July 2026: FIT 1,082.00 + SS 372.00 × 2 +
//    Medicare 87.00 × 2 = 2,000.00 of Form 941 tax; semiweekly (the default),
//    Wed–Fri paydays by the following Wednesday: 5 August 2026.
//    FUTA 36.00 (6,000 × 0.6 %): the third quarter is 500 or less and nothing
//    follows it, so it is carried and due with the fourth: 31 January 2027.
//    California SIT 180.00, SDI 78.00, SUTA 204.00: no date computed.
//  · FUTA 300.00 paid 31 March, then 250.00 paid 30 April: 550.00 is over 500
//    in the second quarter; both by 31 July 2026.
//  · 941 tax 60,000.00 paid Monday 9 March (deposited), then 50,000.00 paid
//    Tuesday 10 March: 110,000 in the Saturday–Tuesday period, next business
//    day, Wednesday 11 March; the deposited row keeps its 13 March.
//  · Monthly: 2,000.00 paid 30 January 2026, by 15 February 2026.
// ============================================================

apartarCatalogos('legal_parameters');

type Line = [taxType: string, jurisdiction: string, side: 'EE' | 'ER', amount: string];

interface Scene {
  f: Fixture;
  scheduleId: string;
  employeeId: string;
}

async function scene(name: string): Promise<Scene> {
  const f = await crearInquilino(name, { pais: 'US' });
  const scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  const employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, 'US-979', 'Worker', 'Synthetic', '2024-01-01', 'active', 'US', $4, $5,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'CA')`,
    [employeeId, f.tenantId, f.entityId, encrypt('000-00-0979'), scheduleId]
  );
  return { f, scheduleId, employeeId };
}

/** A calculated run paid on `payDate`, with one paycheck carrying exactly `lines`. */
async function calculatedRun(s: Scene, payDate: string, lines: Line[]): Promise<string> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4::date - 6, $4::date, $4::date, 2026, 'draft')`,
    [periodId, s.f.tenantId, s.scheduleId, payDate]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculated', 2026, $4)`,
    [runId, s.f.tenantId, periodId, s.f.userId]
  );
  const paycheckId = uuidv4();
  await query(
    `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay)
     VALUES ($1, $2, $3, $4, 6000, 4000)`,
    [paycheckId, s.f.tenantId, runId, s.employeeId]
  );
  for (const [taxType, jurisdiction, side, amount] of lines) {
    await query(
      `INSERT INTO paycheck_taxes (paycheck_id, tax_type, jurisdiction, employee_employer, taxable_wages, tax_amount)
       VALUES ($1, $2, $3, $4, 6000, $5)`,
      [paycheckId, taxType, jurisdiction, side, amount]
    );
  }
  return runId;
}

interface Row {
  tax_type: string;
  jurisdiction: string;
  period_start: string;
  amount: string;
  due_date: string | null;
  deposit_frequency: string | null;
  status: string;
}

async function rows(runId: string): Promise<Row[]> {
  const r = await query<Row>(
    `SELECT tax_type, jurisdiction, period_start::text, amount::text, due_date::text, deposit_frequency, status
       FROM employer_tax_liabilities WHERE pay_run_id = $1 ORDER BY tax_type, jurisdiction`,
    [runId]
  );
  return r.rows;
}

const FEDERAL_2000: Line[] = [
  ['fit', 'US-FEDERAL', 'EE', '1082.00'],
  ['fica_ss', 'US-FEDERAL', 'EE', '372.00'],
  ['fica_ss', 'US-FEDERAL', 'ER', '372.00'],
  ['fica_medicare', 'US-FEDERAL', 'EE', '87.00'],
  ['fica_medicare', 'US-FEDERAL', 'ER', '87.00'],
];

afterAll(async () => {
  await closeDatabase();
});

describe('a semiweekly entity approves a run of 2,000.00 of 941 tax paid Friday 31 July 2026', () => {
  let s: Scene;
  let runId: string;

  beforeAll(async () => {
    s = await scene('MNE-001-979 · semiweekly');
    runId = await calculatedRun(s, '2026-07-31', [
      ...FEDERAL_2000,
      ['futa', 'US-FEDERAL', 'ER', '36.00'],
      ['sit', 'US-CA', 'EE', '180.00'],
      ['sdi', 'US-CA', 'EE', '78.00'],
      ['suta', 'US-CA', 'ER', '204.00'],
    ]);
  }, 120_000);

  it('leaves one pending row per tax: 941 by 5 August, FUTA carried to 31 January, California with no date', async () => {
    const r = await approvePayRun(runId, s.f.userId, entityScope(s.f.tenantId, s.f.entityId));
    expect(await rows(runId)).toEqual([
      { tax_type: '941_federal', jurisdiction: 'US-FEDERAL', period_start: '2026-07-31', amount: '2000.00', due_date: '2026-08-05', deposit_frequency: 'semi_weekly', status: 'pending' },
      { tax_type: 'futa', jurisdiction: 'US-FEDERAL', period_start: '2026-07-31', amount: '36.00', due_date: '2027-01-31', deposit_frequency: 'quarterly', status: 'pending' },
      { tax_type: 'sdi', jurisdiction: 'US-CA', period_start: '2026-07-31', amount: '78.00', due_date: null, deposit_frequency: null, status: 'pending' },
      { tax_type: 'sit', jurisdiction: 'US-CA', period_start: '2026-07-31', amount: '180.00', due_date: null, deposit_frequency: null, status: 'pending' },
      { tax_type: 'suta', jurisdiction: 'US-CA', period_start: '2026-07-31', amount: '204.00', due_date: null, deposit_frequency: null, status: 'pending' },
    ]);
    expect(r.usDepositSchedule).toEqual({ value: 'semiweekly', defined: false });
    const notComputed = r.hallazgos.find((h) => h.codigo === 'us_state_deposit_date_not_computed');
    expect(notComputed?.mensaje).toEqual({
      key: 'payroll.finding.us_state_deposit_date_not_computed',
      params: { count: 3, jurisdictions: 'US-CA' },
    });
    expect(r.renglones.map((x) => x.accion)).toEqual(['creado', 'creado', 'creado', 'creado', 'creado']);
  });

  it('accruing the same run again does not duplicate a row', async () => {
    const again = await acumularPasivoPatronal({ tenantId: s.f.tenantId, payRunId: runId });
    expect(again.renglones.map((x) => x.accion)).toEqual(['actualizado', 'actualizado', 'actualizado', 'actualizado', 'actualizado']);
    expect(await rows(runId)).toHaveLength(5);
  });
});

describe('a later run moves the date of an earlier pending row, and never a deposited one', () => {
  let s: Scene;

  beforeAll(async () => {
    s = await scene('MNE-001-979 · moves');
  }, 120_000);

  it('FUTA 300.00 of March is carried; 250.00 of April makes 550.00 and both are due 31 July', async () => {
    const march = await calculatedRun(s, '2026-03-31', [['futa', 'US-FEDERAL', 'ER', '300.00']]);
    await approvePayRun(march, s.f.userId, entityScope(s.f.tenantId, s.f.entityId));
    expect((await rows(march))[0]).toMatchObject({ amount: '300.00', due_date: '2027-01-31' });

    const april = await calculatedRun(s, '2026-04-30', [['futa', 'US-FEDERAL', 'ER', '250.00']]);
    const r = await approvePayRun(april, s.f.userId, entityScope(s.f.tenantId, s.f.entityId));
    expect((await rows(april))[0]).toMatchObject({ amount: '250.00', due_date: '2026-07-31', deposit_frequency: 'quarterly' });
    expect((await rows(march))[0]).toMatchObject({ amount: '300.00', due_date: '2026-07-31', status: 'pending' });
    expect(r.hallazgos.find((h) => h.codigo === 'us_deposit_date_moved')?.mensaje).toEqual({
      key: 'payroll.finding.us_deposit_date_moved',
      params: { count: 1, rows: 'futa 2026-03-31: 2027-01-31 → 2026-07-31' },
    });
  });

  it('110,000 accumulated by Tuesday 10 March is due Wednesday 11 March; Monday\'s deposited row keeps its date', async () => {
    const monday = await calculatedRun(s, '2026-03-09', [['fit', 'US-FEDERAL', 'EE', '60000.00']]);
    await approvePayRun(monday, s.f.userId, entityScope(s.f.tenantId, s.f.entityId));
    expect((await rows(monday))[0]).toMatchObject({ tax_type: '941_federal', due_date: '2026-03-13', deposit_frequency: 'semi_weekly' });
    await query(
      `UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = '2026-03-10T15:00:00Z' WHERE pay_run_id = $1`,
      [monday]
    );

    const tuesday = await calculatedRun(s, '2026-03-10', [['fit', 'US-FEDERAL', 'EE', '50000.00']]);
    await approvePayRun(tuesday, s.f.userId, entityScope(s.f.tenantId, s.f.entityId));
    expect((await rows(tuesday))[0]).toMatchObject({ amount: '50000.00', due_date: '2026-03-11', deposit_frequency: 'next_day' });
    expect((await rows(monday))[0]).toMatchObject({ due_date: '2026-03-13', deposit_frequency: 'semi_weekly', status: 'deposited' });
  });
});

describe('two sessions at once (MNE-001-1434)', () => {
  it('two runs approved at once: the second counts the FUTA of the first, and 550.00 are due 31 July', async () => {
    const s = await scene('MNE-001-979 · two approvals');
    const march = await calculatedRun(s, '2026-03-31', [['futa', 'US-FEDERAL', 'ER', '300.00']]);
    const april = await calculatedRun(s, '2026-04-30', [['futa', 'US-FEDERAL', 'ER', '250.00']]);
    const { waited, outcome } = await whileUncommitted(
      async (client) => {
        await client.query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1`, [march]);
        await acumularPasivoPatronal({ tenantId: s.f.tenantId, payRunId: march }, client);
      },
      () => approvePayRun(april, s.f.userId, entityScope(s.f.tenantId, s.f.entityId))
    );
    expect([waited, outcome.status]).toEqual([true, 'fulfilled']);
    expect((await rows(march))[0]).toMatchObject({ amount: '300.00', due_date: '2026-07-31' });
    expect((await rows(april))[0]).toMatchObject({ amount: '250.00', due_date: '2026-07-31' });
  }, 120_000);

  it('a row deposited while another run is approved keeps its date, and no finding says it moved', async () => {
    const s = await scene('MNE-001-979 · deposit meanwhile');
    const scope = entityScope(s.f.tenantId, s.f.entityId);
    const march = await calculatedRun(s, '2026-03-31', [['futa', 'US-FEDERAL', 'ER', '300.00']]);
    await approvePayRun(march, s.f.userId, scope);
    const april = await calculatedRun(s, '2026-04-30', [['futa', 'US-FEDERAL', 'ER', '250.00']]);
    const { waited, outcome } = await whileUncommitted(
      (client) => client.query(
        `UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = '2026-04-20T15:00:00Z' WHERE pay_run_id = $1`, [march]
      ),
      () => approvePayRun(april, s.f.userId, scope)
    );
    expect(waited).toBe(true);
    expect((await rows(march))[0]).toMatchObject({ due_date: '2027-01-31', status: 'deposited' });
    if (outcome.status !== 'fulfilled') throw outcome.reason;
    expect(outcome.value.hallazgos.map((h) => h.codigo)).not.toContain('us_deposit_date_moved');
  }, 120_000);
});

describe('an entity that answers monthly', () => {
  it('deposits a January run by 15 February', async () => {
    const s = await scene('MNE-001-979 · monthly');
    await seedPolicies({ tenantId: s.f.tenantId });
    await resolvePolicy({ tenantId: s.f.tenantId }, 'us_federal_deposit_schedule', 'monthly', s.f.userId);
    const runId = await calculatedRun(s, '2026-01-30', FEDERAL_2000);
    const r = await approvePayRun(runId, s.f.userId, entityScope(s.f.tenantId, s.f.entityId));
    expect(await rows(runId)).toEqual([
      { tax_type: '941_federal', jurisdiction: 'US-FEDERAL', period_start: '2026-01-30', amount: '2000.00', due_date: '2026-02-15', deposit_frequency: 'monthly', status: 'pending' },
    ]);
    expect(r.usDepositSchedule).toEqual({ value: 'monthly', defined: true });
  }, 120_000);
});

describe('without the next-day threshold in force', () => {
  it('the approval refuses by key, naming it and the pay date, and the run stays calculated with no row', async () => {
    const s = await scene('MNE-001-979 · no threshold');
    const runId = await calculatedRun(s, '2026-07-31', FEDERAL_2000);
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'federal_deposit.next_day_threshold'`);
    await expect(approvePayRun(runId, s.f.userId, entityScope(s.f.tenantId, s.f.entityId))).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'federal_deposit.next_day_threshold', jurisdiction: 'US', date: '2026-07-31' } },
    });
    const run = await query<{ status: string }>(`SELECT status FROM pay_runs WHERE id = $1`, [runId]);
    expect(run.rows[0].status).toBe('calculated');
    expect(await rows(runId)).toEqual([]);
  }, 120_000);
});
