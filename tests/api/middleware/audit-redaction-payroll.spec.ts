import { beforeEach, describe, it, expect, vi } from 'vitest';
import express, { Router } from 'express';
import type { AddressInfo } from 'node:net';

const query = vi.hoisted(() => vi.fn(async () => ({ rows: [] })));
vi.mock('../../../src/database/connection.js', () => ({ query }));

import { auditLogMiddleware } from '../../../src/api/rest/middleware/audit.js';

/**
 * A worker's RFC reaches the audit log masked, like the CURP and the NSS; a customer's stays readable.
 * It runs through nested routers, as the app mounts them, because a router strips its mount from `req.path`.
 */
const ID = '6f1c2a34-0000-4000-8000-000000000001';

function app() {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    (req as unknown as { user: unknown }).user = { user_id: 'u', tenant_id: 't' };
    next();
  });
  server.use(auditLogMiddleware);
  const v1 = Router();
  for (const mount of ['/payroll', '/customers']) {
    const routes = Router();
    routes.post('/{*rest}', (_req, res) => { res.status(201).json({ ok: true, data: { id: ID } }); });
    routes.delete('/:id', (_req, res) => { res.status(204).send(); });
    v1.use(mount, routes);
  }
  server.use('/v1', v1);
  return server;
}

async function call(method: string, path: string, body?: unknown): Promise<number> {
  const server = app().listen(0, '127.0.0.1');
  await new Promise((ready) => server.once('listening', ready));
  try {
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return answer.status;
  } finally {
    await new Promise((closed) => server.close(closed));
  }
}

async function post(path: string, body: unknown): Promise<void> {
  expect(await call('POST', path, body)).toBe(201);
}

const row = () => (query.mock.calls as unknown as [string, string[]][])[0][1].slice(3, 6);
const written = (): unknown => JSON.parse((query.mock.calls as unknown as [string, string[]][])[0][1][6]);

describe('the audit log and a worker\'s RFC', () => {
  beforeEach(() => query.mockClear());

  it('masks it in a payroll body, at any depth', async () => {
    await post('/v1/payroll/employees', { first_name: 'Ana', rfc: 'XAXX010101000', people: [{ RFC: 'XAXX010101000' }] });
    expect(written()).toEqual({ first_name: 'Ana', rfc: '[REDACTADO]', people: [{ RFC: '[REDACTADO]' }] });
  });

  it('keeps it in the body of a customer', async () => {
    await post('/v1/customers/new', { name: 'ACME', rfc: 'XAXX010101000' });
    expect(written()).toEqual({ name: 'ACME', rfc: 'XAXX010101000' });
  });
});

describe('the audit log and the way a route answers', () => {
  beforeEach(() => query.mockClear());

  it('writes one row for an answer with a body, naming what was created', async () => {
    await post('/v1/customers', { name: 'ACME' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(row()).toEqual(['create', 'customers', ID]);
  });

  it('names the resource and not the group that mounts it', async () => {
    await post('/v1/payroll/employees', { first_name: 'Ana' });
    expect(row()).toEqual(['create', 'employees', ID]);
  });

  it('writes one row for a delete that answers 204, which has no body', async () => {
    expect(await call('DELETE', `/v1/customers/${ID}`)).toBe(204);
    expect(query).toHaveBeenCalledTimes(1);
    expect(row()).toEqual(['delete', 'customers', ID]);
  });
});
