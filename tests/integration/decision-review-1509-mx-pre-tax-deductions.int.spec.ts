import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import type { DeductionLine } from '../../src/services/payroll/common/paycheck-service.js';
import { ValidationError } from '../../src/utils/errors.js';
import { t } from '../../src/i18n/index.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';

// ============================================================
// DECISION REVIEW #1509 · A MEXICAN DEDUCTION DOES NOT LOWER THE ISR BASE
// BECAUSE IT SAYS is_pre_tax
//
// LISR art. 96, second paragraph: «La retención se calculará aplicando a la
// totalidad de los ingresos obtenidos en un mes de calendario». Its fourth
// paragraph lets only «el impuesto local a los ingresos por salarios [...]
// siempre que la tasa de dicho impuesto no exceda del 5%» come off them, and
// RLISR art. 259 the worker's voluntary retirement contribution. On develop
// every deduction marked is_pre_tax left the base, a loan included.
//
// THE ACCEPTANCE, BY HAND. A fortnight (1 to 15 Nov 2026), salary 10,000.00:
//
//   loan 1,000.00, no is_pre_tax       base 10,000.00 (not 9,000.00)
//   loan 1,000.00, is_pre_tax=true     refused by key, no paycheck
//   local salary tax 3 %, 300.00       base 10,000.00 − 300.00 = 9,700.00
//   local salary tax 6 %, 600.00       refused by key (over 5 %)
//   voluntary retirement, 500.00       base 10,000.00 − 500.00 = 9,500.00
//
// All data synthetic.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.payroll.mx_pre_tax_deduction';

let f: Fixture;
let server: Servidor;
let run: string;
let period: string;
let employee: string;

beforeAll(async () => {
  f = await crearInquilino('Decision review 1509');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await loadClassOneRiskPremium(f.tenantId, f.entityId);
  const schedule = randomUUID();
  period = randomUUID();
  run = randomUUID();
  employee = randomUUID();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1,$2,$3,'Quincenal','quincenal','MX','2026-01-01',true)`,
    [schedule, f.tenantId, f.entityId]
  );
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1,$2,$3,'2026-11-01','2026-11-15','2026-11-15',2026,'draft')`,
    [period, f.tenantId, schedule]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1,$2,$3,'regular','draft',2026,$4)`,
    [run, f.tenantId, period, f.userId]
  );
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
       tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
     VALUES ($1,$2,$3,'MX-1509','Worker','Synthetic','2024-01-01','active','MX','XAXX010101000','XAXX010101HDFXXX01',
       '12345678901','700.0000','01','02',$4,'salary','MXN')`,
    [employee, f.tenantId, f.entityId, schedule]
  );
  server = await levantar([['/v1', Router().use(negotiateLocale)], ['/v1/payroll', payrollRouter]], {
    ...sesionDe(f),
    permissions: ['payroll:read', 'payroll:create', 'payroll:approve'],
  });
}, 180_000);

afterAll(async () => {
  await server?.cerrar();
  await closeDatabase();
});

/** The body of `POST /pay-runs/:id/calculate`: one worker, salary 10,000.00 and these deductions. */
const body = (deductions: Array<Record<string, unknown>>): Record<string, unknown> => ({
  pay_period_id: period,
  employee_inputs: [{ employee_id: employee, earnings: [{ earning_type: 'salary', amount: 10000 }], deductions }],
});

const calculateOverRest = (deductions: Array<Record<string, unknown>>, language: 'en' | 'es' = 'en') =>
  pedir(server, 'POST', `/v1/payroll/pay-runs/${run}/calculate`, body(deductions), { 'Accept-Language': language });

/** What the run's paycheck of the worker holds: ISR base, pre-tax and post-tax deductions. */
async function paycheck(): Promise<{ isr_base: string; pre_tax: string; post_tax: string } | undefined> {
  const { rows } = await query<{ isr_base: string; pre_tax: string; post_tax: string }>(
    `SELECT taxable_wages_isr::numeric(14,2)::text AS isr_base,
            pre_tax_deductions::numeric(14,2)::text AS pre_tax,
            post_tax_deductions::numeric(14,2)::text AS post_tax
       FROM paychecks WHERE pay_run_id = $1 AND employee_id = $2 AND tenant_id = $3`,
    [run, employee, f.tenantId]
  );
  return rows[0];
}

type ErrorBody = { errors: Array<{ code: string; message: string }> };

