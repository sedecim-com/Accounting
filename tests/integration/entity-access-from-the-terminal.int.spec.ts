import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { closeDatabase, query, withTransaction } from '../../src/database/connection.js';
import { config } from '../../src/config/index.js';
import { bootstrap } from '../../src/index.js';
import { authenticate } from '../../src/api/rest/middleware/auth.js';
import { resolveIdentity } from '../../src/auth/provisioning.js';
import { AppError } from '../../src/utils/errors.js';
import { logger } from '../../src/utils/logger.js';
import { assertEntityAdministrator } from '../../src/services/accounting/account-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { archiveUser, createUser, listUsers } from '../../src/services/user/user-service.js';
import { changeEntityAccess, showUser, type EntityAccessChange } from '../../src/services/user/entity-access.js';
import { accessLines } from '../../src/cli/user-command.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1403 (#1306) · `mnemosine user access add | remove`, AGAINST
// POSTGRES AND THROUGH THE REAL BINARY
//
// A firm with two entities, Alfa and Beta, and another firm with one. Two
// people: the owner, who has users:manage, and Ana, just created. Nobody
// starts with an entity, as every door that creates a person leaves them.
//
// The hand case, on Alfa (May 2026): taxed acts 100 000.00 and exempt acts
// 100 000.00, so the proportion is 100 000 / 200 000 = 0.50. An expense of
// 10 000.00 pays 10 000.00 × 16 % = 1 600.00 of VAT:
//   nobody states its destination    1 600.00 × 0.50 =   800.00 credited
//   used only for the taxed acts     whole           = 1 600.00 (LIVA art. 5o.
//                                    fr. V inc. a)
// ============================================================

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'src', 'cli', 'mnemosine.ts');
const SECRET = 'a-long-enough-Passw0rd';

let alfa: Fixture;
let beta: Fixture;
let other: Fixture;
let owner: { id: string; email: string };
let ana: { id: string; email: string };
let home: string;

const emailOf = async (id: string): Promise<string> =>
  (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [id])).rows[0].email;
const listOf = async (id: string): Promise<string[]> =>
  (await query<{ e: string[] }>('SELECT accessible_entities AS e FROM users WHERE id = $1', [id])).rows[0].e;
const setList = (id: string, entities: string[]) =>
  query('UPDATE users SET accessible_entities = $2::jsonb WHERE id = $1', [id, JSON.stringify(entities)]);
/** The spellings of an id that Postgres reads as the same UUID. */
const spellings = (id: string): string[] => [
  id, id.toUpperCase(), `{${id}}`, id.replaceAll('-', ''), `{${id.replaceAll('-', '').toUpperCase()}}`, id.replaceAll('-', '').replace(/(.{4})(?=.)/g, '$1-'),
];
const trail = async (id: string) =>
  (
    await query<{ user_id: string; action: string; old_values: unknown; new_values: unknown; reason: string }>(
      `SELECT user_id, action, old_values, new_values, reason FROM audit_log
        WHERE entity_type = 'users' AND entity_id = $1 AND new_values ? 'accessible_entities' ORDER BY "timestamp"`,
      [id]
    )
  ).rows;

function mnemosine(...args: string[]) {
  const r = spawnSync('npx', ['tsx', CLI, ...args, '-t', alfa.tenantId], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 180_000,
    input: `${SECRET}\n`,
    env: { ...process.env, HOME: home, NO_COLOR: '1', MNEMOSINE_LOCALE: 'en-US' },
  });
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

const change = (over: Partial<EntityAccessChange> = {}) =>
  changeEntityAccess({
    tenantId: alfa.tenantId,
    actorId: owner.id,
    email: ana.email,
    action: 'add',
    entities: [alfa.entityId],
    reason: 'keeps its books',
    ...over,
  });

const refusal = async (attempt: Promise<unknown>): Promise<AppError> => {
  const e = await attempt.then(() => undefined, (err: unknown) => err);
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
};

/** A local token of Ana that names `entities`, or carries no such claim. */
const tokenOf = (entities?: string[]): string =>
  jwt.sign(
    { user_id: ana.id, tenant_id: alfa.tenantId, email: ana.email, roles: [], permissions: ['*'], ...(entities && { entities }), session_id: 's' },
    config.jwt.secret,
    { algorithm: 'HS256', expiresIn: '5m' }
  );

/** The real authenticate with that token: the request, or its error. */
async function request(entities?: string[], header?: string): Promise<{ entityId?: string; error?: AppError }> {
  const req = { headers: { authorization: `Bearer ${tokenOf(entities)}`, ...(header ? { 'x-entity-id': header } : {}) } } as unknown as Request;
  const error = await new Promise<unknown>((resolve) => authenticate(req, {} as Response, (e?: unknown) => resolve(e)));
  return { entityId: req.entityId, error: error as AppError | undefined };
}

const signIn = () =>
  resolveIdentity(
    { issuer: 'https://idp.access.test', subject: `s-${ana.id}`, email: ana.email, emailVerified: true, groups: [], expiresAt: Date.now() + 600_000 },
    { provider: 'access-spec', defaultTenantId: alfa.tenantId, trustedEmailIssuer: '' }
  );

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne1403-'));
  other = await crearInquilino('Gamma Ajena');
  alfa = await crearInquilino('Alfa Servicios');
  beta = await crearEntidadHermana(alfa, 'Beta Servicios');
  owner = { id: alfa.userId, email: await emailOf(alfa.userId) };
}, 180_000);

