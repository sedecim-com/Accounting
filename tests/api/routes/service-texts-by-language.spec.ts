/**
 * MNE-001-733 part b (#1369): two texts the services hand to REST as a key, the
 * reason of a failed connection test and the reuse of an idempotency key, come
 * out in the language the request asked for, and in Spanish when it named none.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(async (sql: string) => ({
    rows: sql.includes('idempotency_keys') ? [{ payload_hash: 'another payload', resultado: {} }] : [],
    rowCount: 0,
  })),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(),
}));

import { errorHandler } from '../../../src/api/rest/middleware/error-handler.js';
import { negotiateLocale } from '../../../src/api/rest/middleware/locale.js';
import { asyncHandler } from '../../../src/api/rest/middleware/async-handler.js';
import integrations from '../../../src/api/rest/routes/integrations.js';
import { ConflictoDeIdempotencia } from '../../../src/services/idempotency/idempotency-store.js';
import { integrationRegistry } from '../../../src/services/integrations/index.js';

let server: Server;
let base: string;

beforeAll(async () => {
  vi.spyOn(integrationRegistry, 'loadCredentials').mockResolvedValue(null as never);
  const app = express();
  app.use(express.json());
  app.use(negotiateLocale);
  app.use((req, _res, next) => {
    req.user = { user_id: 'u-1', tenant_id: 't-1', permissions: ['*'] } as never;
    next();
  });
  app.get('/reused', asyncHandler(async () => { throw new ConflictoDeIdempotencia('POST /pay', 'K-1'); }));
  app.use('/integrations', integrations);
  app.use(errorHandler);
  await new Promise<void>((ready) => { server = app.listen(0, () => ready()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

const ask = async (method: string, path: string, language?: string) => {
  const response = await fetch(`${base}${path}`, { method, headers: language ? { 'accept-language': language } : {} });
  return { response, body: (await response.json()) as { data?: { error?: string }; errors?: Array<{ code: string; message: string }> } };
};

describe('the connection test of a provider', () => {
  const path = '/integrations/sovos_reachcore/test';

  it('gives its reason in English to a request in English', async () => {
    const { response, body } = await ask('POST', path, 'en-US');
    expect(body.data).toMatchObject({
      healthy: false,
      error: 'Sovos is not configured for this tenant. Configure it with the credentials of the Sovos Reachcore portal.',
    });
    expect(response.headers.get('vary')).toContain('Accept-Language');
  });

  it('gives a request with no language the text of before', async () => {
    const { body } = await ask('POST', path);
    expect(body.data?.error).toBe(
      'Sovos no está configurado para este inquilino. Configúralo con las credenciales del portal de Sovos Reachcore.'
    );
  });
});

describe('an idempotency key used with another payload', () => {
  it('is the same 409 code in both languages, with the text of each', async () => {
    const [english, unnamed] = [await ask('GET', '/reused', 'en-US'), await ask('GET', '/reused')];
    for (const { response, body } of [english, unnamed]) {
      expect(response.status).toBe(409);
      expect(body.errors?.[0].code).toBe('RESOURCE_ALREADY_EXISTS');
    }
    expect(english.body.errors?.[0].message).toMatch(/already used in "POST \/pay" with a DIFFERENT payload/);
    expect(unnamed.body.errors?.[0].message).toMatch(/ya se usó en "POST \/pay" con una carga DISTINTA/);
  });
});