describe('decision review #1509: only the local salary tax and the RLISR art. 259 contribution lower the Mexican ISR base', () => {
  it('a 1,000.00 loan sent through REST without is_pre_tax keeps the ISR base at 10,000.00', async () => {
    const r = await calculateOverRest([{ deduction_type: 'loan_repayment', amount: 1000 }]);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect(await paycheck()).toEqual({ isr_base: '10000.00', pre_tax: '0.00', post_tax: '1000.00' });
    const stored = await query<{ is_pre_tax: boolean }>(
      `SELECT d.is_pre_tax FROM paycheck_deductions d JOIN paychecks p ON p.id = d.paycheck_id
        WHERE p.pay_run_id = $1 AND p.tenant_id = $2`,
      [run, f.tenantId]
    );
    expect(stored.rows).toEqual([{ is_pre_tax: false }]);
  }, 90_000);

  it('the same loan with is_pre_tax=true is refused by key in en and es, naming LISR art. 96, and nothing is written', async () => {
    const before = await paycheck();
    for (const language of ['en', 'es'] as const) {
      const r = await calculateOverRest([{ deduction_type: 'loan_repayment', is_pre_tax: true, amount: 1000 }], language);
      expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(422);
      const message = (r.body as ErrorBody).errors[0].message;
      expect(message).toBe(t(KEY, { employee: 'MX-1509', type: 'loan_repayment', reason: 'type' }, language));
      expect(message).toContain('LISR art. 96');
      expect(await paycheck(), 'the refused calculation replaced the paycheck').toEqual(before);
    }
  }, 90_000);

  it('the refusal is the key itself, where the terminal and REST meet', async () => {
    const deductions: DeductionLine[] = [{ deduction_type: 'loan_repayment', is_pre_tax: true, amount: 1000 }];
    const refusal = await calculatePayRun(
      run,
      {
        tenant_id: f.tenantId, pay_period_id: period, created_by: f.userId,
        employee_inputs: [{ employee_id: employee, earnings: [{ earning_type: 'salary', amount: 10000 }], deductions }],
      },
      entityScope(f.tenantId, f.entityId)
    ).then(() => null, (e: unknown) => e);
    expect(refusal).toBeInstanceOf(ValidationError);
    expect((refusal as ValidationError).messageKey).toEqual({
      key: KEY,
      params: { employee: 'MX-1509', type: 'loan_repayment', reason: 'type' },
    });
  }, 90_000);

  it('a local salary tax at 3 % lowers the base: 10,000.00 − 300.00 = 9,700.00', async () => {
    const r = await calculateOverRest([{ deduction_type: 'local_salary_tax', rate: 0.03, is_pre_tax: true, amount: 300 }]);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect(await paycheck()).toEqual({ isr_base: '9700.00', pre_tax: '300.00', post_tax: '0.00' });
  }, 90_000);

  it('a local salary tax at 3 % sent without is_pre_tax still lowers the base to 9,700.00: art. 96 says «deberán deducir»', async () => {
    const r = await calculateOverRest([{ deduction_type: 'local_salary_tax', rate: 0.03, amount: 300 }]);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect(await paycheck()).toEqual({ isr_base: '9700.00', pre_tax: '300.00', post_tax: '0.00' });
  }, 90_000);

  it('a local salary tax at 3 % with is_pre_tax=false is refused by key in en and es, naming art. 96', async () => {
    const before = await paycheck();
    for (const language of ['en', 'es'] as const) {
      const r = await calculateOverRest(
        [{ deduction_type: 'local_salary_tax', rate: 0.03, is_pre_tax: false, amount: 300 }], language
      );
      expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(422);
      const message = (r.body as ErrorBody).errors[0].message;
      expect(message).toBe(t(KEY, { employee: 'MX-1509', type: 'local_salary_tax', reason: 'mandatory' }, language));
      expect(message).toContain('LISR art. 96');
      expect(message).toContain('«deberán deducir»');
    }
    expect(await paycheck(), 'the refused calculation replaced the paycheck').toEqual(before);
  }, 90_000);

  it('a local salary tax at 6 % sent as pre-tax is refused by key: art. 96 takes it off only up to 5 %', async () => {
    const before = await paycheck();
    const r = await calculateOverRest([{ deduction_type: 'local_salary_tax', rate: 0.06, is_pre_tax: true, amount: 600 }]);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(422);
    expect((r.body as ErrorBody).errors[0].message)
      .toBe(t(KEY, { employee: 'MX-1509', type: 'local_salary_tax', reason: 'rate' }, 'en'));
    expect(await paycheck()).toEqual(before);
  }, 90_000);

  it('the voluntary retirement contribution of RLISR art. 259 lowers the base: 10,000.00 − 500.00 = 9,500.00', async () => {
    const r = await calculateOverRest([
      { deduction_type: 'voluntary_retirement_contribution', is_pre_tax: true, amount: 500 },
      { deduction_type: 'loan_repayment', is_pre_tax: false, amount: 1000 },
    ]);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect(await paycheck()).toEqual({ isr_base: '9500.00', pre_tax: '500.00', post_tax: '1000.00' });
  }, 90_000);
});
