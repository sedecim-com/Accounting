import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { closeDatabase, query, withTenant, withTransaction } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { config } from '../../src/config/index.js';
import { authenticate } from '../../src/api/rest/middleware/auth.js';
import { NoAccessError, resolveIdentity } from '../../src/auth/provisioning.js';
import { UsuariosSection } from '../../src/cli/init/s2-users.js';
import type { SectionContext } from '../../src/cli/init/section.js';
import { AppError } from '../../src/utils/errors.js';
import { assertEntityAdministrator } from '../../src/services/accounting/account-service.js';
import { grant } from '../../src/services/fiscal-credentials/unattended-grants.js';
import { createUser, listUsers } from '../../src/services/user/user-service.js';
import { changeEntityAccess, showUser, storeRightsAsLists, type EntityAccessChange } from '../../src/services/user/entity-access.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1403 (#1306) · THE RIGHTS OF A PERSON, IN EVERY FORM THE COLUMN CAN
// HAVE, FOR EVERY CHECK THAT READS THEM
//
// `users.accessible_entities`, `roles` and `permissions` are jsonb with no
// shape of their own, and four doors read them, each by its own rule. The
// spec asks the four themselves, before and after each change, for every form
// another tool may have left there:
//
//   api         authenticate(), with a token that names the entity
//   sign-in     resolveIdentity(), the session of the identity provider
//   admin       assertEntityAdministrator(): the VAT destination, the benefits
//   unattended  grant(): the unattended use of the e.firma. Without an e.firma
//               it stops at the next step, which is how it says «this person may»
//
// Taking away never opens anything; giving opens what was named, and nothing else.
// ============================================================

let alfa: Fixture;
let beta: Fixture;
let delta: Fixture;
let other: Fixture;
let owner: string;
let ana: { id: string; email: string };

type Column = 'accessible_entities' | 'roles' | 'permissions';
const store = (column: Column, value: unknown, id = ana.id) => query(`UPDATE users SET ${column} = $2::jsonb WHERE id = $1`, [id, JSON.stringify(value)]);
const stored = async (column: Column): Promise<unknown> =>
  (await query<{ v: unknown }>(`SELECT ${column} AS v FROM users WHERE id = $1`, [ana.id])).rows[0].v;
const trail = async () =>
  (await query<{ user_id: string; old_values: Record<string, unknown>; new_values: Record<string, unknown>; reason: string }>(
    `SELECT user_id, old_values, new_values, reason FROM audit_log
      WHERE entity_type = 'users' AND entity_id = $1 AND action = 'update' ORDER BY "timestamp"`, [ana.id]
  )).rows;

const change = (over: Partial<EntityAccessChange>) =>
  changeEntityAccess({ tenantId: alfa.tenantId, actorId: owner, email: ana.email, action: 'add', entities: [], reason: 'as asked', ...over });
const failure = async (attempt: Promise<unknown>): Promise<AppError | undefined> => {
  const e = await attempt.then(() => undefined, (err: unknown) => err);
  if (e !== undefined && !(e instanceof AppError)) throw e;
  return e;
};

// ---- the four doors ----------------------------------------
type Door = 'api' | 'sign-in' | 'admin' | 'unattended';
const DOORS: readonly Door[] = ['api', 'sign-in', 'admin', 'unattended'];

const signIn = async (): Promise<{ entities: string[]; permissions: string[]; roles: string[] }> => {
  try {
    return await resolveIdentity(
      { issuer: 'https://idp.forms.test', subject: `s-${ana.id}`, email: ana.email, emailVerified: true, groups: [], expiresAt: Date.now() + 600_000 },
      { provider: 'forms-spec', defaultTenantId: alfa.tenantId, trustedEmailIssuer: '' }
    );
  } catch (err) {
    if (err instanceof NoAccessError) return { entities: [], permissions: [], roles: [] };
    throw err;
  }
};
const api = async (id: string): Promise<boolean> => {
  const token = jwt.sign(
    { user_id: ana.id, tenant_id: alfa.tenantId, email: ana.email, roles: [], permissions: ['*'], entities: [id], session_id: 's' },
    config.jwt.secret, { algorithm: 'HS256', expiresIn: '5m' }
  );
  const req = { headers: { authorization: `Bearer ${token}`, 'x-entity-id': id } } as unknown as Request;
  const error = await new Promise<unknown>((resolve) => authenticate(req, {} as Response, (e?: unknown) => resolve(e)));
  if (error !== undefined && (error as AppError).statusCode !== 403) throw error as Error;
  return error === undefined;
};
const admin = async (id: string): Promise<boolean> =>
  (await failure(withTransaction((client) => assertEntityAdministrator(client, ana.id, id, '6300')))) === undefined;
