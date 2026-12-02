import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import type { DeductionLine } from '../../src/services/payroll/common/paycheck-service.js';
import { generateW2, type W2Data } from '../../src/services/payroll/usa/forms/w2-generator.js';
import { registerW2PrepareCommand } from '../../src/cli/w2-prepare-command.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-982 (#1084), part 1 · W-2 BOXES 12, 13 AND 15 TO 20, AND `w2 prepare`
//
// General Instructions for Forms W-2 and W-3 (2026),
// https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read 2026-12-02: code W «Show any
// employer contributions (including amounts the employee elected to contribute
// using a section 125 (cafeteria) plan) to an HSA»; code AA «designated Roth
// contributions under a section 401(k) plan»; code DD «the cost of
// employer-sponsored health coverage», which «should include both the portion
// paid by the employer and the portion paid by the employee» (IRS, «Form W-2
// reporting of employer-sponsored health coverage», read 2026-12-02); box 13
// «Retirement plan» for an active participant in a 401(k) plan; boxes 15 to 20
// «state and local income tax information».
//
// Hand figures, written before the code:
//  · T, Texas: one monthly paycheck of 10,000.00 paid 2026-07-31, with 401(k)
//    400.00 and HSA 1,000.00 and health insurance 200.00 before tax, Roth
//    401(k) 300.00 after tax, and the employer's HSA 500.00 and health 600.00.
//    Box 1 = 10,000 − 400 − 1,000 − 200 = 8,400.00; boxes 3 and 5 = 10,000 −
//    1,000 − 200 = 8,800.00. Box 12: D 400.00, W 1,500.00 (develop 1,000.00),
//    AA 300.00 (develop none), DD 800.00 (develop 600.00). Box 13: retirement
//    plan. Texas has no income tax: no boxes 15 to 20 (develop: 15 TX, 16 and
//    18 8,400.00).
//  · N, New York, a statutory employee, NYC: two paychecks written as the
//    calculator would, 5,000.00 with 250.00 state and 150.00 city tax, and
//    1,000.00 with 50.00 state and none for the city. Boxes 15 NY, 16
//    6,000.00, 17 300.00, 18 5,000.00 (develop 6,000.00: the wages without
//    city tax too), 19 150.00, 20 NYC. Box 13: statutory employee only.
// Fake SSNs only.
// ============================================================

const SSN_T = '000-00-0982';
const SSN_N = '000-00-1982';

let f: Fixture;
let schedule: string;
let texan: string;
let newYorker: string;
let t: W2Data;
let n: W2Data;
const seen = { out: '', err: '', exitCode: -1, errors: [] as string[] };

async function employee(number: string, ssn: string, state: string, extra: { city?: string; statutory?: boolean } = {}): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state, residence_state, work_city, is_statutory_employee)
     VALUES ($1, $2, $3, $4, 'Worker', 'Synthetic', '2020-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, $7, $7, $8, $9)`,
    [id, f.tenantId, f.entityId, number, encrypt(ssn), schedule, state, extra.city ?? null, extra.statutory ?? false]
  );
  return id;
}

