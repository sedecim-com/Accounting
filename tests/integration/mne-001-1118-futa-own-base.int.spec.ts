import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import type { DeductionLine, EarningLine } from '../../src/services/payroll/common/paycheck-service.js';
import { generateForm940, type Form940Data } from '../../src/services/payroll/usa/forms/form-940-generator.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-1118 (#1084) · THE FUTA OF A US PAYCHECK TAXES ITS OWN BASE
//
// IRS Publication 15 (2026), section 15 «Special Rules for Various Types of
// Services and Payments», https://www.irs.gov/publications/p15, read
// 2026-12-02: «Accident and health insurance premiums under a plan or system
// for employees …» Exempt under social security and Medicare and Exempt under
// FUTA; «Elective employee contributions and deferrals to a plan containing a
// qualified cash or deferred compensation arrangement (401(k))» Taxable under
// both. An earning the payroll marks is_taxable_futa = false stays off the FUTA
// base whatever its FICA mark says.
//
// The SUTA keeps the base it took before (the FICA one): no state text opened
// from here (edd.ca.gov, dol.ny.gov, ides.illinois.gov, twc.texas.gov,
// floridarevenue.com and the five legislatures: proxy 403).
//
// 2026 law: FUTA base 7,000, 6.0 % less the 5.4 % credit = 0.6 %; Texas is in
// no credit reduction list; TX SUTA 2.7 % on 9,000 (migration 009).
//
// Hand figures, written before the code:
//  · A (the acceptance case): 1,500.00 of salary + 500.00 exempt from FUTA and
//    taxable for FICA, paid 2026-07-31. FICA wages 2,000.00 (SS 124.00,
//    Medicare 29.00); FUTA wages 1,500.00 → 9.00 (develop: 2,000.00 → 12.00);
//    SUTA 2,000.00 × 0.027 = 54.00, as before. Form 940: line 3 2,000.00,
//    line 4 500.00 (box 4e), line 5 0.00, line 6 500.00, line 7 1,500.00,
//    line 8 9.00, booked 9.00.
//  · B (deductions and the SUTA year to date): run 1 paid 2026-03-31, 3,000.00
//    of salary + 500.00 exempt from FUTA, 200.00 of health insurance and 300.00
//    of 401(k) before tax. FICA wages 3,500 − 200 = 3,300.00; FUTA wages
//    3,000 − 200 = 2,800.00 → 16.80 (develop 19.80); SUTA 3,300 × 0.027 = 89.10.
//    Run 2 paid 2026-04-30, 6,000.00 + 500.00 exempt from FUTA: FUTA wages
//    6,000.00, 4,200.00 left under 7,000 → 25.20 (develop 22.20); SUTA wages
//    6,500.00, 9,000 − 3,300 = 5,700.00 left → 153.90 (the year to date is the
//    SUTA's own: 2,800 would leave 6,200 → 167.40). Form 940: line 3 10,000.00,
//    line 4 700 + 500 = 1,200.00 (boxes 4a and 4e, not 4c), line 5 1,800.00,
//    line 6 3,000.00, line 7 7,000.00, line 8 42.00 = booked 16.80 + 25.20.
// ============================================================

const EXEMPT_FROM_FUTA: EarningLine = {
  earning_type: 'other', amount: 500, is_taxable_futa: false, description: 'Synthetic payment exempt from FUTA only',
};

async function scene(name: string): Promise<{ f: Fixture; schedule: string; worker: string }> {
  const f = await crearInquilino(name, { pais: 'US' });
  const schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  const worker = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, 'US-1118', 'Worker', 'Synthetic', '2020-01-01', 'active', 'US', $4, $5,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX')`,
    [worker, f.tenantId, f.entityId, encrypt('000-00-1118'), schedule]
  );
  return { f, schedule, worker };
}

interface Paid {
  gross_earnings: string; taxable_wages_fica: string; taxable_wages_futa: string; futa: string; suta: string | null;
}

/** A run paid `payDate` (period: the month ending that day), calculated and approved; its paycheck. */
async function run(
  s: { f: Fixture; schedule: string; worker: string },
  payDate: string, earnings: EarningLine[], deductions: DeductionLine[] = []
): Promise<Paid> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4::date - 27, $4::date, $4::date, 2026, 'draft')`,
    [periodId, s.f.tenantId, s.schedule, payDate]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'draft', 2026, $4)`,
    [runId, s.f.tenantId, periodId, s.f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: s.f.tenantId, pay_period_id: periodId, created_by: s.f.userId,
      employee_inputs: [{ employee_id: s.worker, earnings, deductions }],
    },
    entityScope(s.f.tenantId, s.f.entityId)
  );
  await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, s.f.tenantId]);
  const r = await query<Paid>(
    `SELECT p.gross_earnings::text, p.taxable_wages_fica::text, p.taxable_wages_futa::text, p.futa::text,
            (SELECT t.tax_amount::text FROM paycheck_taxes t
              WHERE t.paycheck_id = p.id AND t.tax_type = 'suta' AND t.jurisdiction = 'US-TX') AS suta
       FROM paychecks p WHERE p.pay_run_id = $1 AND p.tenant_id = $2`,
    [runId, s.f.tenantId]
  );
  return r.rows[0];
}

