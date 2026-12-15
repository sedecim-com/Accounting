import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-976 · FIT FOLLOWS PUB 15-T WORKSHEET 1A (#91, part 1)
//
// Migration 362 loads the Form W-4 Step 2 checkbox schedules of Pub 15-T 2024-2026
// into tax_tables and the line 1g and 1k amounts into legal_parameters; the FIT
// subtracts line 1g from a 2020-or-later W-4 unless its Step 2 box is checked, and
// then uses the checkbox schedule. A refusal deletes a row, and `apartarCatalogos`
// gives the table back.
//
// Hand figures (Pub 15-T 2026, Worksheet 1A; tables of section 1):
//   single, biweekly 2,000.00, box unchecked: 52,000 − 8,600 = 43,400; 1,240.00 + 12 % ×
//     23,500 = 4,060.00 ÷ 26 = 156.15 (develop: 195.85, without line 1g).
//   the same, box checked: 52,000; checkbox 33,250-60,900: 2,900.00 + 22 % × 18,750 =
//     7,025.00 ÷ 26 = 270.19.
//   married filing jointly, monthly 8,000.00, 4(a) 1,200, 4(b) 3,000, Step 3 4,400,
//     4(c) 25.00: 96,000 + 1,200 − 3,000 − 12,900 = 81,300; 2,480.00 + 12 % × 37,200 =
//     6,944.00; (6,944 − 4,400) ÷ 12 = 212.00 + 25.00 = 237.00.
//   W-4 of 2019 or earlier, single, monthly 5,000.00, no allowances: 60,000; 5,800.00 +
//     22 % × 2,100 = 6,262.00 ÷ 12 = 521.83 (#1180's figure, unchanged).
// ============================================================

apartarCatalogos('legal_parameters');

let f: Fixture;
const schedules: Record<'biweekly' | 'monthly', string> = { biweekly: '', monthly: '' };

async function usEmployee(number: string, frequency: 'biweekly' | 'monthly', w4: Record<string, unknown>): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', $7::jsonb, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0976'), schedules[frequency], JSON.stringify(w4)]
  );
  return id;
}

async function runOn(frequency: 'biweekly' | 'monthly', payDate: string, inputs: Array<[string, number]>): Promise<string> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
       pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, $6, 'draft')`,
    [periodId, f.tenantId, schedules[frequency], `${payDate.slice(0, 7)}-01`, payDate, Number(payDate.slice(0, 4))]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', $4, $5)`,
    [runId, f.tenantId, periodId, Number(payDate.slice(0, 4)), f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: inputs.map(([employee_id, amount]) => ({ employee_id, earnings: [{ earning_type: 'salary', amount }] })),
    },
    entityScope(f.tenantId, f.entityId)
  );
  return runId;
}

async function fitOf(employeeId: string): Promise<{ fit: string; notes: string }> {
  const r = await query<{ fit: string; notes: string }>(
    `SELECT p.fit_withheld::numeric(14,2)::text AS fit, t.calculation_notes AS notes
       FROM paychecks p
       JOIN paycheck_taxes t ON t.paycheck_id = p.id AND t.tax_type = 'fit'
      WHERE p.employee_id = $1`,
    [employeeId]
  );
  expect(r.rows).toHaveLength(1);
  return r.rows[0];
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-976 · fit worksheet 1a', { pais: 'US' });
  for (const frequency of ['biweekly', 'monthly'] as const) {
    schedules[frequency] = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
         first_period_start, is_active)
       VALUES ($1, $2, $3, $4, $5, 'US', '2025-01-01', true)`,
      [schedules[frequency], f.tenantId, f.entityId, frequency, frequency]
    );
  }
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('migration 362', () => {
  it('loads eight Step 2 checkbox brackets per year and filing status, each with its Pub 15-T', async () => {
    const r = await query<{ tax_year: number; filing_status: string; n: string; urls: string[] }>(
      `SELECT tax_year, filing_status, count(*) AS n, array_agg(DISTINCT data->>'source_url') AS urls
         FROM tax_tables
        WHERE jurisdiction = 'US-FEDERAL' AND tax_type = 'fit_w4_step2_checkbox' AND pay_frequency = 'annual'
          AND tax_year BETWEEN 2024 AND 2026 -- the years this migration loads; 2027 is 378's (#1515)
        GROUP BY tax_year, filing_status ORDER BY tax_year, filing_status`
    );
    expect(r.rows.map((x) => [x.tax_year, x.filing_status, Number(x.n), x.urls])).toEqual(
      [2024, 2025, 2026].flatMap((y) =>
        ['head_of_household', 'married_jointly', 'single'].map((fs) => [y, fs, 8, [`https://www.irs.gov/pub/irs-prior/p15t--${y}.pdf`]])
      )
    );
  });

  it.each([
    ['fit.w4_line_1g.married_jointly', '2024-12-31', '12900.0000'],
    ['fit.w4_line_1g.other', '2025-07-18', '8600.0000'],
    ['fit.w4_line_1k.allowance', '2026-07-17', '4300.0000'],
  ])('a migrated base has %s in force on %s: %s', async (key, day, value) => {
    const row = await legalParameterAt('US', key, day);
    expect(row.value).toBe(value);
    expect(row.effectiveFrom).toBe(`${day.slice(0, 4)}-01-01`);
    expect(row.sourceUrl).toBe(`https://www.irs.gov/pub/irs-prior/p15t--${day.slice(0, 4)}.pdf`);
  });
});

