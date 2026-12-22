import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import { query, closeDatabase } from '../../src/database/connection.js';
import { encrypt } from '../../src/utils/encryption.js';
import { t } from '../../src/i18n/index.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';

// ============================================================
// MNE-001-281 · WHO `/me` IS
//
// `/me/paychecks` and `/me/w2/:tax_year` ask for `payroll:read` and answer for
// the one employee of the firm that holds the email of the session. No link
// between a user and an employee is stored, so an email on two employees is a
// 409: which one is asking cannot be told, and none is picked.
// ============================================================

const YEAR = 2026;
const PATHS = ['/payroll/me/paychecks', `/payroll/me/w2/${YEAR}`];

let firm: Fixture;
let sibling: Fixture;
let other: Fixture;
const servers: Servidor[] = [];
let reader: Servidor;
let noPermission: Servidor;
let email: string;
let mine: string;

async function serve(f: Fixture, permissions: string[]): Promise<Servidor> {
  const s = await levantar([['/payroll', payrollRouter]], { ...sesionDe(f), permissions });
  servers.push(s);
  return s;
}

/** An employee with one paycheck of `net` on an approved run, and one W-2. */
async function employee(f: Fixture, mail: string | null, net: string): Promise<string> {
  const id = randomUUID();
  const [schedule, period, run] = [randomUUID(), randomUUID(), randomUUID()];
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, email, hire_date, country_code, status, ssn_encrypted)
     VALUES ($1,$2,$3,$4,'Sample','Worker',$5,'2024-01-01','US','active',$6)`,
    [id, f.tenantId, f.entityId, `E-${id.slice(0, 8)}`, mail, encrypt('000-00-0281')]
  );
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
     VALUES ($1,$2,$3,'Monthly','monthly','US','2026-01-01')`,
    [schedule, f.tenantId, f.entityId]
  );
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
     VALUES ($1,$2,$3,'2026-07-01','2026-07-31','2026-07-31',$4)`,
    [period, f.tenantId, schedule, YEAR]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, status, tax_year_used, created_by) VALUES ($1,$2,$3,'approved',$4,$5)`,
    [run, f.tenantId, period, YEAR, f.userId]
  );
  await query(
    `INSERT INTO paychecks (tenant_id, pay_run_id, employee_id, gross_earnings, net_pay) VALUES ($1,$2,$3,'1000.00',$4)`,
    [f.tenantId, run, id, net]
  );
  await query(
    `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, status, data, employee_id)
     VALUES ($1,$2,'w2',$3,'ready',$4::jsonb,$5)`,
    [f.tenantId, f.entityId, YEAR, JSON.stringify({ employee: { ssn: 'XXX-XX-0000' }, box_1_wages: Number(net) }), id]
  );
  return id;
}

const nets = (body: Record<string, unknown>): string[] => (body.data as Array<{ net_pay: string }>).map((p) => p.net_pay);

beforeAll(async () => {
  firm = await crearInquilino('MNE-281 firm', { pais: 'US' });
  sibling = await crearEntidadHermana(firm, 'MNE-281 sibling');
  other = await crearInquilino('MNE-281 another firm', { pais: 'US' });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [firm.userId])).rows[0].email;
  mine = await employee(firm, email, '800.00');
  await employee(firm, 'colleague-281@example.test', '700.00');
  // The same email in another firm is another person's record: it never counts.
  await employee(other, email, '600.00');
  reader = await serve(firm, ['payroll:read']);
  noPermission = await serve(firm, ['reports:read']);
}, 180_000);

afterAll(async () => {
  for (const s of servers) await s.cerrar();
  await closeDatabase();
});

describe('the session asks for the permission', () => {
  it.each(PATHS)('GET %s without payroll:read answers 403', async (path) => {
    const r = await pedir(noPermission, 'GET', path);
    expect(r.status, JSON.stringify(r.body)).toBe(403);
  });
});

describe('one employee holds the email', () => {
  it('answers their own paychecks and W-2, and nobody else\'s', async () => {
    const paychecks = await pedir(reader, 'GET', PATHS[0]);
    expect(paychecks.status, JSON.stringify(paychecks.body)).toBe(200);
    expect(nets(paychecks.body)).toEqual(['800.00']);
    const w2 = await pedir(reader, 'GET', PATHS[1]);
    expect(w2.status, JSON.stringify(w2.body)).toBe(200);
    expect(w2.body.data).toMatchObject({ data: { box_1_wages: 800 } });
  });
});

describe('two employees hold the email', () => {
  it.each(['the same company', 'a sibling company of the firm'])('%s: both routes answer 409 and return no row', async (where) => {
    const second = await employee(where === 'the same company' ? firm : sibling, email, '900.00');
    try {
      for (const path of PATHS) {
        const r = await pedir(reader, 'GET', path);
        expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(409);
        expect((r.body.errors as unknown[])[0]).toMatchObject({ message: t('payroll.me.several_employees', {}, 'es') });
        expect(r.body.data).toBeUndefined();
      }
    } finally {
      await query('UPDATE employees SET email = NULL WHERE id = $1', [second]);
    }
    expect(nets((await pedir(reader, 'GET', PATHS[0])).body)).toEqual(['800.00']);
  });
});

describe('no employee holds the email', () => {
  it('answers an empty list, and 404 for the W-2', async () => {
    await query('UPDATE employees SET email = NULL WHERE id = $1', [mine]);
    const paychecks = await pedir(reader, 'GET', PATHS[0]);
    expect(paychecks.status).toBe(200);
    expect(paychecks.body.data).toEqual([]);
    expect((await pedir(reader, 'GET', PATHS[1])).status).toBe(404);
  });
});