const money = (v: string | null): number => Number(v);

afterAll(async () => {
  await closeDatabase();
});

describe('A · 2,000.00 with 500.00 exempt from FUTA and taxable for FICA', () => {
  let paid: Paid;
  let form: Form940Data;

  beforeAll(async () => {
    const a = await scene('MNE-001-1118 · FUTA own base');
    paid = await run(a, '2026-07-31', [{ earning_type: 'salary', amount: 1500 }, EXEMPT_FROM_FUTA]);
    form = await generateForm940(a.f.tenantId, a.f.entityId, 2026);
  }, 300_000);

  it('pays 9.00 of FUTA on 1,500.00, not 12.00, and keeps 2,000.00 of FICA wages', () => {
    expect(money(paid.gross_earnings)).toBe(2000);
    expect(money(paid.taxable_wages_fica)).toBe(2000);
    expect(money(paid.taxable_wages_futa)).toBe(1500);
    expect(money(paid.futa)).toBe(9);
  });

  it('keeps the SUTA on the base it took before: 2,000.00 × 2.7 % = 54.00', () => {
    expect(money(paid.suta)).toBe(54);
  });

  it('Form 940 line 4 carries the 500.00 in box 4e, and line 8 is what the run booked', () => {
    expect(form.line_3_total_payments).toBe(2000);
    expect(form.line_4_exempt_payments).toBe(500);
    expect(form.line_4_boxes.e_other).toBe(true);
    expect(form.line_5_payments_over_7000).toBe(0);
    expect(form.line_6_subtotal).toBe(500);
    expect(form.line_7_total_taxable_wages).toBe(1500);
    expect(form.line_8_futa_before_adjustments).toBe(9);
    expect(form.futa_booked).toBe(9);
    expect(form.findings.map((h) => h.codigo)).not.toContain('form_940_futa_booked_differs');
  });
});

describe('B · pre-tax deductions by Pub 15, and the SUTA counts its own year to date', () => {
  let first: Paid;
  let second: Paid;
  let form: Form940Data;

  beforeAll(async () => {
    const b = await scene('MNE-001-1118 · FUTA deductions');
    first = await run(b, '2026-03-31', [{ earning_type: 'salary', amount: 3000 }, EXEMPT_FROM_FUTA], [
      { deduction_type: 'health_insurance', is_pre_tax: true, amount: 200 },
      { deduction_type: '401k', is_pre_tax: true, amount: 300 },
    ]);
    second = await run(b, '2026-04-30', [{ earning_type: 'salary', amount: 6000 }, EXEMPT_FROM_FUTA]);
    form = await generateForm940(b.f.tenantId, b.f.entityId, 2026);
  }, 300_000);

  it('health insurance leaves both bases, the 401(k) deferral neither: FUTA 2,800.00 → 16.80', () => {
    expect(money(first.taxable_wages_fica)).toBe(3300);
    expect(money(first.taxable_wages_futa)).toBe(2800);
    expect(money(first.futa)).toBe(16.8);
    expect(money(first.suta)).toBe(89.1);
  });

  it('the second run fills the 7,000.00 from 2,800.00: 25.20', () => {
    expect(money(second.taxable_wages_futa)).toBe(6000);
    expect(money(second.futa)).toBe(25.2);
  });

  it('the SUTA counts 3,300.00 already taxed, not the FUTA 2,800.00: 5,700.00 × 2.7 % = 153.90', () => {
    expect(money(second.suta)).toBe(153.9);
  });

  it('Form 940: line 4 1,200.00 in boxes 4a and 4e, line 7 7,000.00, line 8 42.00 = booked', () => {
    expect(form.line_3_total_payments).toBe(10000);
    expect(form.line_4_exempt_payments).toBe(1200);
    expect(form.line_4_boxes).toEqual({
      a_fringe_benefits: true, b_group_term_life: false, c_retirement_pension: false, d_dependent_care: false, e_other: true,
    });
    expect(form.line_5_payments_over_7000).toBe(1800);
    expect(form.line_6_subtotal).toBe(3000);
    expect(form.line_7_total_taxable_wages).toBe(7000);
    expect(form.line_8_futa_before_adjustments).toBe(42);
    expect(form.futa_booked).toBe(42);
  });
});
