import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePaycheck } from '../../src/services/payroll/common/paycheck-service.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';

// ============================================================
// MNE-001-1217 (#1340), against Postgres: the quotas and the payroll CFDI's
// SalarioBaseCotApor read the same capped SBC. The UMA is the one migration
// 073 loads, 117.31 from 1 February 2026, so for 1 to 15 November 2026 the
// cap is 25 × 117.31 = 2,932.75 a day. An SBC of 3,500.00 pays its IMSS and
// INFONAVIT on 43,991.25, not 52,500.00, and the receipt states 2932.75 with
// SalarioDiarioIntegrado 3500.00; an SBC of 1,000.00 pays on 15,000.00 and
// states 1000.00 in both. Synthetic data; the PAC is a spy.
// ============================================================

describe('MNE-001-1217 · the quotas and SalarioBaseCotApor read the same SBC capped at 25 UMA', () => {
  let f: Fixture;
  const pac = vi.spyOn(pacRouter, 'stamp');
  const paychecks: Record<string, string> = {};

  /** The attributes of the complement's receiver, in a map. */
  function receiver(xml: string): Record<string, string> {
    const m = /<nomina12:Receptor\b([^>]*)>/.exec(xml);
    if (!m) throw new Error('no nomina12:Receptor in the document');
    return Object.fromEntries([...m[1].matchAll(/([\wü]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1217 · SBC capped at 25 UMA');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await query(
      `UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '42501',
              imss_registro_patronal = 'B5510768108'
        WHERE id = $1 AND tenant_id = $2`,
      [f.entityId, f.tenantId]
    );
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    const scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    for (const [number, sbc, nss] of [['E-3500', '3500.0000', '12345678901'], ['E-1000', '1000.0000', '12345678902']]) {
      const id = uuidv4();
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
           hire_date, status, country_code, rfc, curp, nss, sbc, tipo_contrato_sat, tipo_regimen_sat, riesgo_puesto,
           work_state, pay_schedule_id, salary_type, currency_code, postal_code)
         VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', '2025-01-06', 'active', 'MX',
           'XOJI740919U48', 'XOJI740919MQTDMN01', $5, $6, '01', '02', '02', 'QUE', $7, 'salary', 'MXN', '76028')`,
        [id, f.tenantId, f.entityId, number, nss, sbc, scheduleId]
      );
      const runId = uuidv4();
      await query(
        `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
         VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
        [runId, f.tenantId, periodId, f.userId]
      );
      const amount = Number(sbc) * 15;
      paychecks[number] = (await calculatePaycheck({
        tenant_id: f.tenantId, pay_run_id: runId, employee_id: id,
        earnings: [{ earning_type: 'salary', amount, cfdi_clave_sat: '001' }],
      })).paycheck_id;
      await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    }
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
      no_certificado_sat: '0000', sello_sat: '', provider_used: 'prueba', simulado: true,
    });
  }, 180_000);

  afterAll(() => {
    pac.mockRestore();
  });

  /** The base each engine paid on, and the paycheck's IMSS base. */
  async function bases(paycheckId: string): Promise<Record<string, string>> {
    const taxes = await query<{ tax_type: string; employee_employer: string; taxable_wages: string }>(
      `SELECT tax_type, employee_employer, taxable_wages FROM paycheck_taxes
        WHERE paycheck_id = $1 AND tax_type IN ('imss', 'infonavit')`,
      [paycheckId]
    );
    const paycheck = await query<{ taxable_wages_imss: string }>(
      'SELECT taxable_wages_imss FROM paychecks WHERE id = $1 AND tenant_id = $2', [paycheckId, f.tenantId]
    );
    return {
      paycheck: Number(paycheck.rows[0].taxable_wages_imss).toFixed(2),
      ...Object.fromEntries(taxes.rows.map((t) => [`${t.tax_type}_${t.employee_employer}`, Number(t.taxable_wages).toFixed(2)])),
    };
  }

  async function stamped(paycheckId: string): Promise<Record<string, string>> {
    const { xml } = await generateAndStampCfdiNomina(
      paycheckId, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId)
    );
    return receiver(xml);
  }

  it('ACCEPTANCE: an SBC of 3,500.00 pays on 43,991.25 and its receipt states SalarioBaseCotApor="2932.75"', async () => {
    expect(await bases(paychecks['E-3500'])).toEqual({
      paycheck: '43991.25', imss_EE: '43991.25', imss_ER: '43991.25', infonavit_ER: '43991.25',
    });
    expect(await stamped(paychecks['E-3500'])).toMatchObject({
      SalarioBaseCotApor: '2932.75', SalarioDiarioIntegrado: '3500.00',
    });
  });

  it('ACCEPTANCE: an SBC of 1,000.00 pays on 15,000.00 and states 1000.00, as before', async () => {
    expect(await bases(paychecks['E-1000'])).toEqual({
      paycheck: '15000.00', imss_EE: '15000.00', imss_ER: '15000.00', infonavit_ER: '15000.00',
    });
    expect(await stamped(paychecks['E-1000'])).toMatchObject({
      SalarioBaseCotApor: '1000.00', SalarioDiarioIntegrado: '1000.00',
    });
  });
});
