import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-514 · THE STATE FIGURES OF THE STATE AGENCIES (#662, part 2)
//
// Migration 439 loads the published figures of California, New York, Illinois, Texas and
// Florida as new rows with their source, and the state engines read only those, on the pay
// date. The rows 009 seeded without a source stay stored and unread.
//
// Hand figures, biweekly (26 pay periods), single, by the engine's method (the annualized
// wage on the annual schedule; the deductions and certificates of each state are
// MNE-001-985). 2,000.00 a period = 52,000 a year; 20,000.00 = 520,000:
//   CA 2026 (Method B Table 5) 2,000: 1,124.21 + 6.6 % × (52,000 − 41,452) = 1,820.378;
//     ÷ 26 = 70.0145 → 70.01. SDI 1.3 % = 26.00. SUTA 3.4 % × 2,000 = 68.00.
//   CA 2026, 20,000: 42,502.09 + 12.43 % × (520,000 − 445,771) = 51,728.7547; ÷ 26 =
//     1,989.5675 → 1,989.57. SDI, no wage limit, 260.00. SUTA 3.4 % × 7,000 = 238.00.
//   NY 2026 (NYS-50-T-NYS Method II) 2,000: 586.00 + 5.4 % × (52,000 − 13,900) = 2,643.40;
//     ÷ 26 = 101.6692 → 101.67. SDI 0.5 % = 10.00 (the law's cap of 60 cents a week is
//     MNE-001-985). SUTA 4.1 % × 2,000 = 82.00.
//   NY 2026, 20,000: 19,091.00 + 7.35 % × (520,000 − 265,400) = 37,804.10; ÷ 26 =
//     1,454.0038 → 1,454.00. SDI 100.00. SUTA 4.1 % × 17,600 = 721.60.
//   IL 2026 (IL-700-T, one Line 1 allowance) 2,000: 4.95 % × (52,000 − 2,925) =
//     2,429.2125; ÷ 26 = 93.4312 → 93.43. SUTA 3.35 % × 2,000 = 67.00.
//   IL 2026, 20,000: 4.95 % × 517,075 = 25,595.2125; ÷ 26 = 984.4312 → 984.43.
//     SUTA 3.35 % × 14,250 = 477.375 → 477.38.
//   TX 2,000: SUTA 2.7 % = 54.00; 20,000: 2.7 % × 9,000 = 243.00. No SIT, no SDI.
//   FL 2,000: SUTA 2.7 % = 54.00; 20,000: 2.7 % × 7,000 = 189.00. No SIT, no SDI.
//   CA 2027 (Method B Table 5 of 2027) 2,000: 1,162.42 + 6.6 % × (52,000 − 42,861) =
//     1,765.594; ÷ 26 = 67.9075 → 67.91. SDI 1.4 % = 28.00. SUTA 68.00.
// ============================================================

apartarCatalogos('legal_parameters', 'tax_tables');

const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../src/database/migrations/439_the_state_payroll_figures_come_from_the_state_agencies.sql'),
  'utf8'
);

let f: Fixture;
let scheduleId: string;

async function worker(number: string, state: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status": "single"}'::jsonb, $7)`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0514'), scheduleId, state]
  );
  return id;
}

