import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { hasPermission } from '../../auth/roles.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { findLogin, type Login } from './user-service.js';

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An entity of a person's list. `name` is null for an id that is no entity of the firm: the column has no foreign key. */
export interface AccessibleEntity {
  id: string;
  name: string | null;
  tax_id: string | null;
  is_active: boolean;
}

/** A login with its rights and the entities it can reach (`user show`). */
export interface UserDetail extends Omit<Login, 'accessible_entities'> {
  entities: AccessibleEntity[];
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
  /** What this change gives or takes; what was asked for when it changes nothing. */
  entities: AccessibleEntity[];
  /** The person's list before and after, in order: the API takes the first when a request names none. */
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

/** The stored ids as entities of the firm, in their order. */
function describeEntities(ids: readonly string[], firm: readonly AccessibleEntity[]): AccessibleEntity[] {
  return ids.map((id) => firm.find((e) => e.id === id) ?? { id, name: null, tax_id: null, is_active: false });
}

/** Exactly one entity among `candidates`, or a refusal: a guess here would open somebody else's books. */
function pickEntity(ref: string, candidates: readonly AccessibleEntity[]): AccessibleEntity {
  const wanted = ref.trim().toLowerCase();
  const found = UUID_RE.test(wanted)
    ? candidates.filter((e) => e.id === wanted)
    : candidates.filter((e) => wanted !== '' && (e.tax_id?.toLowerCase() === wanted || e.name?.toLowerCase().includes(wanted)));
  if (found.length === 0) throw new NotFoundError({ key: 'user.access.entity_not_found', params: { ref } });
  if (found.length > 1) {
    const matches = found.map((e) => `${e.name} (${e.tax_id}) → ${e.id}`).join('; ');
    throw new ConflictError({ key: 'user.access.entity_ambiguous', params: { ref, matches } });
  }
  return found[0];
}

/** A person of the firm, active and with `users:manage`. A machine credential is nobody who can answer for it. */
async function requireUserManager(client: pg.PoolClient, tenantId: string, actorId: string): Promise<void> {
  const { rows } = await client.query<{ permissions: unknown }>(
    `SELECT permissions FROM public.users
      WHERE id = $1 AND tenant_id = $2 AND is_active = true AND is_service_account = false`,
    [actorId, tenantId]
  );
  const granted = Array.isArray(rows[0]?.permissions) ? (rows[0].permissions as string[]) : [];
  if (!hasPermission(granted, MANAGES_USERS)) {
    throw new ForbiddenError({ key: 'error.FORBIDDEN.missing_permission', params: { permission: MANAGES_USERS } });
  }
}

/**
 * Gives a person entities of the firm, or takes them away, in one transaction
 * with its audit row. The person's row is locked before the list is read, so
 * two changes at the same time end with both applied.
 */
export async function changeEntityAccess(change: EntityAccessChange): Promise<EntityAccessResult> {
  const { tenantId, actorId, action, dryRun = false } = change;
  const reason = change.reason?.trim() ?? '';
  if (!dryRun && reason === '') throw new ValidationError({ key: 'user.access.reason_required' });

  return withTransaction(async (client) => {
    await client.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenantId]);
    await requireUserManager(client, tenantId, actorId);
    const person = await findLogin(client, tenantId, change.email, { lock: true });
    if (!person.is_active) {
      throw new ConflictError({ key: 'user.access.archived', params: { email: person.email } });
    }

    const firm = await firmEntities(client, tenantId);
    const before = person.accessible_entities;
    // An archived entity receives nobody new, and can still be taken away.
    const candidates = action === 'add' ? firm.filter((e) => e.is_active) : firm;
    const named =
      change.entities !== 'all'
        ? change.entities.map((ref) => pickEntity(ref, candidates).id)
        : action === 'add'
          ? candidates.map((e) => e.id)
          : before;
    if (change.entities === 'all' && action === 'add' && named.length === 0) {
      throw new NotFoundError({ key: 'user.access.firm_without_entities' });
    }
    const wanted = [...new Set(named)];
    const moved = wanted.filter((id) => before.includes(id) === (action === 'remove'));
    const after = action === 'add' ? [...before, ...moved] : before.filter((id) => !moved.includes(id));

    const result: EntityAccessResult = {
      id: person.id,
      email: person.email,
      changed: moved.length > 0,
      entities: describeEntities(moved.length > 0 ? moved : wanted, firm),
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
        [action === 'add' ? 'granted' : 'revoked']: result.entities.map((e) => ({ id: e.id, name: e.name })),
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
    const { accessible_entities, ...login } = await findLogin(client, tenantId, email, { lock: false });
    return { ...login, entities: describeEntities(accessible_entities, await firmEntities(client, tenantId)) };
  });
}
