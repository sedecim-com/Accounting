import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { declarePayrollCfdiParties } from './helpers/payroll-cfdi-parties.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';

// ============================================================
// MNE-001-1230 (#1340) · NO EMPLOYMENT SUBSIDY OUTSIDE THE REGIME 02
//
// A retiree or a pensioner (regime 03 or 04) recorded with a contract 01 to
// 08, the pair NOM57 admits, caused a subsidy at the run, and only the stamp
// refused it (NOM106), when the run was already approved. The run now reads
// the regime too: the decree grants the subsidy to «los trabajadores» of LISR
// art. 94, first paragraph and fr. I, which the SAT's catalogue keys as the
// regime 02 (quotes in src/ai/docs/payroll.md).
//
// THE FIGURES ARE WORKED BY HAND, as in MNE-001-1080's spec (fortnight 1-15
// Nov 2026, tariff of migration 073, subsidy 535.65 × 15 / 30.4 = 264.30):
//   5 000.00: ISR 207.75 + (5 000.00 − 3 537.16) × 10.88 % = 366.91.
//   3 000.00: ISR 7.95 + (3 000.00 − 416.71) × 6.40 % = 173.28, under the
//     subsidy: 0.00 was withheld and the stamp was refused.
// Synthetic data; the PAC is a spy and is never reached for real.
// ============================================================

interface Row { id: string; number: string; isr: string; subsidy: string; retained: string; note: string | null }

describe('MNE-001-1230 · the run gives the employment subsidy to the regime 02 only', () => {
  let f: Fixture;
  const pac = vi.spyOn(pacRouter, 'stamp');

  async function payRun(workers: { number: string; wage: number; contract: string | null; regime: string | null }[]): Promise<{ runId: string; rows: Row[] }> {
    const [scheduleId, periodId] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, `Quincenal ${workers[0].number}`]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    const inputs = [];
    for (const w of workers) {
      const id = uuidv4();
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
           hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, tipo_contrato_sat,
           pay_schedule_id, salary_type, currency_code)
         VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', '2024-01-01', 'active', 'MX', 'XOJI740919U48',
           'XOJI740919MQTDMN01', '12345678901', '330.0000', '01', $5, $6, $7, 'salary', 'MXN')`,
        [id, f.tenantId, f.entityId, w.number, w.regime, w.contract, scheduleId]
      );
      inputs.push({ employee_id: id, earnings: [{ earning_type: 'salary', amount: w.wage, cfdi_clave_sat: '001' }] });
    }
    await declarePayrollCfdiParties(f.tenantId, f.entityId);
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: inputs,
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    const { rows } = await query<Row>(
      `SELECT p.id, e.employee_number AS number,
              p.isr_withheld::numeric(14,2)::text AS isr,
              p.subsidio_empleo::numeric(14,2)::text AS subsidy,
              GREATEST(0, p.isr_withheld - p.subsidio_empleo)::numeric(14,2)::text AS retained,
              (SELECT t.calculation_notes FROM paycheck_taxes t
                WHERE t.paycheck_id = p.id AND t.tax_type = 'subsidio_empleo') AS note
         FROM paychecks p JOIN employees e ON e.id = p.employee_id
        WHERE p.pay_run_id = $1 AND p.tenant_id = $2 ORDER BY e.employee_number COLLATE "C"`,
      [runId, f.tenantId]
    );
    return { runId, rows };
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1230 · no subsidy outside the regime 02');
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await query(`UPDATE legal_entities SET tax_id = 'EKU9003173C9' WHERE id = $1 AND tenant_id = $2`, [f.entityId, f.tenantId]);
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
      no_certificado_sat: '0000', sello_sat: '', provider_used: 'prueba', simulado: true,
    });
  }, 120_000);

  afterAll(() => {
    pac.mockRestore();
  });

  it('REPRODUCTION: a retiree and a pensioner with a contract 01 withhold the whole ISR and cause none; the wage earner beside them keeps it', async () => {
    const { rows } = await payRun([
      { number: 'MX-1230-A', wage: 5000, contract: '01', regime: '03' },
      { number: 'MX-1230-B', wage: 5000, contract: '08', regime: '04' },
      { number: 'MX-1230-C', wage: 5000, contract: '01', regime: '02' },
      // No regime recorded is read as 02, as the receipt reads it.
      { number: 'MX-1230-D', wage: 5000, contract: null, regime: null },
    ]);
    expect(rows.map(({ number, isr, subsidy, retained }) => ({ number, isr, subsidy, retained }))).toEqual([
      { number: 'MX-1230-A', isr: '366.91', subsidy: '0.00', retained: '366.91' },
      { number: 'MX-1230-B', isr: '366.91', subsidy: '0.00', retained: '366.91' },
      { number: 'MX-1230-C', isr: '366.91', subsidy: '264.30', retained: '102.61' },
      { number: 'MX-1230-D', isr: '366.91', subsidy: '264.30', retained: '102.61' },
    ]);
    expect(rows[0].note).toContain('regime 03');
    expect(rows[0].note).toContain('art. 94');
    expect(rows[1].note).toContain('regime 04');
  }, 120_000);

  it('ACCEPTANCE: the approved receipt of a retiree whose ISR is under the subsidy is stamped, with ISR 173.28 and no node 002', async () => {
    const { runId, rows: [retiree] } = await payRun([{ number: 'MX-1230-E', wage: 3000, contract: '01', regime: '03' }]);
    expect(retiree).toMatchObject({ isr: '173.28', subsidy: '0.00', retained: '173.28' });
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    const { xml } = await generateAndStampCfdiNomina(
      retiree.id, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId)
    );
    expect(pac).toHaveBeenCalledTimes(1);
    expect(xml).toMatch(/TipoContrato="01"[^>]*TipoRegimen="03"/);
    expect(xml).toMatch(/TotalImpuestosRetenidos="173\.28"/);
    expect(xml).not.toContain('OtrosPagos');
    const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)?.[0] ?? '';
    expect(validateAgainstPayrollComplementXsd(
      node.replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
    ).errors).toEqual([]);
  }, 120_000);
});
