import express from 'express';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';

/**
 * Decision review #1502, against Postgres and over HTTP: POST /finiquito for
 * an employee with no salary captured answers a 422 that names the employee
 * and `annual_salary`, never a settlement of 0.00 (LFT arts. 89 and 33). A
 * NUMERIC(14,2) zero comes back from the driver as the string '0.00', which
 * is truthy: that is how a captured zero used to pass.
 */

let f: Fixture;
let srv: Servidor;

async function employee(number: string, annualSalary: string | null, sbc: string | null): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, country_code, rfc, sbc, annual_salary, status)
     VALUES ($1,$2,$3,$4,'Ada','Lovelace','2024-03-01','MX','AAAA010101AAA',$5,$6,'active')`,
    [id, f.tenantId, f.entityId, number, sbc, annualSalary]
  );
  return id;
}

const termination = (employeeId: string) => ({
  employee_id: employeeId,
  termination_date: '2026-09-15',
  last_paid_through: '2026-09-15',
  termination_reason: 'renuncia' as const,
});

beforeAll(async () => {
  f = await crearInquilino('DR-1502 settlement without salary');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  srv = await levantar([['/payroll', express.Router().use(negotiateLocale, payrollRouter)]], {
    ...sesionDe(f),
    permissions: ['payroll:read', 'payroll:create'],
  });
}, 180_000);

afterAll(async () => {
  await srv?.cerrar();
  await closeDatabase();
});

type ErrorBody = { errors?: Array<{ code: string; message: string; field?: string }>; data?: unknown };

describe('Decision review #1502 — POST /finiquito refuses an employee with no salary', () => {
  it('annual_salary null and sbc null: a 422 naming the employee and annual_salary, no result', async () => {
    const id = await employee('DR1502-A', null, null);
    const r = await pedir(srv, 'POST', '/payroll/finiquito', termination(id), { 'accept-language': 'en' });
    const body = r.body as ErrorBody;
    expect(r.status, JSON.stringify(body)).toBe(422);
    expect(body.data).toBeUndefined();
    expect(body.errors?.[0]).toMatchObject({ code: 'VALIDATION_ERROR', field: 'annual_salary' });
    expect(body.errors?.[0].message).toMatch(/Ada Lovelace \(DR1502-A\).*annual_salary/);
  }, 120_000);

  it('annual_salary 0.00: the same refusal, in Spanish when asked', async () => {
    const id = await employee('DR1502-B', '0.00', null);
    const r = await pedir(srv, 'POST', '/payroll/finiquito', termination(id), { 'accept-language': 'es-MX' });
    const body = r.body as ErrorBody;
    expect(r.status, JSON.stringify(body)).toBe(422);
    expect(body.data).toBeUndefined();
    expect(body.errors?.[0]).toMatchObject({ code: 'VALIDATION_ERROR', field: 'annual_salary' });
    expect(body.errors?.[0].message).toMatch(/Ada Lovelace \(DR1502-B\).*annual_salary.*0\.00/);
  }, 120_000);

  it('an SBC at the LSS art. 28 ceiling of the date (25 × 117.31) is refused as a base', async () => {
    const id = await employee('DR1502-C', null, '2932.75');
    const r = await pedir(srv, 'POST', '/payroll/finiquito', termination(id), { 'accept-language': 'en' });
    const body = r.body as ErrorBody;
    expect(r.status, JSON.stringify(body)).toBe(422);
    expect(body.errors?.[0]).toMatchObject({ code: 'VALIDATION_ERROR', field: 'annual_salary' });
    expect(body.errors?.[0].message).toMatch(/Ada Lovelace \(DR1502-C\).*2932\.75/);
  }, 120_000);

  it('an SBC under the ceiling still settles, and the basis calls the wage an estimate', async () => {
    const id = await employee('DR1502-D', null, '528.7671');
    const r = await pedir(srv, 'POST', '/payroll/finiquito', termination(id));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const data = r.body.data as { total: string; basis: { daily_wage_source: string; daily_wage_estimate: boolean } };
    expect(data.basis).toMatchObject({ daily_wage_source: 'sbc_desintegrado', daily_wage_estimate: true });
    expect(Number(data.total)).toBeGreaterThan(0);
  }, 120_000);

  it('a dismissal says, in the language of the request, that the total carries no indemnity; a resignation says nothing', async () => {
    const id = await employee('DR1502-E', '365000.00', null);
    const ask = async (reason: string, lang: string) => {
      const r = await pedir(srv, 'POST', '/payroll/finiquito', { ...termination(id), termination_reason: reason }, { 'accept-language': lang });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data as { total: string; indemnity_note: string | null };
    };
    const [en, es, left] = [await ask('despido', 'en'), await ask('despido', 'es-MX'), await ask('renuncia', 'en')];
    expect(en.indemnity_note).toMatch(/^NOT INCLUDED: this total carries no indemnity.*chooses between.*LFT art\. 48.*art\. 50 instead.*not counted twice/);
    expect(es.indemnity_note).toMatch(/^NO INCLUIDA: este total no lleva indemnización.*elige entre.*LFT art\. 48.*en su lugar.*art\. 50.*no se cuentan dos veces/);
    expect(left.indemnity_note).toBeNull();

    // Art. 52 gives thirty days from the cause, and the request states neither: it is not said that one is owed.
    const [quitEn, quitEs] = [await ask('rescision_por_el_trabajador', 'en'), await ask('rescision_por_el_trabajador', 'es-MX')];
    expect(quitEn.indemnity_note).toMatch(/^NOT INCLUDED: this total carries no indemnity.*Whether one is owed is for you to check.*within thirty days.*LFT art\. 52.*neither the cause nor the term/);
    expect(quitEs.indemnity_note).toMatch(/^NO INCLUIDA: este total no lleva indemnización.*Si se debe o no, compruébalo tú.*treinta días.*LFT art\. 52.*ni la causa ni el plazo/);
    expect(quitEn.total).toBe(en.total);
  }, 120_000);
});
