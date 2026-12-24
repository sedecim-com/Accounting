import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { getEmployeeYtd } from '../../src/services/payroll/tax-engine/ytd-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-978 · THE YEARLY CAPS COUNT WHAT WAS PAID UP TO THE PAY DATE (#91)
//
// IRS Pub 15 (2026): the Social Security wage base is «the maximum wage
// subject to the tax for the year», Additional Medicare is withheld on wages
// paid «in excess of $200,000 in a calendar year», FUTA stops «when taxable
// wages reach $7,000 for the calendar year». A run's pay date is its period's,
// so a bonus run on the period of the regular run is paid the same day. On
// develop the year-to-date read `pay_date < this pay date`: neither run saw
// the other, and each used the whole room under the cap.
//
// A run counts what comes before it in (pay date, creation, id) within the
// pay-date year: the earlier run of the same day, never itself, never a run
// paid later.
//
// Hand figures (2026 law, written before the code). June paid 2026-06-30,
// July paid 2026-07-31; the bonus run is created after July's regular run.
//   A · FUTA 7,000 × 0.6 %: June 6,000 → 36.00. July regular 2,000: YTD 6,000,
//       taxable 1,000 → 6.00. Bonus 5,000: YTD 8,000 → 0.00 (develop 6.00).
//       Recalculating the regular: 6.00 again. Year 7,000 × 0.6 % = 42.00.
//   B · SS 184,500 × 6.2 %: June 180,000 → 11,160.00. Regular 3,000 → 186.00.
//       Bonus 4,000: YTD 183,000, room 1,500 → 93.00 (develop 248.00).
//       Year 11,160 + 186 + 93 = 11,439.00 = 184,500 × 6.2 %.
//   C · Additional Medicare 0.9 % over 200,000: June 196,000 → 0.00. Regular
//       3,000 → 199,000 → 0.00. Bonus 5,000 → 204,000: 4,000 × 0.9 % = 36.00
//       (develop: from 196,000 → 1,000 → 9.00).
//   D · TX SUTA, 9,000 at 2.7 % (legal_parameters, migration 439): June 8,000 →
//       216.00. Regular 500 → 13.50. Bonus 1,000: room 500 → 13.50 (develop
//       27.00). Year 9,000 × 2.7 % = 243.00.
//   E · Off-cycle between two regular runs: June 6,000 → 36.00; July regular
//       4,000 → 6.00; an off-cycle run paid 2026-07-15, 2,000, calculated after
//       July, counts June and not July (paid later) → 6.00; July recalculated
//       → 0.00. Year 42.00.
//   F · A period paid 2027-01-02 labelled tax_year 2026 (as before #242):
//       its year-to-date is 2027's, 0.00, not June's 7,000.00.
// ============================================================

let f: Fixture;
let monthly: string;
let offCycle: string;
const periods: Record<'june' | 'july' | 'mid' | 'dec', string> = { june: '', july: '', mid: '', dec: '' };
const emp: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', string> = { A: '', B: '', C: '', D: '', E: '', F: '' };
const runs: Record<'june' | 'july' | 'bonus' | 'offCycle', string> = { june: '', july: '', bonus: '', offCycle: '' };

type Pay = [keyof typeof emp, number];

async function usEmployee(number: string, state: string | null): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, $7)`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0978'), monthly, state]
  );
  return id;
}

async function period(schedule: string, start: string, end: string, payDate: string, taxYear: number): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft')`,
    [id, f.tenantId, schedule, start, end, payDate, taxYear]
  );
  return id;
}

