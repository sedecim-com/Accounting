import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { calculateFiniquito } from '../../src/services/payroll/mx/finiquito-calculator.js';
import { planMonthlyProvisions } from '../../src/services/accruals/provisions-run.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { AccountingError } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1509 · THE DAILY WAGE DIVIDES THE ANNUAL SALARY BY 360
// UNLESS THE PANEL SAYS 365, AGAINST POSTGRES
//
// LFT art. 89, third paragraph: a monthly wage divides by thirty. The panel
// key `daily_salary_divisor` answers 360 by default; the settlement and the
// monthly provision read the same answer. Annual salary 120 000.00, hired
// 2020-01-01: 333.3333 a day (÷ 365 gave 328.7671), and a whole year of
// aguinaldo, 15 days, is 5 000.00 in both. The arithmetic is in
// daily-salary-divisor.spec.ts; here, who reads what.
// ============================================================

let f: Fixture;
let employeeId: string;
const KEY = 'daily_salary_divisor';

beforeAll(async () => {
  f = await crearInquilino('#1509 · daily salary divisor');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, annual_salary, riesgo_puesto,
       tipo_regimen_sat, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2020-01-01', 'active', 'MX',
       'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '349.3150', '120000.00', '01',
       '02', 'salary', 'MXN')`,
    [employeeId, f.tenantId, f.entityId, `D-${employeeId.slice(0, 8)}`]
  );
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

const ctx = () => ({ tenantId: f.tenantId, entityId: f.entityId });

const settle = () =>
  calculateFiniquito(
    { employee_id: employeeId, termination_date: '2026-12-31', last_paid_through: '2026-12-31', termination_reason: 'renuncia' },
    ctx()
  );

/** The provision's daily wage in December, and the year's aguinaldo summed over its twelve months. */
async function provisionYear(): Promise<{ daily: string | undefined; yearEndBonus: string }> {
  let yearEndBonus = new Decimal(0);
  let daily: string | undefined;
  for (let m = 1; m <= 12; m++) {
    const plan = await planMonthlyProvisions(f.entityId, f.periodos[m]);
    expect(plan.errors).toEqual([]);
    const row = plan.rows.find((r) => r.worker.id === employeeId);
    expect(row).toBeDefined();
    yearEndBonus = yearEndBonus.plus(row!.provision.aguinaldo);
    daily = row!.salary.diario;
  }
  return { daily, yearEndBonus: yearEndBonus.toFixed(2) };
}

describe('Decision review #1509 — daily_salary_divisor, written and read', () => {
  it('unanswered, the settlement and the provision divide by 360: 333.3333 a day, 5 000.00 of aguinaldo', async () => {
    const r = await settle();
    expect(r.basis.daily_wage).toBe('333.3333');
    expect(r.basis.daily_salary_divisor).toBe('360');
    expect(new Decimal(r.aguinaldo_amount).toFixed(2)).toBe('5000.00');
    expect(await provisionYear()).toEqual({ daily: '333.3333', yearEndBonus: '5000.00' });
  });

  it('answered 365, both go back to 328.7671 and 4 931.51', async () => {
    await resolvePolicy(ctx(), KEY, '365', f.userId);
    const r = await settle();
    expect(r.basis.daily_wage).toBe('328.7671');
    expect(new Decimal(r.aguinaldo_amount).toFixed(2)).toBe('4931.51');
    expect(await provisionYear()).toEqual({ daily: '328.7671', yearEndBonus: '4931.51' });
  });

  it('a value filed another way, outside the catalog, is refused, never read as 360', async () => {
    await query(`UPDATE policy_decisions SET resolved_value = '30' WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`, [
      f.tenantId,
      f.entityId,
      KEY,
    ]);
    const refused = await settle().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(AccountingError);
    expect((refused as AccountingError).messageKey?.key).toBe('error.POLICY_VALUE_UNKNOWN.payroll_reader');
  });
});
