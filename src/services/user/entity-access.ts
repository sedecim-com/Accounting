import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { hasPermission } from '../../auth/roles.js';
import { readStoredList, textsOfStoredList, type StoredForm } from '../../auth/stored-list.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { SYSTEM_ROLE } from './user-service.js';
import { canonicalEntityId, distinctEntityIds, spelledEntityId } from '../../utils/entity-id.js';

// ============================================================
// WHICH ENTITIES OF THE FIRM A PERSON CAN REACH (#1306 · MNE-001-1403)
//
// A permission says WHAT a person may do; `users.accessible_entities` says ON
// WHICH entities. This is the one place that writes that list once a login
// exists: an active person with `users:manage` gives an entity or takes it
// away, always with a reason, and the audit trail keeps who, to whom, which,
// why, before and after.
//
// SECURITY: `public.users` sits outside RLS, so every statement carries
// `tenant_id`, and the entities named are looked up inside the firm only: one
// of another firm is told apart from one that does not exist nowhere.
//
// SECURITY: not every check reads every form the column can have
// (stored-list.ts), so a change opens or closes only what it was asked:
//   · taking away leaves the rest as it was stored, spelling and form
//     included, and `--all-entities` leaves an empty list;
//   · giving stores a list. When that would open to those checks an entity
//     nobody named, it is refused, and the refusal says which ones;
//   · a column that is no list is only emptied: its entities cannot be told.
// ============================================================

/** The permission that administers the logins of a firm. */
const MANAGES_USERS = 'users:manage';

/** An entity of a person's list. `name` is null for an id that is no entity of the firm: the column has no foreign key. */
export interface AccessibleEntity {
  id: string;
  name: string | null;
  tax_id: string | null;
  is_active: boolean;
}

/** How the rights of a login are kept. What is no plain list, or no canonical id, is not read by every check. */
export interface KeptAs {
  roles: StoredForm;
  permissions: StoredForm;
  entities: StoredForm;
  /** Entities of the firm that a list names only in another spelling of their id. */
  other_spelling: string[];
  /** The role is a text that holds the name reserved to the internal account: it cannot be stored as a list. */
  reserved_role: boolean;
}

/** A login with its rights and the entities it can reach (`user show`). */
export interface UserDetail {
  id: string;
  email: string;
  roles: string[];
  permissions: string[];
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
  entities: AccessibleEntity[];
  kept_as: KeptAs;
}

interface UserRow extends Omit<UserDetail, 'entities' | 'kept_as'> {
  accessible_entities: string[];
  /** The three columns as they are stored. */
  stored: Record<'roles' | 'permissions' | 'entities', unknown>;
  is_service_account: boolean;
  /** Whether the address asked for names this row; the actor's row comes along without it. */
  named: boolean;
}

export interface EntityAccessChange {
  tenantId: string;
  /** Who gives or takes the access: an active person of the firm, already resolved. */
  actorId: string;
  /** Whose access changes. */
  email: string;
  action: 'add' | 'remove';
  /** An id, an exact tax id or a fragment of the name for each entity, or every one. */
  entities: readonly string[] | 'all';
  reason?: string;
  /** Checks and computes everything, and writes nothing. */
  dryRun?: boolean;
}

export interface EntityAccessResult {
  id: string;
  email: string;
  /** False when the person already was as asked: no row and no audit row was written. */
  changed: boolean;
  /** What this change gives, stores again or takes; what was asked for when it changes nothing. */
  entities: AccessibleEntity[];
  /** Those of `entities` the person already had, in another spelling or in a text: each is stored now as `user show` prints it. */
  respelled: AccessibleEntity[];
  /** The person's list before and after, in order: with the identity provider the API takes the first when a request names none. */
  before: AccessibleEntity[];
  after: AccessibleEntity[];
  /** What stood there was no list, and it is an empty one now. */
  emptied: boolean;
  /** How the rights are kept after the change. */
  keptAs: KeptAs;
  /** A first sign-in through an identity provider creates the person without role or permissions. */
  lacksPermissions: boolean;
}

