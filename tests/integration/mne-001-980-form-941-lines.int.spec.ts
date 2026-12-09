import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { generateForm941, type Form941Data } from '../../src/services/payroll/usa/forms/form-941-generator.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-980 (#1084), parts 1 and 2 · FORM 941 LINES 1 TO 16 FROM WHAT THE RUNS WITHHELD
//
// Form 941 and its Instructions (Rev. March 2026, https://www.irs.gov/instructions/i941,
// read 2026-12-02): line 1 counts «the employees on your payroll for the pay
// period including … December 12»; 5a stops at the wage base; 5d holds the wages
// «subject to Additional Medicare Tax withholding»; line 7 the fractions of
// cents of the employee share (Pub 15 (2026) §13).
//
// The runs go through the real calculator (2024 law: base 168,600) and are
// approved by hand; FIT is the calculator's and is only checked against the
// paycheck rows, so a change in its tables moves line 3 and nothing else.
//
// Hand figures, written before the code (fourth quarter of 2024):
//  · A, 8,000.00 biweekly, paid 152,000.00 on 2024-09-20; then 7 × 8,000.00 on
//    Fridays Oct 4 … Dec 27. SS room 168,600 − 152,000 = 16,600.00 (496.00 +
//    496.00 + 37.20 = 1,029.20 each side); Medicare 7 × 116.00 = 812.00 each side;
//    Additional Medicare: 200,000 reached on Dec 13, Dec 27 is 8,000.00 over → 72.00.
//  · B, 5 × 1,000.10 on Oct 4 … Nov 29: SS 62.01 × 5 = 310.05, Medicare 14.50 × 5
//    = 72.50, each side. B's Dec 13 run is calculated, never approved.
//  · Line 1 = 1 (only A in the period Nov 30 – Dec 13; develop counts 2).
//    Line 2 = 56,000.00 + 5,000.50 = 61,000.50.
//    5a 21,600.50 × 0.124 = 2,678.46 (develop: 61,000.50 of wages);
//    5c 61,000.50 × 0.029 = 1,769.01; 5d 8,000.00 × 0.009 = 72.00; 5e = 4,519.47.
//    Line 7: withheld 1,339.25 + 884.50 + 72.00 = 2,295.75 less 1,339.23 + 884.51
//    + 72.00 = 2,295.74 → 0.01. Line 12 = FIT + 4,519.48.
//  · The runs booked 2,223.75 of employer share; the form's is 2,223.73: a
//    finding of 0.02, and depositing what the runs booked (FIT + 4,519.50)
//    leaves 0.02 on line 15.
// ============================================================

let f: Fixture;
let schedule: string;
let offCycle: string;
const emp = { A: '', B: '' };
const FRIDAYS = ['2024-10-04', '2024-10-18', '2024-11-01', '2024-11-15', '2024-11-29', '2024-12-13', '2024-12-27'];

async function usEmployee(number: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2020-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0980'), schedule]
  );
  return id;
}

