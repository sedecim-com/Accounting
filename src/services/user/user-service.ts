import bcrypt from 'bcryptjs';
import type pg from 'pg';
import { withTransaction, query } from '../../database/connection.js';
import { ValidationError, ConflictError, NotFoundError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { ensureSystemUser, SYSTEM_USER_EMAIL } from '../entity/entity-service.js';
import { ROLES, type RoleName } from '../../auth/roles.js';

// ============================================================
// USERS — the logins of one firm, managed without a terminal (#326)
//
// Until MNE-001-086 the only door that created a human login was the
// interactive wizard (`init --section users`), which reads the password with
// hidden echo and therefore cannot run in a script. These functions are the
// reusable service behind `mnemosine user create|list|archive`.
//
// SECURITY: `public.users` sits outside RLS, so every statement here carries
// `tenant_id` in its WHERE; the caller resolves the tenant once. The password
// arrives as a value and leaves only as a bcrypt hash: it is never returned,
// logged, or written to the audit trail.
// ============================================================

/** Shared with the wizard, so both doors enforce the same floor. */
export const MIN_PASSWORD = 12;
/** bcrypt ignores every byte past the 72nd; a longer secret would be silently truncated. */
export const MAX_PASSWORD_BYTES = 72;
export const BCRYPT_ROUNDS = 12;

/** The role the tenant's system account carries: never a login, never listed. */
const SYSTEM_ROLE = 'system';

export interface UserRow {
  id: string;
  email: string;
  roles: string[];
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
}

export interface CreateUserInput {
  tenantId: string;
  email: string;
  /** A role name of src/auth/roles.ts, or its Spanish alias. */
  role: string;
  password: string;
  /** Who creates it: an active user of the firm. Absent only while the firm has none (see `signerOf`). */
  operatorId?: string;
}

/** Why the row of a firm's first login names the system: nobody was there to sign it. */
export const FIRST_USER_REASON = 'First login of the firm: it had no active user yet, so the system signs it.';

/** A role name or its alias (`dueño` → `owner`), or a validation error listing them. */
export function resolveRole(input: string): RoleName {
  const wanted = input.trim().toLowerCase();
  for (const [name, spec] of Object.entries(ROLES) as Array<[RoleName, (typeof ROLES)[RoleName]]>) {
    if (name === wanted || spec.alias === wanted) return name;
  }
  throw new ValidationError(
    `Unknown role "${input}". Roles: ${Object.keys(ROLES).join(', ')}.`
  );
}

/**
 * The one password rule of both doors (the wizard and `user create`): at
 * least MIN_PASSWORD characters counted as code points, at most
 * MAX_PASSWORD_BYTES bytes of UTF-8. The message names the rule, never the value.
 */
export function validatePassword(password: string): void {
  if ([...password].length < MIN_PASSWORD) {
    throw new ValidationError(`The password is too short: at least ${MIN_PASSWORD} characters.`);
  }
  if (Buffer.byteLength(password, 'utf-8') > MAX_PASSWORD_BYTES) {
    throw new ValidationError(
      `The password is too long: bcrypt keeps only the first ${MAX_PASSWORD_BYTES} bytes.`
    );
  }
}

/** Validates what can be checked before a connection is taken. */
export function normalizeUserInput(input: CreateUserInput): { email: string; role: RoleName } {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 255) {
    throw new ValidationError(`"${input.email}" is not a usable email address.`);
  }
  const role = resolveRole(input.role);
  validatePassword(input.password);
  return { email, role };
}

/**
 * The firm a user command acts on: the one named (--tenant or
 * MNEMOSINE_TENANT) when it exists, the only one when there is one, and a
 * refusal naming them all when there are several. Guessing would put one
 * firm's staff into another firm's books.
 */
