import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { hasPermission } from '../../auth/roles.js';
import { textsOfStoredList } from '../../auth/stored-list.js';
import { registrarAuditoria } from '../audit/audit-log.js';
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
}

interface UserRow extends Omit<UserDetail, 'entities'> {
  accessible_entities: string[];
  /** Whether the column holds that list as such, and not as a text with the JSON inside. */
  stored_as_list: boolean;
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
  /** Those of `entities` the person already had, under another spelling of the id: it is stored now as `user show` prints it. */
  respelled: AccessibleEntity[];
  /** The person's list before and after, in order: with the identity provider the API takes the first when a request names none. */
  before: AccessibleEntity[];
  after: AccessibleEntity[];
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
function respell(stored: readonly string[], these: ReadonlySet<string>): string[] {
  return stored
    .map((id) => (these.has(canonicalEntityId(id)) ? canonicalEntityId(id) : id))
    .filter((id, i, all) => !these.has(id) || all.indexOf(id) === i);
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
  const { rows } = await client.query<Omit<UserRow, 'roles' | 'permissions' | 'accessible_entities' | 'stored_as_list'> & Record<'roles' | 'permissions' | 'accessible_entities', unknown>>(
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
    stored_as_list: Array.isArray(u.accessible_entities),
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
    await client.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenantId]);
    const email = change.email.trim().toLowerCase();
    const people = await readLogins(client, tenantId, email, actorId);
    requireUserManager(people.find((u) => u.id === actorId));
    const person = pickLogin(people, email);
    if (!person.is_active) {
      throw new ConflictError({ key: 'user.access.archived', params: { email: person.email } });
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
    // Giving one whose id is stored as Postgres writes it changes nothing; taking one away leaves no spelling of it.
    // NOTE: one stored only in another spelling gets the canonical id in its place, because
    // unattended-grants.ts compares the text: giving the access again is the way out of its refusal.
    // The same goes for a list stored as a text, which that comparison and an administrator's own acts do not read.
    const held = new Set(before.map((id) => canonicalEntityId(id)));
    const moved = action === 'add' ? [...wanted].filter((id) => !person.stored_as_list || !before.includes(id)) : before.filter((id) => wanted.has(canonicalEntityId(id)));
    const respelled = new Set(action === 'add' ? moved.filter((id) => held.has(id)) : []);
    const after =
      action === 'add'
        ? [...respell(before, respelled), ...moved.filter((id) => !respelled.has(id))]
        : before.filter((id) => !wanted.has(canonicalEntityId(id)));

    const result: EntityAccessResult = {
      id: person.id,
      email: person.email,
      changed: moved.length > 0,
      entities: describeEntities(moved.length > 0 ? moved : [...wanted], firm),
      respelled: describeEntities([...respelled], firm),
      before: describeEntities(before, firm),
      after: describeEntities(after, firm),
      lacksPermissions: person.permissions.length === 0,
    };
    if (dryRun || !result.changed) return result;

    const updated = await client.query(
      `UPDATE public.users SET accessible_entities = $3::jsonb, updated_at = NOW()
        WHERE tenant_id = $1 AND id = $2 AND is_active = true`,
      [tenantId, person.id, JSON.stringify(after)]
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
      oldValues: { accessible_entities: before },
      newValues: {
        accessible_entities: after,
        email: person.email,
        [action === 'add' ? 'granted' : 'revoked']: forTheTrail(result.entities.filter((e) => !respelled.has(e.id))),
        ...(respelled.size > 0 && { respelled: forTheTrail(result.respelled) }),
      },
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
    return {
      id: u.id,
      email: u.email,
      roles: u.roles,
      permissions: u.permissions,
      is_active: u.is_active,
      last_login_at: u.last_login_at,
      created_at: u.created_at,
      entities: describeEntities(u.accessible_entities, await firmEntities(client, tenantId)),
    };
  });
}
