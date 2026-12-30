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
import { ES } from '../../../src/i18n/es.js';

const USER = '44444444-4444-4444-8444-444444444444';
const TENANT = '55555555-5555-4555-8555-555555555555';
const ENTITY = '11111111-1111-4111-8111-111111111111';
/** An id with letters, whose case can differ. */
const SPELLED = 'aaaaaaaa-1111-4111-8111-111111111111';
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
  const list = (...ids: unknown[]): void => { lookup.rows = [{ is_active: true, accessible_entities: ids }]; };
  const asked = async (entities: unknown, header?: string): Promise<{ req: Request; key?: string; err?: AppError }> => {
    const bearer = token({ iat: now(), exp: now() + 300 }, { entities });
    const req = { headers: { authorization: `Bearer ${bearer}`, ...(header === undefined ? {} : { 'x-entity-id': header }) } } as unknown as Request;
    const err = await new Promise<AppError | undefined>((resolve) => {
      authenticate(req, {} as Response, (e?: unknown) => resolve(e as AppError | undefined));
    });
    if (err) expect(err.statusCode).toBe(403);
    return { req, err, key: err?.messageKey?.key };
  };

  it('are those it names that its user can reach now, in the order of the token', async () => {
    list(FIRST, SECOND);
    const { req, err } = await asked([SECOND, THIRD, FIRST]);
    expect(err).toBeUndefined();
    expect(req.user?.entities).toEqual([SECOND, FIRST]);
    expect(req.entityId).toBe(SECOND);
  });

  it.each([undefined, '   '])('without a header (%j), its first one no longer reachable is refused, not changed for the next', async (header) => {
    list(SECOND);
    const { req, err, key } = await asked([FIRST, SECOND], header);
    expect(key).toBe('error.FORBIDDEN.entity_not_accessible');
    expect(err?.message).toContain(`"${FIRST}"`);
    expect(req.entityId).toBeUndefined();
    // A header that names the other one works on it.
    expect((await asked([FIRST, SECOND], SECOND)).req.entityId).toBe(SECOND);
  });

  describe('without a header, when its first one is no longer reachable', () => {
    const naming = async (named: { query?: unknown; body?: unknown }, header?: string): Promise<{ req: Request; err?: AppError }> => {
      const headers = { authorization: `Bearer ${token({ iat: now(), exp: now() + 300 }, { entities: [FIRST, SECOND] })}`, ...(header && { 'x-entity-id': header }) };
      const req = { headers, query: { entity_id: named.query }, body: { entity_id: named.body } } as unknown as Request;
      const err = await new Promise<AppError | undefined>((resolve) => {
        authenticate(req, {} as Response, (e?: unknown) => resolve(e as AppError | undefined));
      });
      return { req, err };
    };
    beforeEach(() => list(SECOND, THIRD));

    it.each([
      ['the query string', { query: SECOND }],
      ['the body', { body: SECOND }],
      ['both', { query: [SECOND, SECOND], body: SECOND }],
    ])('the one that %s names is worked on', async (_where, named) => {
      const { req, err } = await naming(named);
      expect(err).toBeUndefined();
      expect(req.entityId).toBe(SECOND);
    });

    it.each([
      ['one no longer reachable', { query: FIRST }, FIRST],
      ['one the token does not name, though its user has it', { body: THIRD }, THIRD],
      ['none', {}, FIRST],
      ['something that is no id', { query: { a: SECOND }, body: 7 }, FIRST],
    ])('naming %s is a 403 that says which', async (_what, named, said) => {
      const { req, err } = await naming(named);
      expect(err).toMatchObject({ statusCode: 403, messageKey: { key: 'error.FORBIDDEN.entity_not_accessible' } });
      expect(err?.message).toContain(`"${said}"`);
      expect(req.entityId).toBeUndefined();
    });

    it('two different ones are refused as everywhere else, and a header still decides', async () => {
      const { err } = await naming({ query: SECOND, body: FIRST });
      expect(err).toMatchObject({ statusCode: 422, messageKey: { key: 'error.VALIDATION_ERROR.entity.several_named' } });
      expect((await naming({ query: SECOND }, FIRST)).err?.statusCode).toBe(403);
    });

    it('an id in capitals names the same entity, and two spellings of it are one', async () => {
      const upper = SPELLED.toUpperCase();
      list(SPELLED);
      const asked = { authorization: `Bearer ${token({ iat: now(), exp: now() + 300 }, { entities: [FIRST, upper] })}` };
      const req = { headers: asked, query: { entity_id: upper }, body: { entity_id: SPELLED } } as unknown as Request;
      const err = await new Promise<unknown>((resolve) => { authenticate(req, {} as Response, (e?: unknown) => resolve(e)); });
      expect(err).toBeUndefined();
      expect(req.entityId).toBe(SPELLED);
    });
  });

  it('with its first one reachable, what the query names is left to the route', async () => {
    list(FIRST, SECOND);
    const req = { headers: { authorization: `Bearer ${token({ iat: now(), exp: now() + 300 }, { entities: [FIRST, SECOND] })}` }, query: { entity_id: SECOND } } as unknown as Request;
    await new Promise<void>((resolve) => { authenticate(req, {} as Response, () => resolve()); });
    expect(req.entityId).toBe(FIRST);
  });

  it('never grow with what the user has and the token does not name', async () => {
    list(FIRST, SECOND);
    expect((await asked([FIRST])).req.user?.entities).toEqual([FIRST]);
    const { key, err } = await asked([FIRST], SECOND);
    expect(key).toBe('error.FORBIDDEN.entity_not_accessible');
    // Giving the access again would not change the token, so the refusal says where to look.
    expect(err?.statusCode).toBe(403);
    expect(err?.message).toContain('check which entities the token names');
    expect(ES['error.FORBIDDEN.entity_not_accessible']).toContain('revisa qué entidades nombra el token');
  });

  it('are compared ignoring case, whichever of the token, the list and the header is in capitals', async () => {
    const upper = SPELLED.toUpperCase();
    for (const [stored, named, header] of [[SPELLED, upper, SPELLED], [upper, SPELLED, upper], [upper, upper, SPELLED], [upper, upper, undefined]] as const) {
      list(stored);
      const { req, err } = await asked([named], header);
      expect(err).toBeUndefined();
      expect([req.user?.entities, req.entityId]).toEqual([[SPELLED], SPELLED]);
    }
  });

  it('when its user has others, none left is a 403 that says which ones the token names', async () => {
    list(THIRD);
    const { err, key } = await asked([FIRST, SECOND]);
    expect(key).toBe('error.FORBIDDEN.entity_not_accessible');
    expect(err?.message).toContain(`"${FIRST}, ${SECOND}"`);
  });

  it.each([[[]], [null]])('when its user has none (%j), it is a 403 that names the command', async (none) => {
    lookup.rows = [{ is_active: true, accessible_entities: none }];
    for (const entities of [[FIRST], [], undefined]) {
      const { err, key } = await asked(entities);
      expect(key).toBe('error.FORBIDDEN.no_entity_granted');
      expect(err?.message).toContain('mnemosine user access add ana@example.test');
    }
  });

  it.each([[[]], [undefined], ['all']])('a token that names none (%j) is a 403, whatever its user has', async (entities) => {
    list(FIRST);
    expect((await asked(entities)).key).toBe('error.FORBIDDEN.token_names_no_entity');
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
