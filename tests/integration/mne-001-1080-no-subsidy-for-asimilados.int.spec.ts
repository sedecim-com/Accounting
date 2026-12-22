import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';

// ============================================================
// MNE-001-1080 (#1076) · THE EMPLOYMENT SUBSIDY IS NOT GIVEN TO AN ASIMILADO
//
// The engine read the income and not the contract, so a contract 09
// (asimilado a salarios) got the subsidy too (MNE-001-1052's builder, PR
// #1168). The law, read 2026-12-17:
//   · Decree of the subsidy (DOF 01-05-2024), Artículo Primero, untouched by
//     its reforms of 31-12-2024 and 31-12-2025: «Los trabajadores a que se
//     refiere el artículo 94, primer párrafo y fracción I, de la Ley del
//     Impuesto sobre la Renta, podrán gozar del subsidio para el empleo».
//   · LISR art. 94 (DOF 13-11-2026): the first paragraph is «los salarios y
//     demás prestaciones que deriven de una relación laboral»; fr. I the
//     public servants; fr. II to VII the incomes «se asimilan» (cooperatives,
//     board fees, honorarios, activities, stock options). Not granted.
//
// THE FIGURES ARE WORKED BY HAND (fortnight 1-15 Nov 2026, paid on the 15th;
// Anexo 8 2026 quincenal tariff, migration 073; subsidy 535.65 × 15 / 30.4
// = 264.30, `producto_al_centavo`):
//   5 000.00: 207.75 + (5 000.00 − 3 537.16) × 10.88 % = 366.906992 → 366.91.
//     The wage earner: 366.91 − 264.30 = 102.61 withheld.
//     The asimilado: 366.91 withheld, net 4 633.09 (develop: 102.61, 4 897.39).
//   3 000.00: 7.95 + (3 000.00 − 416.71) × 6.40 % = 173.28056 → 173.28.
//     The asimilado: 173.28 withheld, net 2 826.72 (develop: 0.00 withheld,
//     91.02 of subsidy «not paid», and a subsidy his CFDI regime cannot carry).
// 5 000.00 is 10 000.00 or 10 133.33 a month and 3 000.00 is 6 000.00 or
// 6 080.00, all under the 11 492.66 cap, so the eligibility key is not asked.
// ============================================================

interface Row {
  number: string;
  /** The tariff's ISR (`paychecks.isr_withheld`), before the subsidy is credited. */
  isr: string;
  subsidy: string;
  /** What the CFDI states as retained: the tariff less the subsidy, never below zero. */
  retained: string;
  net: string;
  excess: string;
  note: string | null;
}

describe('the employment subsidy is not given to an asimilado a salarios (MNE-001-1080)', () => {
  let f: Fixture;

  async function payRun(workers: { number: string; wage: number; contract: string | null; regime: string; sbc: string | null }[]) {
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
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
           hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, tipo_contrato_sat,
           pay_schedule_id, salary_type, currency_code)
         VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
           'XAXX010101HDFXXX01', '12345678901', $5, '01', $6, $7, $8, 'salary', 'MXN')`,
        [id, f.tenantId, f.entityId, w.number, w.sbc, w.regime, w.contract, scheduleId]
      );
      inputs.push({ employee_id: id, earnings: [{ earning_type: 'salary', amount: w.wage, cfdi_clave_sat: '001' }] });
    }
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: inputs,
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    const { rows } = await query<Row>(
      `SELECT e.employee_number AS number,
              p.isr_withheld::numeric(14,2)::text AS isr,
              p.subsidio_empleo::numeric(14,2)::text AS subsidy,
              GREATEST(0, p.isr_withheld - p.subsidio_empleo)::numeric(14,2)::text AS retained,
              p.net_pay::numeric(14,2)::text AS net,
              (p.calculation_details ->> 'employment_subsidy_excess_not_paid')::numeric(14,2)::text AS excess,
              (SELECT t.calculation_notes FROM paycheck_taxes t
                WHERE t.paycheck_id = p.id AND t.tax_type = 'subsidio_empleo') AS note
         FROM paychecks p JOIN employees e ON e.id = p.employee_id
        WHERE p.pay_run_id = $1 AND p.tenant_id = $2 ORDER BY e.employee_number COLLATE "C"`,
      [runId, f.tenantId]
    );
    return rows;
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1080 · no subsidy for asimilados');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  });

  it('REPRODUCTION: a contract 09 of 5 000.00 withholds the whole ISR, 366.91, and causes no subsidy (develop: 102.61 and 264.30)', async () => {
    const [asimilado] = await payRun([{ number: 'MX-1080-A', wage: 5000, contract: '09', regime: '09', sbc: null }]);
    expect(asimilado).toEqual({
      number: 'MX-1080-A', isr: '366.91', subsidy: '0.00', retained: '366.91', net: '4633.09', excess: '0.00',
      note: expect.stringContaining('contract 09') as string,
    });
    expect(asimilado.note).toContain('art. 94');
  });

  it('a contract 09 of 3 000.00, whose tariff is under the subsidy, withholds 173.28 (develop: 0.00 and 91.02 «not paid»)', async () => {
    const [asimilado] = await payRun([{ number: 'MX-1080-B', wage: 3000, contract: '09', regime: '09', sbc: null }]);
    expect(asimilado).toMatchObject({ isr: '173.28', subsidy: '0.00', retained: '173.28', net: '2826.72', excess: '0.00' });
  });

  it('the wage earner of the same run and wage keeps the subsidy: 264.30 caused, 102.61 withheld', async () => {
    const rows = await payRun([
      { number: 'MX-1080-C', wage: 5000, contract: '01', regime: '02', sbc: '330.0000' },
      { number: 'MX-1080-D', wage: 5000, contract: '09', regime: '09', sbc: null },
      { number: 'MX-1080-E', wage: 5000, contract: null, regime: '02', sbc: '330.0000' },
    ]);
    expect(rows.map(({ number, subsidy, retained }) => ({ number, subsidy, retained }))).toEqual([
      { number: 'MX-1080-C', subsidy: '264.30', retained: '102.61' },
      { number: 'MX-1080-D', subsidy: '0.00', retained: '366.91' },
      // No contract recorded is a wage earner with an indefinite contract, as for the IMSS (MNE-001-1052).
      { number: 'MX-1080-E', subsidy: '264.30', retained: '102.61' },
    ]);
  });
});