export async function resolveUserTenant(named: string | null | undefined): Promise<string> {
  if (named) {
    const found = await query<{ id: string }>('SELECT id FROM public.tenants WHERE id::text = $1', [named]);
    if (found.rows.length === 0) throw new NotFoundError(`Tenant ${named}`);
    return found.rows[0].id;
  }
  const all = await query<{ id: string; name: string }>(
    'SELECT id, name FROM public.tenants ORDER BY created_at ASC, id ASC'
  );
  if (all.rows.length === 1) return all.rows[0].id;
  if (all.rows.length === 0) {
    throw new ValidationError('This installation has no tenant yet: mnemosine tenant create <name>.');
  }
  throw new ValidationError(
    'This installation has more than one tenant: name the firm with --tenant.\n' +
      all.rows.map((t) => `  - ${t.name} → ${t.id}`).join('\n')
  );
}

/** Whether somebody of the firm can sign yet. */
export async function hasActiveUser(tenantId: string): Promise<boolean> {
  const r = await query(
    'SELECT 1 FROM public.users WHERE tenant_id = $1 AND is_active = true AND NOT roles @> $2::jsonb LIMIT 1',
    [tenantId, JSON.stringify([SYSTEM_ROLE])]
  );
  return r.rows.length > 0;
}

interface Signer { id: string; email: string; bySystem: boolean }

/**
 * Who a change of the firm's logins is attributed to (#1517 · MNE-001-1340):
 * the person who made it, active and of this firm. The system account signs
 * only the first login, when nobody else could; from the second on, a caller
 * that names nobody is refused, because the trail cannot be corrected later.
 */
async function signerOf(client: pg.PoolClient, tenantId: string, operatorId?: string): Promise<Signer> {
  const active = await client.query<{ id: string; email: string }>(
    `SELECT id, email FROM public.users
      WHERE tenant_id = $1 AND is_active = true AND NOT roles @> $2::jsonb AND ($3::uuid IS NULL OR id = $3::uuid)
      LIMIT 1`,
    [tenantId, JSON.stringify([SYSTEM_ROLE]), operatorId ?? null]
  );
  if (operatorId) {
    if (active.rows.length === 0) throw new NotFoundError(`Active user ${operatorId} in this firm`);
    return { ...active.rows[0], bySystem: false };
  }
  if (active.rows.length > 0) {
    throw new ValidationError('This firm already has users: say who makes the change; nothing was changed.');
  }
  return { id: await ensureSystemUser(client, tenantId), email: SYSTEM_USER_EMAIL, bySystem: true };
}

/** Runs `fn` with the tenant set for this transaction, so audit rows pass RLS. */
async function inTenant<T>(
  tenantId: string,
  operatorId: string | undefined,
  fn: (client: pg.PoolClient, signer: Signer) => Promise<T>
): Promise<T> {
  return withTransaction(async (client) => {
    await client.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenantId]);
    return fn(client, await signerOf(client, tenantId, operatorId));
  });
}

/**
 * Creates a login with one role of the catalog. A second create of the same
 * address is a conflict, never an update: silently changing an existing
 * user's role is what the wizard's upsert did, and a retried script must not
 * be able to do it.
 */
export async function createUser(
  input: CreateUserInput
): Promise<{ id: string; email: string; role: RoleName; signedBy: string; signedBySystem: boolean }> {
  const { email, role } = normalizeUserInput(input);
  const hash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  return inTenant(input.tenantId, input.operatorId, async (client, signer) => {
    // Addresses are compared case-insensitively: an OIDC login is stored as
    // the provider spelled it (Ana@Example.com), and the UNIQUE constraint on
    // (tenant_id, email) is case-sensitive, so ON CONFLICT alone would let a
    // second row in for the same person.
    const taken = await client.query(
      'SELECT 1 FROM public.users WHERE tenant_id = $1 AND lower(email) = $2',
      [input.tenantId, email]
    );
    if (taken.rows.length > 0) {
      throw new ConflictError(`User ${email} already exists in this firm; nothing was changed.`);
    }
    const created = await client.query<{ id: string }>(
      `INSERT INTO public.users (tenant_id, email, password_hash, first_name, roles, permissions, accessible_entities)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, '[]'::jsonb)
       ON CONFLICT (tenant_id, email) DO NOTHING
       RETURNING id`,
      [input.tenantId, email, hash, email.split('@')[0], JSON.stringify([role]), JSON.stringify(ROLES[role].permissions)]
    );
    if (created.rows.length === 0) {
      throw new ConflictError(`User ${email} already exists in this firm; nothing was changed.`);
    }
    const id = created.rows[0].id;
    await registrarAuditoria(client, {
      tenantId: input.tenantId,
      legalEntityId: null,
      userId: signer.id,
      action: 'create',
      entityType: 'users',
      entityId: id,
      newValues: { email, roles: [role] },
      reason: signer.bySystem ? FIRST_USER_REASON : null,
    });
    return { id, email, role, signedBy: signer.email, signedBySystem: signer.bySystem };
  });
}

