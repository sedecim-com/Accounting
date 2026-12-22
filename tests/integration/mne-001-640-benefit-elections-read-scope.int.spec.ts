import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { encrypt } from '../../src/utils/encryption.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';

// ============================================================
// AN EMPLOYEE'S BENEFIT ELECTIONS ARE READ WITHIN THE SESSION'S ENTITY
// (MNE-001-640 · #590)
//
// Invariant 4 of AGENTS.md: the tenant and the entity go inside the SQL, and
// crossing the boundary answers 404. `GET /v1/payroll/employees/:id/benefit-elections`
// answers 404 for an employee of another entity or tenant, the same 404 as an
// id that does not exist, and an own employee with no election answers an
// empty list, so an empty list never stands for «not yours».
// ============================================================

let a: Fixture;
let sibling: Fixture;
let other: Fixture;
let srv: Servidor;
let own: string;
let ownWithout: string;
let siblings: string;
let others: string;

async function usEmployee(fx: Fixture): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, country_code, ssn_encrypted, annual_salary, status)
     VALUES ($1,$2,$3,$4,'Ada','Lovelace','2020-01-01','US',$5, 90000, 'active')`,
    [id, fx.tenantId, fx.entityId, `E-${id.slice(0, 8)}`, encrypt('987-65-4321')]
  );
  return id;
}

async function electedPlan(fx: Fixture, employee: string, name: string): Promise<void> {
  const plan = randomUUID();
  await query(
    `INSERT INTO benefits_plans (id, tenant_id, entity_id, plan_type, name, is_pre_tax)
     VALUES ($1,$2,$3,'401k',$4,true)`,
    [plan, fx.tenantId, fx.entityId, name]
  );
  await query(
    `INSERT INTO employee_benefit_elections (id, employee_id, benefit_plan_id, effective_date,
       employee_contribution_type, employee_contribution_value, is_active)
     VALUES ($1,$2,$3,'2026-01-01','percentage',6,true)`,
    [randomUUID(), employee, plan]
  );
}

beforeAll(async () => {
  a = await crearInquilino('MNE-001-640 elections A');
  sibling = await crearEntidadHermana(a, 'MNE-001-640 elections sibling');
  other = await crearInquilino('MNE-001-640 elections other tenant');
  own = await usEmployee(a);
  ownWithout = await usEmployee(a);
  siblings = await usEmployee(sibling);
  others = await usEmployee(other);
  await electedPlan(a, own, 'Plan de A');
  await electedPlan(sibling, siblings, 'Plan de la hermana');
  await electedPlan(other, others, 'Plan ajeno');
  srv = await levantar([['/v1/payroll', payrollRouter]], {
    ...sesionDe(a),
    permissions: ['payroll:read'],
  });
}, 180_000);

afterAll(async () => {
  await srv?.cerrar();
  await closeDatabase();
});

const elections = (employee: string) => pedir(srv, 'GET', `/v1/payroll/employees/${employee}/benefit-elections`);

describe('an employee\'s benefit elections are read within the session\'s entity', () => {
  it('an employee of the sibling entity answers 404', async () => {
    const r = await elections(siblings);
    expect(r.status, JSON.stringify(r.body)).toBe(404);
    expect(r.body.data).toBeUndefined();
  });

  it('an employee of another tenant answers 404', async () => {
    const r = await elections(others);
    expect(r.status, JSON.stringify(r.body)).toBe(404);
    expect(r.body.data).toBeUndefined();
  });

  it('the 404 is the same as the one for an employee that does not exist', async () => {
    const ghost = randomUUID();
    const foreign = await elections(siblings);
    const missing = await elections(ghost);
    expect(missing.status).toBe(404);
    const normalize = (body: unknown, id: string): string =>
      JSON.stringify((body as { errors?: unknown }).errors).split(id).join('<id>');
    expect(normalize(foreign.body, siblings)).toBe(normalize(missing.body, ghost));
  });

  it('an entity the session was not granted, named in the query, is refused', async () => {
    const r = await pedir(srv, 'GET', `/v1/payroll/employees/${siblings}/benefit-elections?entity_id=${sibling.entityId}`);
    expect([403, 404]).toContain(r.status);
    expect(r.body.data).toBeUndefined();
  });

  it('THE COUNTERWEIGHT: an own employee lists their election, and one with none an empty list', async () => {
    const r = await elections(own);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = r.body.data as Array<{ plan_name: string; employee_id: string }>;
    expect(rows.map((row) => row.plan_name)).toEqual(['Plan de A']);
    expect(rows[0].employee_id).toBe(own);

    const none = await elections(ownWithout);
    expect(none.status, JSON.stringify(none.body)).toBe(200);
    expect(none.body.data).toEqual([]);
  });
});