const unattended = async (id: string): Promise<boolean> => {
  const e = await failure(withTenant(alfa.tenantId, () => grant(entityScope(alfa.tenantId, id), {
    operation: 'sat_metadata_sync', mode: 'once', typedRfc: 'x', approver: { userId: ana.id, email: ana.email, verified: true },
  })));
  if (e?.messageKey?.key === 'sat.unattended.error.no_efirma') return true;
  if (e?.messageKey?.key === 'error.FORBIDDEN.sat_unattended_not_admin') return false;
  throw e ?? new Error('an approval without an e.firma');
};

/** The entities of the firm each door lets the person into now. */
async function doors(): Promise<Record<Door, string[]>> {
  const ids = [alfa, beta, delta].map((f) => f.entityId);
  const session = (await signIn()).entities.map((id) => id.toLowerCase().replace(/[{}-]/g, ''));
  const open: Record<Door, string[]> = { api: [], 'sign-in': ids.filter((id) => session.includes(id.replaceAll('-', ''))), admin: [], unattended: [] };
  for (const id of ids) {
    if (await api(id)) open.api.push(id);
    if (await admin(id)) open.admin.push(id);
    if (await unattended(id)) open.unattended.push(id);
  }
  return open;
}

/** Every form of a list that holds `a`, `b` and a third one `c`. */
const forms = (a: string, b: string, c: string, stray: string): Record<string, unknown> => {
  const odd = [a.toUpperCase(), `{${b}}`, c.replaceAll('-', '')];
  const repeated = [a, `{${a}}`, b.toUpperCase(), b, a, c, c];
  return {
    'a list': [a, b, c],
    'a list of one': [a],
    'an empty list': [],
    'a list in other spellings': odd,
    'a list with repeated ids': repeated,
    'a list with what is no text': [null, a, 7, { [b]: 1 }, [c], true, 'no id', b],
    'a list with an id of no entity of the firm': [stray, a, b],
    'a text with the list': JSON.stringify([a, b, c]),
    'a text with a list of one': JSON.stringify([a]),
    'a text with an empty list': '[]',
    'a text in other spellings': JSON.stringify(odd),
    'a text with repeated ids': JSON.stringify(repeated),
    'a text with what is no text': JSON.stringify([null, 7, a, [c], b]),
    'a text with an id of no entity of the firm': JSON.stringify([a, stray]),
    'a text inside a text': JSON.stringify(JSON.stringify([a, b])),
    'a text that is no JSON': 'Alfa',
    'an empty text': '',
    'the bare id of one': a,
    'an object': { [a]: true, [b]: true },
    'an empty object': {},
    'a number': 7,
    'true': true,
    'null': null,
  };
};

beforeAll(async () => {
  other = await crearInquilino('Gamma Ajena');
  alfa = await crearInquilino('Alfa Formas');
  beta = await crearEntidadHermana(alfa, 'Beta Formas');
  delta = await crearEntidadHermana(alfa, 'Delta Formas');
  owner = alfa.userId;
}, 180_000);

beforeEach(async () => {
  ana = await createUser({
    tenantId: alfa.tenantId, email: `ana-${randomUUID().slice(0, 8)}@example.test`, role: 'admin', password: 'a-long-enough-Passw0rd',
  });
});

afterAll(closeDatabase);

