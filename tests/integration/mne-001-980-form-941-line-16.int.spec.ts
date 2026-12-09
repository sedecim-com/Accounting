import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { approvePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { generateForm941, type Form941Data } from '../../src/services/payroll/usa/forms/form-941-generator.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-980 (#1084), part 2 · FORM 941 LINE 16 FROM THE PAY DATES
//
// Instructions for Form 941 (Rev. March 2026, https://www.irs.gov/pub/irs-prior/i941--2026.pdf,
// read 2026-12-02), line 16: box 1 «If line 12 is less than $2,500 or line 12 on
// the prior quarterly return was less than $2,500, and you didn’t incur a
// $100,000 next-day deposit obligation during the current quarter»; box 2, the
// monthly depositor's liability «in the month that corresponds to the dates you
// paid wages»; box 3, Schedule B. Schedule B instructions (Rev. June 2025): «If
// you became a semiweekly schedule depositor during the quarter, you must
// complete Schedule B for the entire quarter.»
//
// The runs are written by hand —paychecks and their `paycheck_taxes`— and
// approved by the real approval, so MNE-001-979 books the `941_federal` rows and
// marks a next-day one. Hand figures, written before the code (2026, the entity
// answers `us_federal_deposit_schedule` = monthly):
//  · Fri 30 Jan and Fri 27 Feb: 10,000.00 each, FIT 1,200.00, SS 620.00 and
//    Medicare 145.00 each side → 2,730.00 a day. Line 12 = 5,460.00. No 941 of
//    2025-Q4 filed: box 2, 2,730.00 / 2,730.00 / 0.00 = 5,460.00, and a finding.
//  · The 2025-Q4 941 filed with line 12 = 2,000.00: box 1, no record.
//  · Fri 13 March: 100,000.00 of wages, FIT 84,700.00, SS 6,200.00 and Medicare
//    1,450.00 each side → 100,000.00, next-day. Box 3 for the whole quarter:
//    2,730.00, 2,730.00, 100,000.00 = 105,460.00 = line 12.
// ============================================================

apartarCatalogos('legal_parameters');

type Line = [taxType: string, side: 'EE' | 'ER', wages: string, amount: string];

let f: Fixture;
let scheduleId: string;
let employeeId: string;

const RUN_10000: Line[] = [
  ['fit', 'EE', '10000.00', '1200.00'],
  ['fica_ss', 'EE', '10000.00', '620.00'],
  ['fica_ss', 'ER', '10000.00', '620.00'],
  ['fica_medicare', 'EE', '10000.00', '145.00'],
  ['fica_medicare', 'ER', '10000.00', '145.00'],
];
const RUN_100000: Line[] = [
  ['fit', 'EE', '100000.00', '84700.00'],
  ['fica_ss', 'EE', '100000.00', '6200.00'],
  ['fica_ss', 'ER', '100000.00', '6200.00'],
  ['fica_medicare', 'EE', '100000.00', '1450.00'],
  ['fica_medicare', 'ER', '100000.00', '1450.00'],
];

/** A run paid on `payDate` with one paycheck carrying exactly `lines`, approved by the real approval. */
async function approvedRun(payDate: string, wages: string, lines: Line[]): Promise<void> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, date_trunc('month', $4::date)::date, $4::date, $4::date, 2026, 'draft')`,
    [periodId, f.tenantId, scheduleId, payDate]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculated', 2026, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  const paycheckId = uuidv4();
  await query(
    `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, taxable_wages_fit, net_pay)
     VALUES ($1, $2, $3, $4, $5, $5, $5)`,
    [paycheckId, f.tenantId, runId, employeeId, wages]
  );
  for (const [taxType, side, taxable, amount] of lines) {
    await query(
      `INSERT INTO paycheck_taxes (paycheck_id, tax_type, jurisdiction, employee_employer, taxable_wages, tax_amount)
       VALUES ($1, $2, 'US-FEDERAL', $3, $4, $5)`,
      [paycheckId, taxType, side, taxable, amount]
    );
  }
  await approvePayRun(runId, f.userId, entityScope(f.tenantId, f.entityId));
}

async function filingsOfQ1(): Promise<number> {
  const r = await query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM tax_form_filings
      WHERE tenant_id = $1 AND entity_id = $2 AND form_type = '941' AND tax_year = 2026 AND period = 'Q1'`,
    [f.tenantId, f.entityId]
  );
  return Number(r.rows[0].n);
}

