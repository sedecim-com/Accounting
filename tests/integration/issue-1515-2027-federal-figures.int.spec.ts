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
// #1515 · THE 2027 FEDERAL FIGURES ARE LOADED BEFORE THE FIRST 2027 PAY DATE
//
// Migration 380 loads the 2027 STANDARD and Step 2 checkbox schedules of Pub 15-T
// (2027), the 2027 rows of Worksheet 1A lines 1g and 1k, and the 2027 Social Security
// wage base. On develop a 2027 pay run is refused (no 2027 FIT table), and once it
// runs the 2026 wage base (184,500.00) would answer 2027.
//
// Hand figures:
//   single, 2020-or-later W-4, Step 2 unchecked, weekly 400.00 paid 2027-01-08:
//     400.00 × 52 = 20,800.00 − line 1g 8,600.00 = 12,200.00; STANDARD 8,000-20,800:
//     0.00 + 10 % × (12,200.00 − 8,000.00) = 420.00 ÷ 52 = 8.08.
//   one monthly paycheck of 200,000.00 paid 2027-07-30: SS taxable = min(200,000,
//     192,300) = 192,300.00 × 6.2 % = 11,922.60, employee and employer alike
//     (not 184,500.00 × 6.2 % = 11,439.00).
//
// The workers work in Texas (MNE-001-1117). Migration 009 seeds the TX SUTA row only for
// 2026, and no migration loads 2027 state rows, so the file copies it to 2027,
// synthetic (2.7 % on 9,000), and `apartarCatalogos` restores the catalogue after it.
// ============================================================

apartarCatalogos('tax_parameters');

let f: Fixture;
const schedules: Record<'weekly' | 'monthly', string> = { weekly: '', monthly: '' };

async function usEmployee(number: string, frequency: 'weekly' | 'monthly', w4: Record<string, unknown>): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2026-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', $7::jsonb, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-1515'), schedules[frequency], JSON.stringify(w4)]
  );
  return id;
}

async function runOn(frequency: 'weekly' | 'monthly', periodStart: string, payDate: string, employeeId: string, amount: number): Promise<void> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
       pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, 2027, 'draft')`,
    [periodId, f.tenantId, schedules[frequency], periodStart, payDate]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', 2027, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount }] }],
    },
    entityScope(f.tenantId, f.entityId)
  );
}

beforeAll(async () => {
  f = await crearInquilino('#1515 · 2027 federal figures', { pais: 'US' });
  await query(
    `INSERT INTO tax_parameters (jurisdiction, tax_year, params, effective_from, effective_to)
     SELECT 'US-TX', 2027, params, DATE '2027-01-01', DATE '2027-12-31'
       FROM tax_parameters WHERE jurisdiction = 'US-TX' AND tax_year = 2026`
  );
  for (const frequency of ['weekly', 'monthly'] as const) {
    schedules[frequency] = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
         first_period_start, is_active)
       VALUES ($1, $2, $3, $4, $5, 'US', '2027-01-01', true)`,
      [schedules[frequency], f.tenantId, f.entityId, frequency, frequency]
    );
  }
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('migration 380', () => {
  it('loads eight 2027 brackets per schedule and filing status, from Pub 15-T (2027)', async () => {
    const r = await query<{ tax_type: string; filing_status: string; n: string; urls: string[]; dates: string[] }>(
      `SELECT tax_type, filing_status, count(*) AS n, array_agg(DISTINCT data->>'source_url') AS urls,
              array_agg(DISTINCT effective_from::text || '/' || effective_to::text) AS dates
         FROM tax_tables
        WHERE jurisdiction = 'US-FEDERAL' AND tax_year = 2027 AND pay_frequency = 'annual'
        GROUP BY tax_type, filing_status ORDER BY tax_type, filing_status`
    );
    expect(r.rows.map((x) => [x.tax_type, x.filing_status, Number(x.n), x.urls, x.dates])).toEqual(
      ['fit', 'fit_w4_step2_checkbox'].flatMap((t) =>
        ['head_of_household', 'married_jointly', 'single'].map((fs) => [
          t, fs, 8, ['https://www.irs.gov/pub/irs-pdf/p15t.pdf'], ['2027-01-01/2027-12-31'],
        ])
      )
    );
  });

  it.each([
    ['fit.w4_line_1g.married_jointly', '12900.0000'],
    ['fit.w4_line_1g.other', '8600.0000'],
    ['fit.w4_line_1k.allowance', '4300.0000'],
    ['ss.wage_base', '192300.0000'],
  ])('a migrated base has %s in force on 2027-01-08 from 2027-01-01: %s', async (key, value) => {
    const row = await legalParameterAt('US', key, '2027-01-08');
    expect(row.value).toBe(value);
    expect(row.effectiveFrom).toBe('2027-01-01');
  });
});

describe('a 2027 US pay run', () => {
  it('withholds 8.08 of FIT from a single worker paid 400.00 weekly on 8 Jan 2027', async () => {
    const employeeId = await usEmployee('US-1515-A', 'weekly', { filing_status: 'single', form_year: 2024 });
    await runOn('weekly', '2027-01-02', '2027-01-08', employeeId, 400);
    const r = await query<{ fit: string; notes: string }>(
      `SELECT p.fit_withheld::numeric(14,2)::text AS fit, t.calculation_notes AS notes
         FROM paychecks p
         JOIN paycheck_taxes t ON t.paycheck_id = p.id AND t.tax_type = 'fit'
        WHERE p.employee_id = $1`,
      [employeeId]
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].fit).toBe('8.08');
    expect(r.rows[0].notes).toMatch(/Worksheet 1A 2027/);
    expect(r.rows[0].notes).toMatch(/line 1g 8600\.00/);
  });

  it('caps Social Security at 192,300.00: 11,922.60 on 200,000.00, employee and employer alike', async () => {
    const employeeId = await usEmployee('US-1515-B', 'monthly', { filing_status: 'single', form_year: 2024 });
    await runOn('monthly', '2027-07-01', '2027-07-30', employeeId, 200000);
    const r = await query<{ taxable_wages_fica: string; fica_ss_withheld: string; fica_ss_employer: string }>(
      `SELECT taxable_wages_fica, fica_ss_withheld, fica_ss_employer FROM paychecks WHERE employee_id = $1`,
      [employeeId]
    );
    expect(r.rows).toHaveLength(1);
    expect(Number(r.rows[0].taxable_wages_fica)).toBe(200000);
    expect(Number(r.rows[0].fica_ss_withheld).toFixed(2)).toBe('11922.60');
    expect(Number(r.rows[0].fica_ss_employer).toFixed(2)).toBe('11922.60');
  });
});
