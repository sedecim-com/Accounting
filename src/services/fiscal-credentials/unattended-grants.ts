import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { AppError, ConflictError, ForbiddenError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';

// ============================================================
// THE APPROVAL OF UNATTENDED CREDENTIAL USE (#441, MNE-001-429)
//
// SECURITY: a run with nobody present may use an entity's credential only under
// an approval a person gave for that entity, that stored credential and that one
// operation (migration 416). `withCredential` and the SAT token cache ask
// `liveGrant` before the vault is read. Only a person gives one: nothing here
// extends an approval, and every new one is a new row.
//
// An approval ends when it is withdrawn, when it lapses, and with its
// credential: storing one (the same certificate again included) or revoking it
// withdraws what was approved for the earlier one.
// ============================================================

/** The only operation a person can approve. CONTRACT: the CHECK of migration 416. */
export type UnattendedOperation = 'sat_metadata_sync';
export type UnattendedMode = 'once' | 'always';

/**
 * NOTE: the version of the text a person reads before approving, stored on
 * every approval. Changing that text in either language means raising it, and
 * the `always` approvals given under an earlier version stop being live
 * (owner's answer 6 on #441).
 */
export const UNATTENDED_CONSENT_VERSION = '2026-11-1';

/** The roles that may approve (owner's answer 3 on #441). */
const APPROVER_ROLES = ['owner', 'admin'];

export interface UnattendedGrant {
  id: string;
  credentialId: string;
  operation: UnattendedOperation;
  mode: UnattendedMode;
  consentVersion: string;
  approvedBy: string;
  approverVerified: boolean;
  approvedAt: Date;
  expiresAt: Date;
  askClaimedAt: Date | null;
  revokedAt: Date | null;
  revokedBy: string | null;
  revokeReason: string | null;
  /** Still lets a run in: not withdrawn, not lapsed, and its credential stands. */
  live: boolean;
}

/** $1 = UNATTENDED_CONSENT_VERSION in every statement that reads this. */
const LIVE = `(g.revoked_at IS NULL AND g.expires_at > NOW()
   AND (g.mode = 'once' OR g.consent_version = $1)
   AND c.status = 'active' AND c.valid_to > NOW() AND c.unattended_access)`;

const SELECT = `
  SELECT g.id, g.credential_id AS "credentialId", g.operation, g.mode, g.consent_version AS "consentVersion",
         g.approved_by_email AS "approvedBy", g.approver_verified AS "approverVerified",
         g.approved_at AS "approvedAt", g.expires_at AS "expiresAt", g.ask_claimed_at AS "askClaimedAt",
         g.revoked_at AS "revokedAt", g.revoked_by AS "revokedBy", g.revoke_reason AS "revokeReason",
         ${LIVE} AS live
    FROM fiscal_credential_unattended_grants g
    JOIN fiscal_credentials c
      ON c.id = g.credential_id AND c.tenant_id = g.tenant_id AND c.entity_id = g.entity_id
   WHERE g.tenant_id = $2 AND g.entity_id = $3`;

/** The approval under which a run may use the entity's active credential now, or null. A plain read. */
export async function liveGrant(scope: EntityScope, operation: UnattendedOperation): Promise<UnattendedGrant | null> {
  const r = await query<UnattendedGrant>(
    `${SELECT} AND g.operation = $4 AND ${LIVE}`,
    [UNATTENDED_CONSENT_VERSION, scope.tenantId, scope.entityId, operation]
  );
  return r.rows[0] ?? null;
}

/** The entity's approvals, newest first, for `sat cred status` and `sat cred audit`. */
export async function listGrants(scope: EntityScope, limit = 50): Promise<UnattendedGrant[]> {
  const r = await query<UnattendedGrant>(
    `${SELECT} ORDER BY g.approved_at DESC LIMIT $4`,
    [UNATTENDED_CONSENT_VERSION, scope.tenantId, scope.entityId, limit]
  );
  return r.rows;
}

/**
 * Withdraws every approval of the entity that is not withdrawn yet, inside the
 * caller's transaction. Zero is a normal answer: most entities have none.
 */
export async function endGrants(
  client: pg.PoolClient, scope: EntityScope, end: { by: string; reason: string }
): Promise<string[]> {
  const r = await client.query<{ id: string }>(
    `UPDATE fiscal_credential_unattended_grants
        SET revoked_at = NOW(), revoked_by = $3, revoke_reason = $4
      WHERE tenant_id = $1 AND entity_id = $2 AND revoked_at IS NULL
      RETURNING id`,
    [scope.tenantId, scope.entityId, end.by, end.reason]
  );
  return r.rows.map((row) => row.id);
}

export interface GrantApproval {
  operation: UnattendedOperation;
  mode: UnattendedMode;
  /** The entity's RFC as the person typed it: the act that approves. */
  typedRfc: string;
  approver: { userId: string; email: string; verified: boolean };
}

/** Records a person's approval for the entity's active credential. It replaces an earlier one. */
export async function grant(scope: EntityScope, approval: GrantApproval): Promise<UnattendedGrant> {
  const { approver, mode, operation } = approval;
  await withTransaction(async (client) => {
    const may = await client.query(
      `SELECT 1 FROM users
        WHERE id = $1 AND tenant_id = $2 AND is_active = true
          AND roles ?| $3::text[] AND accessible_entities ? $4`,
      [approver.userId, scope.tenantId, APPROVER_ROLES, scope.entityId]
    );
    if (may.rows.length === 0) throw new ForbiddenError({ key: 'error.FORBIDDEN.sat_unattended_not_admin' });

    // Locked, so a credential stored or revoked at the same time either ends
    // this approval or makes this read see the new state.
    const found = await client.query<{ id: string; rfc: string; allowed: boolean }>(
      `SELECT id, rfc, unattended_access AS allowed FROM fiscal_credentials
        WHERE tenant_id = $1 AND entity_id = $2 AND credential_type = 'efirma' AND status = 'active' AND valid_to > NOW()
        FOR UPDATE`,
      [scope.tenantId, scope.entityId]
    );
    const credential = found.rows[0];
    if (!credential) throw new ConflictError({ key: 'sat.unattended.error.no_efirma' });
    if (!credential.allowed) throw new ConflictError({ key: 'sat.unattended.error.forbidden_by_efirma' });
    if (approval.typedRfc.trim().toUpperCase() !== credential.rfc.toUpperCase()) {
      throw new AppError(422, 'VALIDATION_ERROR', { key: 'sat.unattended.error.rfc_mismatch' });
    }

    await endGrants(client, scope, { by: approver.email, reason: 'replaced by a new approval' });
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO fiscal_credential_unattended_grants
         (tenant_id, entity_id, credential_id, operation, mode, consent_version,
          approved_by, approved_by_email, approver_verified, expires_at)
       SELECT c.tenant_id, c.entity_id, c.id, $4, $5::text, $6, $7, $8, $9,
              LEAST(c.valid_to, NOW() + CASE WHEN $5::text = 'once' THEN INTERVAL '72 hours' ELSE INTERVAL '12 months' END)
         FROM fiscal_credentials c
        WHERE c.id = $1 AND c.tenant_id = $2 AND c.entity_id = $3
       RETURNING id`,
      [credential.id, scope.tenantId, scope.entityId, operation, mode, UNATTENDED_CONSENT_VERSION,
        approver.userId, approver.email, approver.verified]
    );
    if (inserted.rowCount !== 1) throw new Error('The approval of unattended use was not written');
    await registrarAuditoria(client, {
      tenantId: scope.tenantId, legalEntityId: scope.entityId, userId: approver.userId, action: 'approve',
      entityType: 'fiscal_credential_unattended_grants', entityId: inserted.rows[0].id,
      newValues: { operation, mode, consent_version: UNATTENDED_CONSENT_VERSION, approver_verified: approver.verified },
    });
  });
  const live = await liveGrant(scope, operation);
  if (!live) throw new ConflictError({ key: 'sat.unattended.error.no_efirma' });
  return live;
}

/** Withdraws the entity's approval. The next signed call of a run in course is denied. */
export async function withdraw(
  scope: EntityScope, by: { userId: string; email: string; reason: string }
): Promise<{ withdrawn: number }> {
  return withTransaction(async (client) => {
    const ended = await endGrants(client, scope, { by: by.email, reason: by.reason });
    for (const id of ended) {
      await registrarAuditoria(client, {
        tenantId: scope.tenantId, legalEntityId: scope.entityId, userId: by.userId, action: 'update',
        entityType: 'fiscal_credential_unattended_grants', entityId: id,
        oldValues: { withdrawn: false }, newValues: { withdrawn: true }, reason: by.reason,
      });
    }
    return { withdrawn: ended.length };
  });
}

/**
 * Takes the one ask of a `once`. The answer goes to `requestDownload`, which
 * refuses an unattended ask that does not carry it; null = already taken.
 */
export async function claimAsk(scope: EntityScope, grantId: string): Promise<Date | null> {
  const r = await query<{ at: Date }>(
    `UPDATE fiscal_credential_unattended_grants SET ask_claimed_at = date_trunc('milliseconds', NOW())
      WHERE id = $1 AND tenant_id = $2 AND entity_id = $3
        AND mode = 'once' AND ask_claimed_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()
      RETURNING ask_claimed_at AS at`,
    [grantId, scope.tenantId, scope.entityId]
  );
  return r.rows[0]?.at ?? null;
}
