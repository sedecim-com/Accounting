import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { setEmployeeFiscalData } from '../../src/services/payroll/common/employee-service.js';
import { setEntityMinimumWageZone } from '../../src/services/payroll/mx/minimum-wage-zone.js';
import { OLD_AGE_MINIMUM_WAGE_AREA_POLICY } from '../../src/services/payroll/mx/old-age-band.js';

// ============================================================
// Decision review #1509 · THE «1.00 SM» BAND OF THE EMPLOYER OLD-AGE QUOTA IS
// MEASURED WITH THE WORKER'S OWN AREA
//
// LSS art. 28: the lower limit of the SBC is «el salario mínimo general del
// área geográfica respectiva»; LFT art. 92: each general minimum governs
// «todos los trabajadores del área»; RLSS afiliación art. 13: a company holds
// one employer registration per municipality where it has a workplace. Under
// the old default every worker was measured with the entity's one zone, so a
// border entity put an interior worker's SBC of 400.00 under 440.87.
//
// THE FIGURES ARE WORKED BY HAND. March 2026, UMA 117.31, minimum wage 315.04
// (general) and 440.87 (northern border). SBC 400.00 is 3.41 UMA:
//   measured with 315.04 it is above 1.00 SM and pays the 3.01-3.50 UMA band,
//     6.361 %: 400.00 × 6.361 % × 15 = 381.66;
//   measured with 440.87 it is under 1.00 SM and pays 3.150 %:
//     400.00 × 3.150 % × 15 = 189.00.
// Every other branch of the employer quota is the same for both workers, so
// their employer IMSS differs by 381.66 − 189.00 = 192.66.
// ============================================================

apartarCatalogos('mx_isn_tasas_estatales');

type Zone = 'general' | 'northern_border' | null;

