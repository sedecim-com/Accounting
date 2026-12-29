import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';

// ============================================================
// A LOCAL TOKEN (HS256) IS DATED, SHORT-LIVED AND OF AN ACTIVE USER.
//
// It carries iat and exp, it is no older than JWT_ACCESS_EXPIRATION, and the
// user it names exists in its tenant and is active when the request arrives.
// An installation can turn the whole path off with AUTH_LOCAL_TOKENS=false.
// ============================================================

const lookup = vi.hoisted(() => ({ rows: [] as unknown[], error: undefined as Error | undefined, calls: [] as unknown[][] }));

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(async (_text: string, params: unknown[]) => {
    lookup.calls.push(params);
    if (lookup.error) throw lookup.error;
    return { rows: lookup.rows, rowCount: lookup.rows.length };
  }),
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
  withTransaction: vi.fn(),
}));

import { authenticate } from '../../../src/api/rest/middleware/auth.js';
import { config } from '../../../src/config/index.js';
import { AppError } from '../../../src/utils/errors.js';

const USER = '44444444-4444-4444-8444-444444444444';
const TENANT = '55555555-5555-4555-8555-555555555555';
const ENTITY = '11111111-1111-4111-8111-111111111111';
const now = (): number => Math.floor(Date.now() / 1000);

/** A token with exactly these dates: `undefined` leaves the claim out. */
function token(dates: { iat?: number; exp?: number }, claims: Record<string, unknown> = {}): string {
  return jwt.sign(
    {
      user_id: USER,
      tenant_id: TENANT,
      email: 'ana@example.test',
      roles: ['viewer'],
      permissions: ['accounts:read'],
      entities: [ENTITY],
      session_id: 's-1',
      ...dates,
      ...claims,
    },
    config.jwt.secret,
    { algorithm: 'HS256', noTimestamp: dates.iat === undefined }
  );
}

/** Runs the real authenticate: the error, or undefined when the request goes on. */
function authenticated(bearer: string): Promise<unknown> {
  const req = { headers: { authorization: `Bearer ${bearer}` } } as unknown as Request;
  return new Promise((resolve) => {
    authenticate(req, {} as Response, (err?: unknown) => resolve(err));
  });
}

const statusOf = async (bearer: string): Promise<number | undefined> =>
  ((await authenticated(bearer)) as AppError | undefined)?.statusCode;

const saved = { accessExpiration: config.jwt.accessExpiration, localTokens: config.auth.localTokens };

beforeEach(() => {
  lookup.rows = [{ is_active: true, accessible_entities: [ENTITY] }];
  lookup.error = undefined;
  lookup.calls = [];
  Object.assign(config.jwt, { accessExpiration: '1h' });
});

afterEach(() => {
  Object.assign(config.jwt, { accessExpiration: saved.accessExpiration });
  Object.assign(config.auth, { localTokens: saved.localTokens });
});

describe('the dates of a local token', () => {
  it('accepts one issued now that expires in five minutes, and looks its user up in its tenant', async () => {
    expect(await authenticated(token({ iat: now(), exp: now() + 300 }))).toBeUndefined();
    expect(lookup.calls).toEqual([[USER, TENANT]]);
  });

  it.each([
    ['has no exp', () => ({ iat: now() })],
    ['has no iat', () => ({ exp: now() + 300 })],
    ['has expired', () => ({ iat: now() - 600, exp: now() - 300 })],
    ['is older than JWT_ACCESS_EXPIRATION, however far its exp', () => ({ iat: now() - 3601, exp: now() + 86_400 })],
    ['says it was issued in the future', () => ({ iat: now() + 3600, exp: now() + 7200 })],
  ])('is 401 without reading the database when it %s', async (_case, dates) => {
    expect(await statusOf(token(dates()))).toBe(401);
    expect(lookup.calls).toEqual([]);
  });

  it('the age limit is the one of the installation', async () => {
    const tenMinutesOld = token({ iat: now() - 600, exp: now() + 300 });
    expect(await authenticated(tenMinutesOld)).toBeUndefined();
    Object.assign(config.jwt, { accessExpiration: '5m' });
    expect(await statusOf(tenMinutesOld)).toBe(401);
  });
});

