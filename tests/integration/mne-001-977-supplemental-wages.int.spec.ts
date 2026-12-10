import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-977 · A US SUPPLEMENTAL PAYMENT WITHHOLDS BY THE METHOD THE PANEL CHOSE (#91)
//
// IRS Publication 15 (2026), section 7 «Supplemental Wages»
// (https://www.irs.gov/pub/irs-prior/p15--2026.pdf, read 2026-12-02). Migration 363 loads
// the 22 %, the 37 % and the $1,000,000 by year; the panel key us_supplemental_wage_method
// chooses between the optional flat rate (default) and the aggregate method. Through
// `calculatePayRun`, with a bonus run (`run_type` 'bonus') for a payment made separately.
//
// Hand figures (Pub 15-T 2026 Worksheet 1A, single, biweekly, 2020+ W-4, box unchecked:
// (26 × wages − 8,600) on the STANDARD single schedule, ÷ 26):
//   regular 2,000 → 43,400 → 1,240 + 12 % × 23,500 = 4,060 ÷ 26 = 156.15.
//   A. bonus 5,000 paid separately, flat: 1,100.00 (develop: 5,000 annualized alone, 766.69).
//   B. aggregate: 7,000 → 173,400 → 17,966 + 24 % × 60,200 = 32,414 ÷ 26 = 1,246.69 − 156.15
//      = 1,090.54. Pub 15 Example 4: 1,000 → 320.38 − 156.15 = 164.23; then 2,000 →
//      766.69 − 156.15 − 164.23 = 446.31.
//   C. 990,000 → 217,800.00; then 50,000 → 10,000 × 22 % + 40,000 × 37 % = 17,000.00.
//   D. salary 2,000 + bonus 5,000 in one regular paycheck, the bonus not identified: one
//      regular payment, 1,246.69 even with flat chosen; identified: 156.15 + 1,100.00 = 1,256.15.
//   E. regular 300 (0.00 withheld), bonus 5,000, flat chosen: aggregate is mandatory,
//      5,300 → 129,200 → 17,966 + 24 % × 16,000 = 21,806 ÷ 26 = 838.69.
// ============================================================

apartarCatalogos('legal_parameters');

let f: Fixture;
let schedule = '';
const periods = new Map<string, string>();

async function usEmployee(number: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single","form_year":2024}'::jsonb, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0977'), schedule]
  );
  return id;
}

/** The biweekly period paid on `payDate`, created once. */
async function periodOf(payDate: string): Promise<string> {
  const known = periods.get(payDate);
  if (known) return known;
  const id = uuidv4();
  const end = new Date(`${payDate}T00:00:00Z`);
  const start = new Date(end.getTime() - 13 * 86_400_000).toISOString().slice(0, 10);
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
    [id, f.tenantId, schedule, start, payDate]
  );
  periods.set(payDate, id);
  return id;
}

type Earning = { earning_type: string; amount: number; is_supplemental?: boolean };

async function run(runType: 'regular' | 'bonus', payDate: string, inputs: Array<[string, Earning[]]>): Promise<string> {
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, $4, 'draft', 2026, $5)`,
    [runId, f.tenantId, await periodOf(payDate), runType, f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: inputs.map(([employee_id, earnings]) => ({ employee_id, earnings })),
    },
    entityScope(f.tenantId, f.entityId)
  );
  return runId;
}

const salary = (amount: number): Earning[] => [{ earning_type: 'salary', amount }];
const bonus = (amount: number): Earning[] => [{ earning_type: 'bonus', amount }];

async function paycheck(runId: string, employeeId: string): Promise<{ fit: string; detail: Record<string, unknown> | undefined; notes: string }> {
  const r = await query<{ fit: string; details: Record<string, unknown>; notes: string }>(
    `SELECT p.fit_withheld::numeric(14,2)::text AS fit, p.calculation_details AS details, t.calculation_notes AS notes
       FROM paychecks p
       JOIN paycheck_taxes t ON t.paycheck_id = p.id AND t.tax_type = 'fit'
      WHERE p.pay_run_id = $1 AND p.employee_id = $2`,
    [runId, employeeId]
  );
  expect(r.rows).toHaveLength(1);
  return { fit: r.rows[0].fit, detail: r.rows[0].details.us_supplemental_wages as Record<string, unknown> | undefined, notes: r.rows[0].notes };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-977 · supplemental wages', { pais: 'US' });
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Biweekly', 'biweekly', 'US', '2026-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('migration 363', () => {
  it.each([
    ['fit.supplemental.optional_flat_rate', '2024-03-15', '0.2200'],
    ['fit.supplemental.mandatory_flat_rate', '2025-06-30', '0.3700'],
    ['fit.supplemental.mandatory_threshold', '2026-07-17', '1000000.0000'],
  ])('a migrated base has %s in force on %s: %s, quoted from its Pub 15', async (key, day, value) => {
    const row = await legalParameterAt('US', key, day);
    expect(row.value).toBe(value);
    expect(row.effectiveFrom).toBe(`${day.slice(0, 4)}-01-01`);
    expect(row.sourceUrl).toBe(`https://www.irs.gov/pub/irs-prior/p15--${day.slice(0, 4)}.pdf`);
  });
});

