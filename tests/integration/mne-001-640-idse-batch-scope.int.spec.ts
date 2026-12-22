import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { generateIdseBatch } from '../../src/services/payroll/integrations/imss-idse-adapter.js';
import { NotFoundError } from '../../src/utils/errors.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';

// ============================================================
// THE IDSE BATCH READS WITHIN ITS TENANT AND ITS ENTITY (MNE-001-640 · #590)
//
// Invariant 4 of AGENTS.md: the tenant and the entity go inside the SQL of
// every read. The batch reads the entity's employer registration and one
// employee per movement; an employee the scope does not reach refuses the
// whole batch as not found, the same answer as an id that does not exist, and
// no filing is written. The records of the entity's own employees are the same,
// byte for byte, under the note that says the file is a draft (MNE-001-1222).
// ============================================================

let a: Fixture;
let sibling: Fixture;
let other: Fixture;
let srv: Servidor;
let own: string;
let siblings: string;
let others: string;

async function mxEmployee(fx: Fixture, last: string): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       second_last_name, hire_date, status, country_code, rfc, curp, nss, sbc)
     VALUES ($1, $2, $3, $4, 'Ana', $5, 'Lara', '2024-01-01', 'active', 'MX',
       'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '500.0000')`,
    [id, fx.tenantId, fx.entityId, `I-${id.slice(0, 8)}`, last]
  );
  return id;
}

const registration = (employee_id: string) => ({ employee_id, movement_type: 'alta', effective_date: '2026-09-01' });

const filings = async (tenantId: string): Promise<number> => {
  const { rows } = await query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM tax_form_filings WHERE tenant_id = $1 AND form_type = 'imss_idse'`,
    [tenantId]
  );
  return Number(rows[0].n);
};

beforeAll(async () => {
  a = await crearInquilino('MNE-001-640 IDSE A');
  sibling = await crearEntidadHermana(a, 'MNE-001-640 IDSE sibling');
  other = await crearInquilino('MNE-001-640 IDSE other tenant');
  for (const [fx, rp] of [[a, 'A1111111111'], [sibling, 'B2222222222'], [other, 'C3333333333']] as const) {
    await query('UPDATE legal_entities SET imss_registro_patronal = $2 WHERE id = $1', [fx.entityId, rp]);
  }
  own = await mxEmployee(a, 'Propia');
  siblings = await mxEmployee(sibling, 'Hermana');
  others = await mxEmployee(other, 'Ajena');
  srv = await levantar([['/v1/payroll', payrollRouter]], {
    ...sesionDe(a),
    permissions: ['payroll:approve'],
  });
}, 180_000);

afterAll(async () => {
  await srv?.cerrar();
  await closeDatabase();
});

describe('the IDSE batch reads within its tenant and its entity', () => {
  it('an employee of the sibling entity refuses the batch as not found, and nothing is filed', async () => {
    const before = await filings(a.tenantId);
    const r = await pedir(srv, 'POST', '/v1/payroll/imss-idse/batch', { movements: [registration(own), registration(siblings)] });
    expect(r.status, JSON.stringify(r.body)).toBe(404);
    expect(await filings(a.tenantId)).toBe(before);
  });

  it('an employee of another tenant refuses the batch as not found', async () => {
    const r = await pedir(srv, 'POST', '/v1/payroll/imss-idse/batch', { movements: [registration(others)] });
    expect(r.status, JSON.stringify(r.body)).toBe(404);
  });

  it('the refusal is the same as the one for an employee that does not exist', async () => {
    const ghost = randomUUID();
    const foreign = await pedir(srv, 'POST', '/v1/payroll/imss-idse/batch', { movements: [registration(siblings)] });
    const missing = await pedir(srv, 'POST', '/v1/payroll/imss-idse/batch', { movements: [registration(ghost)] });
    expect(missing.status).toBe(404);
    const normalize = (body: unknown, id: string): string =>
      JSON.stringify((body as { errors?: unknown }).errors).split(id).join('<id>');
    expect(normalize(foreign.body, siblings)).toBe(normalize(missing.body, ghost));
  });

  it('an id that is not a uuid is not found too, not a database error', async () => {
    const r = await pedir(srv, 'POST', '/v1/payroll/imss-idse/batch', { movements: [registration('emp-1')] });
    expect(r.status, JSON.stringify(r.body)).toBe(404);
  });

  it('the service called with an entity of another tenant reads neither its registration nor its employee', async () => {
    const before = await filings(other.tenantId);
    await expect(generateIdseBatch(a.tenantId, other.entityId, [registration(others) as never])).rejects.toBeInstanceOf(
      NotFoundError
    );
    expect(await filings(other.tenantId)).toBe(before);
  });

  it('THE COUNTERWEIGHT: the entity\'s own employee gets the same record as before', async () => {
    const before = await filings(a.tenantId);
    const r = await pedir(srv, 'POST', '/v1/payroll/imss-idse/batch', { movements: [registration(own)] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const data = r.body.data as { content: string; record_count: number };
    expect(data.record_count).toBe(1);
    const expected =
      'A1111111111'.padEnd(11) + '12345678901' + 'XAXX010101000' + 'XAXX010101HDFXXX01' +
      'Propia'.padEnd(27) + 'Lara'.padEnd(27) + 'Ana'.padEnd(27) + '0050000' + '08' + '01092026' + ' ' +
      ''.padEnd(118);
    const [note, ...records] = data.content.split('\r\n');
    expect(note).toMatch(/^# BORRADOR /);
    expect(records).toEqual([expected, '']);
    expect(expected).toHaveLength(270);
    expect(await filings(a.tenantId)).toBe(before + 1);
  });
});
