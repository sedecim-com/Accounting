import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { auditLogMiddleware } from '../../src/api/rest/middleware/audit.js';
import { decrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-1122 · POST /employees REGISTERS A US EMPLOYEE (#91)
//
// The route published `ssn_encrypted` and the service read `ssn`. Now the
// route takes `ssn` in clear, as `employee create --file` does; the service
// encrypts it (src/utils/encryption.ts); the answer, the audit trail written
// by the REST middleware and the trail of the W-4 edit never carry it.
//
// Source: General Instructions for Forms W-2 and W-3 (2026),
// https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read 2026-12-02: «Employees use a
// social security number (SSN) (XXX-XX-XXXX)».
// Synthetic numbers only: 000-00-0977, the SSN of the MNE-001-976 specs.
// ============================================================

const SSN = '000-00-0977';
/** Both ways the number could show up in a row. (Not its last four alone: a UUID or a ciphertext can hold them by chance.) */
const LEAKS = ['000-00-0977', '000000977'];

let f: Fixture;
let srv: Servidor;

/** The audit rows of this tenant's employees, as text. The REST middleware writes after the answer, so wait for `n`. */
async function auditText(n: number): Promise<string[]> {
  for (let i = 0; i < 50; i++) {
    const r = await query<{ row: string }>(
      `SELECT row_to_json(a)::text AS row FROM audit_log a WHERE tenant_id = $1 AND entity_type = 'employees' ORDER BY "timestamp"`,
      [f.tenantId]
    );
    if (r.rows.length >= n) return r.rows.map((x) => x.row);
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new Error(`fewer than ${n} audit rows for employees`);
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1122 · REST US employee', { pais: 'US' });
  // As src/index.ts mounts them: the language, then the audit trail, ahead of the router.
  srv = await levantar([['/v1/payroll', express.Router().use(negotiateLocale, auditLogMiddleware, payrollRouter)]], {
    ...sesionDe(f),
    permissions: ['payroll:read', 'payroll:update', 'payroll:create'],
  });
}, 120_000);

afterAll(async () => {
  await srv?.cerrar();
  await closeDatabase();
});

describe('POST /v1/payroll/employees registers a US employee; the SSN is stored encrypted and goes nowhere else', () => {
  let id: string;

  it('answers 201 with the id only, and the row keeps the SSN encrypted, XXX-XX-XXXX inside', async () => {
    const r = await pedir(srv, 'POST', '/v1/payroll/employees', {
      employee_number: 'US-1122-1', first_name: 'Worker', last_name: 'Rest1122', country_code: 'US', hire_date: '2026-01-05',
      ssn: '000000977', work_state: 'TX', w4_data: { filing_status: 'single' },
    }, { 'accept-language': 'en' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(Object.keys(r.body.data as object)).toEqual(['id']);
    for (const leak of LEAKS) expect(JSON.stringify(r.body)).not.toContain(leak);
    id = (r.body.data as { id: string }).id;

    const row = await query<{ ssn_encrypted: string; country_code: string }>(
      'SELECT ssn_encrypted, country_code FROM employees WHERE id = $1 AND tenant_id = $2', [id, f.tenantId]
    );
    expect(row.rows).toHaveLength(1);
    for (const leak of LEAKS) expect(row.rows[0].ssn_encrypted).not.toContain(leak);
    expect(decrypt(row.rows[0].ssn_encrypted)).toBe(SSN);
  });

  it('GET /employees/:id does not return it', async () => {
    const r = await pedir(srv, 'GET', `/v1/payroll/employees/${id}`);
    expect(r.status).toBe(200);
    expect(r.body.data).not.toHaveProperty('ssn');
    expect(r.body.data).not.toHaveProperty('ssn_encrypted');
    for (const leak of LEAKS) expect(JSON.stringify(r.body)).not.toContain(leak);
  });

  it('a new W-4 through PUT /employees/:id/w4: neither audit row (the service\'s, the middleware\'s) carries the SSN', async () => {
    const r = await pedir(srv, 'PUT', `/v1/payroll/employees/${id}/w4`, {
      w4_data: { filing_status: 'single', multiple_jobs_box: true, effective_from: '2026-07-20' }, reason: 'W-4 of July',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    for (const leak of LEAKS) expect(JSON.stringify(r.body)).not.toContain(leak);
    // The create's middleware row, then the W-4's service row and middleware row.
    const rows = await auditText(3);
    expect(rows.some((row) => row.includes('[REDACTADO]')), 'the create\'s body was audited, ssn redacted').toBe(true);
    for (const row of rows) for (const leak of LEAKS) expect(row).not.toContain(leak);
  });

  it('a malformed SSN is refused by key, in English and in Spanish, and nothing is written', async () => {
    const body = { employee_number: 'US-1122-X', first_name: 'Worker', last_name: 'Bad1122', country_code: 'US', hire_date: '2026-01-05', ssn: '000-00-097' };
    const en = await pedir(srv, 'POST', '/v1/payroll/employees', body, { 'accept-language': 'en' });
    expect(en.status).toBe(422);
    expect(JSON.stringify(en.body)).toContain('A Social Security number is nine digits written XXX-XX-XXXX');
    expect(JSON.stringify(en.body)).not.toContain('000-00-097');
    const es = await pedir(srv, 'POST', '/v1/payroll/employees', body, { 'accept-language': 'es' });
    expect(es.status).toBe(422);
    expect(JSON.stringify(es.body)).toContain('Un número de Seguro Social (SSN) son nueve dígitos escritos XXX-XX-XXXX');
    const n = await query(`SELECT 1 FROM employees WHERE tenant_id = $1 AND last_name = 'Bad1122'`, [f.tenantId]);
    expect(n.rowCount).toBe(0);
  });
});