/** A regular run on the period that starts on `start`, one period whatever the runs. */
async function run(start: string, end: string, payDate: string, inputs: Array<[string, number]>): Promise<string> {
  const runId = uuidv4();
  const year = Number(payDate.slice(0, 4));
  const period = await query<{ id: string }>(
    `INSERT INTO pay_periods (tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'draft')
     ON CONFLICT (pay_schedule_id, period_start) DO UPDATE SET pay_date = EXCLUDED.pay_date
     RETURNING id`,
    [f.tenantId, scheduleId, start, end, payDate, year]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', $4, $5)`,
    [runId, f.tenantId, period.rows[0].id, year, f.userId]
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

/** The state taxes one worker's paycheck of the run stored, by tax type. */
async function stateTaxes(runId: string, employeeId: string): Promise<Record<string, string>> {
  const r = await query<{ tax_type: string; tax_amount: string }>(
    `SELECT t.tax_type, t.tax_amount FROM paycheck_taxes t JOIN paychecks p ON p.id = t.paycheck_id
      WHERE p.pay_run_id = $1 AND p.employee_id = $2 AND t.tax_type IN ('sit', 'suta', 'sdi') AND t.tax_amount <> 0
      ORDER BY t.tax_type`,
    [runId, employeeId]
  );
  return Object.fromEntries(r.rows.map((x) => [x.tax_type, Number(x.tax_amount).toFixed(2)]));
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-514 · us state figures', { pais: 'US' });
  scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Biweekly', 'biweekly', 'US', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('one hand-computed paycheck per state, 2026', () => {
  const EXPECTED: Record<string, { low: Record<string, string>; high: Record<string, string> }> = {
    CA: { low: { sdi: '26.00', sit: '70.01', suta: '68.00' }, high: { sdi: '260.00', sit: '1989.57', suta: '238.00' } },
    NY: { low: { sdi: '10.00', sit: '101.67', suta: '82.00' }, high: { sdi: '100.00', sit: '1454.00', suta: '721.60' } },
    IL: { low: { sit: '93.43', suta: '67.00' }, high: { sit: '984.43', suta: '477.38' } },
    TX: { low: { suta: '54.00' }, high: { suta: '243.00' } },
    FL: { low: { suta: '54.00' }, high: { suta: '189.00' } },
  };

  it.each(Object.keys(EXPECTED))('%s matches the agency figures to the cent, at 2,000.00 and over the wage base', async (state) => {
    const low = await worker(`US-${state}-LOW`, state);
    const high = await worker(`US-${state}-HIGH`, state);
    const runId = await run('2026-06-01', '2026-06-14', '2026-06-19', [[low, 2000], [high, 20000]]);
    expect(await stateTaxes(runId, low)).toEqual(EXPECTED[state].low);
    expect(await stateTaxes(runId, high)).toEqual(EXPECTED[state].high);
  });
});

describe('2027, by the figures already published', () => {
  it('California paid on 2027-01-15 withholds by the 2027 table and the 1.4 % SDI', async () => {
    const id = await worker('US-CA-2027', 'CA');
    const runId = await run('2026-12-28', '2027-01-10', '2027-01-15', [[id, 2000]]);
    expect(await stateTaxes(runId, id)).toEqual({ sdi: '28.00', sit: '67.91', suta: '68.00' });
  });
});

describe('a state with no figures', () => {
  it('refuses by key naming the state, the year and every figure it lacks, and writes no paycheck', async () => {
    const id = await worker('US-WA-1', 'WA');
    const error = await run('2026-06-01', '2026-06-14', '2026-06-19', [[id, 2000]]).catch((e: unknown) => e);
    expect(error).toMatchObject({
      statusCode: 422,
      code: 'US_STATE_FIGURES_NOT_LOADED',
      messageKey: {
        params: { state: 'WA', year: '2026', missing: 'suta.wage_base.WA, suta.new_employer_rate.WA, sdi.employee_rate.WA' },
      },
    });
    const { rows } = await query(`SELECT 1 FROM paychecks WHERE employee_id = $1`, [id]);
    expect(rows).toHaveLength(0);
  });
});

describe('migration 439 on what a base already holds', () => {
  it('leaves the 23 rows of 009 as they were, and gives every row it loads its source', async () => {
    const old = await query<{ parameters: string; brackets: string }>(
      `SELECT (SELECT count(*) FROM tax_parameters WHERE jurisdiction IN ('US-CA', 'US-NY', 'US-IL', 'US-TX', 'US-FL') AND tax_year = 2026) AS parameters,
              (SELECT count(*) FROM tax_tables WHERE jurisdiction IN ('US-CA', 'US-NY') AND tax_type = 'sit' AND tax_year = 2026) AS brackets`
    );
    expect(old.rows[0]).toEqual({ parameters: '5', brackets: '18' });
    const loaded = await query<{ jurisdiction: string; tax_year: number; n: string; sourced: string }>(
      `SELECT jurisdiction, tax_year, count(*) AS n,
              count(*) FILTER (WHERE data->>'source_url' LIKE 'https://%' AND data->>'source_note' LIKE '%Read on 2026-12-24%') AS sourced
         FROM tax_tables WHERE tax_type = 'sit_withholding' GROUP BY 1, 2 ORDER BY 1, 2`
    );
    expect(loaded.rows).toEqual([
      { jurisdiction: 'US-CA', tax_year: 2026, n: '10', sourced: '10' },
      { jurisdiction: 'US-CA', tax_year: 2027, n: '10', sourced: '10' },
      { jurisdiction: 'US-NY', tax_year: 2026, n: '13', sourced: '13' },
      { jurisdiction: 'US-NY', tax_year: 2027, n: '13', sourced: '13' },
    ]);
  });

  /** Runs 439 again over `prepare`, inside a transaction that is always undone. */
  async function rerun(prepare: string): Promise<{ error: Error | null; before: string; after: string }> {
    const client = await getClient();
    const count = async (): Promise<string> =>
      (await client.query<{ n: string }>(
        `SELECT (SELECT count(*) FROM legal_parameters) || '/' || (SELECT count(*) FROM tax_tables) AS n`
      )).rows[0].n;
    try {
      await client.query('BEGIN');
      await client.query(prepare);
      const before = await count();
      await client.query('SAVEPOINT ready');
      let error: Error | null = null;
      try {
        await client.query(MIGRATION);
      } catch (e) {
        error = e as Error;
        await client.query('ROLLBACK TO SAVEPOINT ready');
      }
      return { error, before, after: await count() };
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  it('stops, names both rows and changes nothing when the base holds other figures', async () => {
    const { error, before, after } = await rerun(
      `UPDATE legal_parameters SET value = '0.0280' WHERE key = 'suta.new_employer_rate.TX';
       UPDATE tax_tables SET rate = 0.05 WHERE tax_type = 'sit_withholding' AND jurisdiction = 'US-NY' AND tax_year = 2026 AND bracket_order = 4;
       DELETE FROM legal_parameters WHERE key = 'suta.wage_base.FL'`
    );
    expect(error?.message).toContain('legal_parameters suta.new_employer_rate.TX from 2026-01-01 holds 0.0280, published 0.0270');
    expect(error?.message).toContain('tax_tables US-NY sit_withholding 2026 single annual bracket 4 from 2026-01-01');
    expect(error?.message).toContain('Nothing was changed');
    expect(after).toBe(before);
  });

  it('a base that already holds the same figure, written another way, keeps its own row', async () => {
    const { error, before, after } = await rerun(
      `UPDATE legal_parameters SET value = '9000' WHERE key = 'suta.wage_base.TX'`
    );
    expect(error).toBeNull();
    expect(after).toBe(before);
  });
});
