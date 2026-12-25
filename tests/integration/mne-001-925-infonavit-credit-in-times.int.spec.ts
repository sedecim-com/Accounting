import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';

// ============================================================
// MNE-001-925 (#1076, part 3) · A CREDIT IN «VECES» IS COMPUTED WITH THE UMI
//
// Part 1 refused it: the engine deducted minimum wage × factor × days, and a
// 15.2-times credit took 315.04 × 15.2 × 15 = 71,829.12 from the fortnight of
// 1–15 November 2026. The factor is MONTHLY (IMSS, SUA manual «Trabajadores»,
// p. 32: «Factor de Descuento (Mensual)») and is converted with the UMI, which
// migration 378 loads from the «Valor INFONAVIT» table of the IMSS's SUA
// 3.7.1: 100.81 a day in 2026. A month owes factor × UMI, a bimester two, spread
// over its days as a fixed quota is, with the damage insurance and under the
// 20 % ceiling of who earns the minimum wage (part 2).
//
// THE THREE RECEIPTS, WORKED BY HAND. 1–15 November 2026, bimester
// November–December of 61 days, insurance 15.00 a bimester:
//   A, 15.2 times, SBC 500.00:  15.2 × 100.81 = 1,532.312 a month;
//        (2 × 1,532.312 + 15) × 15 / 61 = 3,079.624 × 15 / 61    =   757.28
//   B, fixed quota 1,650.00:    (3,300 + 15) × 15 / 61              =   815.16
//   C, 20 % of an SBC of 500.00: 500 × 0.20 × 15 + 15 × 15 / 61     = 1,503.69
//   D, 20 times, who earns the minimum (315.04 a day, SBC 330.57):
//        (2 × 2,016.20 + 15) × 15 / 61 = 995.26, over the ceiling
//        0.20 × 315.04 × 15 = 945.12                                 =   945.12
// The run writes the four paychecks; A's note names the UMI and its row.
// ============================================================

interface Credit { amount: string; notes: string }

describe('a credit in «veces» is computed with the UMI of its year (MNE-001-925)', () => {
  let f: Fixture;
  let scheduleId: string;
  const credits: Record<string, Credit> = {};
  let serial = 0;

  async function employee(
    sbc: string, type: 'vsm' | 'pesos' | 'factor', value: string, annualSalary: string | null = null
  ): Promise<string> {
    const id = uuidv4();
    serial += 1;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         infonavit_credit_type, infonavit_credit_value,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code, annual_salary)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba',
         '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', $5,
         $6, '01', $7, $8, '02', $9, 'salary', 'MXN', $10)`,
      [id, f.tenantId, f.entityId, `MX-925C-${serial}`, String(serial).padStart(11, '7'), sbc, type, value,
        scheduleId, annualSalary]
    );
    return id;
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-925 · INFONAVIT credit in times');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
         first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
         pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    const workers: Array<[string, string, number]> = [
      ['A', await employee('500.0000', 'vsm', '15.2'), 7500],
      ['B', await employee('500.0000', 'pesos', '1650'), 7500],
      ['C', await employee('500.0000', 'factor', '0.2000'), 7500],
      ['D', await employee('330.5700', 'vsm', '20', new Decimal('315.04').times(365).toFixed(2)), 4725.6],
    ];
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: workers.map(([, id, amount]) => ({
        employee_id: id, earnings: [{ earning_type: 'salary', amount, cfdi_clave_sat: '001' }],
      })),
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    for (const [name, id] of workers) {
      const { rows } = await query<{ withheld: string; amount: string; notes: string }>(
        `SELECT p.infonavit_withheld::numeric(14,2)::text AS withheld,
                t.tax_amount::numeric(14,2)::text AS amount, t.calculation_notes AS notes
           FROM paychecks p
           JOIN paycheck_taxes t ON t.paycheck_id = p.id AND t.tax_type = 'infonavit_credit'
          WHERE p.pay_run_id = $1 AND p.tenant_id = $2 AND p.employee_id = $3`,
        [runId, f.tenantId, id]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].withheld).toBe(rows[0].amount);
      credits[name] = { amount: rows[0].amount, notes: rows[0].notes };
    }
  }, 180_000);

  it('ACCEPTANCE: 15.2 times is 757.28 with the UMI of 2026, never 71,829.12', () => {
    expect(credits.A.amount).toBe('757.28');
    expect(credits.A.notes).toMatch(/UMI 100\.81 a day from 2026-01-01/);
    expect(credits.A.notes).toMatch(/damage insurance 3\.69/);
  });

  it('ACCEPTANCE: the fixed quota and the percentage of the same run keep their figures: 815.16 and 1,503.69', () => {
    expect(credits.B.amount).toBe('815.16');
    expect(credits.C.amount).toBe('1503.69');
  });

  it('ACCEPTANCE: who earns the minimum wage is discounted at most 20 % of it: 945.12, not 995.26', () => {
    expect(credits.D.amount).toBe('945.12');
    expect(credits.D.notes).toMatch(/995\.26 capped at 945\.12/);
  });

  it('the UMI rows come with the schema: 2024, 2025 and 2026, 2027 with the same value, and none for 2028', async () => {
    const { rows } = await query<{ effective_from: string; value: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, value
         FROM legal_parameters WHERE jurisdiction = 'MX' AND key = 'infonavit.umi_daily'
        ORDER BY effective_from`
    );
    expect(rows).toEqual([
      { effective_from: '2024-01-01', value: '100.8100' },
      { effective_from: '2025-01-01', value: '100.8100' },
      { effective_from: '2026-01-01', value: '100.8100' },
      { effective_from: '2027-01-01', value: '100.8100' },
    ]);
  });
});
