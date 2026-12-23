import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// MNE-001-1226 (#1373): GET /v1/fiscal-periods/:id/close-status hands the
// service the language the response negotiated, and Spanish when the call
// names none: what it says in each is tests/services/accounting/close-texts-by-key.spec.ts.

vi.mock('../../src/services/accounting/period-close.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/accounting/period-close.js')>()),
  getPeriodCloseStatus: vi.fn((_period: string, _entity: string, _client: unknown, language: string) =>
    Promise.resolve({ can_close: true, blocking_issues: [], warnings: [language], checklist: [] })
  ),
}));

import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import periodsRouter from '../../src/api/rest/routes/fiscal-periods.js';

const ENTITY = '11111111-1111-4111-8111-111111111111';
let server: Server;

beforeAll(async () => {
  const app = express();
  app.use(negotiateLocale);
  app.use((req, _res, next) => {
    req.user = { user_id: 'u-1', tenant_id: 't-1', entities: [ENTITY], permissions: ['*'] } as never;
    req.tenantId = 't-1';
    req.entityId = ENTITY;
    next();
  });
  app.use('/v1/fiscal-periods', periodsRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

it.each([[undefined, 'es'], ['es-MX', 'es'], ['en-US', 'en']])('Accept-Language %s reads %s', async (accept, language) => {
  const { port } = server.address() as AddressInfo;
  const answer = await fetch(`http://127.0.0.1:${port}/v1/fiscal-periods/p-7/close-status`, {
    headers: accept === undefined ? {} : { 'accept-language': accept },
  });
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({ data: { warnings: [language] } });
});