describe('the user of a local token', () => {
  const valid = (claims: Record<string, unknown> = {}): string => token({ iat: now(), exp: now() + 300 }, claims);

  it.each([
    ['is deactivated', [{ is_active: false }], {}],
    ['does not exist in the tenant', [], {}],
    ['is not an id', [{ is_active: true, accessible_entities: [ENTITY] }], { user_id: 'u-1' }],
  ])('is 401 by key when the user %s', async (_case, rows, claims) => {
    lookup.rows = rows;
    const err = (await authenticated(valid(claims))) as AppError;
    expect(err.statusCode).toBe(401);
    expect(err.messageKey?.key).toBe('error.UNAUTHORIZED.local_user_not_active');
    expect(err.localized('es')).not.toBe(err.localized('en'));
  });

  it('a database error is not a verdict on the token', async () => {
    lookup.error = new Error('connect ECONNREFUSED 127.0.0.1:5432');
    expect(await authenticated(valid())).toBe(lookup.error);
  });
});

// `mnemosine user access remove` holds with a token already issued (MNE-001-1403).
describe('the entities of a local token', () => {
  const [FIRST, SECOND, THIRD] = ['1', '2', '3'].map((n) => ENTITY.replace(/^1/, n));
  const asked = async (entities: string[], header?: string): Promise<{ req: Request; err: AppError | undefined }> => {
    const bearer = token({ iat: now(), exp: now() + 300 }, { entities });
    const req = { headers: { authorization: `Bearer ${bearer}`, ...(header ? { 'x-entity-id': header } : {}) } } as unknown as Request;
    return new Promise((resolve) => {
      authenticate(req, {} as Response, (err?: unknown) => resolve({ req, err: err as AppError | undefined }));
    });
  };

  it('are those it names that its user can reach now, in the order of the token', async () => {
    lookup.rows = [{ is_active: true, accessible_entities: [FIRST, SECOND] }];
    const { req, err } = await asked([THIRD, SECOND, FIRST]);
    expect(err).toBeUndefined();
    expect(req.user?.entities).toEqual([SECOND, FIRST]);
    expect(req.entityId).toBe(SECOND);
  });

  it('never grow with what the user has and the token does not name', async () => {
    lookup.rows = [{ is_active: true, accessible_entities: [FIRST, SECOND] }];
    expect((await asked([FIRST])).req.user?.entities).toEqual([FIRST]);
    const { err } = await asked([FIRST], SECOND);
    expect(err?.statusCode).toBe(403);
    expect(err?.messageKey?.key).toBe('error.FORBIDDEN.entity_not_accessible');
  });

  it.each([[[]], [[SECOND]], [null]])('with none of them left (%j) it is a 403 that names the command', async (list) => {
    lookup.rows = [{ is_active: true, accessible_entities: list }];
    const { err } = await asked([FIRST]);
    expect(err?.statusCode).toBe(403);
    expect(err?.messageKey?.key).toBe('error.FORBIDDEN.no_entity_granted');
    expect(err?.message).toContain('mnemosine user access add ana@example.test');
  });
});

describe('AUTH_LOCAL_TOKENS=false', () => {
  it('refuses a valid local token by key, without reading the database', async () => {
    Object.assign(config.auth, { localTokens: false });
    const err = (await authenticated(token({ iat: now(), exp: now() + 300 }))) as AppError;
    expect(err.statusCode).toBe(401);
    expect(err.messageKey?.key).toBe('error.UNAUTHORIZED.local_tokens_off');
    expect(lookup.calls).toEqual([]);
  });

  it.each([
    ['false', false], [' FALSE ', false], ['off', false], ['no', false], ['0', false],
    ['true', true], ['', true], [undefined, true],
  ])('the value %j leaves local tokens %j', async (value, expected) => {
    vi.resetModules();
    vi.stubEnv('AUTH_LOCAL_TOKENS', value as string);
    try {
      const fresh = await import('../../../src/config/index.js');
      expect(fresh.config.auth.localTokens).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
