import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { registerEmployeeCommand } from '../../src/cli/employee-command.js';
import { todayFor } from '../../src/services/policy/today.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-976 · THE W-4 VALIDATED WHEN CAPTURED, EDITED WITH ITS EFFECTIVE DATE,
// AND THE EXEMPTION CLAIM HONOURED (#91, part 2 of 2)
//
// Sources (irs.gov, read 2026-12-02): Pub 15-T (2026) «Exemption from withholding»
// and Pub 15 (2026) section 9, quoted in tests/payroll/usa/w4-capture-and-exemption.spec.ts.
//
// Hand figures (2026 tables, single, biweekly 2,000.00; Worksheet 1A):
//   box unchecked: 52,000 − 8,600 = 43,400; 1,240.00 + 12 % × 23,500 = 4,060.00 ÷ 26 = 156.15.
//   box checked:   52,000; checkbox 33,250-60,900: 2,900.00 + 22 % × 18,750 = 7,025.00 ÷ 26 = 270.19.
//   a 2026 exemption claim: 0.00. A 2025 claim: 0.00 paid 2026-02-13; expired paid
//   2026-02-27, withheld as Single with no entries: 156.15.
// Synthetic people and SSNs only.
// ============================================================

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

let f: Fixture;
let srv: Servidor;
let home: string;
let schedule: string;

async function usEmployee(number: string, w4: Record<string, unknown>, exempt = false): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, is_exempt_fit, work_state)
     VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'US', $5, $6,
       'salary', 'USD', $7::jsonb, $8, 'TX')`,
    [id, f.tenantId, f.entityId, number, encrypt('000-00-0976'), schedule, JSON.stringify(w4), exempt]
  );
  return id;
}

/** One run paid on `payDate` for `employeeId`, 2,000.00 of salary; the FIT it withheld, or the refusal. */
async function fitPaidOn(employeeId: string, payDate: string): Promise<{ fit: string; notes: string }> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $4, $4, $5, 'draft')`,
    // One period per pay date (a schedule holds one period per start day); the FIT reads the frequency.
    [periodId, f.tenantId, schedule, payDate, Number(payDate.slice(0, 4))]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculating', $4, $5)`,
    [runId, f.tenantId, periodId, Number(payDate.slice(0, 4)), f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: '', created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 2000 }] }],
    },
    entityScope(f.tenantId, f.entityId)
  );
  const r = await query<{ fit: string; notes: string }>(
    `SELECT p.fit_withheld::numeric(14,2)::text AS fit, t.calculation_notes AS notes
       FROM paychecks p JOIN paycheck_taxes t ON t.paycheck_id = p.id AND t.tax_type = 'fit'
      WHERE p.pay_run_id = $1`,
    [runId]
  );
  expect(r.rows).toHaveLength(1);
  return r.rows[0];
}

async function employeeRow(id: string): Promise<{ w4_data: Record<string, unknown>; is_exempt_fit: boolean }> {
  return (await query<{ w4_data: Record<string, unknown>; is_exempt_fit: boolean }>(
    'SELECT w4_data, is_exempt_fit FROM employees WHERE id = $1', [id]
  )).rows[0];
}

