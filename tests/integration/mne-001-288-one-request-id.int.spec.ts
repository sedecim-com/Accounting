import { Writable } from 'node:stream';
import express from 'express';
import winston from 'winston';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, sesionDe, type Servidor } from './helpers/servidor.js';
import customersRouter from '../../src/api/rest/routes/customers.js';
import { correlationIdMiddleware } from '../../src/api/rest/middleware/correlation.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { auditLogMiddleware } from '../../src/api/rest/middleware/audit.js';
import { logger } from '../../src/utils/logger.js';

// ============================================================
// MNE-001-288 (#1383) · ONE REQUEST ID IN FOUR PLACES
//
// The correlation middleware put one id in X-Request-Id and in the log, and
// the audit middleware made another for `meta.request_id` and the audit row:
// an id read from an answer found no log line, and the one of the header no
// audit row. Each case reads the four places of one request.
//
// The column audit_log.request_id is a UUID, so a caller's id is kept only
// when it is one; with another text the audit row would not be written.
// ============================================================

const SENT = '11111111-1111-4111-8111-111111111111';
const ONE_UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface LogLine { message: string; request_id?: string; path?: string; status?: number }

let f: Fixture;
let srv: Servidor;
const lines: LogLine[] = [];
/** The log as it leaves the logger, with the context of the request already on each line. */
const capture = new winston.transports.Stream({
  stream: new Writable({
    objectMode: true,
    write: (line: LogLine, _encoding, done) => {
      lines.push(line);
      done();
    },
  }),
});

beforeAll(async () => {
  f = await crearInquilino('MNE-001-288 · one request id');
  logger.add(capture);
  // In the order of src/index.ts: the correlation, the language, the audit, the route.
  srv = await levantar(
    [['/v1', express.Router().use(correlationIdMiddleware, negotiateLocale, auditLogMiddleware).use('/customers', customersRouter)]],
    { ...sesionDe(f), permissions: ['invoices:read', 'invoices:create'] }
  );
}, 120_000);

afterAll(async () => {
  logger.remove(capture);
  await srv?.cerrar();
  await closeDatabase();
});

interface Answer { status: number; header: string | null; meta: string; customerId?: string }

async function send(method: string, path: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Answer> {
  const r = await fetch(`${srv.url}/v1/customers${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const json = (await r.json()) as { data?: { id: string }; meta: { request_id: string } };
  return { status: r.status, header: r.headers.get('x-request-id'), meta: json.meta.request_id, customerId: json.data?.id };
}

const createCustomer = (body: Record<string, unknown>, headers?: Record<string, string>): Promise<Answer> =>
  send('POST', '', body, headers);

const customer = (name: string): Record<string, unknown> => ({ entity_id: f.entityId, company_name: name });

/** The audit row is written after the answer: wait for it. */
async function auditedAs(customerId: string, action = 'create'): Promise<Array<string | null>> {
  const ids = async (): Promise<Array<string | null>> =>
    (await query<{ request_id: string | null }>(
      `SELECT request_id::text FROM audit_log WHERE tenant_id = $1 AND entity_id = $2 AND entity_type = 'customers' AND action = $3`,
      [f.tenantId, customerId, action]
    )).rows.map((r) => r.request_id);
  await vi.waitFor(async () => expect(await ids()).not.toEqual([]), { timeout: 10_000 });
  return ids();
}

/** The id of the one `http_request` line written since `from`. */
async function loggedSince(from: number): Promise<Array<string | undefined>> {
  const ids = (): Array<string | undefined> =>
    lines.slice(from).filter((l) => l.message === 'http_request').map((l) => l.request_id);
  await vi.waitFor(() => expect(ids()).toHaveLength(1), { timeout: 10_000 });
  return ids();
}

describe('the header, the body, the audit row and the log carry one id', () => {
  it('the id the caller sent, when it is a UUID', async () => {
    const from = lines.length;
    const r = await createCustomer(customer('Sent'), { 'x-request-id': SENT });
    expect(r.status).toBe(201);
    expect([r.header, r.meta, ...(await auditedAs(r.customerId!)), ...(await loggedSince(from))])
      .toEqual([SENT, SENT, SENT, SENT]);
  });

  it.each([
    ['a text that is not a UUID', { 'x-request-id': 'req-abc' }],
    ['two UUIDs in one header', { 'x-request-id': `${SENT}, ${SENT}` }],
    ['no header', {}],
  ])('%s: one new uuid, and the write keeps its audit row', async (what, headers) => {
    const from = lines.length;
    const r = await createCustomer(customer(what), headers as Record<string, string>);
    expect(r.status).toBe(201);
    expect(r.header).toMatch(ONE_UUID);
    expect(r.header).not.toBe(SENT);
    expect([r.meta, ...(await auditedAs(r.customerId!)), ...(await loggedSince(from))])
      .toEqual([r.header, r.header, r.header]);
  });

  it('a body refused with 422: the header, the body and the log agree, and there is no audit row', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    const from = lines.length;
    const r = await createCustomer({ entity_id: f.entityId }, { 'x-request-id': id });
    expect(r.status).toBe(422);
    expect([r.header, r.meta, ...(await loggedSince(from))]).toEqual([id, id, id]);
    const rows = await query('SELECT 1 FROM audit_log WHERE tenant_id = $1 AND request_id = $2', [f.tenantId, id]);
    expect(rows.rowCount).toBe(0);
  });

  it('two requests at once: two ids, never crossed', async () => {
    const other = '33333333-3333-4333-8333-333333333333';
    const one = (await createCustomer(customer('First of two'))).customerId!;
    const two = (await createCustomer(customer('Second of two'))).customerId!;
    const [a, b] = await Promise.all([
      send('PATCH', `/${one}`, { phone: '5550000001' }, { 'x-request-id': other }),
      send('PATCH', `/${two}`, { phone: '5550000002' }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.header, a.meta, ...(await auditedAs(one, 'update'))]).toEqual([other, other, other]);
    expect(b.header).not.toBe(other);
    expect([b.meta, ...(await auditedAs(two, 'update'))]).toEqual([b.header, b.header]);
    const loggedOf = (id: string) => lines.filter((l) => l.path === `/v1/customers/${id}`).map((l) => l.request_id);
    await vi.waitFor(() => expect([loggedOf(one), loggedOf(two)]).toEqual([[other], [b.header]]), { timeout: 10_000 });
  });
});
