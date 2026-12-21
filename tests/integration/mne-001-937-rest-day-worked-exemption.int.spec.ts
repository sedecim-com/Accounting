import { describe, it, expect, beforeAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { declarePayrollCfdiParties } from './helpers/payroll-cfdi-parties.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePaycheck } from '../../src/services/payroll/common/paycheck-service.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';

// ============================================================
// THE REST DAY WORKED IS EXEMPT BY LISR ART. 93 FR. I (MNE-001-937, #1466)
//
// Against a migrated database, with no seeder: the 50 % and the 5 UMA a week
// are the overtime's rows of migration 164, the UMA the dated `tax_parameters`
// rows of 073. A July 2026 quincena has 15/7 weeks of service: a room of
// 5 × 117.31 × 15/7 = 1 256.89 that the overtime and the rest day share.
// ============================================================

describe('the rest day worked shares the overtime exemption of fr. I, and the CFDI states the split', () => {
  let f: Fixture;
  let scheduleId: string;
  let employeeId: string;

  async function runPaidOn(payDate: string, start: string): Promise<string> {
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
         pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId, start, payDate]
    );
    const runId = uuidv4();
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
       VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
      [runId, f.tenantId, periodId, f.userId]
    );
    return runId;
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-937 · rest day worked exemption');
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
         first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    employeeId = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, 'MX-DT01', 'Trabajador', 'De Prueba',
         '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901',
         '400.0000', '01', '02', $4, 'salary', 'MXN')`,
      [employeeId, f.tenantId, f.entityId, scheduleId]
    );
  });

  it('ACCEPTANCE: 1 000.00 of rest day worked alone exempts half, 500.00', async () => {
    const r = await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: await runPaidOn('2026-06-15', '2026-06-01'), employee_id: employeeId,
      earnings: [
        { earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' },
        { earning_type: 'rest_day_worked', amount: 1000 },
      ],
    });
    const { rows } = await query<{ base: string; exempt: string }>(
      `SELECT p.taxable_wages_isr::text AS base, pe.isr_exempt_amount::text AS exempt
         FROM paychecks p JOIN paycheck_earnings pe ON pe.paycheck_id = p.id
        WHERE p.id = $1 AND pe.earning_type = 'rest_day_worked'`,
      [r.paycheck_id]
    );
    expect(`${rows[0].base} / ${rows[0].exempt}`).toBe('6500.00 / 500.00');
  });

  it('ACCEPTANCE: with 2 000.00 of overtime, the rest day gets what is left of 1 256.89, and the CFDI declares both parts', async () => {
    const runId = await runPaidOn('2026-07-15', '2026-07-01');
    const r = await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: runId, employee_id: employeeId,
      earnings: [
        { earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' },
        { earning_type: 'overtime', amount: 2000, hours: 8, days: 3, cfdi_clave_sat: '019' },
        // The catalogue has no key of its own for a rest day worked: the line states the employer's (MNE-001-931).
        { earning_type: 'rest_day_worked', amount: 1000, cfdi_clave_sat: '038' },
      ],
    });
    const { rows } = await query<{ base: string }>(
      `SELECT taxable_wages_isr::text AS base FROM paychecks WHERE id = $1`,
      [r.paycheck_id]
    );
    // 6 000.00 + the taxed 1 000.00 of the overtime + the taxed 743.11 of the rest day.
    expect(rows[0].base).toBe('7743.11');

    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    const spy = vi.spyOn(pacRouter, 'stamp').mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '',
      fecha_timbrado: new Date(), no_certificado_sat: '0000', sello_sat: '',
      provider_used: 'prueba', simulado: true,
    });
    try {
      await declarePayrollCfdiParties(f.tenantId, f.entityId);
      const { xml } = await generateAndStampCfdiNomina(
        r.paycheck_id,
        { tenantId: f.tenantId, userId: f.userId },
        entityScope(f.tenantId, f.entityId)
      );
      expect(xml).toMatch(/Clave="overtime" Concepto="overtime"[^>]*ImporteGravado="1000\.00" ImporteExento="1000\.00"/);
      expect(xml).toMatch(/Clave="rest_day_worked" Concepto="rest_day_worked"[^>]*ImporteGravado="743\.11" ImporteExento="256\.89"/);
      expect(xml).toMatch(/TotalGravado="7743\.11" TotalExento="1256\.89"/);
      // MNE-001-931: the overtime is 019 with its node, from the days and hours the line stored.
      expect(xml).toContain('<nomina12:HorasExtra Dias="3" TipoHoras="01" HorasExtra="8" ImportePagado="2000.00"/>');
    } finally {
      spy.mockRestore();
    }
  });
});