/** A run is created when it is first needed: creation is the order of a same-day pair. */
async function newRun(periodId: string, runType: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, $4, 'draft', 2026, $5)`,
    [id, f.tenantId, periodId, runType, f.userId]
  );
  return id;
}

const calculate = (runId: string, pays: Pay[], earningType = 'salary') =>
  calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: pays.map(([who, amount]) => ({
        employee_id: emp[who],
        earnings: [{ earning_type: earningType, amount }],
      })),
    },
    entityScope(f.tenantId, f.entityId)
  );

const julyRegular: Pay[] = [['A', 2000], ['B', 3000], ['C', 3000], ['D', 500], ['E', 4000]];

/** One tax line of one paycheck, to the cent. */
async function line(runId: string, who: keyof typeof emp, taxType: string, side: 'EE' | 'ER' = 'ER'): Promise<string> {
  const r = await query<{ tax_amount: string }>(
    `SELECT t.tax_amount FROM paycheck_taxes t JOIN paychecks p ON p.id = t.paycheck_id
      WHERE p.pay_run_id = $1 AND p.employee_id = $2 AND t.tax_type = $3 AND t.employee_employer = $4`,
    [runId, emp[who], taxType, side]
  );
  expect(r.rows).toHaveLength(1);
  return Number(r.rows[0].tax_amount).toFixed(2);
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-978 · ytd same pay date', { pais: 'US' });
  monthly = uuidv4();
  offCycle = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true),
            ($4, $2, $3, 'Off-cycle', 'monthly', 'US', '2026-01-01', true)`,
    [monthly, f.tenantId, f.entityId, offCycle]
  );
  periods.june = await period(monthly, '2026-06-01', '2026-06-30', '2026-06-30', 2026);
  periods.july = await period(monthly, '2026-07-01', '2026-07-31', '2026-07-31', 2026);
  periods.mid = await period(offCycle, '2026-07-01', '2026-07-15', '2026-07-15', 2026);
  periods.dec = await period(monthly, '2026-12-01', '2026-12-31', '2027-01-02', 2026);
  emp.A = await usEmployee('US-978-A', 'TX');
  emp.B = await usEmployee('US-978-B', 'TX');
  emp.C = await usEmployee('US-978-C', 'TX');
  emp.D = await usEmployee('US-978-D', 'TX');
  emp.E = await usEmployee('US-978-E', 'TX');
  emp.F = await usEmployee('US-978-F', 'TX');

  runs.june = await newRun(periods.june, 'regular');
  await calculate(runs.june, [['A', 6000], ['B', 180000], ['C', 196000], ['D', 8000], ['E', 6000], ['F', 7000]]);
  runs.july = await newRun(periods.july, 'regular');
  await calculate(runs.july, julyRegular);
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('June and the July regular run', () => {
  it('June uses the room from zero', async () => {
    expect(await line(runs.june, 'A', 'futa')).toBe('36.00');
    expect(await line(runs.june, 'B', 'fica_ss', 'EE')).toBe('11160.00');
    expect(await line(runs.june, 'C', 'additional_medicare', 'EE')).toBe('0.00');
    expect(await line(runs.june, 'D', 'suta')).toBe('216.00');
  });

  it('the July regular run counts June', async () => {
    expect(await line(runs.july, 'A', 'futa')).toBe('6.00');
    expect(await line(runs.july, 'B', 'fica_ss', 'EE')).toBe('186.00');
    expect(await line(runs.july, 'C', 'additional_medicare', 'EE')).toBe('0.00');
    expect(await line(runs.july, 'D', 'suta')).toBe('13.50');
    expect(await line(runs.july, 'E', 'futa')).toBe('6.00');
  });
});

describe('a bonus run paid the same day as the July regular run', () => {
  beforeAll(async () => {
    runs.bonus = await newRun(periods.july, 'bonus');
    await calculate(runs.bonus, [['A', 5000], ['B', 4000], ['C', 5000], ['D', 1000]], 'bonus');
  }, 120_000);

  it('FUTA: the bonus sees the regular run, 0.00, and July sums 6.00', async () => {
    expect(await line(runs.bonus, 'A', 'futa')).toBe('0.00');
  });

  it('Social Security: 93.00 employee and employer, and the year sums 11,439.00', async () => {
    expect(await line(runs.bonus, 'B', 'fica_ss', 'EE')).toBe('93.00');
    expect(await line(runs.bonus, 'B', 'fica_ss', 'ER')).toBe('93.00');
    const year = await query<{ ss: string }>(
      `SELECT SUM(fica_ss_withheld)::numeric(14,2)::text AS ss FROM paychecks WHERE employee_id = $1`,
      [emp.B]
    );
    expect(year.rows[0].ss).toBe('11439.00');
  });

  it('Additional Medicare: 36.00 on the 4,000.00 over 200,000.00', async () => {
    expect(await line(runs.bonus, 'C', 'additional_medicare', 'EE')).toBe('36.00');
  });

  it('SUTA: 13.50 on the 500.00 left under 9,000.00', async () => {
    expect(await line(runs.bonus, 'D', 'suta')).toBe('13.50');
  });

  it('recalculating the regular run counts neither its own paychecks nor the bonus', async () => {
    await calculate(runs.july, julyRegular);
    expect(await line(runs.july, 'A', 'futa')).toBe('6.00');
    expect(await line(runs.july, 'B', 'fica_ss', 'EE')).toBe('186.00');
    expect(await line(runs.july, 'D', 'suta')).toBe('13.50');
  });
});

describe('an off-cycle run paid between two regular runs', () => {
  it('counts the run paid before it and not the one paid after; the later one, recalculated, counts it', async () => {
    runs.offCycle = await newRun(periods.mid, 'off_cycle');
    await calculate(runs.offCycle, [['E', 2000]], 'bonus');
    expect(await line(runs.offCycle, 'E', 'futa')).toBe('6.00');

    await calculate(runs.july, julyRegular);
    expect(await line(runs.july, 'E', 'futa')).toBe('0.00');
    const year = await query<{ futa: string }>(
      `SELECT SUM(futa)::numeric(14,2)::text AS futa FROM paychecks WHERE employee_id = $1`,
      [emp.E]
    );
    expect(year.rows[0].futa).toBe('42.00');
  });
});

describe('the year is the pay date’s', () => {
  it('a run paid 2027-01-02 on a period labelled 2026 starts 2027 from zero', async () => {
    const decRun = await newRun(periods.dec, 'regular');
    const ytd = await getEmployeeYtd(emp.F, decRun);
    expect(ytd.year).toBe(2027);
    expect(ytd.futa_taxable_wages).toBe(0);
    expect(ytd.ss_taxable_wages).toBe(0);
    expect(ytd.paycheck_count).toBe(0);
  });

  it('a run of 2026 sees June', async () => {
    const ytd = await getEmployeeYtd(emp.F, runs.july);
    expect(ytd.year).toBe(2026);
    expect(ytd.futa_taxable_wages).toBe(7000);
    expect(ytd.paycheck_count).toBe(1);
  });
});
