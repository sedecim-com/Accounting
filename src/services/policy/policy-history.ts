import { query } from '../../database/connection.js';
import { askedJurisdictionSql, type PolicyContext, type PolicyLink } from './policy-service.js';

// ============================================================
// THE HISTORY OF THE PANEL, FOR A PERSON TO READ (#1520 · MNE-001-1342)
//
// policy_decisions keeps the answer in force; policy_decision_history keeps
// each one, written by policy-service.ts in the transaction that changes it.
// The answer that decided an entry is part of what supports it, and the
// accounting a taxpayer keeps includes its working papers and records (CFF
// art. 28 fr. I inciso A), in electronic means (fr. III).
//
// CONTRACT: no engine reads this. What governs an operation is `getPolicy`;
// this says what governed on a past day.
// ============================================================

export type PolicyEvent = 'answered' | 'dismissed' | 'reopened';

export interface PolicyHistoryRow {
  event: PolicyEvent;
  /** What governed from then on: the answer, or the default of that day. Null only on a dismissal older than the history. */
  value: string | null;
  decidedBy: string | null;
  reason: string | null;
  effectiveFrom: Date;
  /** Whose answer it was: the entity's own, or the tenant's for one jurisdiction or for all. */
  scope: Extract<PolicyLink, 'entity' | 'tenant_jurisdiction' | 'tenant'>;
  /** The answer in force when the history began: the ones before it are not known. */
  carriedOver: boolean;
}

/**
 * Every row that may have governed `key` in the scope, oldest first: the
 * entity's own and the tenant answers it inherits, each with its scope. With
 * no entity, the tenant answers alone.
 */
export async function listPolicyHistory(ctx: PolicyContext, key: string): Promise<PolicyHistoryRow[]> {
  const { rows } = await query<{
    event: PolicyEvent; value: string | null; decided_by: string | null; reason: string | null;
    effective_from: Date; scope: PolicyHistoryRow['scope']; carried_over: boolean;
  }>(
    `SELECT event, value, decided_by, reason, effective_from, carried_over,
            CASE WHEN entity_id IS NOT NULL THEN 'entity' WHEN jurisdiction IS NOT NULL THEN 'tenant_jurisdiction' ELSE 'tenant' END AS scope
       FROM policy_decision_history
      WHERE tenant_id = $1 AND key = $2 AND (entity_id IS NULL OR entity_id = $3::uuid)
        AND (jurisdiction IS NULL OR jurisdiction = ${askedJurisdictionSql('$1', '$3', '$4')})
      ORDER BY seq`,
    [ctx.tenantId, key, ctx.entityId ?? null, ctx.jurisdiction ?? null]
  );
  return rows.map((r) => ({
    event: r.event, value: r.value, decidedBy: r.decided_by, reason: r.reason,
    effectiveFrom: new Date(r.effective_from), scope: r.scope, carriedOver: r.carried_over,
  }));
}