async function cli(argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerEmployeeCommand(p, {
      palette: plain as never,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
      home,
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-t', f.tenantId, '-e', f.entityId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { exitCode, out: out.join(''), err: err.join('') };
}

function file(content: unknown): string {
  const p = path.join(home, `w4-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(p, JSON.stringify(content));
  return p;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-976 · W-4 edit and exemption', { pais: 'US' });
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne976b-'));
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'biweekly', 'biweekly', 'US', '2025-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  // The language is negotiated app-wide (src/index.ts), ahead of the router.
  srv = await levantar([['/v1/payroll', express.Router().use(negotiateLocale, payrollRouter)]], {
    ...sesionDe(f),
    permissions: ['payroll:read', 'payroll:update', 'payroll:create'],
  });
}, 120_000);

afterAll(async () => {
  await srv?.cerrar();
  fs.rmSync(home, { recursive: true, force: true });
  await closeDatabase();
});

describe('a W-4 is validated when it is captured: a field the form does not have is refused, not dropped', () => {
  it('REST POST /employees answers 422 by key, in English and in Spanish, and writes nothing', async () => {
    const body = {
      // employee_number and ssn as published since MNE-001-1122, so the W-4 is the only refusal.
      employee_number: 'US-976-S', first_name: 'Worker', last_name: 'Strict', country_code: 'US', hire_date: '2026-01-05',
      ssn: '000-00-0977', w4_data: { filing_status: 'single', two_jobs_box: true },
    };
    const en = await pedir(srv, 'POST', '/v1/payroll/employees', body, { 'accept-language': 'en' });
    expect(en.status, JSON.stringify(en.body)).toBe(422);
    expect(JSON.stringify(en.body)).toContain('A Form W-4 has no field two_jobs_box');
    const es = await pedir(srv, 'POST', '/v1/payroll/employees', body, { 'accept-language': 'es' });
    expect(es.status).toBe(422);
    expect(JSON.stringify(es.body)).toContain('Un Form W-4 no tiene el campo two_jobs_box');
    const n = await query(`SELECT 1 FROM employees WHERE tenant_id = $1 AND last_name = 'Strict'`, [f.tenantId]);
    expect(n.rowCount).toBe(0);
  });

  it('employee create --file refuses it too; a valid exemption claim sets employees.is_exempt_fit', async () => {
    const record = (number: string, w4: Record<string, unknown>) => file({
      employee_number: number, first_name: 'Worker', last_name: number, ssn: '000-00-0977', w4_data: w4,
    });
    const bad = await cli(['employee', 'create', '--file', record('US-976-X', { filing_status: 'single', allowances: 2 }),
      '--country', 'US', '--hire-date', '2026-01-05']);
    expect(bad.err).toMatch(/allowances/);
    expect((await query(`SELECT 1 FROM employees WHERE tenant_id = $1 AND employee_number = 'US-976-X'`, [f.tenantId])).rowCount).toBe(0);

    const ok = await cli(['employee', 'create', '--file', record('US-976-Y', { form_year: 2026, exempt: true }),
      '--country', 'US', '--hire-date', '2026-01-05', '--json']);
    expect(ok.err).toBe('');
    const row = await query<{ is_exempt_fit: boolean; w4_data: unknown }>(
      `SELECT is_exempt_fit, w4_data FROM employees WHERE tenant_id = $1 AND employee_number = 'US-976-Y'`, [f.tenantId]
    );
    expect(row.rows).toEqual([{ is_exempt_fit: true, w4_data: { form_year: 2026, exempt: true } }]);
  });
});

describe('employee edit --w4 replaces the W-4, audited, from its effective date', () => {
  it('a paycheck already calculated keeps 156.15; one paid from the effective date withholds 270.19; one paid before is refused', async () => {
    const id = await usEmployee('US-976-W', { filing_status: 'single' });
    expect((await fitPaidOn(id, '2026-07-17')).fit).toBe('156.15');

    const bad = await cli(['employee', 'edit', 'US-976-W', '--w4', file({ filing_status: 'single', two_jobs_box: true })]);
    expect(bad.err).toContain('A Form W-4 has no field two_jobs_box');
    expect((await employeeRow(id)).w4_data).toEqual({ filing_status: 'single' });

    const w4 = { filing_status: 'single', multiple_jobs_box: true, effective_from: '2026-07-20' };
    const ok = await cli(['employee', 'edit', 'US-976-W', '--w4', file(w4), '--reason', 'W-4 of July', '--json']);
    expect(ok.err).toBe('');
    expect(await employeeRow(id)).toEqual({ w4_data: w4, is_exempt_fit: false });
    const audit = await query<{ old_values: unknown; new_values: unknown }>(
      `SELECT old_values, new_values FROM audit_log WHERE entity_type = 'employees' AND entity_id = $1 AND reason = 'W-4 of July'`, [id]
    );
    expect(audit.rows).toEqual([{
      old_values: { w4_data: { filing_status: 'single' }, is_exempt_fit: false },
      new_values: { w4_data: w4, is_exempt_fit: false },
    }]);

    // Paychecks already calculated keep their figures.
    const kept = await query<{ fit: string }>(
      `SELECT fit_withheld::numeric(14,2)::text AS fit FROM paychecks WHERE employee_id = $1`, [id]
    );
    expect(kept.rows).toEqual([{ fit: '156.15' }]);
    expect((await fitPaidOn(id, '2026-07-31')).fit).toBe('270.19');
    const before = await fitPaidOn(id, '2026-07-18').then(() => 'calculated', (e: unknown) => (e as Error).message);
    expect(before).toMatch(/takes effect on 2026-07-20.*paid on 2026-07-18/s);
  });

  it('REST PUT /employees/:id/w4 records an exemption claim: is_exempt_fit, and 0.00 from its effective date', async () => {
    const id = await usEmployee('US-976-R', { filing_status: 'single' });
    const bad = await pedir(srv, 'PUT', `/v1/payroll/employees/${id}/w4`, { w4_data: { form_year: 2026, exempt: true, dependents_amount: 2200 } });
    expect(bad.status, JSON.stringify(bad.body)).toBe(422);
    expect(JSON.stringify(bad.body)).toContain('dependents_amount');

    const w4 = { form_year: 2026, exempt: true, effective_from: '2026-08-01' };
    const ok = await pedir(srv, 'PUT', `/v1/payroll/employees/${id}/w4`, { w4_data: w4, reason: 'exempt 2026' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await employeeRow(id)).toEqual({ w4_data: w4, is_exempt_fit: true });
    const paid = await fitPaidOn(id, '2026-08-14');
    expect(paid.fit).toBe('0.00');
    expect(paid.notes).toMatch(/exempt/i);

    // Without effective_from the W-4 takes effect on the day it is recorded, in the entity's zone.
    const today = await todayFor({ tenantId: f.tenantId, entityId: f.entityId });
    const plainW4 = await pedir(srv, 'PUT', `/v1/payroll/employees/${id}/w4`, { w4_data: { filing_status: 'single' } });
    expect(plainW4.status, JSON.stringify(plainW4.body)).toBe(200);
    expect(await employeeRow(id)).toEqual({ w4_data: { filing_status: 'single', effective_from: today }, is_exempt_fit: false });
  });
});

describe('employees.is_exempt_fit is read, and the claim expires as Pub 15 says', () => {
  it('a 2025 claim withholds 0.00 paid 2026-02-13 and 156.15, as Single, paid 2026-02-27', async () => {
    const id = await usEmployee('US-976-E', { form_year: 2025, exempt: true, filing_status: 'married_jointly' }, true);
    expect((await fitPaidOn(id, '2026-02-13')).fit).toBe('0.00');
    const expired = await fitPaidOn(id, '2026-02-27');
    expect(expired.fit).toBe('156.15');
    expect(expired.notes).toMatch(/expired on 2026-02-16/);
  });

  it('the column alone claims it, with the year of the form on file', async () => {
    const id = await usEmployee('US-976-C', { form_year: 2026 }, true);
    expect((await fitPaidOn(id, '2026-03-13')).fit).toBe('0.00');
  });
});
