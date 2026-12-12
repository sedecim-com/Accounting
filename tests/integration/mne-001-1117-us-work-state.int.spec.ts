import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { ValidationError } from '../../src/utils/errors.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-1117 (#1084) · A US WORKER WITH NO WORK STATE IS NOT PAID
// WITHOUT STATE TAX IN SILENCE
//
// paycheck-service.ts computes the state income tax, the SDI and the SUTA
// only `if (emp.work_state)`: on develop a US worker with no state got a
// paycheck with FIT, FICA and FUTA and not one state row, and nobody said so.
// `calculatePayRun` is where the CLI (`pay-run calculate`) and REST
// (`POST /pay-runs/:id/calculate`) meet, so it refuses there, by key, naming
// each worker with `employee edit <n> --work-state <key>`, and writes nothing.
//
// Hand figure (2026, migration 009: TX SUTA 2.7 % on 9,000; Texas has no
// income tax): 2,000.00 paid 2026-07-31 → SUTA 2,000.00 × 0.027 = 54.00, no
// SIT row. All data synthetic.
// ============================================================

describe('a US worker with no work state is refused, not paid without state tax (MNE-001-1117)', () => {
  let f: Fixture;
  let schedule: string;

  interface Worker { number: string; state: string | null }

  async function payRun(workers: Worker[], payDate: string) {
    const ids: string[] = [];
    for (const w of workers) {
      const id = uuidv4();
      ids.push(id);
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
           hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
           currency_code, w4_data, work_state)
         VALUES ($1, $2, $3, $4, 'Worker', 'Synthetic', '2020-01-01', 'active', 'US', $5, $6,
           'salary', 'USD', '{"filing_status":"single"}'::jsonb, $7)`,
        [id, f.tenantId, f.entityId, w.number, encrypt('000-00-1117'), schedule, w.state]
      );
    }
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
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId,
      employee_inputs: ids.map((employee_id) => ({ employee_id, earnings: [{ earning_type: 'salary', amount: 2000 }] })),
    };
    const calculate = () =>
      calculatePayRun(runId, input, entityScope(f.tenantId, f.entityId)).then(() => null, (e: unknown) => e);
    const read = async () => {
      const { rows } = await query<{ number: string; states: string[] }>(
        `SELECT e.employee_number AS number,
                array(SELECT t.jurisdiction || ' ' || t.tax_type || ' ' || t.tax_amount::numeric(14,2)::text
                        FROM paycheck_taxes t
                       WHERE t.paycheck_id = p.id AND t.jurisdiction <> 'US-FEDERAL'
                       ORDER BY t.tax_type COLLATE "C") AS states
           FROM paychecks p JOIN employees e ON e.id = p.employee_id
          WHERE p.pay_run_id = $1 AND p.tenant_id = $2 ORDER BY e.employee_number COLLATE "C"`,
        [runId, f.tenantId]
      );
      const status = await query<{ status: string }>('SELECT status FROM pay_runs WHERE id = $1', [runId]);
      return { paychecks: rows, status: status.rows[0].status };
    };
    const refusal = await calculate();
    return { refusal, ...(await read()), ids, calculate, read };
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1117 · US work state', { pais: 'US' });
    schedule = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
      [schedule, f.tenantId, f.entityId]
    );
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('REPRODUCTION: a US worker with no work state is refused by key, named with the command; no paycheck (develop: no state row)', async () => {
    const run = await payRun([{ number: 'US-1117-A', state: null }], '2026-07-31');
    expect(run.refusal).toBeInstanceOf(ValidationError);
    const err = run.refusal as ValidationError;
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.us_work_state_missing');
    expect(err.details).toEqual({ employees: ['US-1117-A'] });
    expect(err.message).toContain('mnemosine employee edit US-1117-A --work-state <key>');
    expect(err.message).toContain('No paycheck was written');
    expect(run.paychecks).toEqual([]); // develop: [{ number: 'US-1117-A', states: [] }]
    expect(run.status).toBe('draft');
  });

  it('one refusal names every worker with no state or a blank one, in order; the one with a state does not stop it', async () => {
    const run = await payRun([
      { number: 'US-1117-C', state: '  ' },
      { number: 'US-1117-B', state: 'TX' },
      { number: 'US-1117-D', state: null },
    ], '2026-08-31');
    const err = run.refusal as ValidationError;
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.us_work_state_missing');
    expect(err.details).toEqual({ employees: ['US-1117-C', 'US-1117-D'] });
    expect(err.message).toContain('mnemosine employee edit US-1117-C --work-state <key>');
    expect(err.message).toContain('mnemosine employee edit US-1117-D --work-state <key>');
    expect(err.message).not.toContain('US-1117-B');
    expect(run.paychecks).toEqual([]);
  });

  it('a recalculation refused keeps the paychecks the run had: nothing is written or deleted', async () => {
    const run = await payRun([{ number: 'US-1117-E', state: 'TX' }], '2026-09-30');
    expect(run.refusal).toBeNull();
    await query('UPDATE employees SET work_state = NULL WHERE id = $1', [run.ids[0]]);
    const again = await run.calculate();
    expect((again as ValidationError).details).toEqual({ employees: ['US-1117-E'] });
    expect(await run.read()).toEqual({ paychecks: [{ number: 'US-1117-E', states: ['US-TX sit 0.00', 'US-TX suta 54.00'] }], status: 'calculated' });
  });

  it('a worker with a state comes out as before: Texas, SIT 0.00 (no income tax), SUTA 2,000.00 × 2.7 % = 54.00', async () => {
    const run = await payRun([{ number: 'US-1117-F', state: 'TX' }], '2026-10-31');
    expect(run.refusal).toBeNull();
    expect(run.paychecks).toEqual([{ number: 'US-1117-F', states: ['US-TX sit 0.00', 'US-TX suta 54.00'] }]);
  });
});
