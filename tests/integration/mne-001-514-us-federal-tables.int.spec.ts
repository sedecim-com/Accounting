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
// MNE-001-514 · THE FIT TABLES AND THE FICA RATES OF THE IRS (#662, part 1)
//
// Migration 359 replaces 009's estimated FIT brackets with the STANDARD
// schedules of Pub 15-T 2024, 2025 and 2026, and loads the six FICA rates of
// Pub 15, section 9, into legal_parameters; FICA reads them on the pay date and
// refuses by key without one. The refusal deletes a row, and
// `apartarCatalogos` gives the table back.
//
// Hand figures, Pub 15-T Worksheet 1A for a Form W-4 from 2019 or earlier with
// no allowances (line 1l = line 1c; the employees declare `form_year: 2019`, since
// MNE-001-976 a 2020-or-later form also subtracts line 1g), monthly (line 1b = 12),
// STANDARD schedules:
//   2026 single, 5,000.00: 1c 60,000; row 57,900-113,200: 5,800.00 + 22 % ×
//     2,100 = 6,262.00; ÷ 12 = 521.833 → 521.83 (009's table: 52,350-103,350,
//     5,304 + 22 % × 7,650 = 6,987.00 ÷ 12 = 582.25).
//   2026 married filing jointly, 10,000.00: 1c 120,000; row 44,100-120,100:
//     2,480.00 + 12 % × 75,900 = 11,588.00; ÷ 12 = 965.666 → 965.67.
//   2026 head of household, 6,000.00, on a 2020-or-later form (Pub 15-T: «Don't use
//     the Head of Household table if the Form W-4 is from 2019 or earlier»): 1c 72,000
//     less line 1g 8,600 = 63,400; row 33,250-83,000: 1,770.00 + 12 % × 30,150 =
//     5,388.00; ÷ 12 = 449.00 (535.00 before MNE-001-976, without line 1g).
//   2025 single, 5,000.00 paid 2025-07-31: row 54,875-109,750: 5,578.50 + 22 % ×
//     5,125 = 6,706.00; ÷ 12 = 558.833 → 558.83 (no 2025 table before: refused).
// FICA on 5,000.00 (Pub 15, section 9): SS 6.2 % = 310.00, Medicare 1.45 % = 72.50,
// each side.
// ============================================================

apartarCatalogos('legal_parameters', 'tax_parameters');

let f: Fixture;
let scheduleId: string;

async function usEmployee(number: string, filingStatus: string, formYear = 2019): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', jsonb_build_object('filing_status', $7::text, 'form_year', $8::int), 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0514'), scheduleId, filingStatus, formYear]
  );
  return id;
}

async function period(payDate: string): Promise<string> {
  const id = uuidv4();
  const start = `${payDate.slice(0, 7)}-01`;
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
       pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, $6, 'draft')`,
    [id, f.tenantId, scheduleId, start, payDate, Number(payDate.slice(0, 4))]
  );
  return id;
}

async function runOf(periodId: string, year: number, inputs: Array<[string, number]>): Promise<string> {
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', $4, $5)`,
    [runId, f.tenantId, periodId, year, f.userId]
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

