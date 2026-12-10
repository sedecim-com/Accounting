import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { updateEntityTaxProfile } from '../../src/services/entity/entity-service.js';
import { addRiskPremium } from '../../src/services/payroll/mx/risk-premium.js';
import { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1052 (#92) · A WORKER WITH THE EMPLOYER REGISTRATION AND NO SBC
// IS NOT CHARGED 0.00 OF IMSS IN SILENCE
//
// The IMSS calculators answer 0 when `sbc_daily` is missing or not above zero
// (mx/imss-calculator.ts, both sides), so on develop a wage earner with no SBC
// got a paycheck with both quotas at 0.00 and no word. LSS art. 28 (DOF
// 15-01-2026, read 2026-12-01) sets the floor of the base: «como límite
// inferior el salario mínimo general del área geográfica respectiva». So
// `pay-run calculate` refuses by key, naming each worker and
// `employee edit <n> --sbc <amount>`, and writes no paycheck.
//
// THE FIGURES ARE WORKED BY HAND (1-15 Nov 2026, UMA 117.31, 3 UMA 351.93):
//   with SBC 874.42 and the registration's 1.50000 % the employer quota is
//   2 479.91 (MNE-001-927's figure); the worker's is
//   874.42 × 0.02375 × 15 + 522.49 × 0.4 % × 15 = 311.512125 + 31.3494
//   = 342.861525 → 342.86 (MNE-001-924's). Without the SBC, develop wrote
//   0.00 and 0.00 for the same fortnight of 12 500.00.
// The registration is synthetic; the RFC is the fixture's generic one.
// ============================================================

describe('a worker with the employer registration and no SBC is refused, not charged 0.00 (MNE-001-1052)', () => {
  let f: Fixture;
  const REGISTRATION = 'Y5412345108';

  interface Worker { number: string; sbc: string | null; contract?: string | null }

  /** One fortnight of 12 500.00 per worker, through `pay-run create` and `calculate`. */
  async function payRun(workers: Worker[], label: string) {
    const [scheduleId, periodId] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2025-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, `Calendario ${label}`]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    const ids: string[] = [];
    for (const w of workers) {
      const id = uuidv4();
      ids.push(id);
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
           hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, tipo_contrato_sat,
           pay_schedule_id, salary_type, currency_code)
         VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
           'XAXX010101HDFXXX01', '12345678901', $5, '01', $6, $7, $8, 'salary', 'MXN')`,
        [id, f.tenantId, f.entityId, w.number, w.sbc, w.contract === '09' ? '09' : '02', w.contract ?? null, scheduleId]
      );
    }
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: ids.map((employee_id) => ({
        employee_id, earnings: [{ earning_type: 'salary', amount: 12500, cfdi_clave_sat: '001' }],
      })),
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    const calculate = () => calculatePayRun(runId, input, scope).then(() => null, (e: unknown) => e);
    const read = async () => {
      const { rows } = await query<{ number: string; ee: string; er: string }>(
        `SELECT e.employee_number AS number, p.imss_employee::numeric(14,2)::text AS ee, p.imss_employer::numeric(14,2)::text AS er
           FROM paychecks p JOIN employees e ON e.id = p.employee_id
          WHERE p.pay_run_id = $1 AND p.tenant_id = $2 ORDER BY e.employee_number COLLATE "C"`,
        [runId, f.tenantId]
      );
      const status = await query<{ status: string }>('SELECT status FROM pay_runs WHERE id = $1', [runId]);
      return { paychecks: rows, status: status.rows[0].status };
    };
    const refusal = await calculate();
    return { refusal, ...(await read()), ids, calculate, read };
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1052 · IMSS needs the SBC');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    const audit = { userId: f.userId, reason: 'MNE-001-1052 test' };
    await updateEntityTaxProfile(f.entityId, f.tenantId, { imssRegistration: REGISTRATION }, { ...audit, tenantId: f.tenantId });
    await addRiskPremium({ tenantId: f.tenantId, entityId: f.entityId }, {
      kind: 'annual_determination', premium: '1.50000', from: '2026-03-01', source: 'Determinación sintética 2025',
    }, audit);
  });

  it('REPRODUCTION: a wage earner with no SBC is refused by key, named with the command; no paycheck (develop: 0.00 and 0.00)', async () => {
    const run = await payRun([{ number: 'MX-1052-A', sbc: null }], 'A');
    expect(run.refusal).toBeInstanceOf(ValidationError);
    const err = run.refusal as ValidationError;
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.imss_base_missing');
    expect(err.details).toEqual({ employees: ['MX-1052-A'] });
    expect(err.message).toContain('mnemosine employee edit MX-1052-A --sbc <amount>');
    expect(err.message).toContain('No paycheck was written');
    expect(run.paychecks).toEqual([]); // develop: [{ ee: '0.00', er: '0.00' }]
    expect(run.status).toBe('draft');
  });

  it('one refusal names every worker without a base, in order, with a zero recorded; the one with SBC does not stop it', async () => {
    const run = await payRun([
      { number: 'MX-1052-C', sbc: '0.0000', contract: '02' },
      { number: 'MX-1052-B', sbc: '874.4200' },
      { number: 'MX-1052-D', sbc: null, contract: '01' },
    ], 'BCD');
    const err = run.refusal as ValidationError;
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.imss_base_missing');
    expect(err.details).toEqual({ employees: ['MX-1052-C', 'MX-1052-D'] });
    expect(err.message).toContain('employee MX-1052-C');
    expect(err.message).toContain('recorded as "0.0000"');
    expect(err.message).toContain('mnemosine employee edit MX-1052-D --sbc <amount>');
    expect(err.message).not.toContain('MX-1052-B');
    expect(run.paychecks).toEqual([]);
  });

  it('a recalculation refused keeps the paychecks the run had: nothing is written or deleted', async () => {
    const run = await payRun([{ number: 'MX-1052-E', sbc: '874.4200' }], 'E');
    expect(run.refusal).toBeNull();
    await query('UPDATE employees SET sbc = NULL WHERE id = $1', [run.ids[0]]);
    const again = await run.calculate();
    expect((again as ValidationError).details).toEqual({ employees: ['MX-1052-E'] });
    expect(await run.read()).toEqual({ paychecks: [{ number: 'MX-1052-E', ee: '342.86', er: '2479.91' }], status: 'calculated' });
  });

  it('a worker with the SBC comes out as before: 342.86 withheld, 2 479.91 of the employer', async () => {
    const run = await payRun([{ number: 'MX-1052-F', sbc: '874.4200' }], 'F');
    expect(run.refusal).toBeNull();
    expect(run.paychecks).toEqual([{ number: 'MX-1052-F', ee: '342.86', er: '2479.91' }]);
  });

  it('a contract 09 (asimilado, no employer registration) with no SBC is calculated, with no IMSS quota', async () => {
    const run = await payRun([{ number: 'MX-1052-G', sbc: null, contract: '09' }], 'G');
    expect(run.refusal).toBeNull();
    expect(run.paychecks).toEqual([{ number: 'MX-1052-G', ee: '0.00', er: '0.00' }]);
  });
});