describe('the entities of a person, in every form', () => {
  const asked = (a: string, b: string): Array<[string, Pick<EntityAccessChange, 'action' | 'entities'>]> => [
    ['take Alfa away', { action: 'remove', entities: [a] }],
    ['take Alfa and Beta away', { action: 'remove', entities: [a, b] }],
    ['take every one away', { action: 'remove', entities: 'all' }],
    ['give Alfa', { action: 'add', entities: [a] }],
    ['give Alfa and Beta', { action: 'add', entities: [a, b] }],
    ['give every one', { action: 'add', entities: 'all' }],
  ];

  it('no door opens when one is taken away, and only what is named opens when it is given', async () => {
    const [a, b, c] = [alfa.entityId, beta.entityId, delta.entityId];
    const problems: string[] = [];
    let refusals = 0;
    for (const [form, value] of Object.entries(forms(a, b, c, other.entityId))) {
      for (const [act, how] of asked(a, b)) {
        await store('accessible_entities', value);
        const before = await doors();
        const written = (await trail()).length;
        const say = (what: string) => problems.push(`${form} · ${act}: ${what}`);
        const rehearsed = await failure(change({ ...how, dryRun: true }));
        const refused = await failure(change(how));
        const after = await doors();
        const rows = (await trail()).slice(written);
        if (rehearsed?.messageKey?.key !== refused?.messageKey?.key) say('the dry run answers another thing');
        if (JSON.stringify((await showUser(alfa.tenantId, ana.email)).entities.map((e) => e.id).filter((id) => [a, b, c].includes(id)).sort()) !== JSON.stringify([...after.api].sort())) {
          say('`user show` does not print what the API lets in');
        }

        if (refused) {
          refusals += 1;
          if (JSON.stringify(after) !== JSON.stringify(before) || rows.length > 0) say('refused, and something changed');
          const listed = refused.messageKey?.key !== 'user.access.entity_not_found_remove';
          if (listed && !refused.message.includes(`mnemosine user access `)) say(`refused with no way out: ${refused.message}`);
          if (!listed) say('refused as not found');
          continue;
        }
        const named = how.entities === 'all' ? [a, b, c] : [...how.entities];
        for (const door of DOORS) {
          const was = before[door];
          const now = after[door];
          const should = how.action === 'add' ? [a, b, c].filter((id) => was.includes(id) || named.includes(id)) : was.filter((id) => !named.includes(id));
          if (JSON.stringify(now) !== JSON.stringify(should)) say(`${door} had ${was.length}, has ${now.length} and should have ${should.length}`);
        }
        if (rows.length > 1) say(`${rows.length} audit rows`);
        const changed = JSON.stringify(before) !== JSON.stringify(after);
        if (changed && rows.length !== 1) say('a door moved with no audit row');
        // The row says what stood there, whatever its form, and what is there now.
        if (rows.length === 1 && JSON.stringify(rows[0].old_values.accessible_entities) !== JSON.stringify(sortedKeys(value))) say('the row does not hold what was stored');
        if (rows.length === 1 && JSON.stringify(rows[0].new_values.accessible_entities) !== JSON.stringify(await stored('accessible_entities'))) say('the row does not hold what is stored');
      }
    }
    expect(problems).toEqual([]);
    // Nine forms are no list: all but emptying them is refused. So is giving fewer than a text holds.
    expect(refusals).toBeGreaterThan(9 * 5);
  }, 900_000);

  /** jsonb keeps the keys of an object in its own order. */
  const sortedKeys = (v: unknown): unknown =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v;

  it('what stays after a withdrawal is stored as it was: a text as a text, each id in its spelling', async () => {
    const [a, b, c] = [alfa.entityId, beta.entityId, delta.entityId];
    const rest = [`{${b}}`, null, c.toUpperCase(), 'no id', b];
    for (const wrap of [(x: unknown) => x, (x: unknown) => JSON.stringify(x)]) {
      await store('accessible_entities', wrap([a.toUpperCase(), ...rest, `{${a}}`]));
      await change({ action: 'remove', entities: [a] });
      expect(await stored('accessible_entities')).toEqual(wrap(rest));
    }
  });

  it('of a text, one is given only with the others it holds: the refusal names them, and its command works', async () => {
    const [a, b, c] = [alfa.entityId, beta.entityId, delta.entityId];
    await store('accessible_entities', JSON.stringify([c.toUpperCase(), a]));
    expect(await admin(c)).toBe(false);
    const refused = await failure(change({ entities: [b] }));
    expect(refused).toMatchObject({ statusCode: 409, messageKey: { key: 'user.access.others_in_text' } });
    expect(refused?.message).toContain(`Delta Formas (${c})`);
    expect(refused?.message).toContain(`Alfa Formas (${a})`);
    // The command as it is printed, entity by entity.
    const command = new RegExp(`mnemosine user access add ${ana.email} (.+?) --reason`).exec(refused!.message)![1].split(' ');
    expect(await change({ entities: command })).toMatchObject({ changed: true, respelled: [{ id: c }, { id: a }] });
    expect(await stored('accessible_entities')).toEqual([c, a, b]);
    expect(await doors()).toEqual({ api: [a, b, c], 'sign-in': [a, b, c], admin: [a, b, c], unattended: [a, b, c] });
    expect((await trail()).at(-1)?.new_values).toMatchObject({ granted: [{ id: b }], respelled: [{ id: c }, { id: a }] });

    // An id of no entity of the firm cannot be named to give, so the way out is to take it away.
    await store('accessible_entities', JSON.stringify([other.entityId, a]));
    const stray = await failure(change({ entities: 'all' }));
    expect(stray?.message).toContain(`mnemosine user access remove ${ana.email} ${other.entityId} --reason`);
    await change({ action: 'remove', entities: [other.entityId] });
    await change({ entities: 'all' });
    expect((await doors()).admin).toEqual([a, b, c]);
  });

  it('what is no list says so on the card, is emptied with every one, and then one can be given', async () => {
    const [a, b] = [alfa.entityId, beta.entityId];
    for (const value of [{ [a]: true, [b]: true }, a]) {
      await store('accessible_entities', value);
      // The approval of unattended use looks for the text, and finds it there.
      expect((await doors()).unattended).toContain(a);
      expect(await showUser(alfa.tenantId, ana.email)).toMatchObject({ entities: [], kept_as: { entities: 'unreadable' } });
      expect((await listUsers(alfa.tenantId)).find((u) => u.id === ana.id)?.entities).toBe(0);
      const one = await failure(change({ action: 'remove', entities: [a] }));
      expect(one).toMatchObject({ statusCode: 409, messageKey: { key: 'user.access.list_unreadable' } });
      expect(one?.message).toContain(`mnemosine user access remove ${ana.email} --all-entities`);
      expect(await change({ action: 'remove', entities: 'all' })).toMatchObject({ changed: true, emptied: true, after: [] });
      expect(await stored('accessible_entities')).toEqual([]);
      expect(await doors()).toEqual({ api: [], 'sign-in': [], admin: [], unattended: [] });
      await change({ entities: [b] });
      expect(await doors()).toEqual({ api: [b], 'sign-in': [b], admin: [b], unattended: [b] });
    }
  });
});

