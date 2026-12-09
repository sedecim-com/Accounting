import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express from 'express';
import { format } from 'node:util';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { auditLogMiddleware } from '../../src/api/rest/middleware/audit.js';

// ============================================================
// MNE-001-1127 · AN UNHANDLED POSTGRES ERROR DOES NOT LOG THE ROW (#91)
//
// The REST error handler wrote any error that is not an AppError whole, with
// console.error. A Postgres row constraint carries `detail` «Failing row
// contains (…)» with every column of the row, so for a Mexican employee the
// RFC, the CURP and the NSS went to the log in clear. Now the log keeps the
// SQLSTATE, the constraint, the table and the request id, and none of the
// row's values; the 500 the client reads is the same as before.
//
// Today no employee column is refused by Postgres alone: the route and the
// service validate first (MNE-001-1122 closed the last gap). The CHECK below is
// added by this file and dropped by it, standing for the next constraint that
// nothing mirrors, which is exactly how the leak would come back. It only
// refuses this file's own employee number, so no other row is touched.
//
// Synthetic identifiers only, made to be obviously fake and unique to this file.
// ============================================================

const RFC = 'ZZZZ991127ZZ9';
const CURP = 'ZZZZ991127HZZZZZ09';
const NSS = '00000011271';
const PROBE = 'mne_001_1127_probe';
const REJECTED = 'MX-1127-REJECT';

let f: Fixture;
let srv: Servidor;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1127 · pg detail log');
  await query(`ALTER TABLE employees ADD CONSTRAINT ${PROBE} CHECK (employee_number <> '${REJECTED}') NOT VALID`);
  // As src/index.ts mounts them; the audit middleware is what sets the request id.
  srv = await levantar([['/v1/payroll', express.Router().use(negotiateLocale, auditLogMiddleware, payrollRouter)]], {
    ...sesionDe(f),
    permissions: ['payroll:read', 'payroll:create'],
  });
}, 120_000);

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await query(`ALTER TABLE employees DROP CONSTRAINT IF EXISTS ${PROBE}`);
  await srv?.cerrar();
  await closeDatabase();
});

describe('POST /v1/payroll/employees refused by a row constraint: the log keeps the code, never the row', () => {
  it('logs the SQLSTATE, the constraint, the table and the request id, and none of RFC, CURP or NSS', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await pedir(srv, 'POST', '/v1/payroll/employees', {
      employee_number: REJECTED, first_name: 'Worker', last_name: 'Probe1127', country_code: 'MX', hire_date: '2026-01-05',
      rfc: RFC, curp: CURP, nss: NSS,
    });

    // The answer is the one it always was: a generic 500 with the request id.
    expect(r.status).toBe(500);
    expect(r.body.errors).toEqual([{ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' }]);
    const requestId = (r.body.meta as { request_id: string }).request_id;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    for (const v of [RFC, CURP, NSS]) expect(JSON.stringify(r.body)).not.toContain(v);

    expect(spy).toHaveBeenCalled();
    const logged = spy.mock.calls.map((args) => format(...(args as unknown[]))).join('\n');
    for (const v of [RFC, CURP, NSS]) expect(logged).not.toContain(v);
    expect(logged).not.toContain('Failing row contains');
    expect(logged).toContain('23514');
    expect(logged).toContain(PROBE);
    expect(logged).toContain('employees');
    expect(logged).toContain(requestId);

    const n = await query(`SELECT 1 FROM employees WHERE tenant_id = $1 AND employee_number = $2`, [f.tenantId, REJECTED]);
    expect(n.rowCount).toBe(0);
  });
});
