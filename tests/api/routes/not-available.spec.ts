import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import ts from 'typescript';

// ============================================================
// AN OPERATION THAT ALWAYS ANSWERS 501 SAYS SO IN THE CONTRACT.
//
// Two halves. From the source: a handler that ends in an unconditional 501
// declares it in its chain, with the same refusal it throws. From the wire:
// every operation the contract publishes as not available answers 501, with
// the text its description carries.
// ============================================================

// One row for any query: the CFDI cancellation looks for its stamped invoice
// before it refuses.
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(async () => ({ rows: [{ id: 'i-1' }], rowCount: 1 })),
  withTransaction: vi.fn(),
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
  getClient: vi.fn(),
  setTenantSchema: vi.fn(),
  initDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  getPool: vi.fn(),
}));

import { montarSuperficieCensable } from '../../../src/api/rest/montajes.js';
import { caminoOpenAPI, construirOpenAPI } from '../../../src/api/rest/openapi.js';
import { errorHandler } from '../../../src/api/rest/middleware/error-handler.js';
import { negotiateLocale } from '../../../src/api/rest/middleware/locale.js';
import { DOCUMENT_ENTRY_COMMANDS } from '../../../src/services/accounting/document-entry-door.js';
import { EN } from '../../../src/i18n/en.js';
import { ES } from '../../../src/i18n/es.js';
import { problemWith } from '../../helpers/cli-invocations.js';
import { parse, routesOf, writtenRoutes, type WrittenRoute } from './route-sources.js';

type Operation = Record<string, unknown> & { responses: Record<string, unknown>; description?: string };
const DOC = construirOpenAPI(montarSuperficieCensable(express()));
const OPERATIONS = Object.entries(DOC.paths as Record<string, Record<string, Operation>>).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, op]) => ({ method, path, op }))
);
const PUBLISHED = OPERATIONS.filter(({ op }) => op['x-not-available'] === true);

/** The statement a handler cannot avoid: the first top-level `throw` or `return`, or the last statement. */
function ending(route: WrittenRoute): ts.Statement | undefined {
  let handler: ts.Node | undefined = route.chain.at(-1);
  while (handler && ts.isCallExpression(handler)) handler = handler.arguments.at(-1);
  if (!handler || !(ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) || !ts.isBlock(handler.body)) return undefined;
  const { statements } = handler.body;
  return statements.find((s) => ts.isThrowStatement(s) || ts.isReturnStatement(s)) ?? statements.at(-1);
}

/** What an unconditional 501 is thrown with, or undefined when the handler does not end in one. */
function refusedWith(route: WrittenRoute): string | undefined {
  const end = ending(route);
  if (!end) return undefined;
  if (ts.isThrowStatement(end) && ts.isNewExpression(end.expression) && end.expression.expression.getText() === 'NotImplementedError') {
    return end.expression.arguments?.[0]?.getText() ?? '';
  }
  return /\.status\(\s*501\s*\)/.test(end.getText()) ? end.getText() : undefined;
}

const declaredWith = (route: WrittenRoute): string | undefined =>
  route.chain
    .filter(ts.isCallExpression)
    .find((c) => c.expression.getText() === 'declareNotAvailable')
    ?.arguments[0]?.getText();

describe('a handler that ends in a 501 declares it, and only such a handler does', () => {
  it('on every route, with the same refusal in the declaration and in the throw', async () => {
    const routes = await writtenRoutes();
    const refusing = routes.filter((r) => refusedWith(r) !== undefined);
    expect(refusing.length).toBeGreaterThan(0);
    const apart = routes
      .filter((r) => refusedWith(r) !== declaredWith(r))
      .map((r) => `${r.method} ${r.paths[0]}: throws ${String(refusedWith(r))}, declares ${String(declaredWith(r))}`);
    expect(apart).toEqual([]);
    const published = PUBLISHED.map(({ method, path }) => `${method} ${path}`).sort();
    expect(published).toEqual(refusing.flatMap((r) => r.paths.map((p) => `${r.method} ${caminoOpenAPI(p)}`)).sort());
  });

  it('the reader sees a 501 after checks, one with no declaration, and not a conditional one', () => {
    const [checked, bare, conditional] = routesOf(
      parse(
        'x.ts',
        `router.post('/a', declareNotAvailable(R), asyncHandler(async (req) => { if (!req.body.x) throw new ValidationError('x'); throw new NotImplementedError(R, {}); }));
         router.get('/b', (_req, res) => { res.status(501).json({}); });
         router.get('/c', asyncHandler(async (_req, res) => { if (simulated) throw new NotImplementedError(R); res.json({}); }));`
      ),
      ['/v1']
    );
    expect([refusedWith(checked), declaredWith(checked)]).toEqual(['R', 'R']);
    expect([refusedWith(bare) !== undefined, declaredWith(bare)]).toEqual([true, undefined]);
    expect(refusedWith(conditional)).toBeUndefined();
  });
});

describe('every operation published as not available answers what it publishes', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json(), negotiateLocale, (req, _res, next) => {
      req.user = { user_id: 'u-1', tenant_id: 't-1', entities: ['e-1'], permissions: ['*'] } as never;
      req.tenantId = 't-1';
      req.entityId = 'e-1';
      next();
    });
    montarSuperficieCensable(app).use(errorHandler);
    await new Promise<void>((ok) => (server = app.listen(0, '127.0.0.1', () => ok())));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

  it.each(PUBLISHED.map((o) => [`${o.method} ${o.path}`, o] as const))('%s', async (_name, { method, path, op }) => {
    const res = await fetch(base + path.replace(/\{\w+\}/g, 'x-1'), {
      method: method.toUpperCase(),
      headers: { 'content-type': 'application/json', 'accept-language': 'en' },
      ...(method === 'get' ? {} : { body: JSON.stringify({ cancellation_reason: '02' }) }),
    });
    const { errors } = (await res.json()) as { errors: Array<{ code: string; message: string }> };
    expect([res.status, errors[0].code]).toEqual([501, 'NOT_IMPLEMENTED']);
    expect(op.description).toContain(errors[0].message);
    expect(op.description).toMatch(/does nothing today/);
    expect(op.responses['501']).toEqual({ $ref: '#/components/responses/NotAvailable' });
    // What it says it writes cannot promise the act either.
    if (op['x-escribe'] !== undefined) expect(op['x-escribe']).toMatch(/^(nothing|nada):/);
  });

  // The entry of an invoice is refused by `entry reverse`: its own command undoes it, once the SAT's cancellation is recorded.
  it.each([['en', EN], ['es', ES]] as const)('the way out of a CFDI cancellation is the one an invoice has (%s)', (_lang, dictionary) => {
    const advice = String(dictionary['error.NOT_IMPLEMENTED.cfdi_cancellation']);
    const commands = [...advice.matchAll(/`(mnemosyne [^`]+)`/g)].map((m) => m[1]);
    expect(commands.map((c) => c.replace(/^mnemosyne | (<|--).*$/g, ''))).toEqual(['cfdi status show', 'ingest', DOCUMENT_ENTRY_COMMANDS.invoice]);
    // Of that document, now: the sweep skips a CFDI asked about today, and one beyond its limit.
    expect(commands[0]).toBe('mnemosyne cfdi status show <uuid> --refresh');
    expect(commands.map(problemWith).filter(Boolean)).toEqual([]);
  });

  it('no other operation declares a 501', () => {
    expect(OPERATIONS.filter(({ op }) => op.responses['501'] && !op['x-not-available'])).toEqual([]);
  });
});