/** The entities of the firm, the oldest first: that is the order `--all-entities` gives them in. */
async function firmEntities(client: pg.PoolClient, tenantId: string): Promise<AccessibleEntity[]> {
  const { rows } = await client.query<AccessibleEntity>(
    `SELECT id, name, tax_id, is_active FROM legal_entities
      WHERE tenant_id = $1 ORDER BY created_at ASC, id ASC`,
    [tenantId]
  );
  return rows;
}

/**
 * The stored ids as entities of the firm, in their order and each once: the list has no foreign key,
 * so an id another tool wrote in capitals, in braces or without hyphens is the same entity.
 */
function describeEntities(ids: readonly string[], firm: readonly AccessibleEntity[]): AccessibleEntity[] {
  return distinctEntityIds(ids).map(
    (id) => firm.find((e) => e.id === id) ?? { id, name: null, tax_id: null, is_active: false }
  );
}

/** The stored list with the canonical id of each of `these` where its first spelling was, and no other spelling of it. */
function respell(stored: readonly unknown[], these: ReadonlySet<unknown>): unknown[] {
  return stored
    .map((id) => (these.has(canonicalEntityId(id)) ? canonicalEntityId(id) : id))
    .filter((id, i, all) => !these.has(id) || all.indexOf(id) === i);
}

/** How the three columns are kept, with the entities of `firm` a list names in another spelling only. */
function keptAs(stored: UserRow['stored'], firm: readonly AccessibleEntity[]): KeptAs {
  const { form, items } = readStoredList(stored.entities);
  const named = new Set(items.map((id) => canonicalEntityId(id)));
  const roles = readStoredList(stored.roles);
  return {
    roles: roles.form,
    permissions: readStoredList(stored.permissions).form,
    entities: form,
    other_spelling: form === 'list' ? firm.filter((e) => named.has(e.id) && !items.includes(e.id)).map((e) => e.id) : [],
    reserved_role: roles.form === 'text' && roles.items.includes(SYSTEM_ROLE),
  };
}

/** The entities of a change as the audit trail names them. */
const forTheTrail = (entities: readonly AccessibleEntity[]) => entities.map((e) => ({ id: e.id, name: e.name }));

/**
 * The id one reference names, or a refusal: a guess here would open somebody
 * else's books. An exact id names an entity of the firm, archived or not, or,
 * to take it away, whatever the person's list holds; one that is neither is
 * refused, never looked for in the names. A tax id or a fragment of the name is
 * looked for among the active ones when it gives access.
 */
function pickEntity(ref: string, action: 'add' | 'remove', firm: readonly AccessibleEntity[], held: readonly string[]): string {
  const wanted = ref.trim().toLowerCase();
  const id = spelledEntityId(wanted);
  if (id !== null && (firm.some((e) => e.id === id) || (action === 'remove' && held.some((h) => canonicalEntityId(h) === id)))) return id;
  const found = id !== null ? [] : firm.filter(
    (e) => wanted !== '' && (action === 'remove' || e.is_active) && (e.tax_id?.toLowerCase() === wanted || e.name?.toLowerCase().includes(wanted))
  );
  if (found.length === 0) throw new NotFoundError({ key: `user.access.entity_not_found_${action}`, params: { ref } });
  if (found.length > 1) {
    const matches = found.map((e) => `${e.name} (${e.tax_id}) → ${e.id}`).join('; ');
    throw new ConflictError({ key: 'user.access.entity_ambiguous', params: { ref, matches } });
  }
  return found[0].id;
}

/**
 * The logins of the firm behind an address, ignoring case. With `actorId`, that
 * person's row too, and all of them locked by one statement in the order of
 * their ids: what is read is what stands until this transaction ends, and two
 * people who change each other's access wait instead of blocking each other.
 */