async function paycheckOf(employeeId: string) {
  const r = await query<{ fit: string; fica_ss: string; fica_medicare: string; fica_ss_employer: string; fica_medicare_employer: string }>(
    `SELECT fit_withheld AS fit, fica_ss_withheld AS fica_ss, fica_medicare_withheld AS fica_medicare,
            fica_ss_employer, fica_medicare_employer
       FROM paychecks WHERE employee_id = $1`,
    [employeeId]
  );
  expect(r.rows).toHaveLength(1);
  return Object.fromEntries(Object.entries(r.rows[0]).map(([k, v]) => [k, Number(v).toFixed(2)]));
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-514 · us federal tables', { pais: 'US' });
  // The worker works in Texas (MNE-001-1117: a US run refuses a worker with no work state). Migration 009
  // seeds TX only for 2026, so its SUTA row is copied to 2025 here, synthetic (2.7 % on 9,000), and the
  // catalogue is restored after the file.
  await query(
    `INSERT INTO tax_parameters (jurisdiction, tax_year, params, effective_from, effective_to)
     SELECT 'US-TX', 2025, params, DATE '2025-01-01', DATE '2025-12-31'
       FROM tax_parameters WHERE jurisdiction = 'US-TX' AND tax_year = 2026`
  );
  scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
       first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2025-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('migration 359', () => {
  it('leaves eight annual FIT brackets per year and filing status, each with its Pub 15-T', async () => {
    const r = await query<{ tax_year: number; filing_status: string; n: string; urls: string[] }>(
      `SELECT tax_year, filing_status, count(*) AS n, array_agg(DISTINCT data->>'source_url') AS urls
         FROM tax_tables
        WHERE jurisdiction = 'US-FEDERAL' AND tax_type = 'fit' AND pay_frequency = 'annual'
          AND tax_year BETWEEN 2024 AND 2026 -- the years this migration loads; 2027 is 377's (#1515)
        GROUP BY tax_year, filing_status ORDER BY tax_year, filing_status`
    );
    expect(r.rows.map((x) => [x.tax_year, x.filing_status, Number(x.n), x.urls])).toEqual(
      [2024, 2025, 2026].flatMap((y) =>
        ['head_of_household', 'married_jointly', 'single'].map((fs) => [y, fs, 8, [`https://www.irs.gov/pub/irs-prior/p15t--${y}.pdf`]])
      )
    );
  });

  it('2026 single is the Pub 15-T table, not 009: 0 % to 7,500, and 37 % from 648,100 on 192,979.25', async () => {
    const r = await query<{ bracket_low: string; bracket_high: string | null; rate: string; base_tax: string }>(
      `SELECT bracket_low, bracket_high, rate, base_tax FROM tax_tables
        WHERE jurisdiction = 'US-FEDERAL' AND tax_type = 'fit' AND tax_year = 2026
          AND filing_status = 'single' AND pay_frequency = 'annual'
        ORDER BY bracket_order`
    );
    expect(Number(r.rows[0].bracket_high)).toBe(7500);
    expect(Number(r.rows[0].rate)).toBe(0);
    expect(Number(r.rows[7].bracket_low)).toBe(648100);
    expect(r.rows[7].bracket_high).toBeNull();
    expect(Number(r.rows[7].base_tax)).toBe(192979.25);
  });

  it.each([
    ['ss.rate_employee', '2024-12-31', '0.0620'],
    ['ss.rate_employer', '2025-01-01', '0.0620'],
    ['medicare.rate_employee', '2025-12-31', '0.0145'],
    ['medicare.rate_employer', '2026-07-31', '0.0145'],
    ['medicare.additional_rate', '2026-07-31', '0.0090'],
    ['medicare.additional_withholding_threshold', '2026-07-31', '200000.0000'],
  ])('a migrated base has %s in force on %s: %s', async (key, day, value) => {
    const row = await legalParameterAt('US', key, day);
    expect(row.value).toBe(value);
    expect(row.effectiveFrom).toBe(`${day.slice(0, 4)}-01-01`);
    expect(row.sourceUrl).toBe(`https://www.irs.gov/pub/irs-prior/p15--${day.slice(0, 4)}.pdf`);
  });

  it('the US-FEDERAL tax_parameters row no longer holds the 15 keys', async () => {
    const r = await query<{ keys: string[] }>(
      `SELECT array(SELECT jsonb_object_keys(params) ORDER BY 1) AS keys FROM tax_parameters WHERE jurisdiction = 'US-FEDERAL'`
    );
    expect(r.rows.length).toBeGreaterThan(0);
    for (const row of r.rows) {
      expect(row.keys.filter((k) => /rate_employ|additional_medicare|401k|hsa_|fsa_|standard_deduction/.test(k))).toEqual([]);
    }
  });
});

describe('US paychecks with the migrated tables (hand figures above)', () => {
  it('2026: single 521.83, married filing jointly 965.67, head of household 449.00; FICA 310.00 and 72.50', async () => {
    const single = await usEmployee('US-514-S', 'single');
    const joint = await usEmployee('US-514-J', 'married_jointly');
    const head = await usEmployee('US-514-H', 'head_of_household', 2024);
    await runOf(await period('2026-07-31'), 2026, [[single, 5000], [joint, 10000], [head, 6000]]);
    expect(await paycheckOf(single)).toEqual({
      fit: '521.83', fica_ss: '310.00', fica_medicare: '72.50', fica_ss_employer: '310.00', fica_medicare_employer: '72.50',
    });
    expect((await paycheckOf(joint)).fit).toBe('965.67');
    expect((await paycheckOf(head)).fit).toBe('449.00');
  });

  it('2025: a single 5,000.00 paycheck paid 2025-07-31 withholds 558.83 by the 2025 table', async () => {
    const single = await usEmployee('US-514-S25', 'single');
    await runOf(await period('2025-07-31'), 2025, [[single, 5000]]);
    const p = await paycheckOf(single);
    expect(p.fit).toBe('558.83');
    expect(p.fica_ss).toBe('310.00');
  });
});

describe('a US run with no employer Medicare rate in force', () => {
  it('refuses by key, naming medicare.rate_employer and the pay date, and writes no paycheck', async () => {
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'medicare.rate_employer'`);
    const employeeId = await usEmployee('US-514-X', 'single');
    const periodId = await period('2026-08-31');
    const err = await runOf(periodId, 2026, [[employeeId, 5000]]).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'medicare.rate_employer', jurisdiction: 'US', date: '2026-08-31', gap: 'never_loaded' } },
    });
    const written = await query(`SELECT 1 FROM paychecks WHERE employee_id = $1`, [employeeId]);
    expect(written.rows).toHaveLength(0);
  });
});
