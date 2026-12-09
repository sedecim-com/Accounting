import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// ============================================================
// MNE-001-1122 (#91): POST /payroll/employees takes a US employee's SSN as
// `employee create` takes it, in `ssn`; the service encrypts it, and the
// answer never carries it. A malformed one, or an ITIN given in its place, is
// refused by key before any query.
//
// Source: General Instructions for Forms W-2 and W-3 (2026),
// https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read 2026-12-02, «Taxpayer
// identification numbers (TINs)»: «Employees use a social security number
// (SSN) (XXX-XX-XXXX)… Do not accept an IRS individual taxpayer identification
// number (ITIN) in place of an SSN for employee identification or for Form W-2
// reporting… a nine-digit number formatted like an SSN beginning with the
// number "9" and with a number in one of the following ranges in the fourth and
// fifth digits: 50–65, 70–88, 90–92 and 94–99».
//
// Synthetic numbers only, the suite's own: 000-00-0977 (the SSN of the
// MNE-001-976 specs) and 999-88-7777 (the ITIN of the MNE-001-991 specs).
// The texts below are written by hand from the catalogue entries.
// ============================================================

const db = vi.hoisted(() => ({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) }));

vi.mock('../../../src/database/connection.js', () => ({
  query: db.query,
  withTransaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn({ query: db.query })),
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
  getClient: vi.fn(),
  setTenantSchema: vi.fn(),
  initDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  getPool: vi.fn(),
}));

import payrollRouter from '../../../src/api/rest/routes/payroll.js';
import { errorHandler } from '../../../src/api/rest/middleware/error-handler.js';
import { negotiateLocale } from '../../../src/api/rest/middleware/locale.js';
import { decrypt } from '../../../src/utils/encryption.js';

const SSN = '000-00-0977';
const ITIN = '999-88-7777';

const MALFORMED = {
  en: 'A Social Security number is nine digits written XXX-XX-XXXX (the hyphens may be left out), and the one given is not. The number is not repeated here. Nothing was written.',
  es: 'Un número de Seguro Social (SSN) son nueve dígitos escritos XXX-XX-XXXX (los guiones pueden omitirse), y el que se dio no lo es. El número no se repite aquí. No se escribió nada.',
};
const REQUIRED = {
  en: 'A United States employee is registered with their Social Security number in "ssn" (XXX-XX-XXXX), as it reads on their card; the server encrypts it and never returns it. Nothing was written.',
  es: 'Un trabajador de Estados Unidos se da de alta con su número de Seguro Social en "ssn" (XXX-XX-XXXX), como dice su tarjeta; el servidor lo cifra y nunca lo devuelve. No se escribió nada.',
};
const IS_ITIN = {
  en: 'The number given is an ITIN (it begins with 9 and its fourth and fifth digits are 50 to 65, 70 to 88, 90 to 92 or 94 to 99), not a Social Security number: the Form W-2 instructions say not to accept an ITIN in place of an employee\'s SSN. The number is not repeated here. Nothing was written.',
  es: 'El número que se dio es un ITIN (empieza con 9 y sus dígitos cuarto y quinto van de 50 a 65, de 70 a 88, de 90 a 92 o de 94 a 99), no un número de Seguro Social: las instrucciones del Form W-2 mandan no aceptar un ITIN en lugar del SSN de un trabajador. El número no se repite aquí. No se escribió nada.',
};

const US_BODY = { employee_number: 'US-1122-R', first_name: 'Worker', last_name: 'Rest', country_code: 'US', hire_date: '2026-01-05' };

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(negotiateLocale);
  app.use((req, _res, next) => {
    req.user = { user_id: 'u-1', tenant_id: 't-1', entities: ['e-1'], permissions: ['*'] } as never;
    req.tenantId = 't-1';
    req.entityId = 'e-1';
    next();
  });
  app.use('/v1/payroll', payrollRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  db.query.mockClear();
});

interface Answer {
  errors?: Array<{ code: string; message: string }>;
  data?: Record<string, unknown>;
}

