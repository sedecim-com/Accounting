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
// MNE-001-925 (#1076, part 2) · THE INFONAVIT DISCOUNT CARRIES THE DAMAGE
// INSURANCE, A PERCENTAGE IS ON THE WHOLE SBC, AND WHO EARNS THE MINIMUM WAGE
// IS DISCOUNTED AT MOST 20 % OF IT
//
// Read on 2026-12-02 and loaded by migration 360:
//   · IMSS, SUA manual «Pago Global» p. 15: the damage insurance is «un importe
//     fijo bimestral», added to every amortization, and the employer withholds
//     «por la parte proporcional que le corresponda a ese pago»; SUA FAQ: «un
//     cobro de $15.00».
//   · RIPAED (DOF 10-02-2012) art. 42: the discount is on the SBC «sin límite
//     superior salarial»; art. 47: «no deberá ser superior al veinte por ciento
//     del mismo» for who earns one general minimum wage of the zone.
//
// THE FIGURES ARE WORKED BY HAND. Fortnight 1 to 15 November 2026: the
// bimester November–December has 61 days; the insurance of the fortnight is
// 15 × 15 / 61 = 3.6885; UMA 117.31 (25 UMA = 2 932.75); minimum wage 315.04.
//   A, fixed quota 1 650.00 a month, SBC 500.00: (3 300 + 15) × 15 / 61 = 815.16
//   B, 20 % of an SBC of 500.00: 500 × 0.20 × 15 + 3.6885            = 1 503.69
//   C, 25 % of an SBC of 3 500.00, over 25 UMA and not capped:
//        3 500 × 0.25 × 15 + 3.6885 = 13 128.69 (develop, capped: 10 997.81)
//   D, 315.04 a day by contract (the general minimum), SBC 330.57, fixed
//      quota 2 500.00: (5 000 + 15) × 15 / 61 = 1 233.20, over the ceiling
//      0.20 × 315.04 × 15 = 945.12                                    =   945.12
// A credit in «veces» stays refused (mne-001-925-infonavit-credit-in-times).
// ============================================================

interface Credit { amount: string; notes: string }

describe('the INFONAVIT credit discount of part 2: insurance, whole SBC, minimum-wage ceiling (MNE-001-925)', () => {
  let f: Fixture;
  let scheduleId: string;
  const credits: Record<string, Credit> = {};
  let serial = 0;

  async function employee(
    sbc: string, type: 'pesos' | 'factor', value: string, annualSalary: string | null = null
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
      [id, f.tenantId, f.entityId, `MX-925B-${serial}`, String(serial).padStart(11, '8'), sbc, type, value,
        scheduleId, annualSalary]
    );
    return id;
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-925 · INFONAVIT insurance and ceiling');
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
      ['A', await employee('500.0000', 'pesos', '1650'), 7500],
      ['B', await employee('500.0000', 'factor', '0.2000'), 7500],
      ['C', await employee('3500.0000', 'factor', '0.2500'), 52500],
      ['D', await employee('330.5700', 'pesos', '2500', new Decimal('315.04').times(365).toFixed(2)), 4725.6],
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

  it('ACCEPTANCE: a fixed quota of 1 650.00 carries the insurance: 815.16 (part 1 gave 811.48)', () => {
    expect(credits.A.amount).toBe('815.16');
    expect(credits.A.notes).toMatch(/damage insurance 3\.69/);
  });

  it('ACCEPTANCE: a percentage of 20 % on an SBC of 500.00: 1 503.69', () => {
    expect(credits.B.amount).toBe('1503.69');
  });

  it('a percentage on an SBC over 25 UMA is not capped (RIPAED art. 42): 13 128.69', () => {
    expect(credits.C.amount).toBe('13128.69');
  });

  it('ACCEPTANCE: who earns the minimum wage is discounted at most 20 % of it: 945.12, not 1 233.20', () => {
    expect(credits.D.amount).toBe('945.12');
    expect(credits.D.notes).toMatch(/capped at 945\.12/);
    expect(credits.D.notes).toMatch(/RIPAED art\. 47/);
  });
});