let monthly: Form941Data;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-980 · form 941 line 16', { pais: 'US' });
  scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data)
     VALUES ($1, $2, $3, 'US-980-L16', 'Worker', 'Synthetic', '2024-01-01', 'active', 'US', $4, $5,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb)`,
    [employeeId, f.tenantId, f.entityId, encrypt('000-00-0981'), scheduleId]
  );
  await seedPolicies({ tenantId: f.tenantId });
  await resolvePolicy({ tenantId: f.tenantId }, 'us_federal_deposit_schedule', 'monthly', f.userId);
  await approvedRun('2026-01-30', '10000.00', RUN_10000);
  await approvedRun('2026-02-27', '10000.00', RUN_10000);
  monthly = await generateForm941(f.tenantId, f.entityId, 2026, 1);
}, 300_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a monthly depositor, 5,460.00 in the first quarter of 2026', () => {
  it('line 12 is 5,460.00 and line 16 checks box 2: 2,730.00 / 2,730.00 / 0.00, the same 5,460.00', () => {
    expect(monthly.line_12_total_taxes_after_adjustments).toBe(5460);
    expect(monthly.line_16).toEqual({ box: 2, months: [2730, 2730, 0], schedule_b: null, total: 5460 });
  });

  it('says the fourth quarter of 2025 has no filed 941, so its line 12 was not weighed', () => {
    const prior = monthly.findings.find((h) => h.codigo === 'form_941_prior_quarter_not_filed');
    expect(prior?.mensaje).toEqual({
      key: 'payroll.finding.form_941_prior_quarter_not_filed',
      params: { period: '2026-Q1', prior: '2025-Q4', threshold: '2500.00' },
    });
    expect(monthly.findings.map((h) => h.codigo)).not.toContain('form_941_line_16_not_prepared');
  });
});

describe('the 941 of 2025-Q4 filed with line 12 of 2,000.00', () => {
  it('box 1: the prior quarter was under 2,500.00 and no next-day deposit was due; no record, no finding', async () => {
    await query(
      `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, period, status, data)
       VALUES ($1, $2, '941', 2025, 'Q4', 'filed', '{"line_12_total_taxes_after_adjustments": 2000}'::jsonb),
              ($1, $2, '941', 2025, 'Q3', 'filed', '{"line_12_total_taxes_after_adjustments": 9000}'::jsonb)`,
      [f.tenantId, f.entityId]
    );
    const again = await generateForm941(f.tenantId, f.entityId, 2026, 1);
    expect(again.line_16).toEqual({ box: 1, months: null, schedule_b: null, total: null });
    expect(again.findings.map((h) => h.codigo)).not.toContain('form_941_prior_quarter_not_filed');
    expect(again.filing).toEqual({ id: monthly.filing.id, action: 'refreshed' });
  });
});

describe('100,000.00 paid Friday 13 March: a next-day deposit', () => {
  let big: Form941Data;

  beforeAll(async () => {
    await approvedRun('2026-03-13', '100000.00', RUN_100000);
    big = await generateForm941(f.tenantId, f.entityId, 2026, 1);
  }, 120_000);

  it('MNE-001-979 marked the day next_day', async () => {
    const r = await query<{ frequency: string }>(
      `SELECT deposit_frequency AS frequency FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND entity_id = $2 AND tax_type = '941_federal' AND period_start = '2026-03-13'`,
      [f.tenantId, f.entityId]
    );
    expect(r.rows).toEqual([{ frequency: 'next_day' }]);
  });

  it('box 3 for the whole quarter, though the panel says monthly: Schedule B 2,730.00 + 2,730.00 + 100,000.00 = 105,460.00 = line 12', () => {
    expect(big.line_12_total_taxes_after_adjustments).toBe(105460);
    expect(big.line_16).toEqual({
      box: 3, months: null, total: 105460,
      schedule_b: [
        { day: '2026-01-30', liability: 2730 },
        { day: '2026-02-27', liability: 2730 },
        { day: '2026-03-13', liability: 100000 },
      ],
    });
  });

  it('keeps one filing of the quarter', async () => {
    expect(big.filing).toEqual({ id: monthly.filing.id, action: 'refreshed' });
    expect(await filingsOfQ1()).toBe(1);
  });
});

describe('without the de minimis threshold in force', () => {
  it('refuses by key, naming the key and the quarter’s last day, and writes nothing', async () => {
    const before = await query<{ data: string }>(`SELECT data::text FROM tax_form_filings WHERE id = $1`, [monthly.filing.id]);
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'form_941.de_minimis_threshold'`);
    await expect(generateForm941(f.tenantId, f.entityId, 2026, 1)).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'form_941.de_minimis_threshold', jurisdiction: 'US', date: '2026-03-31' } },
    });
    const after = await query<{ data: string }>(`SELECT data::text FROM tax_form_filings WHERE id = $1`, [monthly.filing.id]);
    expect(after.rows).toEqual(before.rows);
    expect(await filingsOfQ1()).toBe(1);
  });
});