/** A biweekly run paid `payDate` (period: the 14 days ending that day), calculated, and approved unless told not to. */
async function run(payDate: string, pays: Array<[keyof typeof emp, number]>, approve = true, scheduleId = schedule): Promise<string> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4::date - 13, $4::date, $4::date, 2024, 'draft')`,
    [periodId, f.tenantId, scheduleId, payDate]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'draft', 2024, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId,
      employee_inputs: pays.map(([who, amount]) => ({ employee_id: emp[who], earnings: [{ earning_type: 'salary', amount }] })),
    },
    entityScope(f.tenantId, f.entityId)
  );
  if (approve) await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
  return runId;
}

/** FIT withheld in the quarter, as the paycheck rows carry it: line 3 is checked against it, not by hand. */
async function fitOfQuarter(): Promise<number> {
  const r = await query<{ fit: string }>(
    `SELECT COALESCE(SUM(t.tax_amount), 0)::text AS fit
       FROM paycheck_taxes t JOIN paychecks p ON p.id = t.paycheck_id
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.status = 'approved'
       JOIN pay_periods pp ON pp.id = pr.pay_period_id
      WHERE p.tenant_id = $1 AND t.tax_type = 'fit' AND t.employee_employer = 'EE'
        AND pp.pay_date BETWEEN '2024-10-01' AND '2024-12-31'`,
    [f.tenantId]
  );
  return Number(r.rows[0].fit);
}

async function filings(): Promise<Array<{ id: string; status: string; line_12: string }>> {
  const r = await query<{ id: string; status: string; line_12: string }>(
    `SELECT id, status, data->>'line_12_total_taxes_after_adjustments' AS line_12
       FROM tax_form_filings
      WHERE tenant_id = $1 AND entity_id = $2 AND form_type = '941' AND tax_year = 2024 AND period = 'Q4'`,
    [f.tenantId, f.entityId]
  );
  return r.rows;
}

const cents = (n: number): number => Math.round(n * 100) / 100;

apartarCatalogos('tax_parameters');

let fit: number;
let first: Form941Data;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-980 · form 941 lines', { pais: 'US' });
  // The worker works in Texas (MNE-001-1117: a US run refuses a worker with no work state). Migration 009
  // seeds TX only for 2026, so its SUTA row is copied to 2024 here, synthetic (2.7 % on 9,000), and the
  // catalogue is restored after the file.
  await query(
    `INSERT INTO tax_parameters (jurisdiction, tax_year, params, effective_from, effective_to)
     SELECT 'US-TX', 2024, params, DATE '2024-01-01', DATE '2024-12-31'
       FROM tax_parameters WHERE jurisdiction = 'US-TX' AND tax_year = 2026`
  );
  schedule = uuidv4();
  offCycle = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Biweekly', 'biweekly', 'US', '2024-01-01', true),
            ($4, $2, $3, 'Off-cycle', 'biweekly', 'US', '2024-01-01', true)`,
    [schedule, f.tenantId, f.entityId, offCycle]
  );
  emp.A = await usEmployee('US-980-A');
  emp.B = await usEmployee('US-980-B');
  await run('2024-09-20', [['A', 152000]]);
  for (const day of FRIDAYS) {
    await run(day, day <= '2024-11-29' ? [['A', 8000], ['B', 1000.1]] : [['A', 8000]]);
  }
  await run('2024-12-13', [['B', 1000.1]], false, offCycle);
  fit = await fitOfQuarter();
  first = await generateForm941(f.tenantId, f.entityId, 2024, 4);
}, 600_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the fourth quarter of 2024, line by line', () => {
  it('line 1 counts who was paid for the period holding December 12: 1', () => {
    expect(first.line_1_num_employees).toBe(1);
  });

  it('lines 2 and 3: the wages paid and the FIT the paychecks withheld', () => {
    expect(first.line_2_wages_tips).toBe(61000.5);
    expect(fit).toBeGreaterThan(0);
    expect(first.line_3_fit_withheld).toBe(cents(fit));
  });

  it('5a stops at the wage base: 21,600.50 × 0.124 = 2,678.46', () => {
    expect(first.line_5a_ss_wages).toBe(21600.5);
    expect(first.line_5a_ss_tax).toBe(2678.46);
  });

  it('5c and 5d: 1,769.01 on 61,000.50 and 72.00 on the 8,000.00 over 200,000', () => {
    expect(first.line_5c_medicare_wages).toBe(61000.5);
    expect(first.line_5c_medicare_tax).toBe(1769.01);
    expect(first.line_5d_additional_medicare_wages).toBe(8000);
    expect(first.line_5d_additional_medicare_tax).toBe(72);
    expect(first.line_5e_total_ss_medicare_tax).toBe(4519.47);
  });

  it('line 7 is +0.01 and line 12 is FIT + 4,519.48; nothing deposited, all of it due', () => {
    expect(first.line_7_fractions_of_cents).toBe(0.01);
    expect(first.line_12_total_taxes_after_adjustments).toBe(cents(fit + 4519.48));
    expect(first.line_13_total_deposits).toBe(0);
    expect(first.line_14_balance_due).toBe(cents(fit + 4519.48));
  });

  it('names the 0.02 the runs booked over the form’s employer share, and the third quarter’s 941 as not filed', () => {
    const codes = first.findings.map((h) => h.codigo);
    expect(codes).toContain('form_941_employer_share_rounding');
    expect(codes).not.toContain('form_941_line_16_not_prepared');
    const rounding = first.findings.find((h) => h.codigo === 'form_941_employer_share_rounding');
    expect(rounding?.mensaje).toMatchObject({ params: { booked: '2223.75', form: '2223.73', difference: '0.02' } });
    const prior = first.findings.find((h) => h.codigo === 'form_941_prior_quarter_not_filed');
    expect(prior?.mensaje).toMatchObject({ key: 'payroll.finding.form_941_prior_quarter_not_filed', params: { prior: '2024-Q3' } });
  });

  // MNE-001-980 part 2. No panel answer: semiweekly, box 3. Schedule B by the
  // day wages were paid, FIT as the rows carry it plus, by hand, what was
  // withheld and the employer share by cumulative rounding (A's and B's FICA):
  //   Oct 4  688.51 + 688.50 = 1,377.01   Oct 18 688.51 + 688.52 = 1,377.03
  //   Nov 1  229.71 + 229.71 =   459.42   Nov 15 192.51 + 192.50 =   385.01
  //   Nov 29 192.51 + 192.50 =   385.01   Dec 13 116.00 + 116.00 =   232.00
  //   Dec 27 188.00 + 116.00 =   304.00   → 4,519.48, and with FIT, line 12.
  it('line 16, box 3: Schedule B day by day, adding up to line 12', async () => {
    const fitByDay = await query<{ day: string; fit: string }>(
      `SELECT pp.pay_date::text AS day, SUM(t.tax_amount)::text AS fit
         FROM paycheck_taxes t JOIN paychecks p ON p.id = t.paycheck_id
         JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.status = 'approved'
         JOIN pay_periods pp ON pp.id = pr.pay_period_id
        WHERE p.tenant_id = $1 AND t.tax_type = 'fit' AND t.employee_employer = 'EE'
          AND pp.pay_date BETWEEN '2024-10-01' AND '2024-12-31'
        GROUP BY pp.pay_date`,
      [f.tenantId]
    );
    const fitOn = (d: string): number => Number(fitByDay.rows.find((r) => r.day === d)?.fit ?? 0);
    const fica = [1377.01, 1377.03, 459.42, 385.01, 385.01, 232.0, 304.0];
    expect(first.line_16.box).toBe(3);
    expect(first.line_16.months).toBeNull();
    expect(first.line_16.schedule_b).toEqual(FRIDAYS.map((d, i) => ({ day: d, liability: cents(fitOn(d) + fica[i]) })));
    expect(first.line_16.total).toBe(first.line_12_total_taxes_after_adjustments);
  });

  it('leaves one filing, ready', async () => {
    expect(await filings()).toEqual([
      { id: first.filing.id, status: 'ready', line_12: String(cents(fit + 4519.48)) },
    ]);
    expect(first.filing.action).toBe('created');
  });
});

