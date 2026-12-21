import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { declarePayrollCfdiParties } from './helpers/payroll-cfdi-parties.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { previewPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { recordGarnishment } from '../../src/services/payroll/common/garnishment-service.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateUnsealedCfdi } from '../../src/services/sat/cfdi40/income-cfdi.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';
import type { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-307 (#1330) · A MEXICAN MAINTENANCE ORDER IS WITHHELD BEFORE THE NET
//
// On develop `garnishment record` refused `pension_alimenticia` by name and the
// Mexican paycheck read no order at all. Now the order is filed for a Mexican
// worker, the paycheck withholds it after the taxes and before the net, keeps
// it in its liability and declares it on the payroll CFDI as TipoDeduccion 007.
//
// THE FIGURES ARE WORKED BY HAND. 1–15 November 2026, paid on the 15th; a salary
// of 6 000.00, SBC 400.00, UMA 117.31.
//   ISR, quincenal tariff bracket 3 (3 537.16 – 6 216.15; 207.75 plus 10.88 %):
//     207.75 + 2 462.84 × 0.1088 = 475.71; no subsidy (12 000.00 a month is over 11 492.66).
//   IMSS of the worker, 15 days: 0.40 % of the excess over 3 UMA (400 − 351.93) = 2.88,
//     0.25 % + 0.375 % + 0.625 % + 1.125 % of 400 = 9.50 a day, 142.50: 145.38.
//   After the taxes withheld by law, 6 000.00 − 475.71 − 145.38 = 5 378.91;
//   the order, 20 % of it, 1 075.78; the net, 5 378.91 − 1 075.78 = 4 303.13.
// ============================================================

/** The voucher without its Complemento (cfdv40.xsd's wildcard is strict) and the complement alone. */
function bothSchemas(xml: string): { voucher: string[]; complement: string[] } {
  const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)?.[0] ?? '';
  return {
    voucher: validateUnsealedCfdi(xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '')).errors,
    complement: validateAgainstPayrollComplementXsd(
      node.replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
    ).errors,
  };
}