describe('by the default, the optional flat rate', () => {
  it('A · a 5,000.00 bonus paid in its own run withholds 1,100.00, and the paycheck keeps the method', async () => {
    const a = await usEmployee('US-977-A');
    const regular = await run('regular', '2026-07-03', [[a, salary(2000)]]);
    expect((await paycheck(regular, a)).fit).toBe('156.15');
    const separate = await run('bonus', '2026-07-03', [[a, bonus(5000)]]);
    const p = await paycheck(separate, a);
    expect(p.fit).toBe('1100.00');
    expect(p.detail).toMatchObject({
      method_chosen: 'flat_rate',
      answered_by_firm: false,
      method_applied: 'flat_rate',
      reason: null,
      supplemental_wages: '5000.00',
      fit_withheld: '1100.00',
    });
    expect(p.notes).toMatch(/flat rate 22%/);
    const line = await query<{ is_supplemental: boolean }>(
      `SELECT e.is_supplemental FROM paycheck_earnings e JOIN paychecks p ON p.id = e.paycheck_id
        WHERE p.pay_run_id = $1 AND p.employee_id = $2`,
      [separate, a]
    );
    expect(line.rows).toEqual([{ is_supplemental: true }]);
  });

  it('C · the excess over $1,000,000 of supplemental wages in the year is withheld at 37 %: 17,000.00', async () => {
    const c = await usEmployee('US-977-C');
    await run('regular', '2026-07-17', [[c, salary(2000)]]);
    const first = await run('bonus', '2026-07-31', [[c, bonus(990000)]]);
    expect((await paycheck(first, c)).fit).toBe('217800.00');
    const second = await run('bonus', '2026-08-14', [[c, bonus(50000)]]);
    const p = await paycheck(second, c);
    expect(p.fit).toBe('17000.00');
    expect(p.detail).toMatchObject({
      supplemental_ytd_before: '990000.00',
      optional_wages: '10000.00',
      optional_withheld: '2200.00',
      mandatory_wages: '40000.00',
      mandatory_withheld: '14800.00',
    });
  });

  it('D · a bonus paid with the salary and not identified is one regular payment (1,246.69); identified, 1,256.15', async () => {
    const plain = await usEmployee('US-977-D1');
    const identified = await usEmployee('US-977-D2');
    const regular = await run('regular', '2026-08-28', [
      [plain, [...salary(2000), ...bonus(5000)]],
      [identified, [...salary(2000), { earning_type: 'bonus', amount: 5000, is_supplemental: true }]],
    ]);
    const d1 = await paycheck(regular, plain);
    expect(d1.fit).toBe('1246.69');
    expect(d1.detail).toBeUndefined();
    const d2 = await paycheck(regular, identified);
    expect(d2.fit).toBe('1256.15');
    expect(d2.detail).toMatchObject({ method_applied: 'flat_rate', regular_withheld: '156.15', optional_withheld: '1100.00' });
  });

  it('E · with no income tax withheld from the regular wages, the aggregate method is mandatory: 838.69', async () => {
    const e = await usEmployee('US-977-E');
    const regular = await run('regular', '2026-09-11', [[e, salary(300)]]);
    expect((await paycheck(regular, e)).fit).toBe('0.00');
    const separate = await run('bonus', '2026-09-11', [[e, bonus(5000)]]);
    const p = await paycheck(separate, e);
    expect(p.fit).toBe('838.69');
    expect(p.detail).toMatchObject({
      method_chosen: 'flat_rate',
      method_applied: 'aggregate',
      reason: 'no_income_tax_withheld_from_regular_wages',
    });
  });
});

describe('when the firm answers aggregate', () => {
  beforeAll(async () => {
    await seedPolicies({ tenantId: f.tenantId });
    await resolvePolicy({ tenantId: f.tenantId }, 'us_supplemental_wage_method', 'aggregate', f.userId);
  });

  it('B · the bonus is added to the last regular wages and what they withheld is subtracted: 1,090.54', async () => {
    const b = await usEmployee('US-977-B1');
    await run('regular', '2026-09-25', [[b, salary(2000)]]);
    const separate = await run('bonus', '2026-09-25', [[b, bonus(5000)]]);
    const p = await paycheck(separate, b);
    expect(p.fit).toBe('1090.54');
    expect(p.detail).toMatchObject({
      method_chosen: 'aggregate',
      answered_by_firm: true,
      method_applied: 'aggregate',
      aggregated_with: { wages: '2000.00', already_withheld: '156.15', tax_on_total: '1246.69' },
    });
  });

  it('B · Pub 15 Example 4: a second bonus adds the first and subtracts both withholdings: 164.23, then 446.31', async () => {
    const b = await usEmployee('US-977-B2');
    await run('regular', '2026-10-09', [[b, salary(2000)]]);
    const first = await run('bonus', '2026-10-09', [[b, bonus(1000)]]);
    expect((await paycheck(first, b)).fit).toBe('164.23');
    const second = await run('bonus', '2026-10-09', [[b, bonus(2000)]]);
    const p = await paycheck(second, b);
    expect(p.fit).toBe('446.31');
    expect(p.detail).toMatchObject({ aggregated_with: { wages: '3000.00', already_withheld: '320.38' } });
  });
});

describe('refusals', () => {
  it('with no flat rate in force the bonus run refuses by key, naming it and the pay date, and writes nothing', async () => {
    const g = await usEmployee('US-977-G');
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'fit.supplemental.optional_flat_rate'`);
    const err = (await run('bonus', '2026-10-23', [[g, bonus(5000)]]).catch((e: unknown) => e)) as AppError;
    expect(err.code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect(err.messageKey).toMatchObject({
      params: { key: 'fit.supplemental.optional_flat_rate', jurisdiction: 'US', date: '2026-10-23', gap: 'never_loaded' },
    });
    const written = await query(`SELECT 1 FROM paychecks WHERE employee_id = $1`, [g]);
    expect(written.rows).toHaveLength(0);
  });
});
