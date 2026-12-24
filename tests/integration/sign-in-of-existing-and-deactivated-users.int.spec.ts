import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { authenticate } from '../../src/api/rest/middleware/auth.js';
import { AccountDeactivatedError, resolveIdentity } from '../../src/auth/provisioning.js';
import { archiveUser, createUser } from '../../src/services/user/user-service.js';
import { config } from '../../src/config/index.js';
import { AppError } from '../../src/utils/errors.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// WHO SIGNS IN AS AN EXISTING USER, AND WHEN IT STOPS.
//
// Against Postgres: a first sign-in links only a verified email of an active
// user, a refusal leaves no identity behind, and archiving a user closes both
// ways into /v1, the provider's token and the local one, at the next request.
// ============================================================

const ISSUER = 'https://idp.sign-in.test';
let f: Fixture;

beforeAll(async () => {
  f = await crearInquilino('Sign-in');
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

/** A user made with `user create`, as an administrator does, and given the entity. */
async function person(): Promise<{ id: string; email: string }> {
  const { id, email } = await createUser({
    tenantId: f.tenantId,
    operatorId: f.userId,
    email: `p-${randomUUID().slice(0, 8)}@example.test`,
    role: 'viewer',
    password: 'a-long-enough-Passw0rd',
  });
  await query('UPDATE users SET accessible_entities = $2::jsonb WHERE id = $1', [id, JSON.stringify([f.entityId])]);
  return { id, email };
}

const signIn = (email: string, subject: string, emailVerified: boolean | undefined, trustedEmailIssuer = '') =>
  resolveIdentity(
    { issuer: ISSUER, subject, email, emailVerified, groups: [], expiresAt: Date.now() + 600_000 },
    { provider: 'sign-in-spec', defaultTenantId: f.tenantId, trustedEmailIssuer }
  );

const identitiesOf = async (userId: string): Promise<number> =>
  (await query<{ n: number }>('SELECT count(*)::int AS n FROM identities WHERE user_id = $1', [userId])).rows[0].n;

/** What the real authenticate says to a local token of this user in this tenant. */
function local(userId: string, tenantId = f.tenantId): Promise<unknown> {
  const token = jwt.sign(
    { user_id: userId, tenant_id: tenantId, email: 'x@example.test', roles: [], permissions: [], entities: [f.entityId], session_id: 's' },
    config.jwt.secret,
    { algorithm: 'HS256', expiresIn: '5m' }
  );
  const req = { headers: { authorization: `Bearer ${token}` } } as unknown as Request;
  return new Promise((resolve) => {
    authenticate(req, {} as Response, (err?: unknown) => resolve(err));
  });
}

describe('a first sign-in with the email of an existing user', () => {
  it('links a verified email, and the linked identity keeps signing in whatever the token says later', async () => {
    const user = await person();
    expect((await signIn(user.email, 'verified-1', true)).user_id).toBe(user.id);
    expect((await signIn(user.email, 'verified-1', undefined)).user_id).toBe(user.id);
    expect((await signIn('renamed@example.test', 'verified-1', false)).user_id).toBe(user.id);
    expect(await identitiesOf(user.id)).toBe(1);
  });

  it('refuses an email nobody verified and writes no identity, until the issuer is declared trusted', async () => {
    const user = await person();
    for (const verified of [false, undefined]) {
      const refused = await signIn(user.email, 'unverified-1', verified).catch((e: unknown) => e);
      expect((refused as AppError).messageKey?.key).toBe('error.FORBIDDEN.identity_email_not_verified');
    }
    expect(await identitiesOf(user.id)).toBe(0);

    expect((await signIn(user.email, 'unverified-1', undefined, ISSUER)).user_id).toBe(user.id);
    expect(await identitiesOf(user.id)).toBe(1);
  });

  it('refuses a deactivated user every time and writes no identity', async () => {
    const user = await person();
    await archiveUser({ tenantId: f.tenantId, operatorId: f.userId, email: user.email, reason: 'left the firm' });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(signIn(user.email, 'archived-1', true)).rejects.toBeInstanceOf(AccountDeactivatedError);
    }
    expect(await identitiesOf(user.id)).toBe(0);
  });
});

describe('archiving a user closes its access at the next request', () => {
  it('with a token of the provider and with a local one', async () => {
    const user = await person();
    await signIn(user.email, 'active-1', true);
    expect(await local(user.id)).toBeUndefined();

    await archiveUser({ tenantId: f.tenantId, operatorId: f.userId, email: user.email, reason: 'left the firm' });

    await expect(signIn(user.email, 'active-1', true)).rejects.toBeInstanceOf(AccountDeactivatedError);
    expect(((await local(user.id)) as AppError).statusCode).toBe(401);
  });

  it('a local token whose user is of another tenant, or of none, is 401', async () => {
    const user = await person();
    expect(((await local(user.id, randomUUID())) as AppError).statusCode).toBe(401);
    expect(((await local(randomUUID())) as AppError).statusCode).toBe(401);
  });
});
