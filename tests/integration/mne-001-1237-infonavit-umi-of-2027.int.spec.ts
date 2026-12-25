import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { closeDatabase, query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';

// ============================================================
// MNE-001-1237 (#953) · A CREDIT IN «VECES» IS COMPUTED IN JANUARY 2027
//
// On the MIGRATED catalogue, nothing loaded here: before migration 428 the
// whole run is refused, because the UMI is a value of its year and no row of
// 2027 existed. The law froze the installment at the close of 2024 (Ley del
// INFONAVIT, eleventh transitory article of the decree of DOF 21-02-2025), so
// the 2027 row holds the UMI of 2024: 100.81 a day.
//
// WORKED BY HAND. Insurance 15.00 a bimester; January–February 2027 has 59
// days, November–December 2026 has 61.
//   A, 15.2 times, SBC 500.00: 2 × 15.2 × 100.81 + 15 = 3,079.624 a bimester
//        1–15 January 2027:        3,079.624 × 15 / 59             =   782.96
//        25 December–8 January:    3,079.624 × (7/61 + 8/59)       =   770.98
//   D, 21 times, who earns the minimum of 2027 (348.12 a day, SBC 365.76):
//        (2 × 21 × 100.81 + 15) × 15 / 59 = 1,080.26, over the ceiling
//        0.20 × 348.12 × 15                                        = 1,044.36
// ============================================================

interface Credit { amount: string; notes: string }
interface Worker { times: string; sbc: string; wage: number; annualSalary: string | null }

const A: Worker = { times: '15.2', sbc: '500.0000', wage: 7500, annualSalary: null };
const D: Worker = {
  times: '21', sbc: '365.7600', wage: 5221.8, annualSalary: new Decimal('348.12').times(365).toFixed(2),
};

describe('a credit in «veces» in a period with days of 2027 (MNE-001-1237)', () => {
  let f: Fixture;
  let serial = 0;

  /** The credit each worker is discounted in one run of one period. */
  async function credits(start: string, end: string, workers: Worker[]): Promise<Credit[]> {
    const [scheduleId, periodId] = [uuidv4(), uuidv4()];
    serial += 1;
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', $5, true)`,
      [scheduleId, f.tenantId, f.entityId, `Quincenal ${serial}`, start]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2027, 'draft')`,
      [periodId, f.tenantId, scheduleId, start, end]
    );
    const ids: string[] = [];
    for (const w of workers) {
      const id = uuidv4();
      serial += 1;
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
           hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
           infonavit_credit_type, infonavit_credit_value,
           tipo_regimen_sat, pay_schedule_id, salary_type, currency_code, annual_salary)
         VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba',
           '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', $5,
           $6, '01', 'vsm', $7, '02', $8, 'salary', 'MXN', $9)`,
        [id, f.tenantId, f.entityId, `MX-1237-${serial}`, String(serial).padStart(11, '7'), w.sbc, w.times,
          scheduleId, w.annualSalary]
      );
      ids.push(id);
    }
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: workers.map((w, i) => ({
        employee_id: ids[i], earnings: [{ earning_type: 'salary', amount: w.wage, cfdi_clave_sat: '001' }],
      })),
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    const { rows } = await query<Credit & { withheld: string; id: string }>(
      `SELECT p.employee_id AS id, p.infonavit_withheld::numeric(14,2)::text AS withheld,
              t.tax_amount::numeric(14,2)::text AS amount, t.calculation_notes AS notes
         FROM paychecks p
         JOIN paycheck_taxes t ON t.paycheck_id = p.id AND t.tax_type = 'infonavit_credit'
        WHERE p.pay_run_id = $1 AND p.tenant_id = $2`,
      [runId, f.tenantId]
    );
    expect(rows).toHaveLength(workers.length);
    for (const row of rows) expect(row.withheld).toBe(row.amount);
    return ids.map((id) => rows.find((row) => row.id === id) as Credit);
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1237 · INFONAVIT credit in 2027');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  }, 120_000);

  afterAll(async () => {
    await closeDatabase();
  });

  it('ACCEPTANCE: 1–15 January 2027, 15.2 times is 782.96, and 21 times of who earns the minimum is capped at 1,044.36', async () => {
    const [a, d] = await credits('2027-01-01', '2027-01-15', [A, D]);
    expect(a.amount).toBe('782.96');
    expect(a.notes).toMatch(/UMI 100\.81 a day from 2027-01-01/);
    expect(a.notes).toMatch(/damage insurance 3\.81/);
    expect(d.amount).toBe('1044.36');
    expect(d.notes).toMatch(/1080\.26 capped at 1044\.36/);
  });

  it('a fortnight across the new year takes each day with the row of its year: 770.98', async () => {
    const [a] = await credits('2026-12-25', '2027-01-08', [A]);
    expect(a.amount).toBe('770.98');
    expect(a.notes).toMatch(/UMI 100\.81 a day from 2026-01-01, UMI 100\.81 a day from 2027-01-01/);
  });

  it('the row says it is the law read by the product, not a figure the INFONAVIT published', async () => {
    const { rows } = await query<{ value: string; unit: string; source_url: string; source_note: string }>(
      `SELECT value, unit, source_url, source_note FROM legal_parameters
        WHERE jurisdiction = 'MX' AND key = 'infonavit.umi_daily' AND effective_from = '2027-01-01'`
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      value: '100.8100', unit: 'MXN', source_url: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LIFNVT.pdf',
    });
    expect(rows[0].source_note).toMatch(/Not a published figure/);
    expect(rows[0].source_note).toMatch(/one the INFONAVIT publishes rules/);
  });
});
