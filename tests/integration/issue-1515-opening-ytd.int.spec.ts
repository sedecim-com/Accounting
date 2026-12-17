import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { addOpeningYtd, listOpeningYtd } from '../../src/services/payroll/usa/opening-ytd.js';
import { generateW2 } from '../../src/services/payroll/usa/forms/w2-generator.js';
import { generateForm940 } from '../../src/services/payroll/usa/forms/form-940-generator.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// #1515 · WAGES PAID BEFORE THE SYSTEM COUNT TOWARD THE YEARLY CAPS
//
// IRS Pub 15 (2026) §9: the wage base is «the maximum wage subject to the tax
// for the year»; Additional Medicare is withheld on wages paid «in excess of
// $200,000 in a calendar year»; FUTA «applies to the first $7,000 you pay to
// each employee as wages during the year». The year-to-date read only the
// paychecks of runs calculated here, so a mid-year adoption taxed the same
// base twice. The opening figures (migration 382) are added by both readers.
//
// Hand figures (2026 law; one monthly run paid 2026-07-31, the first here):
//   A · FUTA 7,000 × 0.6 %: 7,000.00 paid before, 2,000.00 now → 0.00
//       (develop 2,000.00 × 0.6 % = 12.00).
//   B · SS 184,500 × 6.2 %: 183,000.00 before, 3,000.00 now → room 1,500.00
//       → 93.00 employee and 93.00 employer (develop 186.00).
//   C · Additional Medicare 0.9 % over 200,000: 199,000.00 before, 3,000.00
//       now → 2,000.00 × 0.9 % = 18.00 (develop 0.00).
//   D · TX SUTA 9,000 at 2.7 %: 8,500.00 before in TX (and 9,000.00 in CA,
//       which is not Texas's base), 1,000.00 now → room 500.00 → 13.50
//       (develop 27.00).
//   E · A correction: FUTA 3,000.00 recorded, then 6,500.00; the last is in
//       force → 2,000.00 now, room 500.00 → 3.00 (on the first: 12.00).
//   F · FUTA 7,000.00 recorded for 2025 does not count in 2026 → 12.00.
// Then the W-2 of A and the Form 940 of 2026 are refused by key, naming the
// workers: neither carries the wages paid before the system yet.
// ============================================================

let f: Fixture;
let schedule: string;
let run: string;
const emp: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', string> = { A: '', B: '', C: '', D: '', E: '', F: '' };
const scope = () => entityScope(f.tenantId, f.entityId);

async function usEmployee(number: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-1515'), schedule]
  );
  return id;
}

const opening = (who: keyof typeof emp, year: number, base: string, wages: string, state?: string) =>
  addOpeningYtd(
    emp[who],
    { year, base, state, wages, source: 'Previous provider YTD register, 30 Jun', reason: 'Payroll moved here on 1 July' },
    scope(),
    { userId: f.userId }
  );

/** One tax line of one paycheck, to the cent. */
async function line(who: keyof typeof emp, taxType: string, side: 'EE' | 'ER' = 'ER'): Promise<string> {
  const r = await query<{ tax_amount: string }>(
    `SELECT t.tax_amount FROM paycheck_taxes t JOIN paychecks p ON p.id = t.paycheck_id
      WHERE p.pay_run_id = $1 AND p.employee_id = $2 AND t.tax_type = $3 AND t.employee_employer = $4`,
    [run, emp[who], taxType, side]
  );
  expect(r.rows).toHaveLength(1);
  return Number(r.rows[0].tax_amount).toFixed(2);
}

