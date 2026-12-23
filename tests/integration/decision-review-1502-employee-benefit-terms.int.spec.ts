import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { keepDailySalaryDivisor365 } from './helpers/daily-salary-divisor.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { calculateFiniquito } from '../../src/services/payroll/mx/finiquito-calculator.js';
import { metadatosDeProvision, planMonthlyProvisions } from '../../src/services/accruals/provisions-run.js';
import {
  listEmployeeBenefitTerms,
  setEmployeeBenefitTerms,
} from '../../src/services/payroll/mx/employee-benefit-terms-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { ValidationError, textIn } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1502 · PER-EMPLOYEE BENEFIT TERMS, AGAINST POSTGRES
//
// The setting `employee_benefit_terms` (migration 394): a worker's own
// aguinaldo days, vacation premium and extra vacation days, dated, written by
// the entity's administrator. The settlement and the monthly accrual read
// the row in force on the date of their fact, and the floor of LFT arts. 87
// and 80 in legal_parameters is checked on the figure they use.
//
// The issue's case, by hand: the entity answers 15 days; a worker hired
// 2026-01-01 with 182 500.00 a year (500.00 a day on ÷ 365) is declared with
// 30 days from 2026-01-01 and leaves 2026-06-30 (181 days of 365):
//   settlement  30 × 181 / 365 × 500 = 7 438.3562 (7 438.36), not 3 719.1781
//   January     30 × 31 / 365 × 500 = 1 273.9726 → 1 273.97 of aguinaldo accrued
//               (the accrual books cents), where the worker who inherits
//               accrues 15 × 31 / 365 × 500 = 636.9863 → 636.99
// ============================================================

let f: Fixture;
let declared: string;
let inherits: string;
let backToEntity: string;

