import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type { PoolClient } from 'pg';
import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { olvidarAlcances, entityScope } from '../../src/database/scope.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { generateW2 } from '../../src/services/payroll/usa/forms/w2-generator.js';
import { encrypt } from '../../src/utils/encryption.js';
import { AppError } from '../../src/utils/errors.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';

// ============================================================
// MNE-001-641 · ONE W-2 PER EMPLOYEE AND YEAR (part of #591)
//
// Generating the W-2 of an employee and year again refreshes the one row; the
// W-3 total does not change; a filed W-2 is refused by key (correcting it is a
// Form W-2c: General Instructions for Forms W-2 and W-3 (2026),
// https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read on 2026-12-02). Migration 367
// marks the duplicates already stored and adds the unique index.
//
// Hand figures, the scene of MNE-001-282: one monthly paycheck of 200,000.00
// paid 2026-07-31. Box 3 = min(200,000, 184,500) = 184,500.00, box 5 =
// 200,000.00. Twice generated, the W-3 still counts 1 W-2 with 184,500.00 and
// 200,000.00 (the old code gave 2, 369,000.00 and 400,000.00). A second
// employee with no pay gets a W-2 of 0 of their own; a superseded copy with
// 999,999.00 adds nothing: the W-3 reads 2, 184,500.00, 200,000.00. Fake SSN only.
// ============================================================

const SSN = '000-00-0282';
const OTHER_SSN = '000-00-0000';
const MIGRATION = path.resolve('src/database/migrations/367_one_w2_per_employee_and_year.sql');

let f: Fixture;
let srv: Servidor;
let employeeId: string;

beforeAll(async () => {
  olvidarAlcances();
  f = await crearInquilino('MNE-001-641 · one W-2 per year', { pais: 'US' });
  const user = await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);

  const scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, '2026-07-01', '2026-07-31', '2026-07-31', 2026, 'draft')`,
    [periodId, f.tenantId, scheduleId]
  );
  employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, email,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type, currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, 'US-641', 'Worker', 'Sample', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX')`,
    [employeeId, f.tenantId, f.entityId, user.rows[0].email, encrypt(SSN), scheduleId]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 200000 }] }],
    },
    entityScope(f.tenantId, f.entityId)
  );
  await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1`, [runId]);

  srv = await levantar([['/payroll', payrollRouter]], {
    ...sesionDe(f),
    permissions: ['payroll:read', 'payroll:approve'],
  });
}, 180_000);

afterAll(async () => {
  await srv?.cerrar();
  await closeDatabase();
});

type W3 = { total_w2_count: number; box_3_ss_wages: number; box_5_medicare_wages: number };

const w2Rows = async () =>
  (await query<{ id: string; status: string; box3: string }>(
    `SELECT id, status, data->>'box_3_ss_wages' AS box3 FROM tax_form_filings
      WHERE employee_id = $1 AND form_type = 'w2' AND tax_year = 2026 ORDER BY created_at, id`,
    [employeeId]
  )).rows;

const w3 = async (): Promise<string> => {
  const r = await pedir(srv, 'POST', '/payroll/w3', { tax_year: 2026 });
  expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
  const t = r.body.data as W3;
  return `${t.total_w2_count} | ${t.box_3_ss_wages.toFixed(2)} | ${t.box_5_medicare_wages.toFixed(2)}`;
};

describe('generating the W-2 again leaves one row', () => {
  let firstId: string;

  it('POST /w2 twice: one row, refreshed, and the W-3 total does not change', async () => {
    const one = await pedir(srv, 'POST', '/payroll/w2', { employee_id: employeeId, tax_year: 2026 });
    expect(one.status, JSON.stringify(one.body).slice(0, 200)).toBe(200);
    const rowsAfterOne = await w2Rows();
    expect(rowsAfterOne).toHaveLength(1);
    firstId = rowsAfterOne[0].id;
    const w3AfterOne = await w3();
    expect(w3AfterOne).toBe('1 | 184500.00 | 200000.00');

    const two = await pedir(srv, 'POST', '/payroll/w2', { employee_id: employeeId, tax_year: 2026 });
    expect(two.status, JSON.stringify(two.body).slice(0, 200)).toBe(200);
    expect((two.body.data as { employee: { ssn: string } }).employee.ssn).toBe(SSN);
    expect(await w2Rows()).toEqual([{ id: firstId, status: 'ready', box3: '184500' }]);
    expect(await w3()).toBe(w3AfterOne);
  });

  it('another employee of the entity gets a row of their own; the first one is untouched', async () => {
    const otherId = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, email,
         hire_date, status, country_code, ssn_encrypted, salary_type, currency_code, w4_data)
       VALUES ($1, $2, $3, 'US-641-B', 'Other', 'Sample', 'other-641@example.test', '2024-01-01', 'active', 'US',
         $4, 'salary', 'USD', '{"filing_status":"single"}'::jsonb)`,
      [otherId, f.tenantId, f.entityId, encrypt(OTHER_SSN)]
    );
    const r = await pedir(srv, 'POST', '/payroll/w2', { employee_id: otherId, tax_year: 2026 });
    expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
    const other = await query<{ box3: string }>(
      `SELECT data->>'box_3_ss_wages' AS box3 FROM tax_form_filings WHERE employee_id = $1 AND form_type = 'w2'`,
      [otherId]
    );
    expect(other.rows).toEqual([{ box3: '0' }]);
    expect(await w2Rows()).toEqual([{ id: firstId, status: 'ready', box3: '184500' }]);
  });

  it('/me/w2 serves the one row', async () => {
    const r = await pedir(srv, 'GET', '/payroll/me/w2/2026');
    expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
    expect((r.body.data as { data: { box_3_ss_wages: number } }).data.box_3_ss_wages.toFixed(2)).toBe('184500.00');
  });

  it('a filed W-2 is not rewritten: generating it again is refused by key', async () => {
    await query(`UPDATE tax_form_filings SET status = 'filed' WHERE id = $1`, [firstId]);
    const err = await generateW2(employeeId, 2026, entityScope(f.tenantId, f.entityId)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(409);
    expect((err as AppError).messageKey?.key).toBe('payroll.w2.already_filed');
    expect(await w2Rows()).toEqual([{ id: firstId, status: 'filed', box3: '184500' }]);
  });
});