beforeAll(async () => {
  f = await crearInquilino('#1515 · opening year to date', { pais: 'US' });
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  for (const who of Object.keys(emp) as Array<keyof typeof emp>) emp[who] = await usEmployee(`US-1515-${who}`);

  await opening('A', 2026, 'futa', '7000.00');
  await opening('B', 2026, 'social_security', '183000.00');
  await opening('C', 2026, 'medicare', '199000.00');
  await opening('D', 2026, 'suta', '8500.00', 'TX');
  await opening('D', 2026, 'suta', '9000.00', 'CA');
  await opening('E', 2026, 'futa', '3000.00');
  await opening('E', 2026, 'futa', '6500.00');
  await opening('F', 2025, 'futa', '7000.00');

  const period = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, '2026-07-01', '2026-07-31', '2026-07-31', 2026, 'draft')`,
    [period, f.tenantId, schedule]
  );
  run = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'draft', 2026, $4)`,
    [run, f.tenantId, period, f.userId]
  );
  const pays: Array<[keyof typeof emp, number]> = [['A', 2000], ['B', 3000], ['C', 3000], ['D', 1000], ['E', 2000], ['F', 2000]];
  await calculatePayRun(
    run,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: pays.map(([who, amount]) => ({ employee_id: emp[who], earnings: [{ earning_type: 'salary', amount }] })),
    },
    scope()
  );
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the first run on the system counts what was paid before it', () => {
  it('FUTA: 7,000.00 paid before and 2,000.00 now is 0.00', async () => {
    expect(await line('A', 'futa')).toBe('0.00');
  });

  it('Social Security: 183,000.00 before leaves 1,500.00 of room, 93.00 each side', async () => {
    expect(await line('B', 'fica_ss', 'EE')).toBe('93.00');
    expect(await line('B', 'fica_ss', 'ER')).toBe('93.00');
  });

  it('Additional Medicare: 199,000.00 before puts 2,000.00 over the threshold, 18.00', async () => {
    expect(await line('C', 'additional_medicare', 'EE')).toBe('18.00');
  });

  it("SUTA: Texas's 8,500.00 counts, California's does not: 13.50", async () => {
    expect(await line('D', 'suta')).toBe('13.50');
  });

  it('a correction is a new row, and the last one recorded is in force: 3.00', async () => {
    expect(await line('E', 'futa')).toBe('3.00');
  });

  it("another year's figure does not count: 12.00", async () => {
    expect(await line('F', 'futa')).toBe('12.00');
  });
});

describe('the record', () => {
  it('keeps every row, the correction after what it corrects, with its source and reason', async () => {
    const rows = await listOpeningYtd('US-1515-E', scope());
    expect(rows.map((r) => [r.calendar_year, r.base, r.wages])).toEqual([[2026, 'futa', '3000.00'], [2026, 'futa', '6500.00']]);
    expect(rows[1].source).toBe('Previous provider YTD register, 30 Jun');
    const audit = await query(`SELECT 1 FROM audit_log WHERE entity_type = 'payroll_opening_ytd' AND entity_id = $1`, [rows[1].id]);
    expect(audit.rows).toHaveLength(1);
  });

  it('refuses to change or delete a row: a correction is a new row', async () => {
    const [first] = await listOpeningYtd('US-1515-E', scope());
    await expect(query(`UPDATE payroll_opening_ytd SET wages = 0 WHERE id = $1`, [first.id])).rejects.toThrow(/append-only: UPDATE refused/);
    await expect(query(`DELETE FROM payroll_opening_ytd WHERE id = $1`, [first.id])).rejects.toThrow(/append-only: DELETE refused/);
  });
});

describe('the year-end forms refuse until they carry those wages', () => {
  it('the W-2 of a worker with wages paid before the system', async () => {
    await expect(generateW2('US-1515-A', 2026, scope())).rejects.toMatchObject({
      statusCode: 422,
      messageKey: { key: 'payroll.w2.opening_ytd_not_carried', params: { year: '2026', worker: 'Worker US-1515-A (US-1515-A)' } },
    });
  });

  it('the Form 940 of the year, naming the workers', async () => {
    await expect(generateForm940(f.tenantId, f.entityId, 2026)).rejects.toMatchObject({
      statusCode: 422,
      messageKey: { key: 'payroll.form_940.opening_ytd_not_carried', params: { year: '2026', count: 5 } },
    });
  });
});
