import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// #1515 · A NONRESIDENT ALIEN WORKER IS WITHHELD AS A RESIDENT (first half)
//
// Pub 15-T (2027): «You must provide a field for nonresident aliens to enter
// nonresident alien status», and their wages are withheld on the wages plus the
// amount of its Table 1 or Table 2 («Withholding Adjustment for Nonresident Alien
// Employees»). Pub 15 (2026) section 9: no exemption claim, withheld as single.
// Quoted in tests/payroll/usa/issue-1515-nonresident-alien-w4.spec.ts.
//
// Acceptance: a W-4 with nonresident_alien: true is stored; the pay run of that
// worker is refused naming the adjustment, and writes no paycheck; a worker
// without the flag is unchanged. Hand figure (2026 tables, single, biweekly
// 2,000.00): 52,000 − 8,600 = 43,400; 1,240.00 + 12 % × 23,500 = 4,060.00 ÷ 26 = 156.15.
// Synthetic people and SSNs only.
// ============================================================

let f: Fixture;
let srv: Servidor;
let schedule: string;

async function usEmployee(number: string, w4: Record<string, unknown>): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, is_exempt_fit, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', $7::jsonb, false, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-1515'), schedule, JSON.stringify(w4)]
  );
  return id;
}

/** A draft run paid on `payDate` (a period of its own), ready to calculate. */
async function runPaidOn(payDate: string): Promise<string> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $4, $4, $5, 'draft')`,
    [periodId, f.tenantId, schedule, payDate, Number(payDate.slice(0, 4))]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', $4, $5)`,
    [runId, f.tenantId, periodId, Number(payDate.slice(0, 4)), f.userId]
  );
  return runId;
}

/** What `pay-run calculate` does: 2,000.00 of salary for `employeeId`; the FIT withheld, or the refusal's message. */
async function calculate(runId: string, employeeId: string): Promise<string> {
  try {
    await calculatePayRun(
      runId,
      {
        tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
        employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 2000 }] }],
      },
      entityScope(f.tenantId, f.entityId)
    );
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
  const r = await query<{ fit: string }>(`SELECT fit_withheld::numeric(14,2)::text AS fit FROM paychecks WHERE pay_run_id = $1`, [runId]);
  expect(r.rows).toHaveLength(1);
  return r.rows[0].fit;
}

beforeAll(async () => {
  f = await crearInquilino('#1515 · nonresident alien W-4', { pais: 'US' });
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'biweekly', 'biweekly', 'US', '2025-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  srv = await levantar([['/v1/payroll', express.Router().use(negotiateLocale, payrollRouter)]], {
    ...sesionDe(f),
    permissions: ['payroll:read', 'payroll:update', 'payroll:create'],
  });
}, 120_000);

afterAll(async () => {
  await srv?.cerrar();
  await closeDatabase();
});

describe('the W-4 records nonresident alien status', () => {
  it('PUT /employees/:id/w4 stores nonresident_alien: true, and refuses it with an exemption claim or another status', async () => {
    const id = await usEmployee('US-1515-N', { filing_status: 'single' });
    const w4 = { form_year: 2026, filing_status: 'single', nonresident_alien: true, effective_from: '2026-01-01' };
    const ok = await pedir(srv, 'PUT', `/v1/payroll/employees/${id}/w4`, { w4_data: w4, reason: 'NRA W-4' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const row = await query<{ w4_data: unknown; is_exempt_fit: boolean }>('SELECT w4_data, is_exempt_fit FROM employees WHERE id = $1', [id]);
    expect(row.rows).toEqual([{ w4_data: w4, is_exempt_fit: false }]);

    const exempt = await pedir(srv, 'PUT', `/v1/payroll/employees/${id}/w4`,
      { w4_data: { form_year: 2026, nonresident_alien: true, exempt: true } }, { 'accept-language': 'en' });
    expect(exempt.status, JSON.stringify(exempt.body)).toBe(422);
    expect(JSON.stringify(exempt.body)).toContain('nonresident alien status cannot claim exemption');
    const married = await pedir(srv, 'PUT', `/v1/payroll/employees/${id}/w4`,
      { w4_data: { filing_status: 'married_jointly', nonresident_alien: true } }, { 'accept-language': 'es' });
    expect(married.status, JSON.stringify(married.body)).toBe(422);
    expect(JSON.stringify(married.body)).toContain('retiene como soltero');
    expect((await query('SELECT w4_data FROM employees WHERE id = $1', [id])).rows).toEqual([{ w4_data: w4 }]);
  });
});

describe('the pay run of a nonresident alien is refused naming the adjustment, not withheld as a resident', () => {
  it('the run is refused and writes no paycheck; a worker without the flag withholds 156.15 as before', async () => {
    const nra = await usEmployee('US-1515-A', { filing_status: 'single', nonresident_alien: true });
    const refusedRun = await runPaidOn('2026-07-17');
    const message = await calculate(refusedRun, nra);
    expect(message).toMatch(/^refused: .*nonresident alien status/s);
    expect(message).toMatch(/Withholding Adjustment for Nonresident Alien Employees/);
    expect((await query('SELECT 1 FROM paychecks WHERE pay_run_id = $1', [refusedRun])).rowCount).toBe(0);

    const resident = await usEmployee('US-1515-R', { filing_status: 'single' });
    expect(await calculate(await runPaidOn('2026-07-31'), resident)).toBe('156.15');
  });
});
