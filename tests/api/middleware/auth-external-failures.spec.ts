import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

type PrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

// ============================================================
// W0 · authenticate answers 401 only when the TOKEN is refused.
//
// The web gateway destroys a browser session on an upstream 401
// (src/gateway/proxy.ts), so a 401 the API gives for an outage signs every
// browser out. This spec runs the real authenticate and the real error
// handler over an RS256 IdP served through a stubbed global fetch (the path
// verifyExternal takes in the server, with no fetch injected) and a mocked
// database, and holds the three answers apart: a refused token is 401, an IdP
// whose discovery or keys cannot be read is 502, a database error is 500.
// ============================================================

const db = vi.hoisted(() => ({
  query: undefined as undefined | ((text: string, params: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>),
  firstSignIn: undefined as undefined | ((text: string, params: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>),
}));

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn((text: string, params: unknown[] = []) => {
    if (!db.query) throw new Error('no query expected');
    return db.query(text, params);
  }),
  withTransaction: vi.fn((fn: (client: unknown) => Promise<unknown>) => {
    if (!db.firstSignIn) throw new Error('no transaction expected');
    return fn({ query: db.firstSignIn });
  }),
}));

import { authenticate } from '../../../src/api/rest/middleware/auth.js';
import { errorHandler } from '../../../src/api/rest/middleware/error-handler.js';
import { resetOidcCaches } from '../../../src/auth/oidc.js';
import { config } from '../../../src/config/index.js';
import { AppError } from '../../../src/utils/errors.js';

const ISSUER = 'https://idp.auth-failures.test';
const AUDIENCE = 'https://api.auth-failures.test';
const ENTITY = '11111111-1111-4111-8111-111111111111';

const saved = {
  issuer: config.auth.issuer,
  audience: config.auth.audience,
  tenantId: config.auth.tenantId,
  provider: config.auth.provider,
  trustedEmailIssuer: config.auth.trustedEmailIssuer,
  clientId: config.auth.clientId,
};
let privateKey: PrivateKey;
let otherKey: PrivateKey;
let jwk: JWK;

type Route = (url: string) => Promise<globalThis.Response>;
let discoveryRoute: Route;
let jwksRoute: Route;

const ok = (body: unknown): Promise<globalThis.Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  // config is declared readonly; the object itself is plain, and afterAll puts it back.
  Object.assign(config.auth, { issuer: ISSUER, audience: AUDIENCE, tenantId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f' });
});

afterAll(() => {
  Object.assign(config.auth, saved);
});

beforeEach(() => {
  resetOidcCaches();
  discoveryRoute = () =>
    ok({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
    });
  jwksRoute = () => ok({ keys: [jwk] });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | globalThis.Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) return discoveryRoute(url);
      if (url.endsWith('/jwks')) return jwksRoute(url);
      return Promise.resolve(new Response('no', { status: 404 }));
    })
  );
  db.query = activeUser();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.query = undefined;
});

function sign(claims: Record<string, unknown> = { sub: 'user-1', email: 'ana@example.test' }, opts: { key?: PrivateKey; exp?: string; aud?: string } = {}): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience(opts.aud ?? AUDIENCE)
    .setExpirationTime(opts.exp ?? '10m')
    .sign(opts.key ?? privateKey);
}

function userRow(over: Record<string, unknown> = {}) {
  return {
    id: 'u-1',
    tenant_id: config.auth.tenantId,
    email: 'ana@example.test',
    roles: ['viewer'],
    permissions: ['accounts:read'],
    accessible_entities: [ENTITY],
    is_active: true,
    identity_id: 'i-1',
    ...over,
  };
}

/** The identity lookup finds `row`; the login update and the session insert succeed. */
function activeUser(row: Record<string, unknown> = userRow()) {
  return (text: string) =>
    Promise.resolve(/FROM identities/.test(text) ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 1 });
}

/** Runs authenticate and, when it fails, the API's error handler: the status and code a client would get. */
async function answer(token: string): Promise<{ status: number; code?: string }> {
  const req = { headers: { authorization: `Bearer ${token}` } } as unknown as Request;
  const err = await new Promise<unknown>((resolve) => {
    authenticate(req, {} as Response, (e?: unknown) => resolve(e));
  });
  if (err === undefined) return { status: 200 };
  let status = 0;
  let body: { errors: Array<{ code: string }> } | undefined;
  const res = {
    // Express always gives a response its `locals`; the error handler reads the
    // negotiated locale from there (I9 · #248).
    locals: {} as Record<string, unknown>,
    // What it sets when the message was written by key.
    setHeader: () => res,
    vary: () => res,
    status(s: number) {
      status = s;
      return res;
    },
    json(b: typeof body) {
      body = b;
      return res;
    },
  } as unknown as Response;
  errorHandler(err as Error, req, res, () => undefined);
  return { status, code: body?.errors[0]?.code };
}

