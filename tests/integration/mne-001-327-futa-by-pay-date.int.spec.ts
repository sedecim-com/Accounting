import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-327 · FUTA READS THE LAW OF THE PAY DATE (#123)
//
// The FUTA calculator reads futa.wage_base, futa.rate and futa.max_credit_rate
// from legal_parameters on the pay date and refuses by key without them. On
// develop it read tax_parameters and fell back to 7,000 and 0.6 %. Migration
// 356 loads 2024, 2025 and 2026 from the IRS Publication 15 of each year; the
// refusal deletes a row, and `apartarCatalogos` gives the table back.
//
// Hand figures: one monthly paycheck of 10,000.00 paid 2026-07-31, no YTD.
// FUTA taxable = min(10,000, 7,000) = 7,000.00; 6.0 % − 5.4 % = 0.6 %;
// 7,000 × 0.006 = 42.00.
// ============================================================

apartarCatalogos('legal_parameters');

let f: Fixture;
let scheduleId: string;
let periodId: string;

async function usEmployee(number: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0327'), scheduleId]
  );
  return id;
}

async function newRun(): Promise<string> {
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  return runId;
}

const run = (runId: string, employeeId: string) =>
  calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 10000 }] }],
    },
    entityScope(f.tenantId, f.entityId)
  );

beforeAll(async () => {
  f = await crearInquilino('MNE-001-327 · futa', { pais: 'US' });
  scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
       first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
       pay_date, tax_year, status)
     VALUES ($1, $2, $3, '2026-07-01', '2026-07-31', '2026-07-31', 2026, 'draft')`,
    [periodId, f.tenantId, scheduleId]
  );
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('migration 356', () => {
  it.each([
    ['futa.wage_base', '2024-12-31', '7000.0000'],
    ['futa.rate', '2025-01-01', '0.0600'],
    ['futa.max_credit_rate', '2025-12-31', '0.0540'],
    ['futa.wage_base', '2026-07-31', '7000.0000'],
    ['futa.rate', '2026-07-31', '0.0600'],
    ['futa.max_credit_rate', '2026-07-31', '0.0540'],
  ])('a migrated base has %s in force on %s: %s', async (key, day, value) => {
    const row = await legalParameterAt('US', key, day);
    expect(row.value).toBe(value);
    expect(row.effectiveFrom).toBe(`${day.slice(0, 4)}-01-01`);
    expect(row.sourceUrl).toBe(`https://www.irs.gov/pub/irs-prior/p15--${day.slice(0, 4)}.pdf`);
  });

  it('a pay date before 2024 has none: the law that ruled then is not loaded', async () => {
    await expect(legalParameterAt('US', 'futa.rate', '2023-12-29')).rejects.toMatchObject({ gap: 'not_yet_in_force' });
  });
});

describe('a US run with the migrated FUTA figures', () => {
  it('charges 42.00 on the first 7,000.00 of a 10,000.00 paycheck', async () => {
    const employeeId = await usEmployee('US-327-A');
    await run(await newRun(), employeeId);
    const r = await query<{ taxable_wages_futa: string; futa: string }>(
      `SELECT taxable_wages_futa, futa FROM paychecks WHERE employee_id = $1`,
      [employeeId]
    );
    expect(r.rows).toHaveLength(1);
    expect(Number(r.rows[0].futa).toFixed(2)).toBe('42.00');
    const line = await query<{ taxable_wages: string; rate: string; tax_amount: string }>(
      `SELECT t.taxable_wages, t.rate, t.tax_amount FROM paycheck_taxes t
         JOIN paychecks p ON p.id = t.paycheck_id
        WHERE p.employee_id = $1 AND t.tax_type = 'futa'`,
      [employeeId]
    );
    expect(line.rows).toHaveLength(1);
    expect(Number(line.rows[0].taxable_wages).toFixed(2)).toBe('7000.00');
    expect(Number(line.rows[0].rate)).toBe(0.006);
    expect(Number(line.rows[0].tax_amount).toFixed(2)).toBe('42.00');
  });
});

describe('a US run with no FUTA rate in force', () => {
  it('refuses by key, naming futa.rate and the pay date, and writes no paycheck', async () => {
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'futa.rate'`);
    const employeeId = await usEmployee('US-327-B');
    const runId = await newRun();
    await expect(run(runId, employeeId)).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'futa.rate', jurisdiction: 'US', date: '2026-07-31', gap: 'never_loaded' } },
    });
    const written = await query(`SELECT 1 FROM paychecks WHERE pay_run_id = $1`, [runId]);
    expect(written.rows).toHaveLength(0);
  });
});