describe('the employer old-age band measures each worker with their own declared zone (#1509)', () => {
  let f: Fixture;
  let scheduleId: string;
  let serial = 0;

  /** A worker with SBC 400.00 and, when given, their own declared zone. */
  async function worker(zone: Zone): Promise<string> {
    const id = uuidv4();
    serial += 1;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat,
         work_state, pay_schedule_id, salary_type, currency_code, annual_salary, minimum_wage_zone)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
         'XAXX010101HDFXXX01', $5, '400.0000', '01', '02', 'JA', $6, 'salary', 'MXN', '138700.00', $7)`,
      [id, f.tenantId, f.entityId, `MX-1509-${serial}`, String(serial).padStart(11, '5'), scheduleId, zone]
    );
    return id;
  }

  /** The employer IMSS row of each worker, amount and note, through `pay-run create` and `calculate`. */
  async function run(workers: string[], start: string, end: string): Promise<Map<string, { er: string; note: string }>> {
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId, start, end]
    );
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: workers.map((employee_id) => ({
        employee_id, earnings: [{ earning_type: 'salary', amount: 5700, cfdi_clave_sat: '001' }],
      })),
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    // The ER imss row: the employer's own quota, without a worker's quota it absorbs (LSS art. 36).
    const { rows } = await query<{ employee_id: string; er: string; note: string }>(
      `SELECT p.employee_id, t.tax_amount::numeric(14,2)::text AS er, t.calculation_notes AS note
         FROM paychecks p
         JOIN paycheck_taxes t ON t.paycheck_id = p.id AND t.tax_type = 'imss' AND t.employee_employer = 'ER'
        WHERE p.pay_run_id = $1 AND p.tenant_id = $2`,
      [runId, f.tenantId]
    );
    return new Map(rows.map((r) => [r.employee_id, { er: r.er, note: r.note }]));
  }

  beforeAll(async () => {
    f = await crearInquilino('#1509 · old-age band by the worker\'s area');
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
    await query(
      `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, exencion_mensual, fundamento)
       VALUES ('JA', '2026-01-01', NULL, 0.03, 'tasa_plana', NULL, 'Ley de Hacienda del Estado de Jalisco, art. 39')`
    );
    scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal 1509', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
  }, 180_000);

  describe('with the default worker_area', () => {
    let interior: string;
    let border: string;
    let undeclared: string;

    beforeAll(async () => {
      interior = await worker('general');
      border = await worker('northern_border');
      undeclared = await worker(null);
    });

    it('ACCEPTANCE: a border entity, a worker declared in the general zone, SBC 400.00 in March 2026: 6.361 %, naming the worker\'s zone', async () => {
      await setEntityMinimumWageZone(f.entityId, f.tenantId, 'northern_border', { userId: f.userId, tenantId: f.tenantId });
      const paid = await run([interior, border, undeclared], '2026-03-01', '2026-03-15');
      // develop: 3.150 %, «440.87 (northern_border, the employer registration's area)».
      expect(paid.get(interior)!.note).toContain(
        "band «3.01 a 3.50 UMA» at 6.361 %, UMA 117.31, minimum wage 315.04 (general, the employee's declared zone)"
      );
      expect(paid.get(border)!.note).toContain(
        "band «1.00 SM» at 3.150 %, UMA 117.31, minimum wage 440.87 (northern_border, the employee's declared zone)"
      );
      // The worker who declares nothing works in the entity's zone.
      expect(paid.get(undeclared)!.note).toContain(
        "band «1.00 SM» at 3.150 %, UMA 117.31, minimum wage 440.87 (northern_border, the entity's declared zone: the employee declares none)"
      );
      // 381.66 − 189.00: only the old-age line differs between the two.
      expect(new Decimal(paid.get(interior)!.er).minus(paid.get(undeclared)!.er).toFixed(2)).toBe('192.66');
      expect(paid.get(border)!.er).toBe(paid.get(undeclared)!.er);
    });

    it('the reverse: a general-zone entity measures a worker declared at the border with 440.87, and the undeclared one with 315.04', async () => {
      await setEntityMinimumWageZone(f.entityId, f.tenantId, 'general', { userId: f.userId, tenantId: f.tenantId });
      const paid = await run([border, undeclared], '2026-03-16', '2026-03-31');
      expect(paid.get(border)!.note).toContain('at 3.150 %, UMA 117.31, minimum wage 440.87 (northern_border, the employee\'s declared zone)');
      expect(paid.get(undeclared)!.note).toContain(
        "at 6.361 %, UMA 117.31, minimum wage 315.04 (general, the entity's declared zone: the employee declares none)"
      );
    });

    it('employer_registration_area, once the administrator answers it, measures every worker with the entity\'s single zone', async () => {
      await setEntityMinimumWageZone(f.entityId, f.tenantId, 'northern_border', { userId: f.userId, tenantId: f.tenantId });
      await resolvePolicy(
        { tenantId: f.tenantId, entityId: f.entityId },
        OLD_AGE_MINIMUM_WAGE_AREA_POLICY, 'employer_registration_area', f.userId, '#1509 test'
      );
      const paid = await run([interior], '2026-04-01', '2026-04-15');
      expect(paid.get(interior)!.note).toContain(
        "at 3.150 %, UMA 117.31, minimum wage 440.87 (northern_border, the entity's single declared zone)"
      );
    });
  });

  describe('employee edit --minimum-wage-zone', () => {
    it('declares a Mexican worker\'s zone, audited, and refuses an unknown zone by key', async () => {
      const id = await worker(null);
      const scope = entityScope(f.tenantId, f.entityId);
      const written = await setEmployeeFiscalData(id, { minimum_wage_zone: 'northern_border' }, scope, { userId: f.userId, reason: '#1509' });
      expect(written.values).toEqual({ minimum_wage_zone: 'northern_border' });
      const stored = await query<{ minimum_wage_zone: string }>(
        'SELECT minimum_wage_zone FROM employees WHERE id = $1 AND tenant_id = $2', [id, f.tenantId]
      );
      expect(stored.rows[0].minimum_wage_zone).toBe('northern_border');
      const audit = await query<{ old_values: Record<string, unknown>; new_values: Record<string, unknown> }>(
        `SELECT old_values, new_values FROM audit_log
          WHERE tenant_id = $1 AND entity_type = 'employees' AND entity_id = $2 ORDER BY "timestamp" DESC LIMIT 1`,
        [f.tenantId, id]
      );
      expect(audit.rows[0]).toMatchObject({ old_values: { minimum_wage_zone: null }, new_values: { minimum_wage_zone: 'northern_border' } });
      await expect(setEmployeeFiscalData(id, { minimum_wage_zone: 'frontera' }, scope, { userId: f.userId })).rejects.toMatchObject({
        messageKey: { key: 'error.VALIDATION_ERROR.employee.fiscal_datum_invalid', params: { field: 'minimum_wage_zone', value: 'frontera' } },
      });
    });
  });
});
