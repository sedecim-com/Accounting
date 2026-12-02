import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { generateForm940, type Form940Data } from '../../src/services/payroll/usa/forms/form-940-generator.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-981 (#1084), part 2 · LINE 11, SCHEDULE A AND THE ACCRUAL OF THE
// CREDIT REDUCTION, AGAINST THE ROWS MIGRATION 366 LOADS
//
// IRC §3302(c)(2)(A), https://uscode.house.gov/us/usc/t26/s3302/, read
// 2026-12-02: the credit is reduced «by 5 percent of the tax imposed by section
// 3301 with respect to the wages paid … attributable to such State». Schedule A
// (Form 940), https://www.irs.gov/pub/irs-prior/f940sa--2025.pdf and --2026.pdf,
// read 2026-12-02: «The credit reduction rate for California is 0.012 (1.2%)»
// (2025); «… is 0.015 (1.5%)» (2026).
//
// Hand figures, written before the code:
//  · A (the acceptance case): a California worker paid 52,000.00 on 2025-03-28,
//    06-27, 09-26 and 12-19 = 208,000.00; the runs booked 126.00 of FUTA. Line 7
//    7,000.00, line 8 42.00, Schedule A CA 7,000.00 × 0.012 = 84.00 = line 11,
//    line 12 126.00 = what was booked: no difference.
//  · B: 10,000.00 paid in California on 2026-07-31 through the real
//    calculator. By default (each run at the last known rate) the paycheck's
//    FUTA is 7,000 × (0.006 + 0.015) = 147.00 and the 940 of 2026 shows line 11
//    105.00, line 12 147.00, nothing to report. With `at_year_end` the same
//    paycheck books 42.00, and the 940 names the 105.00 not yet booked
//    (42.00 − 147.00 = −105.00).
//  · C: 2027 has no list loaded: the 940 is refused by key and writes nothing.
// ============================================================

interface Scene { f: Fixture; schedule: string; worker: string }

async function scene(name: string): Promise<Scene> {
  const f = await crearInquilino(name, { pais: 'US' });
  const schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2025-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  const worker = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, 'US-981B', 'Worker', 'Synthetic', '2020-01-01', 'active', 'US', $4, $5,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'CA')`,
    [worker, f.tenantId, f.entityId, encrypt('000-00-0981'), schedule]
  );
  return { f, schedule, worker };
}

async function period(s: Scene, payDate: string, status: string): Promise<{ periodId: string; runId: string }> {
  const periodId = uuidv4();
  const year = Number(payDate.slice(0, 4));
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4::date - 27, $4::date, $4::date, $5, 'draft')`,
    [periodId, s.f.tenantId, s.schedule, payDate, year]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', $4, $5, $6)`,
    [runId, s.f.tenantId, periodId, status, year, s.f.userId]
  );
  return { periodId, runId };
}

/** An approved run whose one paycheck is written by hand, as a 2025 run would have left it (no 2025 California tables are loaded). */
async function handRun(s: Scene, payDate: string, gross: string, futa: string): Promise<void> {
  const { runId } = await period(s, payDate, 'approved');
  const paycheck = uuidv4();
  await query(
    `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, taxable_wages_futa, futa, net_pay)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $5)`,
    [paycheck, s.f.tenantId, runId, s.worker, gross, futa]
  );
  await query(
    `INSERT INTO paycheck_taxes (paycheck_id, tax_type, jurisdiction, employee_employer, taxable_wages, tax_amount)
     VALUES ($1, 'futa', 'US-FEDERAL', 'ER', $2, $3), ($1, 'suta', 'US-CA', 'ER', $2, 0)`,
    [paycheck, gross, futa]
  );
}

/** A run paid `payDate` through the real calculator, then approved. */
async function calculatedRun(s: Scene, payDate: string, amount: number): Promise<string> {
  const { periodId, runId } = await period(s, payDate, 'draft');
  await calculatePayRun(
    runId,
    {
      tenant_id: s.f.tenantId, pay_period_id: periodId, created_by: s.f.userId,
      employee_inputs: [{ employee_id: s.worker, earnings: [{ earning_type: 'salary', amount }] }],
    },
    entityScope(s.f.tenantId, s.f.entityId)
  );
  await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, s.f.tenantId]);
  return runId;
}

async function futaOf(runId: string): Promise<{ futa: string; rate: string; tax: string }> {
  const r = await query<{ futa: string; rate: string; tax: string }>(
    `SELECT p.futa::text AS futa, pt.rate::text AS rate, pt.tax_amount::text AS tax
       FROM paychecks p JOIN paycheck_taxes pt ON pt.paycheck_id = p.id AND pt.tax_type = 'futa'
      WHERE p.pay_run_id = $1`,
    [runId]
  );
  return r.rows[0];
}

