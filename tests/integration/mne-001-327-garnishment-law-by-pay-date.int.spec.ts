import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { calculateGarnishments } from '../../src/services/payroll/usa/garnishments/garnishment-engine.js';
import { recordGarnishment } from '../../src/services/payroll/common/garnishment-service.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { checkLegalParametersInForce } from '../../src/ai/doctor-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-327 part 2 · THE GARNISHMENT CAPS ARE THE LAW OF THE PAY DATE (#123)
//
// The engine read the federal minimum wage and the CCPA Title III limits from
// constants (FMW_PER_HOUR = 7.25, 25 %, 30 ×, 50/55/60/65 %). Now it reads them
// from legal_parameters on the pay date and refuses by key without a row.
// Migration 358 loads them from dol.gov; `apartarCatalogos` gives the table back.
//
// Hand figures (7.25 × 30 = 217.50 a week; the lesser of 25 % and the excess):
//   weekly 1,000.00 → 250.00 · weekly 250.00 → 32.50 · weekly 217.50 → 0
//   a synthetic 10.00 from 2027-01-01: weekly 250.00 paid 2027-01-08 → 0 (250 < 300);
//   paid 2026-12-31 → still 32.50.
// ============================================================

apartarCatalogos('legal_parameters');

let f: Fixture;
let scheduleId: string;
let periodId: string;
const MW = 'https://www.dol.gov/agencies/whd/minimum-wage';
const LAW = 'https://www.dol.gov/sites/dolgov/files/WHD/legacy/files/garn01.pdf';

async function usEmployee(number: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0358'), scheduleId]
  );
  return id;
}

async function creditorOrder(employeeId: string, amount = '900'): Promise<void> {
  await query(
    `INSERT INTO garnishments (employee_id, garnishment_type, priority, amount_type, amount_value,
       start_date, is_active, metadata)
     VALUES ($1, 'creditor', 1, 'fixed', $2, '2026-01-01', true, '{}'::jsonb)`,
    [employeeId, amount]
  );
}

const weekly = (employee_id: string, disposable: number, pay_date: string) =>
  calculateGarnishments({ employee_id, disposable_earnings: disposable, gross_wages: disposable, pay_frequency: 'weekly', pay_date });

async function newRun(): Promise<string> {
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  return runId;
}

const payRun = (runId: string, employeeId: string) =>
  calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 1500 }] }],
    },
    entityScope(f.tenantId, f.entityId)
  );

beforeAll(async () => {
  f = await crearInquilino('MNE-001-327 · garnishment law', { pais: 'US' });
  scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
       first_period_start, is_active)
     VALUES ($1, $2, $3, 'Weekly', 'weekly', 'US', '2026-01-03', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
       pay_date, tax_year, status)
     VALUES ($1, $2, $3, '2026-07-25', '2026-07-31', '2026-07-31', 2026, 'draft')`,
    [periodId, f.tenantId, scheduleId]
  );
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('migration 358', () => {
  it.each([
    ['minimum_wage.federal_hourly', '7.2500', '2009-07-24', MW],
    ['ccpa.creditor_share', '0.2500', '1970-07-01', LAW],
    ['ccpa.weekly_minimum_wage_multiple', '30.0000', '1970-07-01', LAW],
    ['ccpa.support_share.supporting_other_family', '0.5000', '1977-06-01', LAW],
    ['ccpa.support_share.not_supporting_other_family', '0.6000', '1977-06-01', LAW],
    ['ccpa.support_share.supporting_other_family_arrears', '0.5500', '1977-06-01', LAW],
    ['ccpa.support_share.not_supporting_other_family_arrears', '0.6500', '1977-06-01', LAW],
  ])('a migrated base has %s = %s in force on 2026-07-31, since %s', async (key, value, from, url) => {
    const row = await legalParameterAt('US', key, '2026-07-31');
    expect(row.value).toBe(value);
    expect(row.effectiveFrom).toBe(from);
    expect(row.sourceUrl).toBe(url);
  });

  it('the day before $7.25 took effect has no federal minimum wage loaded', async () => {
    await expect(legalParameterAt('US', 'minimum_wage.federal_hourly', '2009-07-23')).rejects.toMatchObject({ gap: 'not_yet_in_force' });
  });

  it('doctor finds every key with a reader in force on a migrated base', async () => {
    const check = await checkLegalParametersInForce('2026-12-01');
    expect(check.level, check.detail).toBe('ok');
  });
});

describe('the ordinary creditor cap on the pay date', () => {
  it.each([
    [1000, 250],
    [250, 32.5],
    [217.5, 0],
  ])('weekly disposable %s → %s', async (disposable, expected) => {
    const employeeId = await usEmployee(`US-358-${disposable}`);
    await creditorOrder(employeeId);
    const r = await weekly(employeeId, disposable, '2026-07-31');
    expect(r.total_withheld).toBe(expected);
    expect(r.per_order[0].cap_applied).toBe('CCPA 25% / 30×FMW');
  });

  it('a new minimum wage moves the floor from its own date, not before', async () => {
    await query(
      `INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
       VALUES ('US', 'minimum_wage.federal_hourly', '2027-01-01', '10.0000', 'USD', 'https://example.test/m327b', 'synthetic')`
    );
    const employeeId = await usEmployee('US-358-FMW');
    await creditorOrder(employeeId, '100');
    expect((await weekly(employeeId, 250, '2027-01-08')).total_withheld).toBe(0);
    expect((await weekly(employeeId, 250, '2026-12-31')).total_withheld).toBe(32.5);
  });
});

describe('without the law in force', () => {
  it('the writer refuses a second order by key, on the order\'s start date', async () => {
    const employeeId = await usEmployee('US-358-W');
    await creditorOrder(employeeId);
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'ccpa.creditor_share'`);
    await expect(
      recordGarnishment(
        { employee_id: employeeId, type: 'creditor', amount: '50', issuing_authority: 'Synthetic Court', start_date: '2026-08-01' },
        entityScope(f.tenantId, f.entityId)
      )
    ).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'ccpa.creditor_share', jurisdiction: 'US', date: '2026-08-01', gap: 'never_loaded' } },
    });
  });

  it('a pay run with a garnished worker refuses naming the key and the pay date, and writes no paycheck', async () => {
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'minimum_wage.federal_hourly'`);
    const employeeId = await usEmployee('US-358-R');
    await creditorOrder(employeeId);
    const runId = await newRun();
    await expect(payRun(runId, employeeId)).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'minimum_wage.federal_hourly', jurisdiction: 'US', date: '2026-07-31', gap: 'never_loaded' } },
    });
    const written = await query(`SELECT 1 FROM paychecks WHERE pay_run_id = $1`, [runId]);
    expect(written.rows).toHaveLength(0);
  });

  it('a worker with no order is still paid: the law is read only for a garnished paycheck', async () => {
    const employeeId = await usEmployee('US-358-N');
    const runId = await newRun();
    await payRun(runId, employeeId);
    const written = await query(`SELECT 1 FROM paychecks WHERE pay_run_id = $1`, [runId]);
    expect(written.rows).toHaveLength(1);
  });
});