async function readLogins(client: pg.PoolClient, tenantId: string, email: string, actorId: string | null): Promise<UserRow[]> {
  const { rows } = await client.query<Omit<UserRow, 'roles' | 'permissions' | 'accessible_entities' | 'stored'> & Record<'roles' | 'permissions' | 'accessible_entities', unknown>>(
    `SELECT id, email, roles, permissions, accessible_entities, is_active, is_service_account, last_login_at, created_at,
            (lower(email) = $2 AND NOT roles @> '["system"]'::jsonb) AS named
       FROM public.users
      WHERE tenant_id = $1 AND ((lower(email) = $2 AND NOT roles @> '["system"]'::jsonb) OR id = $3)
      ORDER BY id ${actorId === null ? '' : 'FOR NO KEY UPDATE'}`,
    [tenantId, email, actorId]
  );
  return rows.map((u) => ({
    ...u,
    roles: textsOfStoredList(u.roles),
    permissions: textsOfStoredList(u.permissions),
    accessible_entities: textsOfStoredList(u.accessible_entities),
    stored: { roles: u.roles, permissions: u.permissions, entities: u.accessible_entities },
  }));
}

/** The one login asked for: the active one when an archived one shares the address. Choosing by guess is refused. */
function pickLogin(rows: readonly UserRow[], email: string): UserRow {
  const matches = rows.filter((u) => u.named);
  const active = matches.filter((u) => u.is_active);
  const candidates = active.length > 0 ? active : matches;
  if (candidates.length === 0) throw new NotFoundError({ key: 'user.not_found', params: { email } });
  if (candidates.length > 1) {
    throw new ConflictError({ key: 'user.ambiguous', params: { email, matches: candidates.map((u) => u.email).join(', ') } });
  }
  return candidates[0];
}

/** A person of the firm, active and with `users:manage`. A machine credential is nobody who can answer for it. */
function requireUserManager(actor: UserRow | undefined): void {
  const answers = actor !== undefined && actor.is_active && !actor.is_service_account;
  if (!answers || !hasPermission(actor.permissions, MANAGES_USERS)) {
    throw new ForbiddenError({ key: 'error.FORBIDDEN.missing_permission', params: { permission: MANAGES_USERS } });
  }
}

/**
 * The person a change is for, once whoever makes it may make it. Both rows stay
 * locked, and `client` works inside the firm.
 */
async function personToChange(client: pg.PoolClient, change: { tenantId: string; actorId: string; email: string }): Promise<UserRow> {
  await client.query('SELECT set_config($1, $2, true)', ['app.current_tenant', change.tenantId]);
  const email = change.email.trim().toLowerCase();
  const people = await readLogins(client, change.tenantId, email, change.actorId);
  requireUserManager(people.find((u) => u.id === change.actorId));
  const person = pickLogin(people, email);
  if (!person.is_active) {
    throw new ConflictError({ key: 'user.access.archived', params: { email: person.email } });
  }
  return person;
}

/**
 * Refuses to give `wanted` when storing the list they join would also open, to the checks that
 * read lists alone, an entity of it that nobody named: a text opens none of them today.
 */
function refuseToOpenOthers(person: UserRow, wanted: ReadonlySet<string>, firm: readonly AccessibleEntity[]): void {
  if (readStoredList(person.stored.entities).form !== 'text') return;
  const others = describeEntities(person.accessible_entities, firm).filter((e) => !wanted.has(e.id) && spelledEntityId(e.id) !== null);
  if (others.length === 0) return;
  // An id that is no entity of the firm cannot be given, only taken away.
  const strays = others.filter((e) => e.name === null);
  throw new ConflictError({
    key: 'user.access.others_in_text',
    params: {
      email: person.email,
      others: others.map((e) => (e.name === null ? e.id : `${e.name} (${e.id})`)).join(', '),
      verb: strays.length > 0 ? 'remove' : 'add',
      ids: (strays.length > 0 ? strays.map((e) => e.id) : [...new Set([...others.map((e) => e.id), ...wanted])]).join(' '),
    },
  });
}

/**
 * Gives a person entities of the firm, or takes them away, in one transaction
 * with its audit row. The rows of both people are locked before anything is read
 * from them: two changes at the same time end with both applied, and somebody
 * archived meanwhile signs none.
 */
