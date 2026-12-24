import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { importLegalParameters } from '../../src/services/jurisdiction/legal-parameter-book.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1116 (#1302) · A STATE FIGURE ANSWERS ONLY FOR ITS OWN YEAR
//
// legal_parameters has no end date: with no row of 2027, Texas's 2026 wage base and rate
// answered a run paid in 2027, and nobody was told. A run paid in a year for which a state
// has no figure of that year is refused by key, naming the state, the year, each key it
// lacks and since when the last one loaded rules. What decides is the PAY date: a period
// labelled 2026 and paid in January 2027 needs the 2027 figures.
//
// Hand figure, biweekly 2,000.00 in Texas: SUTA 2.7 % × 2,000 = 54.00 (base 9,000).
// ============================================================

apartarCatalogos('legal_parameters');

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
    [id, f.tenantId, f.entityId, number, encrypt('000-00-1116'), scheduleId, state]
  );
  return id;
}

/** A regular run of 2,000.00 for one worker, on the period that starts on `start`, labelled `label`. */
async function pay(employeeId: string, start: string, end: string, payDate: string, label: number): Promise<string> {
  const runId = uuidv4();
  const period = await query<{ id: string }>(
    `INSERT INTO pay_periods (tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'draft')
     ON CONFLICT (pay_schedule_id, period_start) DO UPDATE SET pay_date = EXCLUDED.pay_date
     RETURNING id`,
    [f.tenantId, scheduleId, start, end, payDate, label]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', $4, $5)`,
    [runId, f.tenantId, period.rows[0].id, label, f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 2000 }] }],
    },
    entityScope(f.tenantId, f.entityId)
  );
  return runId;
}

/** The refusal of a run, which wrote no paycheck for the worker. */
async function refused(employeeId: string, run: Promise<string>): Promise<AppError> {
  const error = await run.then(() => null, (e: unknown) => e);
  expect(error, 'the run calculated').toBeInstanceOf(AppError);
  expect(error).toMatchObject({ statusCode: 422, code: 'US_STATE_FIGURES_NOT_LOADED' });
  expect((await query(`SELECT 1 FROM paychecks WHERE employee_id = $1`, [employeeId])).rows).toHaveLength(0);
  return error as AppError;
}

async function suta(runId: string): Promise<string> {
  const { rows } = await query<{ tax_amount: string }>(
    `SELECT t.tax_amount FROM paycheck_taxes t JOIN paychecks p ON p.id = t.paycheck_id
      WHERE p.pay_run_id = $1 AND t.tax_type = 'suta'`,
    [runId]
  );
  expect(rows).toHaveLength(1);
  return Number(rows[0].tax_amount).toFixed(2);
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1116 · state figures of the year', { pais: 'US' });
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

describe('a run paid in a year its state has no figures of', () => {
  it('ACCEPTANCE: Texas paid on 2027-01-08 is refused, naming the state, the year and both figures', async () => {
    const id = await worker('US-1116-TX', 'TX');
    const error = await refused(id, pay(id, '2026-12-21', '2027-01-03', '2027-01-08', 2027));
    expect(error.messageKey?.params).toMatchObject({ state: 'TX', year: '2027', date: '2027-01-08' });
    expect(error.message).toContain('suta.wage_base.TX (the last one loaded rules from 2026-01-01)');
    expect(error.message).toContain('suta.new_employer_rate.TX (the last one loaded rules from 2026-01-01)');
    expect(error.localized('es')).toContain('suta.wage_base.TX (la última cargada rige desde el 2026-01-01)');
  });

  it('a period labelled 2026 and paid on 2027-01-02 is refused too: the pay date decides, not the label', async () => {
    const id = await worker('US-1116-FL', 'FL');
    const error = await refused(id, pay(id, '2026-12-14', '2026-12-27', '2027-01-02', 2026));
    expect(error.messageKey?.params).toMatchObject({ state: 'FL', year: '2027' });
  });

  it('New York in 2027 names only what it lacks, its new employer rate', async () => {
    const id = await worker('US-1116-NY', 'NY');
    const error = await refused(id, pay(id, '2026-12-21', '2027-01-03', '2027-01-08', 2027));
    expect(error.messageKey?.params?.missing).toBe('suta.new_employer_rate.NY (the last one loaded rules from 2026-01-01)');
  });

  it('California in 2028 names its three figures and its withholding table in one refusal', async () => {
    const id = await worker('US-1116-CA', 'CA');
    const error = await refused(id, pay(id, '2027-12-20', '2028-01-02', '2028-01-07', 2028));
    expect(error.messageKey?.params).toMatchObject({ state: 'CA', year: '2028' });
    for (const item of ['suta.wage_base.CA', 'suta.new_employer_rate.CA', 'sdi.employee_rate.CA', 'the income tax withholding table']) {
      expect(error.message).toContain(item);
    }
  });
});

describe('a run paid in a year its state has figures of', () => {
  it('the last pay date of 2026 uses the 2026 figures: 54.00', async () => {
    const id = await worker('US-1116-TX26', 'TX');
    expect(await suta(await pay(id, '2026-12-07', '2026-12-20', '2026-12-31', 2026))).toBe('54.00');
  });

  it('once the 2027 figures are loaded, though equal to those of 2026, the refused run calculates: 54.00', async () => {
    // Synthetic: Texas names no 2027 figure yet. By the route the refusal names, `legal-parameter import`.
    await importLegalParameters(
      [
        { jurisdiction: 'US', key: 'suta.wage_base.TX', effective_from: '2027-01-01', value: '9000', unit: 'USD' },
        { jurisdiction: 'US', key: 'suta.new_employer_rate.TX', effective_from: '2027-01-01', value: '0.0270', unit: 'rate' },
      ],
      { sourceUrl: 'https://www.twc.texas.gov/', createdBy: null, dryRun: false }
    );
    const id = await worker('US-1116-TX27', 'TX');
    expect(await suta(await pay(id, '2026-12-21', '2027-01-03', '2027-01-08', 2027))).toBe('54.00');
  });
});