describe('a row marked superseded is history', () => {
  it('the W-3 and /me/w2 do not read it', async () => {
    const live = await w2Rows();
    expect(live).toHaveLength(1);
    // A copy with box 3 of 999,999.00, as 367 leaves an older duplicate.
    await query(
      `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, status, data, employee_id, superseded_by)
       SELECT tenant_id, entity_id, form_type, tax_year, 'ready',
              jsonb_set(jsonb_set(data, '{box_3_ss_wages}', '999999'), '{box_5_medicare_wages}', '999999'),
              employee_id, id
         FROM tax_form_filings WHERE id = $1`,
      [live[0].id]
    );
    // Two employees now: 184,500.00 + 0 and 200,000.00 + 0.
    expect(await w3()).toBe('2 | 184500.00 | 200000.00');
    const me = await pedir(srv, 'GET', '/payroll/me/w2/2026');
    expect((me.body.data as { data: { box_3_ss_wages: number } }).data.box_3_ss_wages.toFixed(2)).toBe('184500.00');
  });
});

describe('migration 367 marks the duplicates already stored', () => {
  it('keeps the filed row, else the newest; marks the rest; a second run marks nothing', async () => {
    const client: PoolClient = await getClient();
    try {
      await client.query('BEGIN');
      // The index exists once 367 ran; dropped inside this rolled-back
      // transaction to seed the duplicates the old code wrote.
      await client.query('DROP INDEX IF EXISTS uq_tax_filings_w2_employee_year');
      const seed = async (year: number, status: string, createdAt: string): Promise<string> => {
        const id = uuidv4();
        await client.query(
          `INSERT INTO tax_form_filings (id, tenant_id, entity_id, form_type, tax_year, status, data, employee_id, created_at)
           VALUES ($1, $2, $3, 'w2', $4, $5, '{"box_3_ss_wages": 1000}'::jsonb, $6, $7)`,
          [id, f.tenantId, f.entityId, year, status, employeeId, createdAt]
        );
        return id;
      };
      // 2025: two ready rows → the newer is kept.
      const readyOld = await seed(2025, 'ready', '2026-01-10T10:00:00Z');
      const readyNew = await seed(2025, 'ready', '2026-01-20T10:00:00Z');
      // 2024: a filed row and a newer ready one → the filed is kept.
      const filed = await seed(2024, 'filed', '2025-01-10T10:00:00Z');
      const readyAfterFiled = await seed(2024, 'ready', '2025-02-10T10:00:00Z');
      // 2023: one row alone → untouched.
      const alone = await seed(2023, 'ready', '2024-01-10T10:00:00Z');

      const read = async () =>
        Object.fromEntries(
          (await client.query<{ id: string; superseded_by: string | null; ctid: string }>(
            `SELECT id, superseded_by, ctid::text AS ctid FROM tax_form_filings WHERE id = ANY($1::uuid[])`,
            [[readyOld, readyNew, filed, readyAfterFiled, alone]]
          )).rows.map((r) => [r.id, r])
        );

      const sql = fs.readFileSync(MIGRATION, 'utf-8');
      await client.query(sql);
      const after = await read();
      expect(after[readyOld].superseded_by).toBe(readyNew);
      expect(after[readyNew].superseded_by).toBeNull();
      expect(after[readyAfterFiled].superseded_by).toBe(filed);
      expect(after[filed].superseded_by).toBeNull();
      expect(after[alone].superseded_by).toBeNull();

      await client.query(sql);
      const again = await read();
      for (const id of Object.keys(after)) expect(again[id].ctid, 'the second run rewrote a row').toBe(after[id].ctid);

      // The index is back: a second live W-2 of the same employee and year is refused.
      await client.query('SAVEPOINT dup');
      const dup = await seed(2025, 'ready', '2026-02-01T10:00:00Z').catch((e: unknown) => e);
      expect((dup as { code?: string }).code).toBe('23505');
      await client.query('ROLLBACK TO SAVEPOINT dup');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
