import { connect, type AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import express, { type RequestHandler, type Response } from 'express';
import winston from 'winston';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, sesionDe, type Servidor } from './helpers/servidor.js';
import billsRouter from '../../src/api/rest/routes/bills.js';
import customersRouter from '../../src/api/rest/routes/customers.js';
import { correlationIdMiddleware } from '../../src/api/rest/middleware/correlation.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { auditLogMiddleware } from '../../src/api/rest/middleware/audit.js';
import { bootstrap } from '../../src/index.js';
import { createBill } from '../../src/services/ap/bill-service.js';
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

/** The requests in flight by their id; one that names another in `x-test-after` goes on only when that one has answered. */
const inFlight = new Map<string, Response>();
const waitForTheOther: RequestHandler = async (req, res, next) => {
  inFlight.set(String(req.headers['x-request-id']), res);
  const other = req.headers['x-test-after'];
  if (typeof other === 'string') await vi.waitFor(() => expect(inFlight.get(other)?.writableEnded).toBe(true), { timeout: 10_000, interval: 5 });
  next();
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-288 · one request id');
  logger.add(capture);
  // In the order of src/index.ts: the correlation, the language, the audit, the route.
  srv = await levantar(
    [['/v1', express.Router().use(correlationIdMiddleware, negotiateLocale, auditLogMiddleware, waitForTheOther).use('/customers', customersRouter).use('/bills', billsRouter)]],
    { ...sesionDe(f), permissions: ['invoices:read', 'invoices:create', 'bills:approve'] }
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
async function auditedAs(id: string, action = 'create', type = 'customers', atLeast = 1): Promise<Array<string | null>> {
  const ids = async (): Promise<Array<string | null>> =>
    (await query<{ request_id: string | null }>(
      `SELECT request_id::text FROM audit_log WHERE tenant_id = $1 AND entity_id = $2 AND entity_type = $4 AND action = $3 ORDER BY "timestamp"`,
      [f.tenantId, id, action, type]
    )).rows.map((r) => r.request_id);
  await vi.waitFor(async () => expect((await ids()).length).toBeGreaterThanOrEqual(atLeast), { timeout: 10_000 });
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

/** Sends the requests on one HTTP/1.1 connection without waiting for an answer, and reads the answers in order. */
async function pipelined(requests: Array<{ path: string; body: Record<string, unknown>; headers: Record<string, string> }>): Promise<Answer[]> {
  const { hostname, port } = new URL(srv.url);
  const raw = await new Promise<string>((ok, fail) => {
    const chunks: Buffer[] = [];
    const socket = connect(Number(port), hostname, () => {
      socket.write(requests.map(({ path, body, headers }, i) => {
        const text = JSON.stringify(body);
        const all = { host: hostname, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), connection: i === requests.length - 1 ? 'close' : 'keep-alive', ...headers };
        return `PATCH /v1/customers${path} HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${text}`;
      }).join(''));
    });
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('error', fail);
    socket.on('close', () => ok(Buffer.concat(chunks).toString('latin1')));
  });
  const answers: Answer[] = [];
  for (let rest = raw; rest !== ''; ) {
    const at = rest.indexOf('\r\n\r\n');
    const head = rest.slice(0, at);
    const end = at + 4 + Number(/^content-length: (\d+)/im.exec(head)![1]);
    const { meta } = JSON.parse(rest.slice(at + 4, end)) as { meta: { request_id: string } };
    answers.push({ status: Number(head.split(' ')[1]), header: /^x-request-id: (.+)$/im.exec(head)![1].trim(), meta: meta.request_id });
    rest = rest.slice(end);
  }
  return answers;
}

describe('two requests in flight on one connection', () => {
  const [A, B] = ['77777777-7777-4777-8777-777777777777', '88888888-8888-4888-8888-888888888888'];

  it.each<[string, Array<Record<string, string>>]>([
    ['the second has its answer first, and it waits for the first', [{ 'x-test-after': B }, {}]],
    ['the first has its answer first', [{}, { 'x-test-after': A }]],
  ])('%s: each one is named by its own id in the four places', async (what, [holdA, holdB]) => {
    inFlight.clear();
    const one = (await createCustomer(customer(`One, ${what}`))).customerId!;
    const two = (await createCustomer(customer(`Two, ${what}`))).customerId!;
    const [a, b] = await pipelined([
      { path: `/${one}`, body: { phone: '5550000003' }, headers: { 'x-request-id': A, ...holdA } },
      { path: `/${two}`, body: { phone: '5550000004' }, headers: { 'x-request-id': B, ...holdB } },
    ]);
    const loggedOf = (id: string) => lines.filter((l) => l.path === `/v1/customers/${id}`).map((l) => l.request_id);
    await vi.waitFor(() => expect([loggedOf(one), loggedOf(two)].map((ids) => ids.length)).toEqual([1, 1]), { timeout: 10_000 });
    expect([a.status, a.header, a.meta, ...(await auditedAs(one, 'update')), ...loggedOf(one)]).toEqual([200, A, A, A, A]);
    expect([b.status, b.header, b.meta, ...(await auditedAs(two, 'update')), ...loggedOf(two)]).toEqual([200, B, B, B, B]);
  });
});

// The act is recorded with the whole body of its answer, `meta.request_id` included. A retry is another request: its
// answer is the recorded one with its own id. Before MNE-001-288 the recorded id was one that only the body had.
describe('a retry with the same Idempotency-Key', () => {
  const [FIRST, RETRY] = ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555'];
  const BODY_ONLY = '66666666-6666-4666-8666-666666666666';

  it.each([
    ['recorded by this version', false],
    ['recorded before the id was one', true],
  ])('%s: the four places name the retry, and the act is not done again', async (what, before) => {
    const vendor = (await query<{ id: string }>(
      `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id_type, currency_code, created_by)
       VALUES (gen_random_uuid(), $1, $2, 'Proveedor Sintetico', 'rfc', 'MXN', $3) RETURNING id`, [f.entityId, `V-288-${String(before)}`, f.userId]
    )).rows[0].id;
    const bill = await createBill({
      entity_id: f.entityId, vendor_id: vendor, created_by: f.userId, bill_date: '2026-05-04', due_date: '2026-05-04', currency_code: 'MXN',
      lines: [{ account_id: f.roles.gasto, unit_price: '100', tax_amount: '16' }],
    });
    const approve = async (id: string) => {
      const r = await fetch(`${srv.url}/v1/bills/${bill.id}/approve`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `K-288-${String(before)}`, 'x-request-id': id }, body: '{}',
      });
      const { meta, ...result } = (await r.json()) as { meta: { request_id: string; timestamp: string } };
      return { status: r.status, replayed: r.headers.get('idempotency-replayed'), header: r.headers.get('x-request-id'), meta, result };
    };
    const first = await approve(FIRST);
    expect([first.status, first.replayed, first.header, first.meta.request_id]).toEqual([200, null, FIRST, FIRST]);
    const recorded = async () => (await query<{ whole: unknown; request_id: string }>(
      `SELECT resultado AS whole, resultado #>> '{cuerpo,meta,request_id}' AS request_id FROM idempotency_keys WHERE tenant_id = $1 AND clave = $2`, [f.tenantId, `K-288-${String(before)}`]
    )).rows[0];
    if (before) {
      await query(
        `UPDATE idempotency_keys SET resultado = jsonb_set(resultado, '{cuerpo,meta,request_id}', to_jsonb($3::text)) WHERE tenant_id = $1 AND clave = $2`,
        [f.tenantId, `K-288-${String(before)}`, BODY_ONLY]
      );
    }
    const stored = await recorded();
    expect(stored.request_id, what).toBe(before ? BODY_ONLY : FIRST);

    await auditedAs(bill.id, 'create', 'bills');
    const from = lines.length;
    const retry = await approve(RETRY);
    expect([retry.status, retry.replayed]).toEqual([200, 'true']);
    expect([retry.header, retry.meta.request_id, ...(await loggedSince(from))]).toEqual([RETRY, RETRY, RETRY]);
    expect(await auditedAs(bill.id, 'create', 'bills', 2)).toEqual([FIRST, RETRY]);
    // The business result is the recorded one, and so is the time of the act.
    expect(retry.result).toEqual(first.result);
    expect(retry.meta).toEqual({ ...first.meta, request_id: RETRY });
    expect(await recorded()).toEqual(stored);
    const entries = await query(`SELECT 1 FROM journal_entries WHERE entity_id = $1 AND source_id = $2`, [f.entityId, bill.id]);
    expect(entries.rowCount).toBe(1);
  });
});

// The application as it is served: its global parser runs before the id is chosen, so the answer repeats the caller's
// header, whatever its form, and has no X-Request-Id.
describe('a body the global JSON parser refuses', () => {
  it.each([
    ['no id sent', undefined],
    ['a UUID sent', SENT],
    ['a text sent', 'req-abc'],
  ])('%s: the body has what the caller sent, and the answer no X-Request-Id', async (_what, sent) => {
    const server = (await bootstrap()).listen(0, '127.0.0.1');
    try {
      await new Promise((ok) => server.once('listening', ok));
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/customers`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(sent ? { 'x-request-id': sent } : {}) }, body: '{"broken": ',
      });
      const { errors, meta } = (await r.json()) as { errors: Array<{ code: string }>; meta: { request_id?: string } };
      expect([r.status, errors[0].code, r.headers.get('x-request-id')]).toEqual([400, 'INVALID_JSON', null]);
      expect(meta.request_id).toBe(sent);
      expect('request_id' in meta).toBe(sent !== undefined);
    } finally {
      await new Promise((ok) => server.close(ok));
    }
  });
});