describe('pay-run calculate follows Worksheet 1A (hand figures above)', () => {
  it('single, biweekly 2,000.00: 156.15 with line 1g, and the note names it; 270.19 with the Step 2 box checked', async () => {
    const unchecked = await usEmployee('US-976-A', 'biweekly', { filing_status: 'single', form_year: 2024 });
    const checked = await usEmployee('US-976-B', 'biweekly', { filing_status: 'single', form_year: 2024, multiple_jobs_box: true });
    await runOn('biweekly', '2026-07-17', [[unchecked, 2000], [checked, 2000]]);
    const a = await fitOf(unchecked);
    expect(a.fit).toBe('156.15');
    expect(a.notes).toMatch(/line 1g 8600\.00/);
    const b = await fitOf(checked);
    expect(b.fit).toBe('270.19');
    expect(b.notes).toMatch(/Step 2 checkbox/);
  });

  it('married filing jointly with Steps 3 and 4: 237.00; a W-4 of 2019, single 5,000.00: 521.83', async () => {
    const joint = await usEmployee('US-976-C', 'monthly', {
      filing_status: 'married_jointly', other_income: 1200, deductions: 3000, dependents_amount: 4400, extra_withholding: 25,
    });
    const old = await usEmployee('US-976-D', 'monthly', { filing_status: 'single', form_year: 2019, allowances: 0 });
    await runOn('monthly', '2026-07-31', [[joint, 8000], [old, 5000]]);
    expect((await fitOf(joint)).fit).toBe('237.00');
    const d = await fitOf(old);
    expect(d.fit).toBe('521.83');
    expect(d.notes).toMatch(/2019 or earlier/);
  });
});

describe('refusals, before any paycheck is written', () => {
  it('a W-4 of 2019 with head of household is named in the refusal of the run', async () => {
    const employeeId = await usEmployee('US-976-E', 'monthly', { filing_status: 'head_of_household', form_year: 2018 });
    const err = await runOn('monthly', '2026-08-31', [[employeeId, 5000]]).catch((e: unknown) => e);
    expect(String(err)).toContain(`employee ${employeeId}:`);
    expect(String(err)).toMatch(/head_of_household/);
    const written = await query(`SELECT 1 FROM paychecks WHERE employee_id = $1`, [employeeId]);
    expect(written.rows).toHaveLength(0);
  });

  it('with no line 1g in force the run refuses by key, naming it and the pay date, and writes nothing', async () => {
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'fit.w4_line_1g.other'`);
    const employeeId = await usEmployee('US-976-F', 'biweekly', { filing_status: 'single' });
    const err = await runOn('biweekly', '2026-09-11', [[employeeId, 2000]]).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'fit.w4_line_1g.other', jurisdiction: 'US', date: '2026-09-11', gap: 'never_loaded' } },
    });
    const written = await query(`SELECT 1 FROM paychecks WHERE employee_id = $1`, [employeeId]);
    expect(written.rows).toHaveLength(0);
  });
});