describe('authenticate with an IdP token', () => {
  it('accepts a valid token for an active user with entities', async () => {
    expect(await answer(await sign())).toEqual({ status: 200 });
  });

  // MNE-001-1403 · the list of the user is JSON and keeps the case it was written with.
  it('takes an entity by its id in either case, whichever the stored list holds', async () => {
    const id = 'aaaaaaaa-1111-4111-8111-111111111111';
    for (const stored of [id, id.toUpperCase()]) {
      db.query = activeUser(userRow({ accessible_entities: [stored] }));
      for (const header of [undefined, id, id.toUpperCase()]) {
        const req = { headers: { authorization: `Bearer ${await sign()}`, 'x-entity-id': header } } as unknown as Request;
        const err = await new Promise<unknown>((resolve) => { authenticate(req, {} as Response, (e?: unknown) => resolve(e)); });
        expect([err, req.entityId]).toEqual([undefined, id]);
      }
    }
  });
});

describe('a refused token is 401', () => {
  it('expired', async () => {
    expect(await answer(await sign(undefined, { exp: '-1m' }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('signed by another key', async () => {
    expect(await answer(await sign(undefined, { key: otherKey }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('for another audience', async () => {
    expect(await answer(await sign(undefined, { aud: 'https://other.test' }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('without sub', async () => {
    expect(await answer(await sign({ email: 'ana@example.test' }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('for a deactivated account', async () => {
    db.query = activeUser(userRow({ is_active: false }));
    expect(await answer(await sign())).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('on a first login whose token carries no email', async () => {
    db.query = () => Promise.resolve({ rows: [], rowCount: 0 });
    expect(await answer(await sign({ sub: 'new-user' }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('while a user with no granted entity stays 403', async () => {
    db.query = activeUser(userRow({ accessible_entities: [] }));
    expect(await answer(await sign())).toEqual({ status: 403, code: 'FORBIDDEN' });
  });
});

// ============================================================
// A FIRST SIGN-IN LINKS ONLY A VERIFIED EMAIL, AND ONLY TO AN ACTIVE USER.
//
// The email of the token meets a user the installation already has. The link
// is a row of `identities`, so what each case watches is whether that row is
// written.
// ============================================================

describe('a first sign-in whose email belongs to an existing user', () => {
  let statements: string[];

  function existing(row: Record<string, unknown> = {}): void {
    statements = [];
    db.query = (text) => {
      statements.push(text);
      return Promise.resolve({ rows: [], rowCount: /FROM identities/.test(text) ? 0 : 1 });
    };
    db.firstSignIn = (text) => {
      statements.push(text);
      return Promise.resolve(/FROM users/.test(text) ? { rows: [userRow(row)], rowCount: 1 } : { rows: [], rowCount: 1 });
    };
  }
  const linked = (): boolean => statements.some((s) => /INSERT INTO identities/.test(s));
  const token = (claims: Record<string, unknown> = {}) => sign({ sub: 'first-time', email: 'ana@example.test', ...claims });

  beforeEach(() => existing());
  afterEach(() => {
    db.firstSignIn = undefined;
    Object.assign(config.auth, { trustedEmailIssuer: saved.trustedEmailIssuer });
  });

  it('links a verified email', async () => {
    expect(await answer(await token({ email_verified: true }))).toEqual({ status: 200 });
    expect(linked()).toBe(true);
  });

  it.each([
    ['the provider says it is not verified', { email_verified: false }],
    ['the provider says nothing about it', {}],
    ['the claim is not a boolean', { email_verified: 'true' }],
  ])('is 403 and links nothing when %s', async (_case, claims) => {
    expect(await answer(await token(claims))).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(linked()).toBe(false);
  });

  it('the refusal says what the administrator does, in both languages', async () => {
    const req = { headers: { authorization: `Bearer ${await token()}` } } as unknown as Request;
    const err = await new Promise<unknown>((resolve) => authenticate(req, {} as Response, resolve));
    expect(err).toBeInstanceOf(AppError);
    for (const language of ['en', 'es'] as const) {
      const text = (err as AppError).localized(language);
      expect(text).toContain('ana@example.test');
      expect(text).toContain(`AUTH_OIDC_TRUSTED_EMAIL_ISSUER=${ISSUER}`);
    }
  });

  it('links an email the trusted issuer sends without the claim, with or without the final slash', async () => {
    for (const trustedEmailIssuer of [ISSUER, `${ISSUER}/`]) {
      existing();
      Object.assign(config.auth, { trustedEmailIssuer });
      expect(await answer(await token())).toEqual({ status: 200 });
      expect(linked()).toBe(true);
    }
  });

  it('refuses an explicit false from the trusted issuer, and silence from any other', async () => {
    Object.assign(config.auth, { trustedEmailIssuer: ISSUER });
    expect((await answer(await token({ email_verified: false }))).status).toBe(403);
    Object.assign(config.auth, { trustedEmailIssuer: 'https://other-idp.test' });
    expect((await answer(await token())).status).toBe(403);
    expect(linked()).toBe(false);
  });

  it('is 401 and links nothing when that user is deactivated, verified email or not', async () => {
    existing({ is_active: false });
    expect(await answer(await token({ email_verified: true }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
    expect(linked()).toBe(false);
  });

  it('someone nobody created is still created without access, verified email or not', async () => {
    db.firstSignIn = (text) => {
      statements.push(text);
      return Promise.resolve(
        /INSERT INTO users/.test(text) ? { rows: [userRow({ accessible_entities: [] })], rowCount: 1 } : { rows: [], rowCount: 1 }
      );
    };
    expect(await answer(await token())).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(statements.some((s) => /INSERT INTO users/.test(s))).toBe(true);
    expect(linked()).toBe(true);
  });

  it('an identity already linked signs in whatever its token says of the email', async () => {
    db.query = activeUser();
    expect(await answer(await token({ email_verified: false }))).toEqual({ status: 200 });
    expect(await answer(await token())).toEqual({ status: 200 });
  });
});

describe('an IdP that cannot be read is 502, never 401', () => {
  it('discovery answers an HTTP error', async () => {
    discoveryRoute = () => Promise.resolve(new Response('down', { status: 503 }));
    expect(await answer(await sign())).toEqual({ status: 502, code: 'EXTERNAL_SERVICE_FAILED' });
  });

  it('discovery is unreachable', async () => {
    discoveryRoute = () => Promise.reject(new TypeError('fetch failed'));
    expect(await answer(await sign())).toEqual({ status: 502, code: 'EXTERNAL_SERVICE_FAILED' });
  });

  it('the JWKS answers an HTTP error', async () => {
    jwksRoute = () => Promise.resolve(new Response('down', { status: 500 }));
    expect(await answer(await sign())).toEqual({ status: 502, code: 'EXTERNAL_SERVICE_FAILED' });
  });

  it('the JWKS times out', async () => {
    jwksRoute = () => Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    expect(await answer(await sign())).toEqual({ status: 502, code: 'EXTERNAL_SERVICE_FAILED' });
  });
});

// ============================================================
// MNE-001-104 (#369) · AUTH_OIDC_PROVIDER=cognito. A Cognito access token
// carries no aud: it names its app client in client_id and says what it is in
// token_use. Every other provider keeps aud, exactly as above.
// ============================================================

const CLI_CLIENT = 'cli-app-client';
const PLATFORM_CLIENT = 'platform-app-client';

function signCognito(claims: Record<string, unknown> = {}, iss = ISSUER): Promise<string> {
  return new SignJWT({ sub: 'user-1', token_use: 'access', client_id: PLATFORM_CLIENT, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(iss)
    .setExpirationTime('10m')
    .sign(privateKey);
}

describe('with AUTH_OIDC_PROVIDER=cognito', () => {
  beforeEach(() => {
    Object.assign(config.auth, { provider: 'cognito', clientId: `${CLI_CLIENT},${PLATFORM_CLIENT}`, audience: '' });
  });
  afterEach(() => {
    Object.assign(config.auth, { provider: saved.provider, clientId: saved.clientId, audience: AUDIENCE });
  });

  it('accepts an access token from a listed app client, with no audience configured', async () => {
    expect(await answer(await signCognito())).toEqual({ status: 200 });
  });

  it('refuses a Cognito ID token with 401', async () => {
    expect(await answer(await signCognito({ token_use: 'id', aud: PLATFORM_CLIENT }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('refuses an access token issued to another app client with 401', async () => {
    expect(await answer(await signCognito({ client_id: 'another-app-client' }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('refuses a token from another issuer with 401', async () => {
    const foreign = await signCognito({}, 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_OTHER');
    expect(await answer(foreign)).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });
});

describe('any other provider keeps requiring aud', () => {
  for (const provider of ['oidc', 'generic']) {
    it(`with AUTH_OIDC_PROVIDER=${provider}, a Cognito access token without aud is 401`, async () => {
      Object.assign(config.auth, { provider, clientId: PLATFORM_CLIENT });
      try {
        expect(await answer(await signCognito())).toEqual({ status: 401, code: 'UNAUTHORIZED' });
      } finally {
        Object.assign(config.auth, { provider: saved.provider, clientId: saved.clientId });
      }
    });
  }
});

describe('a database error is 500, never 401', () => {
  it('the identity lookup throws', async () => {
    db.query = () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
    expect(await answer(await sign())).toEqual({ status: 500, code: 'INTERNAL_SERVER_ERROR' });
  });

  it('the session insert throws after the user was found', async () => {
    db.query = (text: string) =>
      /INSERT INTO sessions/.test(text) ? Promise.reject(new Error('terminating connection')) : activeUser()(text);
    expect(await answer(await sign())).toEqual({ status: 500, code: 'INTERNAL_SERVER_ERROR' });
  });
});