async function approvedRun(payDate: string): Promise<string> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4::date - 27, $4::date, $4::date, 2026, 'draft')`,
    [periodId, f.tenantId, schedule, payDate]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'draft', 2026, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  return runId;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-982 · W-2 boxes', { pais: 'US' });
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  texan = await employee('US-982-T', SSN_T, 'TX');
  newYorker = await employee('US-982-N', SSN_N, 'NY', { city: 'NYC', statutory: true });

  // T through the real calculator.
  const runT = await approvedRun('2026-07-31');
  const deductions: DeductionLine[] = [
    { deduction_type: '401k', is_pre_tax: true, amount: 400 },
    { deduction_type: 'hsa', is_pre_tax: true, amount: 1000 },
    { deduction_type: 'health_insurance', is_pre_tax: true, amount: 200 },
    { deduction_type: 'roth_401k', is_pre_tax: false, amount: 300 },
    { deduction_type: 'hsa', is_pre_tax: false, is_employer_contribution: true, amount: 500 },
    { deduction_type: 'health_insurance', is_pre_tax: false, is_employer_contribution: true, amount: 600 },
  ];
  await calculatePayRun(
    runT,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: [{ employee_id: texan, earnings: [{ earning_type: 'salary', amount: 10000 }], deductions }],
    },
    entityScope(f.tenantId, f.entityId)
  );
  await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runT, f.tenantId]);

  // N: two paychecks as the calculator writes them (the state and city tables are not the point here).
  for (const [payDate, wages, state, city] of [['2026-03-31', 5000, 250, 150], ['2026-04-30', 1000, 50, 0]] as const) {
    const runN = await approvedRun(payDate);
    await query(
      `INSERT INTO paychecks (tenant_id, pay_run_id, employee_id, gross_earnings, net_pay,
         taxable_wages_fit, taxable_wages_fica, taxable_wages_futa, taxable_wages_state,
         state_tax_withheld, local_tax_withheld)
       VALUES ($1, $2, $3, $4, $4, $4, $4, $4, $4, $5, $6)`,
      [f.tenantId, runN, newYorker, wages, state, city]
    );
    await query(`UPDATE pay_runs SET status = 'paid' WHERE id = $1 AND tenant_id = $2`, [runN, f.tenantId]);
  }

  t = await generateW2(texan, 2026, entityScope(f.tenantId, f.entityId));
  n = await generateW2(newYorker, 2026, entityScope(f.tenantId, f.entityId));
}, 600_000);

afterAll(async () => {
  await closeDatabase();
});

const money = (x: number): string => x.toFixed(2);

describe('T · Texas: box 12 W, AA and DD, box 13, and no state boxes', () => {
  it('boxes 1, 3 and 5 follow the pre-tax lines: 8,400.00 and 8,800.00', () => {
    expect([t.box_1_wages, t.box_3_ss_wages, t.box_5_medicare_wages].map(money)).toEqual(['8400.00', '8800.00', '8800.00']);
  });

  it('box 12: D 400.00, W 1,500.00 (employee 1,000.00 + employer 500.00), AA 300.00, DD 800.00', () => {
    expect(t.box_12.map((b) => `${b.code} ${money(b.amount)}`)).toEqual(['D 400.00', 'W 1500.00', 'AA 300.00', 'DD 800.00']);
  });

  it('box 13: retirement plan only', () => {
    expect(t.box_13).toEqual({ statutory_employee: false, retirement_plan: true, third_party_sick_pay: false });
  });

  it('a Texas worker has no boxes 15 to 20', () => {
    expect([t.box_15_state, t.box_16_state_wages, t.box_17_state_tax, t.box_18_local_wages, t.box_19_local_tax, t.box_20_locality])
      .toEqual(['', 0, 0, 0, 0, '']);
  });

  it('the stored row holds the same boxes, with the SSN masked', async () => {
    const r = await query<{ data: W2Data }>(
      `SELECT data FROM tax_form_filings WHERE employee_id = $1 AND form_type = 'w2' AND tax_year = 2026 AND superseded_by IS NULL`,
      [texan]
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].data.employee.ssn).toBe('XXX-XX-0982');
    expect(r.rows[0].data.box_12.map((b) => b.code)).toEqual(['D', 'W', 'AA', 'DD']);
    expect(r.rows[0].data.box_13.retirement_plan).toBe(true);
  });
});

describe('N · New York, NYC, statutory: boxes 15 to 20 and box 13', () => {
  it('15 NY, 16 6,000.00, 17 300.00; 18 only the wages that bore city tax, 5,000.00; 19 150.00; 20 NYC', () => {
    expect([n.box_15_state, money(n.box_16_state_wages), money(n.box_17_state_tax)]).toEqual(['NY', '6000.00', '300.00']);
    expect([money(n.box_18_local_wages), money(n.box_19_local_tax), n.box_20_locality]).toEqual(['5000.00', '150.00', 'NYC']);
  });

  it('box 13: statutory employee; no box 12', () => {
    expect(n.box_13).toEqual({ statutory_employee: true, retirement_plan: false, third_party_sick_pay: false });
    expect(n.box_12).toEqual([]);
  });
});

describe('w2 prepare, the leaf', () => {
  async function leaf(args: string[]): Promise<void> {
    seen.out = ''; seen.err = ''; seen.exitCode = -1; seen.errors = [];
    const program = new Command('mnemosine').exitOverride();
    const id = (text: string) => text;
    registerW2PrepareCommand(program, {
      palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { seen.err += String(chunk); return true; });
    try {
      await program.parseAsync(['node', 'mnemosine', ...args, '--entity', f.entityId, '--tenant', f.tenantId]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }

  it('by employee number, as JSON: the same boxes, the SSN masked, one row refreshed', async () => {
    await leaf(['w2', 'preparar', '--employee', 'US-982-T', '--year', '2026', '--json']);
    expect(seen.errors).toEqual([]);
    expect(seen.exitCode).toBe(0);
    const printed = JSON.parse(seen.out) as W2Data & { filing: { action: string } };
    expect(printed.employee.ssn).toBe('XXX-XX-0982');
    expect(printed.box_12.map((b) => `${b.code} ${money(b.amount)}`)).toEqual(['D 400.00', 'W 1500.00', 'AA 300.00', 'DD 800.00']);
    expect(printed.filing.action).toBe('refreshed');
    const rows = await query(`SELECT 1 FROM tax_form_filings WHERE employee_id = $1 AND form_type = 'w2'`, [texan]);
    expect(rows.rows).toHaveLength(1);
  });

  it('as a table: box a masked, 12a to 12d with their codes, no box 15 to 20, and no full SSN anywhere', async () => {
    await leaf(['w2', 'prepare', '--employee', texan, '--year', '2026', '--format', 'csv']);
    expect(seen.errors).toEqual([]);
    expect(seen.out).toContain('XXX-XX-0982');
    expect(seen.out).toMatch(/12b,W,1500\.00/);
    expect(seen.out).toMatch(/12d,DD,800\.00/);
    expect(seen.out).not.toMatch(/^(15|16|17|18|19|20),/m);
    expect(seen.out + seen.err).not.toContain(SSN_T);
  });
});
