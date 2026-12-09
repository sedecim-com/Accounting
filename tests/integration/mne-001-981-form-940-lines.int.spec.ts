import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import type { DeductionLine } from '../../src/services/payroll/common/paycheck-service.js';
import { generateForm940, type Form940Data } from '../../src/services/payroll/usa/forms/form-940-generator.js';
import { registerFilingPrepareCommand } from '../../src/cli/filing-prepare-command.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-981 (#1084), part 1 · FORM 940 LINES 3 TO 8 FROM THE APPROVED RUNS
//
// Instructions for Form 940 (2026), https://www.irs.gov/pub/irs-pdf/i940.pdf,
// read 2026-12-02: «Only the first $7,000 you paid to each employee in a
// calendar year, after subtracting any payments exempt from FUTA tax, is subject
// to FUTA tax»; line 3 includes «Employer contributions to a 401(k) plan» and
// «Section 125 (cafeteria) plan benefits»; line 4 the payments exempt
// («Payments for benefits excluded under section 125 (cafeteria) plans»,
// «employer contributions to a qualified plan … and a 401(k) plan»); 7 = 3 − 6;
// 8 = 7 × 0.006.
//
// The runs go through the real calculator (2026 law: FUTA base 7,000, 6.0 %
// less the 5.4 % credit) and are approved by hand.
//
// Hand figures, written before the code:
//  · A (one worker, the acceptance case): 52,000.00 paid on 2026-03-27,
//    06-26, 09-25 and 12-18 = 208,000.00. Line 3 208,000.00, line 4 0.00,
//    line 5 201,000.00, line 7 7,000.00, line 8 42.00 (develop: line 7
//    208,000.00). A run of 10,000.00 paid 2026-12-24 is calculated, never
//    approved: not counted. Part 5 blank (42.00 is not over 500).
//  · B: 6,000.00 paid on 2026-03-27 and on 06-26, each with 500.00 of health
//    insurance before tax; on 03-27 also 600.00 of 401(k) deferral (taxable for
//    FUTA) and an employer 401(k) contribution of 300.00. FUTA wages 5,500.00 +
//    5,500.00. Line 3 = 12,000 + 300 = 12,300.00; line 4 = 500 + 500 + 300 =
//    1,300.00 (boxes 4a and 4c); line 5 = 11,000 − 7,000 = 4,000.00; line 6
//    5,300.00; line 7 7,000.00; line 8 42.00. The runs booked 33.00 + 9.00.
// ============================================================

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
     VALUES ($1, $2, $3, 'US-981', 'Worker', 'Synthetic', '2020-01-01', 'active', 'US', $4, $5,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX')`,
    [worker, f.tenantId, f.entityId, encrypt('000-00-0981'), schedule]
  );
  return { f, schedule, worker };
}

/** A run paid `payDate` (period: the month ending that day), calculated, and approved unless told not to. */
async function run(
  s: { f: Fixture; schedule: string; worker: string },
  payDate: string, amount: number, deductions: DeductionLine[] = [], approve = true
): Promise<void> {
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
      employee_inputs: [{ employee_id: s.worker, earnings: [{ earning_type: 'salary', amount }], deductions }],
    },
    entityScope(s.f.tenantId, s.f.entityId)
  );
  if (approve) await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, s.f.tenantId]);
}

async function filings(f: Fixture): Promise<Array<{ id: string; status: string; line_7: string }>> {
  const r = await query<{ id: string; status: string; line_7: string }>(
    `SELECT id, status, data->>'line_7_total_taxable_wages' AS line_7
       FROM tax_form_filings
      WHERE tenant_id = $1 AND entity_id = $2 AND form_type = '940' AND tax_year = 2026`,
    [f.tenantId, f.entityId]
  );
  return r.rows;
}

afterAll(async () => {
  await closeDatabase();
});