afterAll(async () => {
  await closeDatabase();
});

describe('A · a California worker paid 208,000.00 in 2025 (the acceptance case)', () => {
  let a: Scene;
  let form: Form940Data;

  beforeAll(async () => {
    a = await scene('MNE-001-981 · credit reduction 2025');
    await handRun(a, '2025-03-28', '52000.00', '126.00');
    for (const day of ['2025-06-27', '2025-09-26', '2025-12-19']) await handRun(a, day, '52000.00', '0.00');
    form = await generateForm940(a.f.tenantId, a.f.entityId, 2025);
  }, 120_000);

  it('Schedule A: CA, 7,000.00 × 0.012 = 84.00; line 11 84.00 and line 12 126.00', () => {
    expect(form.line_7_total_taxable_wages).toBe(7000);
    expect(form.line_8_futa_before_adjustments).toBe(42);
    expect(form.schedule_a).toEqual({
      states: ['CA'],
      credit_reduction: [{ state: 'CA', futa_taxable_wages: 7000, rate: '0.012', credit_reduction: 84 }],
    });
    expect(form.line_11_credit_reduction).toBe(84);
    expect(form.line_12_total_futa).toBe(126);
    expect([form.line_1a_state, form.line_1b_multi_state, form.line_2_credit_reduction]).toEqual(['CA', false, true]);
  });

  it('the 126.00 booked is line 12: only lines 9 and 10 are left to the reader', () => {
    expect(form.futa_booked).toBe(126);
    expect(form.findings.map((h) => h.codigo)).toEqual(['form_940_lines_9_and_10_not_prepared']);
  });
});

describe('B · 10,000.00 paid in California on 2026-07-31, through the calculator', () => {
  let byDefault: Scene;
  let atYearEnd: Scene;
  let runDefault: string;
  let runYearEnd: string;
  let formDefault: Form940Data;
  let formYearEnd: Form940Data;

  beforeAll(async () => {
    byDefault = await scene('MNE-001-981 · accrual each run');
    atYearEnd = await scene('MNE-001-981 · accrual at year end');
    await seedPolicies({ tenantId: atYearEnd.f.tenantId });
    await resolvePolicy({ tenantId: atYearEnd.f.tenantId }, 'us_futa_credit_reduction_accrual', 'at_year_end', atYearEnd.f.userId);
    runDefault = await calculatedRun(byDefault, '2026-07-31', 10000);
    runYearEnd = await calculatedRun(atYearEnd, '2026-07-31', 10000);
    formDefault = await generateForm940(byDefault.f.tenantId, byDefault.f.entityId, 2026);
    formYearEnd = await generateForm940(atYearEnd.f.tenantId, atYearEnd.f.entityId, 2026);
  }, 600_000);

  it('by default the paycheck accrues 7,000 × 0.021 = 147.00 of FUTA', async () => {
    expect(await futaOf(runDefault)).toEqual({ futa: '147.00', rate: '0.021000', tax: '147.00' });
  });

  it('at year end it accrues 42.00, the rate after the maximum credit only', async () => {
    expect(await futaOf(runYearEnd)).toEqual({ futa: '42.00', rate: '0.006000', tax: '42.00' });
  });

  it('the 940 is the same under both: line 11 105.00, line 12 147.00', () => {
    for (const form of [formDefault, formYearEnd]) {
      expect(form.line_8_futa_before_adjustments).toBe(42);
      expect(form.line_11_credit_reduction).toBe(105);
      expect(form.line_12_total_futa).toBe(147);
    }
  });

  it('by default nothing is left to book; at year end the 940 names the 105.00', () => {
    expect(formDefault.findings.map((h) => h.codigo)).toEqual(['form_940_lines_9_and_10_not_prepared']);
    const h = formYearEnd.findings.find((x) => x.codigo === 'form_940_futa_booked_differs');
    expect(h?.mensaje).toMatchObject({ params: { booked: '42.00', form: '147.00', difference: '-105.00' } });
  });
});

describe('C · 2027 has no list of credit reduction states loaded', () => {
  it('the 940 is refused by key, naming futa.credit_reduction.list, and no filing is written', async () => {
    const c = await scene('MNE-001-981 · no list');
    const err = await generateForm940(c.f.tenantId, c.f.entityId, 2027).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey?.params).toMatchObject({ key: 'futa.credit_reduction.list', date: '2027-12-31', gap: 'never_loaded' });
    const filed = await query(`SELECT 1 FROM tax_form_filings WHERE tenant_id = $1 AND form_type = '940'`, [c.f.tenantId]);
    expect(filed.rowCount).toBe(0);
  });
});