export async function changeEntityAccess(change: EntityAccessChange): Promise<EntityAccessResult> {
  const { tenantId, actorId, action, dryRun = false } = change;
  const reason = change.reason?.trim() ?? '';
  if (!dryRun && reason === '') throw new ValidationError({ key: 'user.access.reason_required' });

  return withTransaction(async (client) => {
    const person = await personToChange(client, change);
    const { form, items } = readStoredList(person.stored.entities);
    if (form === 'unreadable' && !(action === 'remove' && change.entities === 'all')) {
      throw new ConflictError({ key: 'user.access.list_unreadable', params: { email: person.email } });
    }

    const firm = await firmEntities(client, tenantId);
    const before = person.accessible_entities;
    const everyActive = firm.filter((e) => e.is_active).map((e) => e.id);
    if (change.entities === 'all' && action === 'add' && everyActive.length === 0) {
      throw new NotFoundError({ key: 'user.access.firm_without_entities' });
    }
    const named =
      change.entities !== 'all'
        ? change.entities.map((ref) => pickEntity(ref, action, firm, before))
        : action === 'add'
          ? everyActive
          : before.map((id) => canonicalEntityId(id));
    const wanted = new Set(named);
    if (action === 'add') refuseToOpenOthers(person, wanted, firm);
    // Giving one whose id is stored as Postgres writes it changes nothing; taking one away leaves no spelling of it.
    // NOTE: one stored only in another spelling gets the canonical id in its place, because
    // unattended-grants.ts compares the text: giving the access again is the way out of its refusal.
    // The same goes for a list stored as a text, which that comparison and an administrator's own acts do not read.
    const held = new Set(before.map((id) => canonicalEntityId(id)));
    const moved = action === 'add' ? [...wanted].filter((id) => form !== 'list' || !before.includes(id)) : before.filter((id) => wanted.has(canonicalEntityId(id)));
    const respelled = new Set(action === 'add' ? moved.filter((id) => held.has(id)) : []);
    // SECURITY: what stays keeps its form. A text that became a list because another entity was
    // taken away would open the rest to the checks that read lists alone.
    const left =
      action === 'add'
        ? [...respell(items, respelled), ...moved.filter((id) => !respelled.has(id))]
        : items.filter((id) => !wanted.has(String(canonicalEntityId(id))));
    const next = action === 'add' ? left : change.entities === 'all' ? [] : form === 'text' ? JSON.stringify(left) : left;
    const emptied = form === 'unreadable';

    const result: EntityAccessResult = {
      id: person.id,
      email: person.email,
      changed: moved.length > 0 || emptied,
      entities: describeEntities(moved.length > 0 ? moved : [...wanted], firm),
      respelled: describeEntities([...respelled], firm),
      before: describeEntities(before, firm),
      after: describeEntities(textsOfStoredList(next), firm),
      emptied,
      keptAs: keptAs({ ...person.stored, entities: next }, firm),
      lacksPermissions: person.permissions.length === 0,
    };
    if (dryRun || !result.changed) return result;

    const updated = await client.query(
      `UPDATE public.users SET accessible_entities = $3::jsonb, updated_at = NOW()
        WHERE tenant_id = $1 AND id = $2 AND is_active = true`,
      [tenantId, person.id, JSON.stringify(next)]
    );
    if (updated.rowCount !== 1) {
      throw new ConflictError({ key: 'user.access.archived', params: { email: person.email } });
    }
    await registrarAuditoria(client, {
      tenantId,
      // One change can name several entities, so none of them owns the row.
      legalEntityId: null,
      userId: actorId,
      action: 'update',
      entityType: 'users',
      entityId: person.id,
      // As they are stored: a text stays a text here too, and what was no list can still be read.
      oldValues: { accessible_entities: person.stored.entities },
      newValues: {
        accessible_entities: next,
        email: person.email,
        [action === 'add' ? 'granted' : 'revoked']: forTheTrail(result.entities.filter((e) => !respelled.has(e.id))),
        ...(respelled.size > 0 && { respelled: forTheTrail(result.respelled) }),
      },
      reason,
    });
    return result;
  });
}

