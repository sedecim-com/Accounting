import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { updateEntityTaxProfile } from '../../src/services/entity/entity-service.js';
import { addRiskPremium } from '../../src/services/payroll/mx/risk-premium.js';

// ============================================================
// MNE-001-926 (#1076) · A CLASS IV EMPLOYER'S QUOTA, BY THE REAL ROAD
//
// The database of this suite is migrated by the real runner, so the mean
// premium of class IV is the one the correction leaves: 4.65325 % (LSS
// art. 73), not the 4.6325 % migration 009 seeded. What the correction does to
// a database that carried the seeded value, and the census of the receipts
// calculated with it, are in mne-001-926-class-iv-risk-premium.int.spec.ts.
//
// REWRITTEN BY MNE-001-927 as the law requires. The mean premium is the class
// of the FIRM (its registration, LSS art. 73), not of the worker: this spec
// first took it from each employee's `riesgo_puesto`. Now the registration
// loads it with `entity risk-premium add --kind class_mean --class IV`, which
// reads the corrected table, and every worker of the registration pays it,
// whatever their RiesgoPuesto. A later row of class I, recorded after, is the
// one in force, and both pay class I's mean.
//
// THE FIGURES ARE WORKED BY HAND. Fortnight 1 to 15 November 2026, UMA 117.31,
// SBC 874.42: base 13 116.30, excess over 3 UMA 522.49 a day.
//   every branch but work risk: fixed 20.4 % × 117.31 × 15 = 358.9686; excess
//     1.1 % × 522.49 × 15 = 86.2109; cash benefits 0.7 % = 91.8141; pensioners
//     1.05 % = 137.7212; disability 1.75 % = 229.5353; nurseries 1 % =
//     131.1630; retirement 2 % = 262.3260; old age above 4 UMA, 7.513 % =
//     985.4276                                                      = 2 283.1667
//   work risk, class IV: 13 116.30 × 0.0465325 = 610.3342  → quota 2 893.50
//     with the seeded 0.046325: 607.6126                    → quota 2 890.78
//   work risk, class I:  13 116.30 × 0.0054355 =  71.2936  → quota 2 354.46
// ============================================================

describe('a registration on the class IV mean pays the premium of LSS art. 73', () => {
  let f: Fixture;

  /** One fortnight of November 2026 for a worker with this RiesgoPuesto, through `pay-run create` and `calculate`. */
  async function employerQuota(riskClass: string, number: string): Promise<string> {
    const [employeeId, scheduleId, periodId] = [uuidv4(), uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, `Quincenal ${number}`]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat,
         pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
         'XAXX010101HDFXXX01', '12345678901', '874.4200', $5, '02', $6, 'salary', 'MXN')`,
      [employeeId, f.tenantId, f.entityId, number, riskClass, scheduleId]
    );
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 12500, cfdi_clave_sat: '001' }] }],
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    const { rows } = await query<{ quota: string }>(
      `SELECT imss_employer::numeric(14,2)::text AS quota FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
      [runId, f.tenantId]
    );
    return rows[0].quota;
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-926 · class IV risk premium');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await updateEntityTaxProfile(f.entityId, f.tenantId, { imssRegistration: 'A1234567890' }, { userId: f.userId, tenantId: f.tenantId });
  });

  const classMean = (riskClass: string) =>
    addRiskPremium(
      { tenantId: f.tenantId, entityId: f.entityId },
      { kind: 'class_mean', riskClass, from: '2026-11-01', to: '2027-02-28', source: `Prima media, clase ${riskClass} (sintética)` },
      { userId: f.userId }
    );

  it('ACCEPTANCE: a class IV registration, SBC 874.42 for 15 days: 610.33 of work risk, an employer quota of 2 893.50', async () => {
    const row = await classMean('IV');
    expect(row.premium_percent).toBe('4.65325'); // the corrected table, never 4.63250
    // develop before 926: 2890.78, the 607.61 of the seeded premium. The worker's class does not choose it.
    expect(await employerQuota('04', 'MX-926-IV')).toBe('2893.50');
    expect(await employerQuota('01', 'MX-926-IV-1')).toBe('2893.50');
  });

  it('the same registration on class I\'s mean, recorded after: 71.29 of work risk, 2 354.46 for every worker', async () => {
    expect((await classMean('I')).premium_percent).toBe('0.54355');
    expect(await employerQuota('01', 'MX-926-I')).toBe('2354.46');
    expect(await employerQuota('04', 'MX-926-I-4')).toBe('2354.46');
  });
});
