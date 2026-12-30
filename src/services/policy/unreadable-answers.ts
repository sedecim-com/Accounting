import { query } from '../../database/connection.js';
import { askedJurisdictionSql, staleAnswer, type PolicyRow } from './policy-service.js';
import { getPolicySpec, isPolicyShown } from './pending-catalog.js';
import type { JurisdictionCode } from '../jurisdiction/jurisdiction.js';

/** An active entity whose row in force still says what is no option of the key today (MNE-001-1307). */
export interface EntityOnRetiredOption {
  tenantId: string;
  entityId: string;
  entityName: string;
  /** What the row says: the retired option, or a text that never was one. */
  answer: string;
}

/**
 * The entities whose row in force for `key` still says what is no option of it (`staleAnswer`), answered or reopened
 * since, where the key applies. It writes nothing.
 */
export async function entitiesOnRetiredOption(
  key: string, scope: { tenantId?: string; entityId?: string } = {}
): Promise<EntityOnRetiredOption[]> {
  const rows = await rowsInForce({ ...scope, key });
  return rows
    .filter((r) => isPolicyShown(key, r.asked_jurisdiction as JurisdictionCode | null))
    .flatMap((r) => {
      const answer = staleAnswer(getPolicySpec(key), r.resolved_value);
      return answer === null ? [] : [{ tenantId: r.tenant_id, entityId: r.entity_id, entityName: r.entity_name, answer }];
    });
}

type RowInForce = Pick<PolicyRow, 'resolved_value' | 'asked_jurisdiction'>
  & { entity_id: string; entity_name: string; tenant_id: string };

/** The row `getPolicy` picks of the key, for every active entity of the scope. */
async function rowsInForce(scope: { tenantId?: string; entityId?: string; key: string }): Promise<RowInForce[]> {
  const { rows } = await query<RowInForce>(
    `SELECT e.id AS entity_id, e.name AS entity_name, e.tenant_id, e.asked_jurisdiction, p.*
       FROM (SELECT l.id, l.tenant_id, l.name,
                    ${askedJurisdictionSql('l.tenant_id', 'l.id', 'NULL')} AS asked_jurisdiction
               FROM legal_entities l
              WHERE l.is_active = true AND ($1::uuid IS NULL OR l.tenant_id = $1::uuid) AND ($2::uuid IS NULL OR l.id = $2::uuid)) e
       CROSS JOIN LATERAL (
         SELECT resolved_value
           FROM policy_decisions
          WHERE tenant_id = e.tenant_id AND key = $3
            AND (entity_id IS NULL OR entity_id = e.id)
            AND (jurisdiction IS NULL OR jurisdiction = e.asked_jurisdiction)
          ORDER BY entity_id IS NULL ASC, jurisdiction IS NULL ASC
          LIMIT 1
       ) p
      ORDER BY e.name COLLATE "C"`,
    [scope.tenantId ?? null, scope.entityId ?? null, scope.key]
  );
  return rows;
}