/** The two columns that say what a person may do. */
const RIGHTS = ['roles', 'permissions'] as const;

export interface StoredRightsResult {
  id: string;
  email: string;
  /** False when both were lists already: nothing is written. */
  changed: boolean;
  /** The columns that were a text. */
  stored: Array<(typeof RIGHTS)[number]>;
  roles: string[];
  permissions: string[];
}

/**
 * Stores as lists the role and the permissions a person already has, when they
 * are kept as a text. The API reads them there; the check of an entity's
 * administrator and the approval of unattended use do not, and refuse.
 *
 * SECURITY: it opens those checks to what is written, so it is an act of its
 * own: somebody with `users:manage` asks for it by name and says why, and
 * nothing is added to what the text holds. Giving an entity never does it.
 *
 * SECURITY: a text with the name reserved to the internal account is refused.
 * As a list, `user list`, `show`, `access` and `archive` would take the person
 * for that account and stop naming them, while they went on entering.
 */
export async function storeRightsAsLists(change: Omit<EntityAccessChange, 'action' | 'entities'>): Promise<StoredRightsResult> {
  const reason = change.reason?.trim() ?? '';
  if (!change.dryRun && reason === '') throw new ValidationError({ key: 'user.access.reason_required' });

  return withTransaction(async (client) => {
    const person = await personToChange(client, change);
    const read = { roles: readStoredList(person.stored.roles), permissions: readStoredList(person.stored.permissions) };
    const unreadable = RIGHTS.filter((c) => read[c].form === 'unreadable');
    if (unreadable.length > 0) {
      throw new ConflictError({
        key: 'user.access.rights_unreadable',
        params: { email: person.email, which: unreadable.length > 1 ? 'both' : unreadable[0] },
      });
    }
    const stored = RIGHTS.filter((c) => read[c].form === 'text');
    if (stored.includes('roles') && read.roles.items.includes(SYSTEM_ROLE)) {
      throw new ConflictError({ key: 'user.access.rights_reserved', params: { email: person.email, role: SYSTEM_ROLE } });
    }
    const result: StoredRightsResult = {
      id: person.id, email: person.email, changed: stored.length > 0, stored, roles: person.roles, permissions: person.permissions,
    };
    if (change.dryRun || !result.changed) return result;

    const updated = await client.query(
      `UPDATE public.users SET roles = $3::jsonb, permissions = $4::jsonb, updated_at = NOW()
        WHERE tenant_id = $1 AND id = $2 AND is_active = true`,
      [change.tenantId, person.id, JSON.stringify(read.roles.items), JSON.stringify(read.permissions.items)]
    );
    if (updated.rowCount !== 1) {
      throw new ConflictError({ key: 'user.access.archived', params: { email: person.email } });
    }
    await registrarAuditoria(client, {
      tenantId: change.tenantId,
      legalEntityId: null,
      userId: change.actorId,
      action: 'update',
      entityType: 'users',
      entityId: person.id,
      oldValues: { roles: person.stored.roles, permissions: person.stored.permissions },
      newValues: { roles: read.roles.items, permissions: read.permissions.items, email: person.email, stored_as_lists: stored },
      reason,
    });
    return result;
  });
}

/** One login of the firm, archived or not, with its rights and the entities it can reach, in their order. */
export async function showUser(tenantId: string, email: string): Promise<UserDetail> {
  return withTransaction(async (client) => {
    await client.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenantId]);
    const address = email.trim().toLowerCase();
    const u = pickLogin(await readLogins(client, tenantId, address, null), address);
    const firm = await firmEntities(client, tenantId);
    return {
      id: u.id,
      email: u.email,
      roles: u.roles,
      permissions: u.permissions,
      is_active: u.is_active,
      last_login_at: u.last_login_at,
      created_at: u.created_at,
      entities: describeEntities(u.accessible_entities, firm),
      kept_as: keptAs(u.stored, firm),
    };
  });
}
