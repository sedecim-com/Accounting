import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { olvidarAlcances, entityScope } from '../../src/database/scope.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { encrypt } from '../../src/utils/encryption.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';

// ============================================================
// MNE-001-282 · THE STORED W-2 KEEPS THE SSN TRUNCATED (part of #96)
//
// tax_form_filings.data of a W-2 holds `XXX-XX-` and the last four digits, the
// truncated form the IRS allows on employee copies (General Instructions for
// Forms W-2 and W-3 (2026), https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read on
// 2026-12-02). /me/w2 decrypts employees.ssn_encrypted when it serves; the W-3
// sums the boxes only. Migration 365 masks the rows written before.
//
// Hand figures: SSN 000-00-0282 is stored as XXX-XX-0282. One monthly paycheck
// of 200,000.00 paid 2026-07-31 (the scene of MNE-001-275): box 3 =
// min(200,000, 184,500) = 184,500.00, box 4 = 184,500 × 6.2 % = 11,439.00,
// box 5 = 200,000.00; the W-3 of the one W-2 repeats them. A legacy row with
// 000-00-1282 becomes XXX-XX-1282, one with 000001283 becomes XXX-XX-1283, one
// already XXX-XX-1284 is not rewritten. Fake numbers only.
// ============================================================

const SSN = '000-00-0282';
const MIGRATION = path.resolve('src/database/migrations/365_the_stored_w2_keeps_the_ssn_truncated.sql');
const CLEAR_SSN = String.raw`\d{3}-?\d{2}-?\d{4}`;

let f: Fixture;
let srv: Servidor;
let employeeId: string;

beforeAll(async () => {
  olvidarAlcances();
  f = await crearInquilino('MNE-001-282 · W-2 SSN at rest', { pais: 'US' });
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
     VALUES ($1, $2, $3, 'US-282', 'Worker', 'Sample', $4, '2024-01-01', 'active', 'US', $5, $6,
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

type Served = { employee: { ssn: string }; box_3_ss_wages: number; box_4_ss_withheld: number; box_5_medicare_wages: number };

describe('the W-2 row keeps the SSN truncated', () => {
  it('POST /w2 answers the full SSN and stores XXX-XX-0282', async () => {
    const r = await pedir(srv, 'POST', '/payroll/w2', { employee_id: employeeId, tax_year: 2026 });
    expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
    const w2 = r.body.data as Served;
    expect(w2.employee.ssn).toBe(SSN);
    expect(w2.box_3_ss_wages.toFixed(2)).toBe('184500.00');

    const row = await query<{ ssn: string; text: string }>(
      `SELECT data->'employee'->>'ssn' AS ssn, data::text AS text
         FROM tax_form_filings WHERE employee_id = $1 AND form_type = 'w2' AND tax_year = 2026`,
      [employeeId]
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].ssn).toBe('XXX-XX-0282');
    expect(row.rows[0].text).not.toContain(SSN);
    expect(row.rows[0].text).not.toContain('000000282');
  });

  it('no W-2 row of the database holds a clear SSN', async () => {
    const clear = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM tax_form_filings
        WHERE form_type = 'w2' AND data->'employee'->>'ssn' ~ $1`,
      [CLEAR_SSN]
    );
    expect(clear.rows[0].n).toBe('0');
  });

  it('/me/w2 decrypts the SSN when it serves, with the stored boxes', async () => {
    const r = await pedir(srv, 'GET', '/payroll/me/w2/2026');
    expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
    const w2 = (r.body.data as { data: Served }).data;
    expect(w2.employee.ssn).toBe(SSN);
    expect(w2.box_4_ss_withheld.toFixed(2)).toBe('11439.00');
    expect(w2.box_5_medicare_wages.toFixed(2)).toBe('200000.00');
  });

  it('the W-3 still sums the stored W-2: 184,500.00 and 200,000.00', async () => {
    const r = await pedir(srv, 'POST', '/payroll/w3', { tax_year: 2026 });
    expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
    const w3 = r.body.data as { total_w2_count: number; box_3_ss_wages: number; box_5_medicare_wages: number };
    expect(w3.total_w2_count).toBe(1);
    expect(w3.box_3_ss_wages.toFixed(2)).toBe('184500.00');
    expect(w3.box_5_medicare_wages.toFixed(2)).toBe('200000.00');
  });
});

describe('migration 365 masks the rows written before', () => {
  it('a clear SSN becomes XXX-XX-dddd, the boxes stay, and a second run writes nothing', async () => {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      // One year each: a W-2 is one row per employee and year (367, MNE-001-641).
      const legacy = async (ssn: string, year: number): Promise<string> => {
        const id = uuidv4();
        await client.query(
          `INSERT INTO tax_form_filings (id, tenant_id, entity_id, form_type, tax_year, status, data, employee_id)
           VALUES ($1, $2, $3, 'w2', $6, 'ready', $4::jsonb, $5)`,
          [id, f.tenantId, f.entityId,
            JSON.stringify({ tax_year: year, employee: { ssn, first_name: 'Worker', last_name: 'Sample', address: '' }, box_1_wages: 1234.56 }),
            employeeId, year]
        );
        return id;
      };
      const ids = { dashed: await legacy('000-00-1282', 2023), bare: await legacy('000001283', 2024), masked: await legacy('XXX-XX-1284', 2025) };
      const read = async (id: string) =>
        (await client.query<{ ssn: string; box1: string; ctid: string }>(
          `SELECT data->'employee'->>'ssn' AS ssn, data->>'box_1_wages' AS box1, ctid::text AS ctid
             FROM tax_form_filings WHERE id = $1`,
          [id]
        )).rows[0];
      const maskedBefore = await read(ids.masked);

      const sql = fs.readFileSync(MIGRATION, 'utf-8');
      await client.query(sql);
      expect(await read(ids.dashed)).toMatchObject({ ssn: 'XXX-XX-1282', box1: '1234.56' });
      expect(await read(ids.bare)).toMatchObject({ ssn: 'XXX-XX-1283', box1: '1234.56' });
      expect((await read(ids.masked)).ctid, 'an already masked row was rewritten').toBe(maskedBefore.ctid);

      const afterFirst = await read(ids.dashed);
      await client.query(sql);
      expect((await read(ids.dashed)).ctid, 'the second run rewrote a row').toBe(afterFirst.ctid);

      const clear = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM tax_form_filings WHERE form_type = 'w2' AND data->'employee'->>'ssn' ~ $1`,
        [CLEAR_SSN]
      );
      expect(clear.rows[0].n).toBe('0');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
