import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculateGarnishments } from '../../src/services/payroll/usa/garnishments/garnishment-engine.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-984 (#127) · AN ORDINARY CREDITOR DOES NOT TAKE ABOVE SUPPORT, AND
// AN ORDER STOPS AT WHAT IS OWED — against the database, with migration 358's law.
//
// CCPA §303(a) caps «the maximum part of the aggregate disposable earnings …
// which is subjected to garnishment» (WH Publication 1280); Fact Sheet No. 30's
// last example: 370.00 a week, 140.00 of support, the consumer creditor gets
// nothing (dol.gov, read 2026-12-02).
//
// Hand figures, written before the code (weekly; 30 × 7.25 = 217.50):
//   370.00, support 140.00, creditor 200.00 → min(92.50, 152.50) − 140.00 < 0 → 0.00
//   creditor 60.00 a week, total owed 100.00: run 1 → 60.00; the same run
//   calculated again → 60.00 (its own earlier line does not count); run 2 →
//   100.00 − 60.00 = 40.00; run 3 → 0.00; run 2 voided, run 3 again → 40.00.
// ============================================================

let f: Fixture;
let scheduleId: string;
const periods: string[] = [];

async function usEmployee(number: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, NULL)`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0984'), scheduleId]
  );
  return id;
}

async function order(
  employeeId: string,
  type: string,
  amountType: string,
  amount: string,
  totalOwed: string | null,
  metadata = '{}'
): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO garnishments (employee_id, garnishment_type, priority, amount_type, amount_value,
       start_date, total_owed, is_active, metadata)
     VALUES ($1, $2, 1, $3, $4, '2026-01-01', $5, true, $6::jsonb)
     RETURNING id`,
    [employeeId, type, amountType, amount, totalOwed, metadata]
  );
  return r.rows[0].id;
}

async function newRun(periodId: string): Promise<string> {
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'draft', 2026, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  return runId;
}

const payRun = (runId: string, employeeId: string) =>
  calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 1500 }] }],
    },
    entityScope(f.tenantId, f.entityId)
  );

/** What the paycheck withheld for one order, from its own deduction lines. */
async function withheldFor(runId: string, orderId: string): Promise<number> {
  const r = await query<{ total: string }>(
    `SELECT COALESCE(SUM(pd.amount), 0) AS total
       FROM paycheck_deductions pd JOIN paychecks pc ON pc.id = pd.paycheck_id
      WHERE pc.pay_run_id = $1 AND pd.garnishment_id = $2`,
    [runId, orderId]
  );
  return Number(r.rows[0].total);
}

interface OrderDetail { order_id: string; amount: number; cap_applied: string | null; owed_remaining: number | null }
async function detailOf(runId: string): Promise<OrderDetail[]> {
  const r = await query<{ d: { garnishment_orders?: OrderDetail[] } }>(
    `SELECT calculation_details AS d FROM paychecks WHERE pay_run_id = $1`,
    [runId]
  );
  return r.rows[0].d.garnishment_orders ?? [];
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-984 · garnishment caps', { pais: 'US' });
  scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
       first_period_start, is_active)
     VALUES ($1, $2, $3, 'Weekly', 'weekly', 'US', '2026-01-03', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  for (const [start, end] of [['2026-07-25', '2026-07-31'], ['2026-08-01', '2026-08-07'], ['2026-08-08', '2026-08-14']]) {
    const id = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
         pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [id, f.tenantId, scheduleId, start, end]
    );
    periods.push(id);
  }
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('support counts against the ordinary creditor\'s 25 % (Fact Sheet No. 30)', () => {
  it('370.00 a week with 140.00 of support: the creditor takes 0.00, not 92.50', async () => {
    const employeeId = await usEmployee('US-984-FS30');
    await order(employeeId, 'child_support', 'fixed', '140', null,
      '{"supports_second_family": false, "arrears_over_12_weeks": false}');
    await order(employeeId, 'creditor', 'fixed', '200', null);
    const r = await calculateGarnishments({
      employee_id: employeeId, disposable_earnings: 370, gross_wages: 370, pay_frequency: 'weekly', pay_date: '2026-07-31',
    });
    expect(r.per_order.map((o) => [o.type, o.amount])).toEqual([['child_support', 140], ['creditor', 0]]);
    expect(r.total_withheld).toBe(140);
    expect(r.per_order[1].cap_applied).toBe('CCPA 25% / 30×FMW less 140.00 already garnished');
  });

  it('a paycheck names the cap that left the creditor at 0.00, though no deduction line is written for it', async () => {
    const employeeId = await usEmployee('US-984-RUN');
    const supportId = await order(employeeId, 'child_support', 'percent_disposable', '40', null,
      '{"supports_second_family": false, "arrears_over_12_weeks": false}');
    const creditorId = await order(employeeId, 'creditor', 'fixed', '200', null);
    const runId = await newRun(periods[0]);
    await payRun(runId, employeeId);

    const support = await withheldFor(runId, supportId);
    expect(support).toBeGreaterThan(0);
    expect(await withheldFor(runId, creditorId)).toBe(0);
    const detail = await detailOf(runId);
    expect(detail.map((o) => [o.order_id, o.amount])).toEqual([[supportId, support], [creditorId, 0]]);
    expect(detail[1].cap_applied).toBe(`CCPA 25% / 30×FMW less ${support.toFixed(2)} already garnished`);
    expect(detail[0].owed_remaining).toBeNull();
  });
});

describe('an order stops at what is owed, summed from paycheck_deductions', () => {
  it('60.00 a week against 100.00 owed: 60.00, 60.00 again on recalculation, 40.00, then 0.00; a voided run gives its share back', async () => {
    const employeeId = await usEmployee('US-984-BAL');
    const creditorId = await order(employeeId, 'creditor', 'fixed', '60', '100.00');

    const run1 = await newRun(periods[0]);
    await payRun(run1, employeeId);
    expect(await withheldFor(run1, creditorId)).toBe(60);
    // The same run again: its own earlier line is not a payment toward the balance.
    await payRun(run1, employeeId);
    expect(await withheldFor(run1, creditorId)).toBe(60);
    expect((await detailOf(run1))[0].owed_remaining).toBe(100);

    const run2 = await newRun(periods[1]);
    await payRun(run2, employeeId);
    expect(await withheldFor(run2, creditorId)).toBe(40);
    expect((await detailOf(run2))[0]).toMatchObject({ amount: 40, cap_applied: 'Balance owed 40.00', owed_remaining: 40 });

    const run3 = await newRun(periods[2]);
    await payRun(run3, employeeId);
    expect(await withheldFor(run3, creditorId)).toBe(0);
    expect((await detailOf(run3))[0]).toMatchObject({ amount: 0, cap_applied: 'Balance owed 0.00', owed_remaining: 0 });

    await query(`UPDATE pay_runs SET status = 'voided' WHERE id = $1`, [run2]);
    await payRun(run3, employeeId);
    expect(await withheldFor(run3, creditorId)).toBe(40);
  });
});