async function employee(number: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, annual_salary, riesgo_puesto,
       tipo_regimen_sat, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2026-01-01', 'active', 'MX',
       'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '524.6600', '182500.00', '01',
       '02', 'salary', 'MXN')`,
    [id, f.tenantId, f.entityId, `${number}-${id.slice(0, 6)}`]
  );
  return id;
}

const scope = () => entityScope(f.tenantId, f.entityId);
const settle = (employeeId: string) =>
  calculateFiniquito(
    { employee_id: employeeId, termination_date: '2026-06-30', last_paid_through: '2026-06-30', termination_reason: 'renuncia' },
    { tenantId: f.tenantId, entityId: f.entityId }
  );

beforeAll(async () => {
  f = await crearInquilino('#1502 · employee benefit terms');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await keepDailySalaryDivisor365(f);
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  declared = await employee('BT');
  inherits = await employee('IN');
  backToEntity = await employee('BK');
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('Decision review #1502 — employee_benefit_terms, written by the administrator', () => {
  it('an override below 15 days is refused by the floor check, and nothing is filed', async () => {
    const refused = await setEmployeeBenefitTerms(
      declared,
      { terms: 'employee_override', effectiveFrom: '2026-01-01', yearEndBonusDays: 10, source: 'Contract' },
      scope(),
      { userId: f.userId }
    ).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as Error).message).toMatch(/dias_aguinaldo/);
    expect(await listEmployeeBenefitTerms(declared, scope())).toEqual([]);
  });

  it('a premium below 25 % is refused by the floor check too', async () => {
    await expect(
      setEmployeeBenefitTerms(
        declared,
        { terms: 'employee_override', effectiveFrom: '2026-01-01', vacationPremium: '0.20', source: 'Contract' },
        scope(),
        { userId: f.userId }
      )
    ).rejects.toThrow(/prima_vacacional_pct/);
  });

  it('a user without settings:manage cannot declare it', async () => {
    const payrollClerk = uuidv4();
    await query(
      `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
       VALUES ($1, $2, $3, 'x', 'Nómina', 'Sintético', '["nomina"]'::jsonb, '["payroll:read","payroll:create","settings:read"]'::jsonb, $4::jsonb, true)`,
      [payrollClerk, f.tenantId, `n-${payrollClerk.slice(0, 8)}@example.test`, JSON.stringify([f.entityId])]
    );
    await expect(
      setEmployeeBenefitTerms(
        declared,
        { terms: 'employee_override', effectiveFrom: '2026-01-01', yearEndBonusDays: 30, source: 'Contract' },
        scope(),
        { userId: payrollClerk }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    expect(await listEmployeeBenefitTerms(declared, scope())).toEqual([]);
  });

  it('the administrator declares 30 days from 2026-01-01, with its source, and the row is append-only', async () => {
    const row = await setEmployeeBenefitTerms(
      declared,
      { terms: 'employee_override', effectiveFrom: '2026-01-01', yearEndBonusDays: 30, source: 'Individual contract, clause 7' },
      scope(),
      { userId: f.userId }
    );
    expect(row).toMatchObject({
      effective_from: '2026-01-01',
      terms: 'employee_override',
      aguinaldo_days: 30,
      vacation_premium_rate: null,
      extra_vacation_days: null,
      source: 'Individual contract, clause 7',
    });
    const audit = await query('SELECT 1 FROM audit_log WHERE entity_type = $1 AND entity_id = $2', ['employee_benefit_terms', row.id]);
    expect(audit.rows).toHaveLength(1);
    await expect(query('UPDATE employee_benefit_terms SET aguinaldo_days = 15 WHERE id = $1', [row.id])).rejects.toThrow(
      /append-only/
    );
  });
});

describe('Decision review #1502 — the settlement reads the resolved figure', () => {
  it('the issue case: 7 438.36 of proportional aguinaldo on 30 days, not 3 719.18', async () => {
    const r = await settle(declared);
    expect(r.basis.aguinaldo_days_worked).toBe(181);
    expect(r.aguinaldo_proportional_amount).toBe('7438.3562');
    expect(r.basis.aguinaldo_days_per_year).toBe(30);
    expect(r.basis.benefit_terms).toMatchObject({ terms: 'employee_override', effective_from: '2026-01-01' });
  });

  it('inherit_entity leaves today\'s figures: the worker with no row, and one declared back to the entity', async () => {
    const none = await settle(inherits);
    expect(none.aguinaldo_proportional_amount).toBe('3719.1781');
    expect(none.basis.benefit_terms.terms).toBe('inherit_entity');

    await setEmployeeBenefitTerms(
      backToEntity,
      { terms: 'employee_override', effectiveFrom: '2026-01-01', yearEndBonusDays: 30, source: 'Contract' },
      scope(),
      { userId: f.userId }
    );
    await setEmployeeBenefitTerms(
      backToEntity,
      { terms: 'inherit_entity', effectiveFrom: '2026-06-01', source: 'Addendum' },
      scope(),
      { userId: f.userId }
    );
    const back = await settle(backToEntity);
    expect(back.aguinaldo_proportional_amount).toBe('3719.1781');
    expect(back.total).toBe(none.total);
    expect(back.basis.benefit_terms).toMatchObject({ terms: 'inherit_entity', source: 'Addendum' });
  });

  it('a row filed below the floor another way is refused when read, never paid', async () => {
    const other = await employee('LO');
    await query(
      `INSERT INTO employee_benefit_terms (entity_id, employee_id, effective_from, terms, aguinaldo_days, source)
       VALUES ($1, $2, '2026-01-01', 'employee_override', 10, 'Typed by hand')`,
      [f.entityId, other]
    );
    await expect(settle(other)).rejects.toThrow(/dias_aguinaldo/);
  });
});

describe('Decision review #1502 — the monthly accrual reads the resolved figure', () => {
  it('January accrues 30 days for the declared worker and 15 for the one who inherits, and the row says why', async () => {
    const plan = await planMonthlyProvisions(f.entityId, f.periodos[1]);
    const of = (id: string) => plan.rows.find((r) => r.worker.id === id);
    expect(of(declared)?.provision.aguinaldo).toBe('1273.9700');
    expect(of(inherits)?.provision.aguinaldo).toBe('636.9900');
    expect(of(inherits)?.benefitTerms).toBeUndefined();
    expect(of(declared)?.benefitTerms).toMatchObject({ terms: 'employee_override', aguinaldo_days: 30 });

    const row = of(declared)!;
    const metadata = metadatosDeProvision({
      provision: row.provision,
      criterios: plan.criterios,
      salario: row.salary,
      periodo: plan.periodo,
      benefitTerms: row.benefitTerms,
    });
    expect(metadata.employee_benefit_terms).toMatchObject({
      effective_from: '2026-01-01',
      source: 'Individual contract, clause 7',
      dias_aguinaldo: 30,
    });
    // The entity's answer stays recorded as what it is.
    expect(metadata).toMatchObject({ politicas: { dias_aguinaldo: { valor: 15 } } });
  }, 120_000);

  it('a worker whose row is below the floor is named in the errors, and the others accrue', async () => {
    const plan = await planMonthlyProvisions(f.entityId, f.periodos[1]);
    expect(plan.errors.map((e) => textIn(e, 'en')).some((e) => /LO-/.test(e) && /dias_aguinaldo/.test(e))).toBe(true);
    expect(plan.rows.map((r) => r.worker.id)).toContain(declared);
  }, 120_000);
});
