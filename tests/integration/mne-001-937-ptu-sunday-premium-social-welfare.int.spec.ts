import { describe, it, expect, beforeAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { declarePayrollCfdiParties } from './helpers/payroll-cfdi-parties.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePaycheck } from '../../src/services/payroll/common/paycheck-service.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { PTU_EXEMPT_CAP_KEY, SUNDAY_PREMIUM_EXEMPT_CAP_KEY } from '../../src/services/payroll/mx/isr-exemption.js';
import {
  SOCIAL_WELFARE_EXEMPT_CAP_KEY,
  SOCIAL_WELFARE_INCOME_LIMIT_KEY,
  SOCIAL_WELFARE_YEAR_INCOME_POLICY,
} from '../../src/services/payroll/mx/social-welfare-exemption.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';

// ============================================================
// THE PTU, THE SUNDAY PREMIUM AND SOCIAL WELFARE (LISR art. 93 · MNE-001-937, #1466)
//
// Against a migrated database, with no seeder: the caps are migration 375's
// rows, the daily and annual UMA the dated `tax_parameters` rows of 073
// (117.31 and 42 794.64 in 2026), the answers the panel's defaults.
// ============================================================

describe('the PTU, the Sunday premium and social welfare are split by their art. 93 caps', () => {
  let f: Fixture;
  let scheduleId: string;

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

  async function employee(number: string, annualSalary: string | null): Promise<string> {
    const id = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code, annual_salary)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba',
         '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901',
         '400.0000', '01', '02', $5, 'salary', 'MXN', $6)`,
      [id, f.tenantId, f.entityId, number, scheduleId, annualSalary]
    );
    return id;
  }

  /** The ISR base of one paycheck and the exempt part of each line, in order. */
  async function paycheck(runId: string, employeeId: string, earnings: Array<{ earning_type: string; amount: number }>) {
    const r = await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: runId, employee_id: employeeId,
      earnings: [{ earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' }, ...earnings],
    });
    const base = await query<{ base: string }>(`SELECT taxable_wages_isr::text AS base FROM paychecks WHERE id = $1`, [r.paycheck_id]);
    const lines = await query<{ exempt: string }>(
      `SELECT isr_exempt_amount::text AS exempt FROM paycheck_earnings
        WHERE paycheck_id = $1 AND earning_type <> 'salary' ORDER BY amount, isr_exempt_amount DESC`,
      [r.paycheck_id]
    );
    return { id: r.paycheck_id, base: base.rows[0].base, exempt: lines.rows.map((x) => x.exempt) };
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-937 · PTU, Sunday premium and social welfare');
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
         first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
  });

  it('the four caps are in legal_parameters, in UMA, dated, without running any seeder', async () => {
    const read = async (key: string) => {
      const p = await legalParameterAt('MX', key, '2026-07-15');
      return `${p.value} ${p.unit} ${p.effectiveFrom}`;
    };
    expect(await read(PTU_EXEMPT_CAP_KEY)).toBe('15.0000 UMA 2016-01-28');
    expect(await read(SUNDAY_PREMIUM_EXEMPT_CAP_KEY)).toBe('1.0000 UMA 2016-01-28');
    expect(await read(SOCIAL_WELFARE_INCOME_LIMIT_KEY)).toBe('7.0000 UMA 2016-01-28');
    expect(await read(SOCIAL_WELFARE_EXEMPT_CAP_KEY)).toBe('1.0000 UMA 2016-01-28');
  });

  it('ACCEPTANCE: a PTU of 10 000.00 in May 2026 exempts 15 × 117.31 = 1 759.65, and the CFDI declares both parts', async () => {
    const runId = await runPaidOn('2026-05-31', '2026-05-16');
    const p = await paycheck(runId, await employee('MX-PTU1', null), [{ earning_type: 'ptu', amount: 10000 }]);
    expect(`${p.base} / ${p.exempt.join(' ')}`).toBe('14240.35 / 1759.65');

    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    const spy = vi.spyOn(pacRouter, 'stamp').mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '',
      fecha_timbrado: new Date(), no_certificado_sat: '0000', sello_sat: '',
      provider_used: 'prueba', simulado: true,
    });
    try {
      await declarePayrollCfdiParties(f.tenantId, f.entityId);
      const { xml } = await generateAndStampCfdiNomina(p.id, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId));
      expect(xml).toMatch(/Clave="ptu" Concepto="ptu"[^>]*ImporteGravado="8240\.35" ImporteExento="1759\.65"/);
      expect(xml).toMatch(/TotalGravado="14240\.35" TotalExento="1759\.65"/);
    } finally {
      spy.mockRestore();
    }
  });

  it('ACCEPTANCE: a Sunday premium of 78.76 is exempt whole; the quincena of 1 to 15 July has two Sundays, so a third line is taxed whole', async () => {
    const p = await paycheck(await runPaidOn('2026-07-15', '2026-07-01'), await employee('MX-DOM1', null), [
      { earning_type: 'sunday_premium', amount: 78.76 },
      { earning_type: 'sunday_premium', amount: 150 },
      { earning_type: 'sunday_premium', amount: 150 },
    ]);
    // 6 000.00 + 0.00 + 32.69 + 150.00.
    expect(`${p.base} / ${p.exempt.join(' ')}`).toBe('6182.69 / 78.76 117.31 0.00');
  });

  it('social welfare: with an annual_salary of 600 000.00 the year keeps 1 annual UMA, 42 794.64, by default', async () => {
    const p = await paycheck(await runPaidOn('2026-02-28', '2026-02-16'), await employee('MX-PS1', '600000.00'), [
      { earning_type: 'social_welfare', amount: 50000 },
    ]);
    expect(`${p.base} / ${p.exempt.join(' ')}`).toBe('13205.36 / 42794.64');
  });

  it('social welfare: with social_welfare_year_income=year_to_date the same paycheck exempts all 50 000.00', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, SOCIAL_WELFARE_YEAR_INCOME_POLICY, 'year_to_date', f.userId);
    const p = await paycheck(await runPaidOn('2026-03-15', '2026-03-01'), await employee('MX-PS2', '600000.00'), [
      { earning_type: 'social_welfare', amount: 50000 },
    ]);
    expect(`${p.base} / ${p.exempt.join(' ')}`).toBe('6000.00 / 50000.00');
  });
});
