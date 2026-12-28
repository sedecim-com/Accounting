import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Router } from 'express';

import { closeDatabase, query } from '../../src/database/connection.js';
import { encrypt } from '../../src/utils/encryption.js';
import { emptyBodyAsObject } from '../../src/api/rest/middleware/async-handler.js';
import { auditLogMiddleware } from '../../src/api/rest/middleware/audit.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import xmlIngestionRouter from '../../src/api/rest/routes/xml-ingestion.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { SATValidationService } from '../../src/services/xml-ingestion/sat-validation.js';
import { declarePayrollCfdiParties } from './helpers/payroll-cfdi-parties.js';
import { levantar, pedir, sesionDe, type Respuesta, type Servidor } from './helpers/servidor.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1392 (#329) · WHAT THE AUDIT TRAIL KEEPS OF AN UPLOADED DOCUMENT IS ITS HASH AND ITS SIZE,
// AND WHAT A REPEATED REQUEST GETS BACK IS A SUMMARY
//
// The real routers behind the real middleware, in the order src/index.ts
// mounts them, against a migrated Postgres. The PAC and the SAT's status
// service are doubles: nothing leaves the machine. Synthetic data only.
// ============================================================

/** As src/index.ts and src/api/rest/montajes.ts mount them. */
const DOORS = ['/v1/xml/upload', '/v1/upload'];
const RECEIVED = readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf8');
/** One received CFDI of its own. The accent makes its size in bytes differ from its length. */
const documentOf = (uuid: string): string =>
  RECEIVED.replace('11A1A1A1-0001-4A01-8A01-A1A1A1A1A001', uuid).replace('Folio="101"', `Folio="${uuid.slice(0, 8)}"`)
    .replace('Limpieza Corporativa', 'Compañía de Limpieza');
const newUuid = (): string => randomUUID().toUpperCase();

let f: Fixture;
let srv: Servidor;