/** The logins of one firm, oldest first; the system account is not a login. */
export async function listUsers(tenantId: string): Promise<UserRow[]> {
  const r = await query<UserRow>(
    `SELECT id, email, roles, is_active, last_login_at, created_at
       FROM public.users
      WHERE tenant_id = $1 AND NOT roles @> $2::jsonb
      ORDER BY created_at ASC, id ASC`,
    [tenantId, JSON.stringify([SYSTEM_ROLE])]
  );
  return r.rows;
}

/**
 * Archives a login (is_active = false): it can no longer sign in, and nothing
 * it did is erased. The last active owner of a firm cannot be archived, since
 * nobody would be left who can manage the firm.
 */
export async function archiveUser(input: { tenantId: string; email: string; reason: string; operatorId?: string }): Promise<{ id: string; email: string }> {
  const email = input.email.trim().toLowerCase();
  return inTenant(input.tenantId, input.operatorId, async (client, signer) => {
    // Locking the active owners serialises two concurrent archives of the
    // last two owners, which would otherwise each see the other one left.
    const owners = await client.query<{ email: string }>(
      `SELECT email FROM public.users
        WHERE tenant_id = $1 AND is_active = true AND roles @> '["owner"]'::jsonb
        FOR UPDATE`,
      [input.tenantId]
    );
    // Case-insensitive throughout: OIDC provisioning stores the address as the
    // provider spelled it, and `user archive` lower-cases what it is given.
    if (owners.rows.length === 1 && owners.rows[0].email.toLowerCase() === email) {
      throw new ValidationError(`${email} is the last active owner of this firm; create another owner first.`);
    }

    const matches = await client.query<{ id: string; email: string; is_active: boolean }>(
      `SELECT id, email, is_active FROM public.users
        WHERE tenant_id = $1 AND lower(email) = $2 AND NOT roles @> $3::jsonb
        FOR UPDATE`,
      [input.tenantId, email, JSON.stringify([SYSTEM_ROLE])]
    );
    if (matches.rows.length === 0) throw new NotFoundError(`User ${email} in this firm`);
    const active = matches.rows.filter((u) => u.is_active);
    if (active.length === 0) throw new ConflictError(`User ${email} is already archived.`);
    if (active.length > 1) {
      // Rows older than the case-insensitive check may differ only in case;
      // archiving one of them by guess would leave the other able to sign in.
      throw new ConflictError(
        `${active.length} active logins match ${email} ignoring case (${active.map((u) => u.email).join(', ')}); ` +
          'nothing was changed.'
      );
    }
    const target = active[0];
    const updated = await client.query<{ id: string }>(
      `UPDATE public.users SET is_active = false, updated_at = NOW()
        WHERE tenant_id = $1 AND id = $2
        RETURNING id`,
      [input.tenantId, target.id]
    );
    const id = updated.rows[0].id;
    await registrarAuditoria(client, {
      tenantId: input.tenantId,
      legalEntityId: null,
      userId: signer.id,
      action: 'update',
      entityType: 'users',
      entityId: id,
      oldValues: { is_active: true },
      newValues: { is_active: false },
      reason: input.reason,
    });
    return { id, email: target.email };
  });
}