describe('A · one worker paid 208,000.00 in 2026', () => {
  let a: Awaited<ReturnType<typeof scene>>;
  let first: Form940Data;

  beforeAll(async () => {
    a = await scene('MNE-001-981 · form 940 one worker');
    for (const day of ['2026-03-27', '2026-06-26', '2026-09-25', '2026-12-18']) await run(a, day, 52000);
    await run(a, '2026-12-24', 10000, [], false);
    first = await generateForm940(a.f.tenantId, a.f.entityId, 2026);
  }, 600_000);

  it('line 5 201,000.00, line 7 7,000.00, line 8 42.00', () => {
    expect(first.line_3_total_payments).toBe(208000);
    expect(first.line_4_exempt_payments).toBe(0);
    expect(first.line_5_payments_over_7000).toBe(201000);
    expect(first.line_6_subtotal).toBe(201000);
    expect(first.line_7_total_taxable_wages).toBe(7000);
    expect(first.line_8_futa_before_adjustments).toBe(42);
  });

  it('line 12 is 42.00, all due; Part 5 blank; the runs booked the same 42.00', () => {
    expect(first.line_12_total_futa).toBe(42);
    expect(first.line_14_balance_due).toBe(42);
    expect(first.quarterly_liabilities).toBeNull();
    expect(first.futa_booked).toBe(42);
    // The worker works in Texas: since MNE-001-1117 a US run refuses a worker with no work state, so
    // `form_940_wages_without_state` is left for paychecks stored before (unit: form-940-lines.spec.ts).
    const codes = first.findings.map((h) => h.codigo);
    expect(codes).toEqual(['form_940_lines_9_and_10_not_prepared']);
  });

  it('leaves one filing of the year, ready', async () => {
    expect(await filings(a.f)).toEqual([{ id: first.filing.id, status: 'ready', line_7: '7000' }]);
    expect(first.filing.action).toBe('created');
  });

  describe('a deposit, a cent booked over the form, and asking again', () => {
    let again: Form940Data;

    beforeAll(async () => {
      const row = (period: string, amount: string, deposited: string | null): Promise<unknown> =>
        query(
          `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, tax_type, jurisdiction, period_start, period_end,
             amount, due_date, deposit_frequency, deposited_at, status)
           VALUES ($1, $2, 'futa', 'US-FEDERAL', $3, $3, $4, '2027-01-31', 'quarterly', $5::timestamptz, $6)`,
          [a.f.tenantId, a.f.entityId, period, amount, deposited, deposited ? 'deposited' : 'pending']
        );
      await row('2026-03-27', '42.01', '2026-04-30');
      await row('2026-06-26', '10.00', null);
      await query(
        `UPDATE paychecks p SET futa = futa + 0.01
           FROM pay_runs pr JOIN pay_periods pp ON pp.id = pr.pay_period_id
          WHERE pr.id = p.pay_run_id AND p.tenant_id = $1 AND pp.pay_date = '2026-03-27'`,
        [a.f.tenantId]
      );
      again = await generateForm940(a.f.tenantId, a.f.entityId, 2026);
    }, 120_000);

    it('line 13 reads the deposited FUTA row only: 42.01, 0.01 over on line 15', () => {
      expect(again.line_13_deposits).toBe(42.01);
      expect(again.line_14_balance_due).toBe(0);
      expect(again.line_15_overpayment).toBe(0.01);
    });

    it('names the 0.01 the runs booked over line 8', () => {
      const h = again.findings.find((x) => x.codigo === 'form_940_futa_booked_differs');
      expect(h?.mensaje).toMatchObject({ params: { booked: '42.01', form: '42.00', difference: '0.01' } });
    });

    it('refreshes the same filing', async () => {
      expect(again.filing).toEqual({ id: first.filing.id, action: 'refreshed' });
      expect(await filings(a.f)).toHaveLength(1);
    });

    it('a filed 940 is not touched: asking again is refused by key', async () => {
      await query(`UPDATE tax_form_filings SET status = 'filed' WHERE id = $1`, [first.filing.id]);
      const err = await generateForm940(a.f.tenantId, a.f.entityId, 2026).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(409);
      expect((err as AppError).messageKey?.key).toBe('payroll.form_940.already_filed');
      expect(await filings(a.f)).toEqual([{ id: first.filing.id, status: 'filed', line_7: '7000' }]);
    });
  });
});

describe('B · exempt payments: health insurance before tax and an employer 401(k) contribution', () => {
  let b: Awaited<ReturnType<typeof scene>>;
  let form: Form940Data;
  let printed: Form940Data;
  const seen = { out: '', exitCode: -1, errors: [] as string[] };

  beforeAll(async () => {
    b = await scene('MNE-001-981 · form 940 exempt');
    const health: DeductionLine = { deduction_type: 'health_insurance', is_pre_tax: true, amount: 500 };
    await run(b, '2026-03-27', 6000, [
      health,
      { deduction_type: '401k', is_pre_tax: true, amount: 600 },
      { deduction_type: '401k', is_pre_tax: false, is_employer_contribution: true, amount: 300 },
    ]);
    await run(b, '2026-06-26', 6000, [health]);
    form = await generateForm940(b.f.tenantId, b.f.entityId, 2026);

    // The leaf itself, through Commander, as JSON.
    const program = new Command('mnemosine').exitOverride();
    const id = (text: string) => text;
    registerFilingPrepareCommand(program, {
      palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync([
        'node', 'mnemosine', 'declaracion', 'preparar', '--form', '940', '--year', '2026',
        '--json', '--entity', b.f.entityId, '--tenant', b.f.tenantId,
      ]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    printed = JSON.parse(seen.out) as Form940Data;
  }, 600_000);

  it('line 3 12,300.00 and line 4 1,300.00, boxes 4a and 4c', () => {
    expect(form.line_3_total_payments).toBe(12300);
    expect(form.line_4_exempt_payments).toBe(1300);
    expect(form.line_4_boxes).toEqual({
      a_fringe_benefits: true, b_group_term_life: false, c_retirement_pension: true, d_dependent_care: false, e_other: false,
    });
  });

  it('line 5 4,000.00, line 6 5,300.00, line 7 7,000.00, line 8 42.00, as the runs booked', () => {
    expect(form.line_5_payments_over_7000).toBe(4000);
    expect(form.line_6_subtotal).toBe(5300);
    expect(form.line_7_total_taxable_wages).toBe(7000);
    expect(form.line_8_futa_before_adjustments).toBe(42);
    expect(form.futa_booked).toBe(42);
  });

  it('the leaf prints the same lines in English and refreshes the same filing', async () => {
    expect(seen.errors).toEqual([]);
    expect(seen.exitCode).toBe(0);
    expect([printed.line_3_total_payments, printed.line_4_exempt_payments, printed.line_5_payments_over_7000, printed.line_7_total_taxable_wages])
      .toEqual([12300, 1300, 4000, 7000]);
    expect(printed.filing).toEqual({ id: form.filing.id, action: 'refreshed' });
    expect(printed.findings.map((h) => h.mensaje)).toEqual([expect.stringMatching(/^Lines 9 and 10 /)]);
    expect(await filings(b.f)).toEqual([{ id: form.filing.id, status: 'ready', line_7: '7000' }]);
  });
});