describe('MNE-001-307 · the Mexican maintenance order, from the filing to the CFDI', () => {
  let f: Fixture;
  let serial = 0;

  async function worker(): Promise<{ id: string; number: string; scheduleId: string }> {
    const [id, scheduleId] = [uuidv4(), uuidv4()];
    serial += 1;
    const number = `MX-307-${serial}`;
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, `Quincenal ${serial}`]
    );
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
         'XAXX010101HDFXXX01', $5, '400.0000', '01', '02', $6, 'salary', 'MXN')`,
      [id, f.tenantId, f.entityId, number, String(serial).padStart(11, '3'), scheduleId]
    );
    return { id, number, scheduleId };
  }

  /** One fortnight of 6 000.00 through the services of `pay-run create` and `pay-run calculate`. */
  async function payFortnight(w: { id: string; scheduleId: string }): Promise<string> {
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, w.scheduleId]
    );
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: [{ employee_id: w.id, earnings: [{ earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' }] }],
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    return runId;
  }

  const order = (employee: string, basis: Record<string, string>, caseNumber: string) => ({
    employee_id: employee, type: 'pension_alimenticia', ...basis, case_number: caseNumber,
    issuing_authority: 'Juzgado Primero de lo Familiar', payee_name: 'Acreedora alimentaria', start_date: '2026-10-01',
  });

  afterEach(() => vi.restoreAllMocks());

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-307 · pension alimenticia');
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  });

  it('ACCEPTANCE: 20 % «previas deducciones de ley» is withheld before the net, kept in 2165 and declared as 007', async () => {
    const w = await worker();
    const filed = await recordGarnishment(order(w.number, { percent_disposable: '20' }, '1234/2026'), entityScope(f.tenantId, f.entityId));
    expect(filed.order).toMatchObject({ garnishment_type: 'pension_alimenticia', amount_type: 'percent_disposable', metadata: {} });

    const runId = await payFortnight(w);
    const { rows: [p] } = await query<Record<string, string> & { details: Record<string, unknown> }>(
      `SELECT id, gross_earnings::numeric(14,2)::text AS gross, isr_withheld::numeric(14,2)::text AS isr,
              imss_employee::numeric(14,2)::text AS imss, garnishments::numeric(14,2)::text AS garnishments,
              post_tax_deductions::numeric(14,2)::text AS post_tax, net_pay::numeric(14,2)::text AS net,
              calculation_details AS details
         FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
      [runId, f.tenantId]
    );
    // develop: no order could be filed, and the net was 5 378.91.
    expect({ gross: p.gross, isr: p.isr, imss: p.imss, garnishments: p.garnishments, post_tax: p.post_tax, net: p.net }).toEqual({
      gross: '6000.00', isr: '475.71', imss: '145.38', garnishments: '1075.78', post_tax: '1075.78', net: '4303.13',
    });
    expect(p.details.maintenance_orders).toEqual([{
      order_id: filed.id, case_number: '1234/2026', amount_type: 'percent_disposable', amount_value: '20.0000',
      base: '5378.91', amount: '1075.78',
    }]);
    const { rows: lines } = await query(
      `SELECT deduction_type, is_pre_tax, amount::numeric(14,2)::text AS amount, garnishment_id, cfdi_clave_sat, description
         FROM paycheck_deductions WHERE paycheck_id = $1`,
      [p.id]
    );
    expect(lines).toEqual([{
      deduction_type: 'pension_alimenticia', is_pre_tax: false, amount: '1075.78', garnishment_id: filed.id,
      cfdi_clave_sat: '007', description: 'Pensión alimenticia',
    }]);

    // The run's entry, once approved, credits the withholding to the payable the court's beneficiary is paid from.
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    const entry = await previewPayRunEntry(runId, f.tenantId, f.entityId);
    expect(entry.totalDebits).toBe(entry.totalCredits);
    expect(entry.lines.filter((l) => l.account_code === '2165').map((l) => Number(l.credit_amount))).toEqual([1075.78]);

    // The payroll CFDI: a 007 node, in the total of other deductions, and both SAT schemas pass.
    await declarePayrollCfdiParties(f.tenantId, f.entityId);
    vi.spyOn(pacRouter, 'stamp').mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
      no_certificado_sat: '0000', sello_sat: '', provider_used: 'test', simulado: true,
    });
    const { xml } = await generateAndStampCfdiNomina(
      p.id, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId)
    );
    expect(xml).toContain(
      '<nomina12:Deduccion TipoDeduccion="007" Clave="pension_aliment" Concepto="Pensión alimenticia" Importe="1075.78"/>'
    );
    // 145.38 of IMSS and 1 075.78 of maintenance; 475.71 of ISR.
    expect(xml).toContain('<nomina12:Deducciones TotalOtrasDeducciones="1221.16" TotalImpuestosRetenidos="475.71">');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  }, 180_000);

  it('a fixed amount above what the paycheck has left is refused naming the order, and the run writes nothing', async () => {
    const w = await worker();
    const filed = await recordGarnishment(order(w.number, { amount: '6000' }, '99/2026'), entityScope(f.tenantId, f.entityId));
    const err = await payFortnight(w).then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.maintenance_above_net');
    expect(err?.message).toContain(`take 6000.00 and it has 5378.91 left`);
    expect(err?.message).toContain(`${filed.id} (99/2026)`);
    const { rows } = await query('SELECT 1 FROM paychecks WHERE employee_id = $1 AND tenant_id = $2', [w.id, f.tenantId]);
    expect(rows).toEqual([]);
  }, 180_000);

  it('a Mexican worker cannot be garnished for anything else (LFT art. 112)', async () => {
    const w = await worker();
    await expect(
      recordGarnishment(
        { ...order(w.number, { percent_disposable: '25' }, '7/2026'), type: 'child_support', supports_second_family: 'no', arrears_over_12_weeks: 'no' },
        entityScope(f.tenantId, f.entityId)
      )
    ).rejects.toThrow(/A child_support order is refused/);
  });
});
