import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { generateW2 } from '../../src/services/payroll/usa/forms/w2-generator.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-275 · THE SOCIAL SECURITY CAP HAS ONE SOURCE (#91)
//
// FICA (employee and employer) and box 3 of the W-2 read `ss.wage_base` from
// legal_parameters on the pay date and the W-2 year, and refuse by key
// without it. On develop FICA fell back to 168,600 and the W-2 carried its own
// table, {2026: 183600}. Migration 355 loads 2024, 2025 and 2026 from the IRS
// Publication 15 of each year; the refusals delete them, and
// `apartarCatalogos` gives the table back.
//
// Hand figures: one monthly paycheck of 200,000.00 paid 2026-07-31.
// SS taxable = min(200,000, 184,500) = 184,500.00; 184,500 × 6.2 % = 11,439.00,
// employee and employer alike. W-2: box 3 = 184,500.00, box 4 = 11,439.00,
// box 5 = 200,000.00.
// ============================================================

apartarCatalogos('legal_parameters');

const noWageBase = () => query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'ss.wage_base'`);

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
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, NULL)`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0275'), scheduleId]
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
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 200000 }] }],
    },
    entityScope(f.tenantId, f.entityId)
  );

beforeAll(async () => {
  f = await crearInquilino('MNE-001-275 · ss wage base', { pais: 'US' });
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

describe('migration 355', () => {
  it.each([
    ['2024-12-31', '168600.0000'],
    ['2025-01-01', '176100.0000'],
    ['2025-12-31', '176100.0000'],
    ['2026-07-31', '184500.0000'],
  ])('a migrated base has the wage base in force on %s: %s', async (day, value) => {
    const row = await legalParameterAt('US', 'ss.wage_base', day);
    expect(row.value).toBe(value);
    expect(row.sourceUrl).toMatch(/^https:\/\/www\.irs\.gov\/pub\/irs-prior\/p15--20\d\d\.pdf$/);
  });

  it('a pay date before 2024 has none: the law that ruled then is not loaded', async () => {
    await expect(legalParameterAt('US', 'ss.wage_base', '2023-12-29')).rejects.toMatchObject({ gap: 'not_yet_in_force' });
  });
});

describe('a US run and its W-2 with the migrated wage base', () => {
  let employeeId: string;

  beforeAll(async () => {
    employeeId = await usEmployee('US-275-B');
    const runId = await newRun();
    await run(runId, employeeId);
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1`, [runId]);
  });

  it('FICA withholds 11,439.00 on 184,500.00, employee and employer alike', async () => {
    const r = await query<{ taxable_wages_fica: string; fica_ss_withheld: string; fica_ss_employer: string }>(
      `SELECT taxable_wages_fica, fica_ss_withheld, fica_ss_employer FROM paychecks WHERE employee_id = $1`,
      [employeeId]
    );
    expect(r.rows).toHaveLength(1);
    expect(Number(r.rows[0].taxable_wages_fica)).toBe(200000);
    expect(Number(r.rows[0].fica_ss_withheld).toFixed(2)).toBe('11439.00');
    expect(Number(r.rows[0].fica_ss_employer).toFixed(2)).toBe('11439.00');
  });

  it('the W-2 of 200,000 in 2026 gives box 3 = 184,500.00 and box 4 = 11,439.00', async () => {
    const w2 = await generateW2(employeeId, 2026, entityScope(f.tenantId, f.entityId));
    expect(w2.box_3_ss_wages.toFixed(2)).toBe('184500.00');
    expect(w2.box_4_ss_withheld.toFixed(2)).toBe('11439.00');
    expect(w2.box_5_medicare_wages.toFixed(2)).toBe('200000.00');
  });

  it('without the row the W-2 refuses by key and files nothing', async () => {
    await query(`DELETE FROM tax_form_filings WHERE employee_id = $1`, [employeeId]);
    await noWageBase();
    await expect(generateW2(employeeId, 2026, entityScope(f.tenantId, f.entityId))).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'ss.wage_base', date: '2026-12-31' } },
    });
    const filed = await query(`SELECT 1 FROM tax_form_filings WHERE employee_id = $1`, [employeeId]);
    expect(filed.rows).toHaveLength(0);
  });
});

describe('a US run with no wage base in force', () => {
  it('refuses by key, naming ss.wage_base and the pay date, and writes no paycheck', async () => {
    await noWageBase();
    const employeeId = await usEmployee('US-275-A');
    const runId = await newRun();
    await expect(run(runId, employeeId)).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'ss.wage_base', jurisdiction: 'US', date: '2026-07-31', gap: 'never_loaded' } },
    });
    const written = await query(`SELECT 1 FROM paychecks WHERE pay_run_id = $1`, [runId]);
    expect(written.rows).toHaveLength(0);
  });
});