/** The body the trail keeps of the request `agent` sent. The row is written after the answer. */
async function rowOf(agent: string, tries: number): Promise<unknown> {
  for (let i = 0; i < tries; i++) {
    const { rows } = await query<{ new_values: unknown }>(
      'SELECT new_values FROM audit_log WHERE tenant_id = $1 AND user_agent = $2', [f.tenantId, agent]
    );
    if (rows.length > 0) return rows[0].new_values;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  return undefined;
}

async function send(route: string, body: unknown, key?: string): Promise<Respuesta & { row: unknown }> {
  const agent = randomUUID();
  const answer = await pedir(srv, 'POST', route, body, { 'user-agent': agent, ...(key && { 'idempotency-key': key }) });
  return { ...answer, row: await rowOf(agent, 50) };
}

/** The hash and the size of a document, as `xml_documents` holds it. */
const held = async (uuid: string): Promise<unknown> =>
  (await query(
    'SELECT xml_hash AS sha256, octet_length(xml_content) AS bytes FROM xml_documents WHERE entity_id = $1 AND cfdi_uuid = $2',
    [f.entityId, uuid]
  )).rows[0];

/** An approved run with one paycheck of 5,000.00, gross and net. */
async function approvedPaycheck(country: 'MX' | 'US'): Promise<{ run: string; paycheck: string }> {
  const [employee, schedule, period, run, paycheck] = Array.from({ length: 5 }, () => randomUUID());
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, country_code, status,
       rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, ssn_encrypted, bank_account_encrypted)
     VALUES ($1, $2, $3, $4, 'Synthetic', 'Worker', '2024-01-01', $5, 'active',
       'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '400.0000', '01', '02', 'x', $6)`,
    [employee, f.tenantId, f.entityId, `N-${country}`, country,
      encrypt(JSON.stringify({ routing: '011000015', account: '111122223333', account_type: 'checking' }))]
  );
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
     VALUES ($1, $2, $3, 'Biweekly', 'biweekly', $4, '2026-03-01')`,
    [schedule, f.tenantId, f.entityId, country]
  );
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
     VALUES ($1, $2, $3, '2026-03-01', '2026-03-14', '2026-03-14', 2026)`,
    [period, f.tenantId, schedule]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, status, tax_year_used) VALUES ($1, $2, $3, 'approved', 2026)`,
    [run, f.tenantId, period]
  );
  await query(
    `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay) VALUES ($1, $2, $3, $4, 5000, 5000)`,
    [paycheck, f.tenantId, run, employee]
  );
  await query(
    `INSERT INTO paycheck_earnings (tenant_id, paycheck_id, earning_type, amount, cfdi_clave_sat) VALUES ($1, $2, 'salary', 5000, '001')`,
    [f.tenantId, paycheck]
  );
  return { run, paycheck };
}

/**
 * One request sent three times with one key. The first answer is whole; the second
 * is the first without `file`, and so is what the record keeps. The third finds a
 * record of the whole answer and gets what the second got. Returns the summary.
 */
async function repeated(route: string, body: unknown, file: string, holds: string): Promise<unknown> {
  const key = randomUUID();
  const first = await send(route, body, key);
  expect(first, JSON.stringify(first.body)).toMatchObject({ status: 200, repetida: false });
  const { [file]: whole, ...summary } = first.body.data as Record<string, unknown>;
  expect(whole).toContain(holds);
  const second = await send(route, body, key);
  expect(second).toEqual({ ...first, body: { ...first.body, data: summary }, repetida: true });
  const { rows } = await query('SELECT resultado FROM idempotency_keys WHERE tenant_id = $1 AND clave = $2', [f.tenantId, key]);
  expect(rows).toEqual([{ resultado: { estado: 200, cuerpo: second.body } }]);
  // A key whose record has the whole answer, as one from before the route kept a summary.
  const recordedWhole = await query(
    'UPDATE idempotency_keys SET resultado = $3 WHERE tenant_id = $1 AND clave = $2',
    [f.tenantId, key, JSON.stringify({ estado: first.status, cuerpo: first.body })]
  );
  expect(recordedWhole.rowCount).toBe(1);
  expect(await send(route, body, key)).toEqual(second);
  return summary;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1392 · uploaded document');
  vi.spyOn(SATValidationService.prototype, 'validateAndUpdate').mockResolvedValue(null);
  const v1 = Router().use(emptyBodyAsObject, negotiateLocale, auditLogMiddleware)
    .use('/payroll', payrollRouter).use('/xml', xmlIngestionRouter).use(xmlIngestionRouter);
  srv = await levantar([['/v1', v1]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await srv?.cerrar();
  await closeDatabase();
});

describe('the row of an uploaded document', () => {
  it.each(DOORS)('%s, alone: the hash and the size xml_documents holds, also when the request is repeated with its key', async (door) => {
    const uuid = newUuid();
    const body = { xml_content: documentOf(uuid), source: 'manual_upload' };
    const first = await send(door, body, uuid);
    expect(first, JSON.stringify(first.body)).toMatchObject({ status: 201, body: { data: { uploaded: 1, failed: 0 } } });
    expect(first.row).toEqual({ xml_content: await held(uuid), source: 'manual_upload' });
    // This route declares no summary: its kept answer is the whole answer.
    expect(await send(door, body, uuid)).toEqual({ ...first, repetida: true });
  });

  it.each(DOORS)('%s, in a batch: one hash and one size for each, also for a document already here and for one that fails', async (door) => {
    const [one, two] = [newUuid(), newUuid()];
    const { status, body, row } = await send(door, { xml_contents: [documentOf(one), documentOf(one), '<not-a-cfdi/>', documentOf(two)] });
    expect(status, JSON.stringify(body)).toBe(201);
    expect(body.data).toMatchObject({ uploaded: 4, failed: 2, errors: [{ index: 1, status: 'duplicate' }, { index: 2, status: 'error' }] });
    // Read off `sha256sum` and `wc -c`: xml_documents does not hold the one that fails.
    const failed = { sha256: '6bfb98cfbae597c437d3bcc6057f9c8bfc991ee349f27e4455b5a16d55e46ef3', bytes: 13 };
    expect(row).toEqual({ xml_contents: [await held(one), await held(one), failed, await held(two)] });
  });

  it.each(DOORS)('%s takes no multipart request: it is refused and leaves no row', async (door) => {
    const form = new FormData();
    form.append('xml_content', documentOf(newUuid()));
    const agent = randomUUID();
    const answer = await fetch(`${srv.url}${door}`, { method: 'POST', body: form, headers: { 'user-agent': agent } });
    expect(answer.status).toBe(422);
    expect(await rowOf(agent, 3)).toBeUndefined();
  });
});

describe('what a repeated request gets back is a summary', () => {
  it('stamping a paycheck: the summary names its UUID, its paycheck and its status', async () => {
    const { paycheck } = await approvedPaycheck('MX');
    await declarePayrollCfdiParties(f.tenantId, f.entityId);
    const stampedAt = new Date();
    const pac = vi.spyOn(pacRouter, 'stamp').mockResolvedValue({
      uuid: randomUUID(), xml_timbrado: '', cadena_original: '', fecha_timbrado: stampedAt, no_certificado_sat: '0000', sello_sat: '',
      provider_used: 'test', simulado: false,
    });
    const summary = await repeated(`/v1/payroll/paychecks/${paycheck}/cfdi-nomina`, {}, 'xml', '<nomina12:Nomina ');
    const { rows: [stored] } = await query(
      'SELECT id AS paycheck_id, cfdi_uuid, cfdi_status, cfdi_provider AS provider_used FROM paychecks WHERE id = $1 AND tenant_id = $2',
      [paycheck, f.tenantId]
    );
    expect(stored).toMatchObject({ paycheck_id: paycheck, cfdi_status: 'stamped' });
    expect(summary).toEqual({ ...stored, fecha_timbrado: stampedAt.toISOString(), no_certificado_sat: '0000' });
    expect(pac).toHaveBeenCalledTimes(1);
  });

  it('the deposit file: the summary names its batch, its total and its entries', async () => {
    const { run } = await approvedPaycheck('US');
    const company_info = {
      immediate_destination: '021000021', immediate_origin: '1234567890', company_name: 'SYNTHETIC CO',
      company_identification: '1234567890', odfi_routing: '02100002', effective_entry_date: '',
    };
    const summary = await repeated('/v1/payroll/nacha', { pay_run_id: run, company_info }, 'content', '111122223333');
    const { rows } = await query(
      `SELECT id AS batch_id, total_amount::float8 AS total_amount, entry_count FROM direct_deposit_batches WHERE pay_run_id = $1 AND tenant_id = $2`,
      [run, f.tenantId]
    );
    expect(rows).toEqual([summary]);
    expect(summary).toMatchObject({ total_amount: 5000, entry_count: 1 });
  });
});

describe('the row of any other request', () => {
  it('follows the rule of names, and the rest stays as it came', async () => {
    const identifiers = { rfc: 'XAXX010101000', curp: 'XAXX010101HDFXXX01', nss: '12345678901', infonavit_credit_number: '0000000000' };
    const rest = {
      employee_number: 'N-HIRE', first_name: 'Synthetic', last_name: 'Hire', country_code: 'MX', hire_date: '2026-01-05',
      infonavit_credit_type: 'pesos', infonavit_credit_value: 100,
    };
    const { status, body, row } = await send('/v1/payroll/employees', { ...rest, ...identifiers });
    expect(status, JSON.stringify(body)).toBe(201);
    expect(row).toEqual({ ...rest, ...Object.fromEntries(Object.keys(identifiers).map((name) => [name, '[REDACTADO]'])) });
    const { rows } = await query(
      'SELECT rfc, curp, nss, infonavit_credit_number FROM employees WHERE id = $1 AND tenant_id = $2',
      [(body.data as { id: string }).id, f.tenantId]
    );
    expect(rows).toEqual([identifiers]);
  });
});
