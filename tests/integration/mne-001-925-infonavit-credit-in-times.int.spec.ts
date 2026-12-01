import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-925 (#1076, part 1) · A CREDIT IN «VECES» IS REFUSED, NOT INVENTED
//
// The engine deducted minimum wage × factor × days: a 15.2-times credit took
// 315.04 × 15.2 × 15 = 71,829.12 from the fortnight of 1–15 November 2026.
// The UMI the Institute converts the factor with could not be read from its
// official source, so `pay-run calculate` refuses the run by key, names the
// employee, and writes no paycheck. A fixed quota in the same run is computed
// (tests/integration/mne-001-658-* holds its figures).
// ============================================================

describe('a credit in «veces» stops the pay run by key (MNE-001-925)', () => {
  let f: Fixture;
  let periodId: string;
  let employeeId: string;

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-925 · INFONAVIT credit in times');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    const scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
         first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
         pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    employeeId = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         infonavit_credit_type, infonavit_credit_value,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, 'MX-925-1', 'Trabajador', 'De Prueba',
         '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '99999992501',
         '500.0000', '01', 'vsm', '15.2', '02', $4, 'salary', 'MXN')`,
      [employeeId, f.tenantId, f.entityId, scheduleId]
    );
  });

  it('ACCEPTANCE: the run is refused naming the employee, and no paycheck is written', async () => {
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 7500, cfdi_clave_sat: '001' }] }],
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);

    const err = await calculatePayRun(runId, input, scope).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('INFONAVIT_CREDIT_IN_TIMES_NOT_COMPUTED');
    expect((err as AppError).message).toContain(employeeId);

    const { rows } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
      [runId, f.tenantId]
    );
    expect(rows[0].n).toBe('0');
  });
});
