import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { getPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { calculateFiniquito } from '../../src/services/payroll/mx/finiquito-calculator.js';
import { planMonthlyProvisions } from '../../src/services/accruals/provisions-run.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1509 · VACATION DAYS ARE NOT FIXED AT THE LFT MINIMUM,
// AGAINST POSTGRES
//
// LFT art. 76: «en ningún caso podrá ser inferior a doce días laborables» —
// a floor. The panel key `vacation_days_schedule` is answered with
// `pending define`'s writer (`resolvePolicy`), and the settlement and the
// monthly provision read it. Hire 2024-03-01, third service year in
// September 2026: art. 76 gives 16 days, `lft_art_76_plus_days:2` gives 18.
// The figures are in vacation-days-schedule.spec.ts; here, who reads what.
// ============================================================

let f: Fixture;
let employeeId: string;
const KEY = 'vacation_days_schedule';

beforeAll(async () => {
  f = await crearInquilino('#1509 · vacation days schedule');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, annual_salary, riesgo_puesto,
       tipo_regimen_sat, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-03-01', 'active', 'MX',
       'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '524.6600', '182500.00', '01',
       '02', 'salary', 'MXN')`,
    [employeeId, f.tenantId, f.entityId, `V-${employeeId.slice(0, 8)}`]
  );
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

const ctx = () => ({ tenantId: f.tenantId, entityId: f.entityId });

const settle = () =>
  calculateFiniquito(
    { employee_id: employeeId, termination_date: '2026-09-15', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
    ctx()
  );

async function septemberVacationDays(): Promise<number[]> {
  const plan = await planMonthlyProvisions(f.entityId, f.periodos[9]);
  expect(plan.errors).toEqual([]);
  return plan.rows.flatMap((r) => r.provision.tramos.map((t) => t.dias_vacaciones_del_anio));
}

describe('Decision review #1509 — vacation_days_schedule, written and read', () => {
  it('unanswered, both read the art. 76 table: 16 days in the third service year', async () => {
    expect((await settle()).basis.vacation_days_art_76).toBe(16);
    expect(await septemberVacationDays()).toEqual([16]);
  });

  it('a firm table with 11 days for year 1 is refused, and nothing is filed', async () => {
    const refused = await resolvePolicy(ctx(), KEY, 'firm_table:11,14,16', f.userId).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as ValidationError).messageKey?.key).toBe(
      'error.VALIDATION_ERROR.payroll.vacation_days_schedule.below_art_76'
    );
    const kept = await getPolicy(ctx(), KEY);
    expect(kept).toMatchObject({ value: 'lft_art_76', defined: false });
  });

  it('with lft_art_76_plus_days:2 the settlement and the provision both take 18 days', async () => {
    await resolvePolicy(ctx(), KEY, 'lft_art_76_plus_days:2', f.userId);
    const { rows } = await query<{ resolution_notes: string | null }>(
      `SELECT resolution_notes FROM policy_decisions WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`,
      [f.tenantId, f.entityId, KEY]
    );
    // A known answer with its figure, not «a value outside the catalog».
    expect(rows[0].resolution_notes ?? '').not.toContain('outside the catalog');

    const r = await settle();
    expect(r.basis.vacation_days_art_76).toBe(18);
    expect(r.basis.vacation_days_schedule).toBe('lft_art_76_plus_days:2');
    expect(await septemberVacationDays()).toEqual([18]);
  });
});