describe('line 13 reads the deposited 941 rows of the quarter', () => {
  let again: Form941Data;

  beforeAll(async () => {
    const row = (period: string, taxType: string, amount: string, deposited: string | null): Promise<unknown> =>
      query(
        `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, tax_type, jurisdiction, period_start, period_end,
           amount, due_date, deposit_frequency, deposited_at, status)
         VALUES ($1, $2, $3, 'US-FEDERAL', $4, $4, $5, $4::date + 5, 'semi_weekly', $6::timestamptz, $7)`,
        [f.tenantId, f.entityId, taxType, period, amount, deposited, deposited ? 'deposited' : 'pending']
      );
    await row('2024-12-27', '941_federal', (fit + 4519.5).toFixed(2), '2025-01-02');
    await row('2024-12-27', '941_federal', '500.00', null);
    await row('2024-12-27', 'futa', '42.00', '2025-01-02');
    await row('2025-01-10', '941_federal', '700.00', '2025-01-15');
    again = await generateForm941(f.tenantId, f.entityId, 2024, 4);
  }, 120_000);

  it('FIT + 4,519.50 deposited: 0.02 overpaid on line 15, nothing on 14', () => {
    expect(again.line_13_total_deposits).toBe(cents(fit + 4519.5));
    expect(again.line_14_balance_due).toBe(0);
    expect(again.line_15_overpayment).toBe(0.02);
  });

  it('asking again refreshes the same filing', async () => {
    expect(again.filing).toEqual({ id: first.filing.id, action: 'refreshed' });
    expect(await filings()).toHaveLength(1);
  });

  it('a filed 941 is not touched: asking again is refused by key', async () => {
    await query(`UPDATE tax_form_filings SET status = 'filed' WHERE id = $1`, [first.filing.id]);
    const err = await generateForm941(f.tenantId, f.entityId, 2024, 4).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(409);
    expect((err as AppError).messageKey?.key).toBe('payroll.form_941.already_filed');
    expect(await filings()).toEqual([{ id: first.filing.id, status: 'filed', line_12: String(cents(fit + 4519.48)) }]);
  });
});