beforeEach(async () => {
  await setList(owner.id, []);
  ana = await createUser({
    tenantId: alfa.tenantId, email: `ana-${randomUUID().slice(0, 8)}@example.test`, role: 'admin', password: SECRET,
  });
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('an administrator gives a person entities of the firm', () => {
  it('gives those and only those, and the trail says who, to whom, which, why, before and after', async () => {
    const r = await change({ entities: ['beta serv'] });
    expect(r).toMatchObject({ changed: true, lacksPermissions: false, before: [] });
    expect(r.after.map((e) => e.name)).toEqual(['Beta Servicios']);
    expect(await listOf(ana.id)).toEqual([beta.entityId]);
    expect(await trail(ana.id)).toEqual([
      {
        user_id: owner.id,
        action: 'update',
        old_values: { accessible_entities: [] },
        new_values: {
          accessible_entities: [beta.entityId],
          email: ana.email,
          granted: [{ id: beta.entityId, name: 'Beta Servicios' }],
        },
        reason: 'keeps its books',
      },
    ]);
  });

  it('--all-entities gives every active one of the firm and none of another, to oneself too', async () => {
    await change({ email: owner.email, entities: 'all' });
    expect(await listOf(owner.id)).toEqual([alfa.entityId, beta.entityId]);
  });

  it('repeating it changes nothing and leaves no audit row', async () => {
    await change();
    const again = await change({ entities: 'all', action: 'remove', email: ana.email, dryRun: true });
    expect(again.changed).toBe(true);
    expect(await change()).toMatchObject({ changed: false });
    expect(await trail(ana.id)).toHaveLength(1);
    expect(await listOf(ana.id)).toEqual([alfa.entityId]);
  });

  it('an id another tool stored in capitals is the same entity: giving it again stores the canonical id in its place, once, and says so', async () => {
    const [a, b] = [alfa.entityId, beta.entityId];
    const stored = [a.toUpperCase()];
    await setList(ana.id, stored);
    await withTransaction((client) => assertEntityAdministrator(client, ana.id, a, '1130'));
    expect(await change({ dryRun: true })).toMatchObject({ changed: true, respelled: [{ id: a }] });
    expect(await listOf(ana.id)).toEqual(stored);
    expect(await trail(ana.id)).toEqual([]);

    const again = await change({ reason: 'the approval looks for its id' });
    expect(again).toMatchObject({ changed: true, entities: [{ id: a }], respelled: [{ id: a }] });
    expect(accessLines('add', again, false)[0]).toContain('already had access to Alfa Servicios');
    expect(await listOf(ana.id)).toEqual([a]);
    expect(await trail(ana.id)).toEqual([
      {
        user_id: owner.id, action: 'update', old_values: { accessible_entities: stored },
        new_values: { accessible_entities: [a], email: ana.email, granted: [], respelled: [{ id: a, name: 'Alfa Servicios' }] },
        reason: 'the approval looks for its id',
      },
    ]);
    expect(await change()).toMatchObject({ changed: false, respelled: [] });
    expect(await trail(ana.id)).toHaveLength(1);

    // With one the person does not have: each is told apart, and what was not named stays as it was.
    await setList(ana.id, [other.entityId.toUpperCase(), b.toUpperCase()]);
    const mixed = await change({ entities: 'all' });
    expect(mixed.respelled.map((e) => e.id)).toEqual([b]);
    expect(await listOf(ana.id)).toEqual([other.entityId.toUpperCase(), b, a]);
    expect((await trail(ana.id)).at(-1)?.new_values).toMatchObject({ granted: [{ id: a }], respelled: [{ id: b }] });
    expect(await change({ entities: 'all' })).toMatchObject({ changed: false });
  });

  it('however another tool spelled a stored id, it is one entity to show, to count, to give again and to take away', async () => {
    const [a, b] = [spellings(alfa.entityId), spellings(beta.entityId)];
    const { rows } = await query<{ n: number }>('SELECT COUNT(DISTINCT x::uuid)::int AS n FROM unnest($1::text[]) x', [a]);
    expect(rows[0].n).toBe(1);
    const orphan = `{${other.entityId.toUpperCase()}}`;
    const counts = async () => {
      const [shown, listed] = [await showUser(alfa.tenantId, ana.email), await listUsers(alfa.tenantId)];
      return [shown.entities.length, listed.find((u) => u.id === ana.id)?.entities];
    };
    const lists = [[...a, ...b], ...a.map((id) => [id]), [b[4], orphan, a[2], other.entityId, a[3]], ['no id', orphan, 'no id', a[1]]];
    for (const stored of lists) {
      await setList(ana.id, stored);
      const written = (await trail(ana.id)).length;
      const of = [...new Set(stored.map((id) => (a.includes(id) ? a[0] : b.includes(id) ? b[0] : id === 'no id' ? id : other.entityId)))];
      const strays = ['no id', other.entityId];
      expect((await showUser(alfa.tenantId, ana.email)).entities.map((e) => [e.id, e.name === null])).toEqual(of.map((id) => [id, strays.includes(id)]));
      expect(await counts()).toEqual([of.length, of.length]);
      await withTransaction((client) => assertEntityAdministrator(client, ana.id, a[0], '1130'));
      expect((await request([a[0]], a[0])).entityId).toBe(a[0]);

      // Given again: its canonical id takes the place of its first spelling, unless it is there already; the rest stays.
      const respelled = !stored.includes(a[0]);
      const first = stored.findIndex((id) => a.includes(id));
      const then = respelled ? stored.flatMap((id, i) => (i === first ? [a[0]] : a.includes(id) ? [] : [id])) : stored;
      expect(await change()).toMatchObject({ changed: respelled });
      expect(await listOf(ana.id)).toEqual(then);
      expect(await change()).toMatchObject({ changed: false });
      expect(await trail(ana.id)).toHaveLength(written + (respelled ? 1 : 0));
      expect(await counts()).toEqual([of.length, of.length]);

      for (const list of [stored, then]) {
        await setList(ana.id, list);
        const before = (await trail(ana.id)).length;
        const gone = await change({ action: 'remove', entities: ['Alfa'] });
        expect(gone.entities.map((e) => e.id)).toEqual([a[0]]);
        expect(await listOf(ana.id)).toEqual(stored.filter((id) => !a.includes(id)));
        expect((await trail(ana.id)).slice(before)).toMatchObject([{ old_values: { accessible_entities: list }, new_values: { revoked: [{ id: a[0] }] } }]);
        expect((await request([a[0], b[0]], a[0])).error?.statusCode).toBe(403);
        expect(await counts()).toEqual([of.length - 1, of.length - 1]);
      }
      if (stored.includes(orphan)) {
        await change({ action: 'remove', entities: [other.entityId] });
        expect(await listOf(ana.id)).toEqual(stored.filter((id) => id === b[4] || id === 'no id'));
        expect(await counts()).toEqual([of.length - 2, of.length - 2]);
      }
      if (of.includes(b[0])) {
        await change({ action: 'remove', entities: ['Beta'] });
        expect(await counts()).toEqual([0, 0]);
      }
    }
  }, 120_000);

  // The column is jsonb with no shape of its own: a list some tool wrote as a text, or with something in it that is no id,
  // lets the person in through the API. So the terminal reads it, lists the firm, and can take the access away.
  it.each([
    ['a text with the JSON inside', (a: string, b: string) => JSON.stringify([a, b]), ['a', 'b']],
    ['a list that starts with a null', (a: string) => [null, a], ['a']],
    ['a text with both', (a: string) => JSON.stringify([null, 7, a]), ['a']],
    ['a text that is no JSON', () => 'Alfa', []],
  ] as const)('%s: the API and the terminal read the same entities, and what is taken away is gone for both', async (_, shape, names) => {
    const ids = { a: alfa.entityId, b: beta.entityId };
    const expected = names.map((n) => ids[n]);
    const stored: unknown = shape(ids.a, ids.b);
    const store = () => query('UPDATE users SET accessible_entities = $2::jsonb WHERE id = $1', [ana.id, JSON.stringify(stored)]);
    /** What stays when Alfa goes, kept in the form it had: a text stays a text, and what is no id stays too. */
    const without = (list: unknown): unknown =>
      typeof list === 'string' ? JSON.stringify(without(JSON.parse(list))) : (list as unknown[]).filter((x) => x !== ids.a);
    const token = [ids.a, ids.b];
    /** What each of the two entities answers with the token of both; and what the two commands of the terminal say. */
    const agree = async (these: readonly string[]) => {
      for (const id of token) expect((await request(token, id)).error?.statusCode, id).toBe(these.includes(id) ? undefined : 403);
      expect((await showUser(alfa.tenantId, ana.email)).entities.map((e) => e.id)).toEqual(these);
      const listed = await listUsers(alfa.tenantId);
      expect(listed.find((u) => u.id === ana.id)).toMatchObject({ entities: these.length, roles: ['admin'] });
      expect(listed.find((u) => u.id === owner.id)?.entities).toBe(0);
    };

    await store();
    await agree(expected);
    if (expected.length > 0) expect((await signIn()).entities).toEqual(expected);
    if (expected.length > 0) {
      const gone = await change({ action: 'remove', entities: ['Alfa'] });
      expect(gone.before.map((e) => e.id)).toEqual(expected);
      const left = expected.filter((id) => id !== ids.a);
      expect(await listOf(ana.id)).toEqual(without(stored));
      await agree(left);
      expect((await trail(ana.id)).at(-1)).toMatchObject({
        user_id: owner.id, reason: 'keeps its books',
        old_values: { accessible_entities: stored }, new_values: { accessible_entities: without(stored), revoked: [{ id: ids.a }] },
      });

      await store();
      await change({ action: 'remove', entities: 'all' });
      expect(await listOf(ana.id)).toEqual([]);
      await agree([]);
    }

    // Given again, all of them named, it is stored as a list, which is what the other readers of the column compare with.
    // What is no list is emptied first (mne-001-1403-stored-forms.int.spec.ts has every form and every reader).
    await store();
    if (names.length === 0) {
      expect((await refusal(change())).messageKey?.key).toBe('user.access.list_unreadable');
      expect(await listOf(ana.id)).toEqual(stored);
      expect(await change({ action: 'remove', entities: 'all' })).toMatchObject({ changed: true, emptied: true });
    }
    await change({ entities: names.length === 0 ? [ids.a] : expected });
    const items: unknown = Array.isArray(stored) ? stored : names.length === 0 ? [ids.a] : JSON.parse(stored as string);
    expect(await listOf(ana.id)).toEqual(items);
    await withTransaction((client) => assertEntityAdministrator(client, ana.id, ids.a, '1130'));
  });

  it('a role and permissions stored as a text answer as the API reads them, and give nothing more', async () => {
    const asText = (permissions: string[]) =>
      query('UPDATE users SET permissions = $2::jsonb, roles = $3::jsonb WHERE id = $1', [ana.id, JSON.stringify(JSON.stringify(permissions)), JSON.stringify('["admin"]')]);
    await asText(['users:manage']);
    expect(await showUser(alfa.tenantId, ana.email)).toMatchObject({ roles: ['admin'], permissions: ['users:manage'] });
    expect((await listUsers(alfa.tenantId)).find((u) => u.id === ana.id)?.roles).toEqual(['admin']);
    expect(await change({ actorId: ana.id, email: owner.email })).toMatchObject({ changed: true });
    // As a text, this one contains the words of the other.
    await asText(['users:manage_nothing']);
    expect((await refusal(change({ actorId: ana.id, email: owner.email, action: 'remove' }))).statusCode).toBe(403);
  });

  it('two administrators at the same time lose nothing', async () => {
    for (let round = 0; round < 5; round++) {
      await setList(ana.id, []);
      await Promise.all([change({ entities: [alfa.entityId] }), change({ entities: [beta.entityId], actorId: beta.userId })]);
      expect((await listOf(ana.id)).sort()).toEqual([alfa.entityId, beta.entityId].sort());
      await Promise.all([
        change({ action: 'remove', entities: [alfa.entityId] }),
        change({ action: 'remove', entities: [beta.entityId], actorId: beta.userId }),
      ]);
      expect(await listOf(ana.id)).toEqual([]);
    }
  }, 60_000);

  it('two administrators who change each other at the same time both finish', async () => {
    await setList(owner.id, [alfa.entityId]);
    for (let round = 0; round < 5; round++) {
      await setList(ana.id, []);
      await Promise.all([
        change({ entities: 'all' }),
        change({ entities: 'all', email: owner.email, actorId: ana.id, action: round % 2 ? 'add' : 'remove' }),
      ]);
      expect(await listOf(ana.id)).toEqual([alfa.entityId, beta.entityId]);
      expect(await listOf(owner.id)).toHaveLength(round % 2 ? 2 : 0);
    }
  }, 60_000);

  it('a change and the archive of the same person wait for each other, and none is lost to a deadlock', async () => {
    const make = (role: string) =>
      createUser({ tenantId: alfa.tenantId, email: `r-${randomUUID().slice(0, 8)}@example.test`, role, password: SECRET });
    // An owner acts, so archiving locks that row too; the person's id sorts first, the order that would cross.
    let [person, boss] = [await make('owner'), await make('owner')];
    if (person.id > boss.id) [person, boss] = [boss, person];
    const pause = () => new Promise((ok) => setTimeout(ok, 700));
    let given!: Promise<unknown>;
    let archived!: Promise<unknown>;
    await withTransaction(async (client) => {
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [person.id]);
      given = change({ email: person.email, actorId: boss.id }).catch((e: unknown) => e);
      await pause();
      archived = archiveUser({ tenantId: alfa.tenantId, email: person.email, reason: 'left the firm' }).catch((e: unknown) => e);
      await pause();
    });
    expect(await given).toMatchObject({ changed: true });
    expect(await archived).toMatchObject({ id: person.id });
    expect(await listOf(person.id)).toEqual([alfa.entityId]);
  }, 60_000);

  it('an archived entity by its exact id, and it says that it is archived', async () => {
    await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [beta.entityId]);
    try {
      const given = await change({ entities: [beta.entityId.toUpperCase()] });
      expect(given.after).toMatchObject([{ id: beta.entityId, is_active: false }]);
      expect(accessLines('add', given, false)[0]).toContain('Beta Servicios (XAXX010101000) (archived)');
      expect(await listOf(ana.id)).toEqual([beta.entityId]);
    } finally {
      await query('UPDATE legal_entities SET is_active = true WHERE id = $1', [beta.entityId]);
    }
  });

  it('a person born at a first sign-in, without role or permissions, is told apart', async () => {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash) VALUES ($1, 'Sso.Person@example.test', '') RETURNING id`,
      [alfa.tenantId]
    );
    expect(await change({ email: 'sso.person@example.test' })).toMatchObject({ changed: true, lacksPermissions: true });
    expect(await listOf(rows[0].id)).toEqual([alfa.entityId]);
  });
});

describe('what is refused, with nothing written', () => {
  const nothingWritten = async (): Promise<void> => {
    expect(await listOf(ana.id)).toEqual([]);
    expect(await trail(ana.id)).toEqual([]);
  };

  it('an entity of another firm reads exactly as one that does not exist, even next to a good one', async () => {
    for (const action of ['add', 'remove'] as const) {
      const unknown = randomUUID();
      const foreign = await refusal(change({ action, entities: [alfa.entityId, other.entityId] }));
      const missing = await refusal(change({ action, entities: [alfa.entityId, unknown] }));
      expect(foreign.messageKey?.key).toBe(`user.access.entity_not_found_${action}`);
      expect(/\bactive\b/.test(foreign.message)).toBe(action === 'add');
      expect(foreign.message.replace(other.entityId, '#')).toBe(missing.message.replace(unknown, '#'));
      expect((await refusal(change({ action, entities: ['Gamma Ajena'] }))).statusCode).toBe(404);
    }
    await nothingWritten();
  });

  it('an id that is no entity of the firm is never looked for in the names, and stops the rest of the call', async () => {
    const absent = randomUUID();
    const spellings = [absent, absent.toUpperCase(), `{${absent}}`, absent.replaceAll('-', '')];
    await query('UPDATE legal_entities SET name = $2 WHERE id = $1', [beta.entityId, `Beta ${spellings.join(' ')}`]);
    try {
      for (const action of ['add', 'remove'] as const) {
        const held = action === 'add' ? [] : [alfa.entityId, beta.entityId];
        await setList(ana.id, held);
        for (const ref of spellings) {
          for (const entities of [[ref], [alfa.entityId, ref]]) {
            expect((await refusal(change({ action, entities }))).messageKey?.key).toBe(`user.access.entity_not_found_${action}`);
          }
        }
        expect(await listOf(ana.id)).toEqual(held);
      }
      expect(await trail(ana.id)).toEqual([]);
      // Controls: the id of an entity names it in any spelling, and an orphan of the list goes by its own.
      await change({ action: 'remove', entities: [`{${beta.entityId.toUpperCase()}}`] });
      expect(await listOf(ana.id)).toEqual([alfa.entityId]);
      await setList(ana.id, [alfa.entityId, absent]);
      await change({ action: 'remove', entities: [absent.replaceAll('-', '')] });
      expect(await listOf(ana.id)).toEqual([alfa.entityId]);
    } finally {
      await query("UPDATE legal_entities SET name = 'Beta Servicios' WHERE id = $1", [beta.entityId]);
    }
  });

  it('a name that fits two entities, an empty one, a pattern and an archived entity', async () => {
    const twice = await refusal(change({ entities: ['Servicios'] }));
    expect(twice.messageKey?.key).toBe('user.access.entity_ambiguous');
    expect(twice.message).toContain(beta.entityId);
    expect((await refusal(change({ entities: [' '] }))).statusCode).toBe(404);
    expect((await refusal(change({ entities: ['%'] }))).statusCode).toBe(404);
    await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [beta.entityId]);
    try {
      // Archived, it is named by its id only (see «an archived entity» below).
      expect((await refusal(change({ entities: ['Beta'] }))).messageKey?.key).toBe('user.access.entity_not_found_add');
      expect((await change({ entities: ['XAXX010101000'], dryRun: true })).after.map((e) => e.id)).toEqual([alfa.entityId]);
      expect((await change({ entities: 'all', dryRun: true })).after.map((e) => e.id)).toEqual([alfa.entityId]);
    } finally {
      await query('UPDATE legal_entities SET is_active = true WHERE id = $1', [beta.entityId]);
    }
    await nothingWritten();
  });

  it('an archived person, a person of another firm, and a blank reason', async () => {
    expect((await refusal(change({ reason: '  ' }))).messageKey?.key).toBe('user.access.reason_required');
    expect((await refusal(change({ email: await emailOf(other.userId) }))).statusCode).toBe(404);
    await archiveUser({ tenantId: alfa.tenantId, email: ana.email, reason: 'left the firm' });
    for (const action of ['add', 'remove'] as const) {
      expect((await refusal(change({ action }))).messageKey?.key).toBe('user.access.archived');
    }
    await nothingWritten();
  });

  it('an actor without users:manage, of another firm, archived, a machine or the system, also for itself', async () => {
    const make = async (role: string) =>
      createUser({ tenantId: alfa.tenantId, email: `a-${randomUUID().slice(0, 8)}@example.test`, role, password: SECRET });
    const accountant = await make('contador');
    const machine = await make('owner');
    await query('UPDATE users SET is_service_account = true WHERE id = $1', [machine.id]);
    const gone = await make('owner');
    await archiveUser({ tenantId: alfa.tenantId, email: gone.email, reason: 'left the firm' });
    const system = (await query<{ id: string }>(
      `SELECT id FROM users WHERE tenant_id = $1 AND roles @> '["system"]'`, [alfa.tenantId]
    )).rows[0];

    for (const actorId of [accountant.id, machine.id, gone.id, system.id, other.userId, randomUUID()]) {
      const refused = await refusal(change({ actorId }));
      expect(refused.statusCode).toBe(403);
      expect(refused.message).toContain('users:manage');
    }
    expect((await refusal(change({ actorId: accountant.id, email: accountant.email }))).statusCode).toBe(403);
    expect(await listOf(accountant.id)).toEqual([]);
    await nothingWritten();
  });
});

describe('an administrator archived while the change waits', () => {
  it('signs nothing', async () => {
    const boss = await createUser({
      tenantId: alfa.tenantId, email: `boss-${randomUUID().slice(0, 8)}@example.test`, role: 'admin', password: SECRET,
    });
    let attempt!: Promise<AppError>;
    await withTransaction(async (client) => {
      await client.query('UPDATE users SET is_active = false WHERE id = $1', [boss.id]);
      attempt = refusal(change({ actorId: boss.id }));
      // Long enough for the change to reach the locked row, or to be over without having waited.
      await new Promise((ok) => setTimeout(ok, 1500));
    });
    expect((await attempt).message).toContain('users:manage');
    expect(await listOf(ana.id)).toEqual([]);
  }, 30_000);
});

describe('taking an entity away', () => {
  it('closes it at the next API request, with a token already issued and with the provider, and at the next act that asks for it', async () => {
    const act = () =>
      withTransaction((client) => assertEntityAdministrator(client, ana.id, alfa.entityId, '6300'));
    const token = [alfa.entityId, beta.entityId];

    expect((await refusal(signIn())).messageKey?.key).toBe('error.FORBIDDEN.no_entity_granted');
    expect((await request(token)).error?.messageKey?.key).toBe('error.FORBIDDEN.no_entity_granted');
    const before = await refusal(act());
    expect(before.messageKey?.key).toBe('error.FORBIDDEN.no_access_to_entity');
    expect(before.message).toContain(`mnemosine user access add ${ana.email} ${alfa.entityId}`);

    await change({ entities: 'all' });
    expect((await signIn()).entities).toEqual(token);
    expect(await request(token)).toEqual({ entityId: alfa.entityId, error: undefined });
    expect((await request(token, beta.entityId)).entityId).toBe(beta.entityId);
    await act();
    // With both given, a token that names Alfa alone does not reach Beta, and the refusal says where to look.
    const narrow = (await request([alfa.entityId], beta.entityId)).error;
    expect(narrow).toMatchObject({ statusCode: 403, messageKey: { key: 'error.FORBIDDEN.entity_not_accessible' } });
    expect(narrow?.message).toContain('check which entities the token names');

    const taken = await change({ action: 'remove', reason: 'moved to another client' });
    expect(taken.before[0].id).toBe(alfa.entityId);
    expect(taken.after.map((e) => e.id)).toEqual([beta.entityId]);
    expect((await signIn()).entities).toEqual([beta.entityId]);
    expect((await request(token, alfa.entityId)).error?.messageKey?.key).toBe('error.FORBIDDEN.entity_not_accessible');
    expect((await request(token, alfa.entityId)).error?.message).toContain('mnemosine user access add');
    // Without a header the request is of the token's first entity: refused, never moved to Beta.
    const moved = await request(token);
    expect(moved.error?.messageKey?.key).toBe('error.FORBIDDEN.entity_not_accessible');
    expect(moved.entityId).toBeUndefined();
    expect((await request(token, beta.entityId)).entityId).toBe(beta.entityId);
    expect((await request([alfa.entityId])).error?.messageKey?.key).toBe('error.FORBIDDEN.entity_not_accessible');
    for (const none of [[], undefined]) {
      expect((await request(none)).error?.messageKey?.key).toBe('error.FORBIDDEN.token_names_no_entity');
    }
    expect((await refusal(act())).messageKey?.key).toBe('error.FORBIDDEN.no_access_to_entity');
    expect((await trail(ana.id)).at(-1)).toMatchObject({
      user_id: owner.id,
      old_values: { accessible_entities: token },
      new_values: { accessible_entities: [beta.entityId], revoked: [{ id: alfa.entityId, name: 'Alfa Servicios' }] },
      reason: 'moved to another client',
    });
  });

  it('a write that names no entity is refused and writes nothing; one that names the other goes there', async () => {
    // The API as it is served, with every middleware and mount.
    const server = createServer(await bootstrap());
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
    const hire = async (entities: string[] | undefined, header?: string) => {
      const number = `E-${randomUUID().slice(0, 8)}`;
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/payroll/employees`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokenOf(entities)}`, 'content-type': 'application/json', ...(header && { 'x-entity-id': header }) },
        body: JSON.stringify({
          employee_number: number, first_name: 'Ana', last_name: 'Ruiz', country_code: 'MX', hire_date: '2026-01-05',
          rfc: 'RUAA900101AB1', curp: 'RUAA900101MDFZNN09', nss: '12345678901',
        }),
      });
      const { rows } = await query<{ entity_id: string }>('SELECT entity_id FROM employees WHERE employee_number = $1', [number]);
      return { status: r.status, wrote: rows.map((e) => e.entity_id) };
    };
    const token = [alfa.entityId, beta.entityId];
    try {
      await change({ entities: 'all' });
      expect(await hire(token)).toEqual({ status: 201, wrote: [alfa.entityId] });
      await change({ action: 'remove' });
      expect(await hire(token)).toEqual({ status: 403, wrote: [] });
      expect(await hire(token, beta.entityId)).toEqual({ status: 201, wrote: [beta.entityId] });
      for (const none of [[], undefined]) expect(await hire(none)).toEqual({ status: 403, wrote: [] });
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  }, 60_000);

  it('the accounts of the entity a request names are read and written, though the first of the token was taken away', async () => {
    const server = createServer(await bootstrap());
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
    const number = `9${randomUUID().replace(/\D/g, '').slice(0, 6)}`;
    const accounts = async (method: 'GET' | 'POST', where: { query?: string; body?: string } = {}) => {
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/accounts${where.query ? `?entity_id=${where.query}` : ''}`, {
        method,
        headers: { authorization: `Bearer ${tokenOf([alfa.entityId, beta.entityId])}`, 'content-type': 'application/json' },
        ...(method === 'POST' && {
          body: JSON.stringify({ entity_id: where.body, code: number, name: 'Named by its entity', account_type: 'expense', normal_balance: 'debit' }),
        }),
      });
      const { data } = (await r.json()) as { data?: { entity_id: string } | Array<{ entity_id: string }> };
      return { status: r.status, of: [...new Set((Array.isArray(data) ? data : data ? [data] : []).map((x) => x.entity_id))] };
    };
    const written = async () => (await query<{ entity_id: string }>('SELECT entity_id FROM accounts WHERE code = $1', [number])).rows.map((x) => x.entity_id);
    try {
      await change({ entities: ['beta serv'] });
      expect(await accounts('GET', { query: beta.entityId })).toEqual({ status: 200, of: [beta.entityId] });
      expect(await accounts('GET')).toEqual({ status: 403, of: [] });
      expect(await accounts('GET', { query: alfa.entityId })).toEqual({ status: 403, of: [] });
      expect(await accounts('POST', { body: alfa.entityId })).toEqual({ status: 403, of: [] });
      expect(await accounts('POST', { query: alfa.entityId, body: beta.entityId })).toEqual({ status: 422, of: [] });
      expect(await written()).toEqual([]);
      expect(await accounts('POST', { body: beta.entityId })).toEqual({ status: 201, of: [beta.entityId] });
      expect(await written()).toEqual([beta.entityId]);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  }, 60_000);

  it('the id that `user show` prints works in the header, the query string and the body, whatever the case the list and the token keep it in', async () => {
    const server = createServer(await bootstrap());
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
    const [a, b] = [alfa.entityId, beta.entityId];
    const accounts = async (entities: string[], where: { header?: string; query?: string; body?: string } = {}) => {
      const code = `8${randomUUID().replace(/\D/g, '').slice(0, 6)}`;
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/accounts${where.query ? `?entity_id=${where.query}` : ''}`, {
        method: where.body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${tokenOf(entities)}`, 'content-type': 'application/json', ...(where.header && { 'x-entity-id': where.header }) },
        ...(where.body && { body: JSON.stringify({ entity_id: where.body, code, name: 'By its shown id', account_type: 'expense', normal_balance: 'debit' }) }),
      });
      const { data } = (await r.json()) as { data?: { entity_id: string } | Array<{ entity_id: string }> };
      return { status: r.status, of: [...new Set((Array.isArray(data) ? data : data ? [data] : []).map((x) => x.entity_id))] };
    };
    const works = (id: string, method: 200 | 201 = 200) => ({ status: method, of: [id] });
    try {
      for (const stored of [b, b.toUpperCase()]) {
        await setList(ana.id, [stored]);
        const [shown] = (await showUser(alfa.tenantId, ana.email)).entities;
        expect(shown.id).toBe(b);
        // The provider's identity carries the list as it is stored.
        expect((await signIn()).entities).toEqual([stored]);
        for (const named of [b, b.toUpperCase()]) {
          expect(await accounts([named])).toEqual(works(b));
          for (const id of [shown.id, shown.id.toUpperCase()]) {
            expect(await accounts([named], { header: id })).toEqual(works(b));
            expect(await accounts([named], { query: id })).toEqual(works(b));
            expect(await accounts([named], { body: id })).toEqual(works(b, 201));
          }
          expect(await accounts([named], { header: shown.id, query: shown.id.toUpperCase() })).toEqual(works(b));
        }
        expect(await listOf(ana.id)).toEqual([stored]);
      }
      // The header is judged first: 403 when the token no longer reaches it, 422 when it does and the query names another.
      expect((await accounts([a, b], { header: a, query: b })).status).toBe(403);
      expect((await accounts([a, b], { header: b, query: a })).status).toBe(422);
      await setList(ana.id, []);
      for (const where of [{ header: b }, { query: b.toUpperCase() }, { body: b }]) expect((await accounts([b.toUpperCase()], where)).status).toBe(403);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  }, 120_000);

  it('what is logged of a request, from its route and when it ends, names the entity it worked on', async () => {
    const lines: Array<{ message: unknown; entity_id?: string; path?: string }> = [];
    const [transport] = logger.transports;
    const write = transport.log!.bind(transport);
    transport.log = (info, next) => { lines.push(info as (typeof lines)[number]); next(); };
    const server = createServer(await bootstrap());
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
    const [a, b] = [alfa.entityId, beta.entityId];
    const logged = async (query: string): Promise<Array<string | undefined>> => {
      lines.length = 0;
      const path = `/v1/accounts${query}`;
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers: { authorization: `Bearer ${tokenOf([a, b])}` } });
      expect(r.status).toBe(200);
      await r.arrayBuffer();
      const ends = () => lines.filter((l) => l.message === 'http_request' && l.path === path);
      for (let i = 0; i < 100 && ends().length === 0; i += 1) await new Promise((ok) => setTimeout(ok, 20));
      return ends().map((l) => l.entity_id);
    };
    try {
      for (const reached of [[a, b], [b]]) {
        await setList(ana.id, reached);
        const twice = `?entity_id=${b}&entity_id=${b.replaceAll('-', '').toUpperCase()}`;
        for (const query of [`?entity_id=${b}`, `?entity_id=${encodeURIComponent(`{${b}}`)}`, twice]) expect(await logged(query), query).toEqual([b]);
      }
      await setList(ana.id, [a, b]);
      expect(await logged('')).toEqual([a]);
    } finally {
      transport.log = write;
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  }, 240_000);

  it('the same entity named twice in the query string, or in any spelling in the body, is that entity for the route too', async () => {
    const server = createServer(await bootstrap());
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
    const [a, b] = [alfa.entityId, beta.entityId];
    const bare = b.replaceAll('-', '');
    const send = async (query: string[], body?: string) => {
      const code = `7${randomUUID().replace(/\D/g, '').slice(0, 6)}`;
      const asked = query.map((id) => `entity_id=${encodeURIComponent(id)}`).join('&');
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/accounts?${asked}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${tokenOf([a, b])}`, 'content-type': 'application/json' },
        ...(body && { body: JSON.stringify({ entity_id: body, code, name: 'By any spelling', account_type: 'expense', normal_balance: 'debit' }) }),
      });
      const { data } = (await r.json()) as { data?: { entity_id: string } | Array<{ entity_id: string }> };
      const wrote = (await under(code)).map((x) => x.entity_id);
      return { status: r.status, of: [...new Set((Array.isArray(data) ? data : data ? [data] : []).map((x) => x.entity_id))], wrote };
    };
    const under = async (code: string) => (await query<{ entity_id: string }>('SELECT entity_id FROM accounts WHERE code = $1', [code])).rows;
    try {
      // The first entity of the token, in force and taken away: the one named is the other.
      for (const reached of [[a, b], [b]]) {
        await setList(ana.id, reached);
        for (const repeated of [[b, b], [b, b.toUpperCase()], [`{${b}}`, bare]]) {
          expect(await send(repeated), repeated.join(' ')).toEqual({ status: 200, of: [b], wrote: [] });
        }
        for (const spelled of [b, b.toUpperCase(), bare, bare.toUpperCase(), `{${b}}`, `{${bare}}`]) {
          expect(await send([], spelled), spelled).toEqual({ status: 201, of: [b], wrote: [b] });
        }
        expect(await send([a, b])).toEqual({ status: 422, of: [], wrote: [] });
        expect(await send([a], b)).toEqual({ status: 422, of: [], wrote: [] });
        // Half a pair of braces spells no id.
        expect(await send([], `{${bare}`)).toEqual({ status: 403, of: [], wrote: [] });
      }
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  }, 240_000);

  it('an exact id of the list goes, though it is no entity of the firm', async () => {
    await setList(ana.id, [other.entityId, beta.entityId]);
    expect((await refusal(change({ action: 'remove', entities: [other.userId] }))).messageKey?.key).toBe('user.access.entity_not_found_remove');
    const gone = await change({ action: 'remove', entities: [other.entityId] });
    expect(gone.entities).toEqual([{ id: other.entityId, name: null, tax_id: null, is_active: false }]);
    expect(await listOf(ana.id)).toEqual([beta.entityId]);
  });

  it('works on an archived entity, and --all-entities also clears an id that is no entity of the firm', async () => {
    await setList(ana.id, [other.entityId, beta.entityId]);
    await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [beta.entityId]);
    try {
      expect((await showUser(alfa.tenantId, ana.email)).entities).toEqual([
        { id: other.entityId, name: null, tax_id: null, is_active: false },
        { id: beta.entityId, name: 'Beta Servicios', tax_id: 'XAXX010101000', is_active: false },
      ]);
      expect((await listUsers(alfa.tenantId)).find((u) => u.id === ana.id)?.entities).toBe(2);
      await change({ action: 'remove', entities: ['Beta'] });
      expect(await listOf(ana.id)).toEqual([other.entityId]);
      await change({ action: 'remove', entities: 'all' });
      expect(await listOf(ana.id)).toEqual([]);
    } finally {
      await query('UPDATE legal_entities SET is_active = true WHERE id = $1', [beta.entityId]);
    }
  });
});

describe('the binary', () => {
  it('creates a person with the notice, gives, repeats, shows, counts and takes away', async () => {
    const email = `bin-${randomUUID().slice(0, 8)}@example.test`;
    const created = mnemosine('user', 'create', '--email', email, '--role', 'contador', '--password-stdin');
    expect(created.status, created.err).toBe(0);
    expect(created.err).toContain(`mnemosine user access add ${email} --all-entities`);
    const { id } = (await query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email])).rows[0];

    // Several people in the firm, so nobody is guessed: the run has to say who acts.
    const nobody = mnemosine('user', 'access', 'add', email, 'Beta', '--reason', 'x');
    expect(nobody.status).not.toBe(0);
    expect(nobody.err).toContain('--user');
    const herself = mnemosine('user', 'access', 'add', email, 'Beta', '--reason', 'x', '--user', email);
    expect(herself.status).not.toBe(0);
    expect(herself.err).toContain('users:manage');
    expect(mnemosine('user', 'access', 'add', email, 'Beta', '--user', owner.email).status).toBe(2);

    const rehearsal = mnemosine('user', 'access', 'add', email, 'Beta', '--dry-run', '--user', owner.email);
    expect(rehearsal.status, rehearsal.err).toBe(0);
    expect(rehearsal.out).toContain('would get access to Beta Servicios');
    expect(await listOf(id)).toEqual([]);

    const given = mnemosine('usuario', 'acceso', 'agregar', email, 'Beta', '--reason', 'keeps its books', '--user', owner.email, '--json');
    expect(given.status, given.err).toBe(0);
    expect((JSON.parse(given.out) as { rows: unknown[] }).rows).toEqual([
      {
        id, email, action: 'add', changed: true, dry_run: false, entities: [beta.entityId], respelled: [], before: [], after: [beta.entityId], emptied: false,
        default_entity: beta.entityId, lacks_permissions: false,
      },
    ]);
    const again = mnemosine('user', 'access', 'add', email, 'Beta', '--reason', 'keeps its books', '--user', owner.email);
    expect(again.status, again.err).toBe(0);
    expect(again.out).toContain('Nothing changed');
    expect(await trail(id)).toHaveLength(1);

    const shown = mnemosine('usuario', 'ver', email);
    expect(shown.out).toContain('contador');
    expect(shown.out).toContain('journal_entries:post');
    expect(shown.out).toContain(`Beta Servicios (XAXX010101000) ${beta.entityId}`);
    const listed = JSON.parse(mnemosine('user', 'list', '--json').out) as { rows: Array<{ id: string; entities: number }> };
    expect(listed.rows.find((u) => u.id === id)?.entities).toBe(1);

    // Its rights kept as a text by another tool: the card says so, and its command is run as it is printed.
    await query(`UPDATE users SET roles = to_jsonb(roles::text), permissions = to_jsonb(permissions::text) WHERE id = $1`, [id]);
    const kept = mnemosine('user', 'show', email);
    expect(kept.out).toContain('journal_entries:post');
    expect(kept.err).toContain('The role and the permissions are kept as a text');
    const printed = /mnemosine (user access add \S+ --stored-rights) --reason/.exec(kept.err)?.[1].split(' ') ?? [];
    const restored = mnemosine(...printed, '--reason', 'kept as a text', '--user', owner.email);
    expect(restored.status, restored.err).toBe(0);
    expect(restored.out).toContain(`The role and the permissions of ${email} are now stored as lists`);
    expect(mnemosine('user', 'show', email).err).not.toContain('kept as a text');

    const taken = mnemosine('usuario', 'acceso', 'quitar', email, '--all-entities', '--reason', 'left the team', '--user', owner.email);
    expect(taken.status, taken.err).toBe(0);
    expect(taken.err).toContain('is left with no entity');
    expect(await listOf(id)).toEqual([]);
  }, 300_000);

  it('the hand case: 800.00 credited until the owner has the entity, 1 600.00 after `account set`', async () => {
    await seedPolicies({ tenantId: alfa.tenantId });
    const customerId = randomUUID();
    const vendorId = randomUUID();
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
       VALUES ($1, $2, 'C-1403', 'Cliente Sintético SA', 'MXN', $3)`,
      [customerId, alfa.entityId, owner.id]
    );
    await query(
      `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
       VALUES ($1, $2, 'V-1403', 'Proveedor Sintético SA', 'PSI010101AA1', 'rfc', 'MXN', $3)`,
      [vendorId, alfa.entityId, owner.id]
    );
    for (const rate of ['16', null]) {
      const sale = await createInvoice({
        entity_id: alfa.entityId, customer_id: customerId, invoice_date: '2026-05-04', due_date: '2026-05-04',
        currency_code: 'MXN', terms: 'PUE', created_by: owner.id,
        lines: [{
          revenue_account_id: alfa.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: '100000',
          tax_rate: rate, tax_code: rate === null ? 'exento' : null,
        }],
      });
      await issueInvoice(sale.id, owner.id, { entityId: alfa.entityId });
    }
    const billId = randomUUID();
    await query(
      `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
         total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
       VALUES (upper(gen_random_uuid()::text), $1, $2, 'BILL-1403', $3, 'BILL-1403', 10000, 1600, 11600, 11600, 0, 'MXN',
         '2026-05-10', '2026-05-10', 'draft', $4, 'PUE')`,
      [billId, alfa.entityId, vendorId, owner.id]
    );
    await query(
      `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price,
         line_amount, tax_amount, total_amount, tax_rate, tipo_factor)
       VALUES ($1, $2, 1, $3, 'Insumo', 1, 10000, 10000, 1600, 11600, '16.00', 'tasa')`,
      [randomUUID(), billId, alfa.cuentas['6300']]
    );
    await approveBill(billId, owner.id, { entityId: alfa.entityId });
    await recordVendorPayment(
      {
        entityId: alfa.entityId, counterpartyId: vendorId, paymentAmount: '11600.0000', paymentDate: '2026-05-10',
        paymentMethod: 'spei', applications: [{ documentId: billId, amountApplied: '11600.0000' }],
      },
      owner.id
    );
    const credited = async () =>
      (await buildIvaWorkpaper({ tenantId: alfa.tenantId, entityId: alfa.entityId, year: 2026, month: 5 })).figures.proration;
    const state = () =>
      mnemosine('account', 'set', '6300', 'iva-credit=taxed_only', '--reason', 'serves only taxed acts', '-e', alfa.entityId, '--user', owner.email);

    expect(await credited()).toMatchObject({ factor: '0.500000', paid: '1600.0000', creditable: '800.0000' });
    const refused = state();
    expect(refused.status).not.toBe(0);
    expect(refused.err).toContain(`mnemosine user access add ${owner.email} ${alfa.entityId}`);
    expect((await credited())?.creditable).toBe('800.0000');

    const given = mnemosine('user', 'access', 'add', owner.email, '--all-entities', '--reason', 'runs the firm', '--user', owner.email);
    expect(given.status, given.err).toBe(0);
    const accepted = state();
    expect(accepted.status, accepted.err).toBe(0);
    expect((await credited())?.creditable).toBe('1600.0000');

    expect(mnemosine('user', 'access', 'remove', owner.email, alfa.entityId, '--reason', 'test', '--user', owner.email).status).toBe(0);
    expect(state().err).toContain('mnemosine user access add');
  }, 300_000);
});
