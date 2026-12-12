import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';

// ============================================================
// MNE-001-942 (#1076) · ONE MONTHLY SUBSIDY A CALENDAR MONTH, AND THE MONTHLY
// INCOME OF A PERIOD SHORTER THAN A MONTH IS A PANEL KEY
//
// Decree DOF 31-12-2025, Artículo Segundo, fourth paragraph: «Cuando los
// pagos por salarios sean por periodos menores a un mes, la cantidad del
// subsidio para el empleo que corresponda a la persona trabajadora, no podrá
// exceder el monto mensual máximo [...]».
//
// THE FIGURES ARE WORKED BY HAND (UMA 2026 monthly 3 566.22 × 15.02 % =
// 535.646244 → 535.65, rounding `producto_al_centavo`):
//
//   A week: 535.65 × 7 / 30.4 = 123.3404 → 123.34. October 2026 has five
//   Fridays (2, 9, 16, 23, 30): four weeks cause 493.36, the fifth only
//   535.65 − 493.36 = 42.29 (it caused 123.34 before, 616.70 in the month).
//   The week paid 25 September is September's: 123.34.
//   2 000.00 a week is 8 666.67 (× 52 / 12) or 8 685.71 (÷ 7 × 30.4) a month,
//   both under 11 492.66, so the panel key is not asked.
//
//   A fortnight of 5 700.00, paid 15 November 2026: 11 400.00 (× 2), under
//   the cap, or 11 552.00 (÷ 15 × 30.4), over it. By default no subsidy;
//   with `period_wage_times_periods_per_month`, 535.65 × 15 / 30.4 = 264.30.
// ============================================================

interface Paycheck {
  subsidy: string;
  details: Record<string, unknown>;
}

const salary = (amount: number) => ({ earning_type: 'salary', amount, cfdi_clave_sat: '001' });

async function company(name: string, frequency: 'weekly' | 'quincenal'): Promise<{ f: Fixture; scheduleId: string }> {
  const f = await crearInquilino(name);
  await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, $4, $4, 'MX', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId, frequency]
  );
  return { f, scheduleId };
}

async function newPeriod(f: Fixture, scheduleId: string, start: string, end: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
    [id, f.tenantId, scheduleId, start, end]
  );
  return id;
}

async function newEmployee(f: Fixture, scheduleId: string, num: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
       tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba',
       '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', $5,
       '330.0000', '01', '02', $6, 'salary', 'MXN')`,
    [id, f.tenantId, f.entityId, num, num.replace(/\D/g, '').padStart(11, '9'), scheduleId]
  );
  return id;
}

async function paid(f: Fixture, periodId: string, employeeId: string, amount: number): Promise<Paycheck> {
  const input = {
    tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
    employee_inputs: [{ employee_id: employeeId, earnings: [salary(amount)] }],
  };
  const scope = entityScope(f.tenantId, f.entityId);
  const runId = await createPayRun(input, scope);
  await calculatePayRun(runId, input, scope);
  return (await query<Paycheck>(
    `SELECT subsidio_empleo::numeric(14,2)::text AS subsidy, calculation_details AS details
       FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
    [runId, f.tenantId]
  )).rows[0];
}

describe('a month of weekly paychecks causes one monthly subsidy, not one per pay date', () => {
  let september: Paycheck;
  const october: Paycheck[] = [];
  let fifthNote: string;

  beforeAll(async () => {
    const { f, scheduleId } = await company('MNE-001-942 · weekly', 'weekly');
    const worker = await newEmployee(f, scheduleId, 'MX-942-1');
    september = await paid(f, await newPeriod(f, scheduleId, '2026-09-19', '2026-09-25'), worker, 2000);
    const weeks: Array<[string, string]> = [
      ['2026-09-26', '2026-10-02'], ['2026-10-03', '2026-10-09'], ['2026-10-10', '2026-10-16'],
      ['2026-10-17', '2026-10-23'], ['2026-10-24', '2026-10-30'],
    ];
    for (const [start, end] of weeks) october.push(await paid(f, await newPeriod(f, scheduleId, start, end), worker, 2000));
    fifthNote = (await query<{ notes: string }>(
      `SELECT t.calculation_notes AS notes FROM paycheck_taxes t JOIN paychecks p ON p.id = t.paycheck_id
        JOIN pay_runs r ON r.id = p.pay_run_id JOIN pay_periods pp ON pp.id = r.pay_period_id
       WHERE p.tenant_id = $1 AND pp.pay_date = '2026-10-30' AND t.tax_type = 'subsidio_empleo'`,
      [f.tenantId]
    )).rows[0].notes;
  });

  it('ACCEPTANCE: four weeks cause 123.34 each and the fifth only 42.29, the month 535.65', () => {
    expect(october.map((p) => p.subsidy)).toEqual(['123.34', '123.34', '123.34', '123.34', '42.29']);
    const month = october.reduce((sum, p) => sum + Math.round(Number(p.subsidy) * 100), 0) / 100;
    expect(month.toFixed(2)).toBe('535.65');
  });

  it('a week paid in September is September\'s: it does not use up October', () => {
    expect(september.subsidy).toBe('123.34');
  });

  it('the fifth paycheck records the ceiling and its note says why', () => {
    expect(october[4].details.employment_subsidy_monthly_ceiling).toEqual({
      month: '2026-10',
      monthly: '535.65',
      caused_by_other_paychecks_of_month: '493.36',
      before_ceiling: '123.34',
      caused: '42.29',
    });
    expect(october[3].details).not.toHaveProperty('employment_subsidy_monthly_ceiling');
    expect(fifthNote).toMatch(/monthly ceiling 535\.65: other paychecks paid in 2026-10 already caused 493\.36/);
  });
});

describe('the monthly income of a fortnight is the panel key employment_subsidy_eligibility_base', () => {
  it('ACCEPTANCE: 5,700.00 a fortnight gets no subsidy by default (11,552.00) and 264.30 by the periods (11,400.00)', async () => {
    const byDefault = await company('MNE-001-942 · fortnight, default', 'quincenal');
    const a = await paid(
      byDefault.f, await newPeriod(byDefault.f, byDefault.scheduleId, '2026-11-01', '2026-11-15'),
      await newEmployee(byDefault.f, byDefault.scheduleId, 'MX-942-2'), 5700
    );
    expect(a.subsidy).toBe('0.00');

    const byPeriods = await company('MNE-001-942 · fortnight, periods', 'quincenal');
    await resolvePolicy(
      { tenantId: byPeriods.f.tenantId, entityId: byPeriods.f.entityId },
      'employment_subsidy_eligibility_base', 'period_wage_times_periods_per_month', byPeriods.f.userId, 'MNE-001-942 test'
    );
    const b = await paid(
      byPeriods.f, await newPeriod(byPeriods.f, byPeriods.scheduleId, '2026-11-01', '2026-11-15'),
      await newEmployee(byPeriods.f, byPeriods.scheduleId, 'MX-942-3'), 5700
    );
    expect(b.subsidy).toBe('264.30');
  });
});