async function post(language: 'en' | 'es', body: unknown): Promise<{ status: number; text: string; json: Answer }> {
  const res = await fetch(`${baseUrl}/v1/payroll/employees`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept-language': language },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as Answer };
}

/** The parameters of the INSERT INTO employees the request ran, by column name. */
function insertedEmployee(): Record<string, unknown> {
  const call = (db.query.mock.calls as unknown as Array<[string, unknown[]]>).find(([sql]) => /INSERT INTO employees/.test(sql));
  expect(call, 'INSERT INTO employees ran').toBeDefined();
  const [sql, params] = call!;
  const [columns, values] = [...sql.matchAll(/\(([^()]*)\)/g)].slice(0, 2).map((m) => m[1].split(',').map((c) => c.trim()));
  // A value is `$n` (with a cast at most) or a literal such as 'active'.
  const valueOf = (expr: string): unknown => {
    const n = /^\$(\d+)/.exec(expr);
    return n ? params[Number(n[1]) - 1] : expr;
  };
  return Object.fromEntries(columns.map((c, i) => [c, valueOf(values[i])]));
}

describe('POST /payroll/employees registers a US employee with the SSN in clear, stored encrypted (MNE-001-1122)', () => {
  it('answers 201 with the id only; the row gets the SSN encrypted, in the W-2 form XXX-XX-XXXX', async () => {
    const { status, text, json } = await post('en', { ...US_BODY, ssn: '000000977' });
    expect(status, text).toBe(201);
    expect(Object.keys(json.data ?? {})).toEqual(['id']);
    // Not the last four alone: a UUID or a ciphertext can hold them by chance.
    for (const leak of [SSN, '000000977']) expect(text).not.toContain(leak);
    const row = insertedEmployee();
    for (const leak of [SSN, '000000977']) expect(row.ssn_encrypted).not.toContain(leak);
    expect(decrypt(String(row.ssn_encrypted))).toBe(SSN);
  });

  it('a malformed SSN is refused by key, in English and in Spanish, without echoing it and before any query', async () => {
    for (const ssn of ['000-00-097', '00-000-0977', '000-00-0977x']) {
      const en = await post('en', { ...US_BODY, ssn });
      expect(en.status, en.text).toBe(422);
      expect(en.json.errors?.[0].message).toContain(MALFORMED.en);
      expect(en.text).not.toContain(ssn);
      const es = await post('es', { ...US_BODY, ssn });
      expect(es.status).toBe(422);
      expect(es.json.errors?.[0].message).toContain(MALFORMED.es);
    }
    expect(db.query).not.toHaveBeenCalled();
  });

  it('an ITIN in place of the SSN is refused by key, without echoing it and before any query', async () => {
    const en = await post('en', { ...US_BODY, ssn: ITIN });
    expect(en.status, en.text).toBe(422);
    expect(en.json.errors?.[0].message).toBe(IS_ITIN.en);
    for (const leak of [ITIN, '999887777']) expect(en.text).not.toContain(leak);
    const es = await post('es', { ...US_BODY, ssn: ITIN });
    expect(es.json.errors?.[0].message).toBe(IS_ITIN.es);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('a US employee without "ssn" is refused by key; the old ssn_encrypted is not read as one', async () => {
    for (const body of [US_BODY, { ...US_BODY, ssn_encrypted: 'x' }]) {
      const en = await post('en', body);
      expect(en.status, en.text).toBe(422);
      expect(en.json.errors?.[0].message).toBe(REQUIRED.en);
      const es = await post('es', body);
      expect(es.json.errors?.[0].message).toBe(REQUIRED.es);
    }
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('the published contract says so (docs/openapi.json, MNE-001-1122)', () => {
  it('POST /v1/payroll/employees takes "ssn" with the SSN shape, not "ssn_encrypted", and says it is stored encrypted and never returned', async () => {
    const doc = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'docs/openapi.json'), 'utf8')) as {
      paths: Record<string, Record<string, {
        'x-escribe'?: string;
        requestBody: { content: Record<string, { schema: { properties: Record<string, unknown>; required: string[] } }> };
      }>>;
    };
    const op = doc.paths['/v1/payroll/employees'].post;
    const { properties: props, required } = op.requestBody.content['application/json'].schema;
    // The column is NOT NULL and `employee create` requires it: unpublished, a body that followed the contract was a 500.
    expect(required).toContain('employee_number');
    expect(props.employee_number).toEqual({ type: 'string', minLength: 1, maxLength: 30 });
    expect(props.ssn_encrypted).toBeUndefined();
    expect(props.ssn).toEqual({ type: 'string', pattern: '^(\\d{3})-?(\\d{2})-?(\\d{4})$' });
    expect(op['x-escribe']).toBe('employees (the SSN is stored encrypted and never returned)');
  });
});