describe('the role and the permissions of a person, in every form', () => {
  const restore = (over: { actorId?: string; reason?: string; dryRun?: boolean } = {}) =>
    storeRightsAsLists({ tenantId: alfa.tenantId, actorId: owner, email: ana.email, reason: 'kept as a text', ...over });

  it('the entity in canonical form and the rights as a text: the card says who does not read them, and its command opens it', async () => {
    const a = alfa.entityId;
    await store('accessible_entities', [a]);
    for (const [roles, permissions, kept] of [
      [['admin'], JSON.stringify(['settings:manage']), { roles: 'list', permissions: 'text' }],
      [JSON.stringify(['admin']), ['settings:manage'], { roles: 'text', permissions: 'list' }],
      [JSON.stringify(['admin']), JSON.stringify(['settings:manage']), { roles: 'text', permissions: 'text' }],
    ] as const) {
      await store('roles', roles);
      await store('permissions', permissions);
      const doorsNow = async () => ({ admin: await admin(a), unattended: await unattended(a) });
      const closed = { admin: kept.permissions === 'list', unattended: kept.roles === 'list' };
      expect(await doorsNow()).toEqual(closed);
      expect(await showUser(alfa.tenantId, ana.email)).toMatchObject({ roles: ['admin'], permissions: ['settings:manage'], kept_as: { ...kept, entities: 'list' } });
      expect((await failure(withTransaction((client) => assertEntityAdministrator(client, ana.id, a, '6300'))))?.message ?? '--stored-rights').toContain('--stored-rights');

      // Giving the entity again changes nothing, and says what is in the way.
      expect(await change({ entities: [a] })).toMatchObject({ changed: false, keptAs: kept });
      expect(await restore({ dryRun: true })).toMatchObject({ changed: true });
      expect(await doorsNow()).toEqual(closed);

      const written = (await trail()).length;
      expect(await restore()).toMatchObject({ changed: true, roles: ['admin'], permissions: ['settings:manage'] });
      expect(await doorsNow()).toEqual({ admin: true, unattended: true });
      expect([await stored('roles'), await stored('permissions')]).toEqual([['admin'], ['settings:manage']]);
      expect((await trail()).slice(written)).toEqual([{
        user_id: owner, reason: 'kept as a text',
        old_values: { roles, permissions },
        new_values: { roles: ['admin'], permissions: ['settings:manage'], email: ana.email, stored_as_lists: (['roles', 'permissions'] as const).filter((x) => kept[x] === 'text') },
      }]);
      expect(await restore()).toMatchObject({ changed: false });
      expect(await trail()).toHaveLength(written + 1);
    }
  });

  it('stores what the API already read and nothing more, for every form; what is no list is refused and stays', async () => {
    const a = alfa.entityId;
    await store('accessible_entities', [a]);
    const list = ['settings:manage', 'reports:read'];
    const kinds: Array<[unknown, 'list' | 'text' | 'unreadable']> = [
      [list, 'list'], [JSON.stringify(list), 'text'], ['["*"]', 'text'], ['[]', 'text'], ['["settings:manage_nothing"]', 'text'],
      [JSON.stringify([null, ['settings:manage'], 7]), 'text'], [JSON.stringify(JSON.stringify(list)), 'unreadable'],
      ['settings:manage', 'unreadable'], [{ 'settings:manage': true }, 'unreadable'], [7, 'unreadable'], [null, 'unreadable'],
    ];
    for (const [value, form] of kinds) {
      const label = JSON.stringify(value);
      await store('permissions', value);
      const before = (await signIn()).permissions;
      const wasOpen = await admin(a);
      const refused = await failure(restore());
      expect((await signIn()).permissions, label).toEqual(before);
      if (form === 'unreadable') {
        expect(refused, label).toMatchObject({ statusCode: 409, messageKey: { key: 'user.access.rights_unreadable' } });
        expect(refused?.message).toContain('mnemosine init --section users');
        expect(await stored('permissions'), label).toEqual(value);
        expect(await admin(a), label).toBe(wasOpen);
      } else {
        expect(refused, label).toBeUndefined();
        expect(await admin(a), label).toBe(before.includes('*') || before.includes('settings:manage'));
      }
    }
  });

  it('takes users:manage and a reason, and nobody else does it', async () => {
    await store('roles', '["owner"]');
    await store('permissions', '["settings:manage"]');
    expect((await failure(restore({ actorId: ana.id })))?.statusCode).toBe(403);
    expect((await failure(restore({ actorId: other.userId })))?.statusCode).toBe(403);
    expect((await failure(restore({ reason: ' ' })))?.messageKey?.key).toBe('user.access.reason_required');
    expect((await failure(storeRightsAsLists({ tenantId: other.tenantId, actorId: other.userId, email: ana.email, reason: 'x' })))?.statusCode).toBe(404);
    await query('UPDATE users SET is_active = false WHERE id = $1', [ana.id]);
    expect((await failure(restore()))?.messageKey?.key).toBe('user.access.archived');
    expect([await stored('roles'), await stored('permissions')]).toEqual(['["owner"]', '["settings:manage"]']);
    expect(await trail()).toEqual([]);
  });

  it('a role and permissions that are no list get out through the wizard, as the refusal says', async () => {
    const a = alfa.entityId;
    await store('accessible_entities', [a]);
    await store('roles', { admin: true });
    await store('permissions', 7);
    expect(await showUser(alfa.tenantId, ana.email)).toMatchObject({ roles: [], permissions: [], kept_as: { roles: 'unreadable', permissions: 'unreadable' } });
    expect((await failure(restore()))?.message).toContain('mnemosine init --section users');
    const answers = [ana.email, '2'];
    const wizard = {
      flags: {}, print: () => undefined, confirm: async () => true,
      askText: async () => answers.shift() ?? null, askSecret: async () => 'a-long-enough-Passw0rd',
    } as unknown as SectionContext;
    await withTenant(alfa.tenantId, () => new UsuariosSection().configure(wizard));
    expect(await showUser(alfa.tenantId, ana.email)).toMatchObject({ roles: ['admin'], kept_as: { roles: 'list', permissions: 'list' } });
    expect(await admin(a)).toBe(true);
    expect(await unattended(a)).toBe(true);
    // The entities the person had are not touched.
    expect(await stored('accessible_entities')).toEqual([a]);
  });
});
