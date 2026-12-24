import { query } from '../../database/connection.js';
import type { ValidationError } from '../../utils/errors.js';
import { askedJurisdictionSql, defaultIn } from './policy-service.js';
import { whyUnreadable, type HeldRow } from './answer-check.js';
import { isPolicyShown } from './pending-catalog.js';
import type { JurisdictionCode } from '../jurisdiction/jurisdiction.js';

/** One value no engine reads, and every active entity whose books run on it. */
export interface UnreadableAnswer {
  key: string;
  why: ValidationError;
  entities: string[];
}

/**
 * THE READ-ONLY CENSUS OF THE PANEL (MNE-001-1276, #1520): what `getPolicy`
 * would stop at, for every active entity, before an operation finds it. The row
 * of a key is the one `getPolicy` picks (entity, then its jurisdiction, then the
 * tenant), and the check is its own. It writes nothing, so it can run before an
 * upgrade. A key that does not apply in the entity's jurisdiction is here too: a
 * reader that still asks for it stops all the same.
 */
export async function censusUnreadableAnswers(scope: { tenantId?: string } = {}): Promise<UnreadableAnswer[]> {
  const rows = await rowsInForce(scope);
  const found = new Map<string, UnreadableAnswer>();
  for (const { entity_name, ...row } of rows) {
    const why = whyUnreadable({ ...row, default_value: defaultIn(row.key, row.default_value, row.asked_jurisdiction) });
    if (!why) continue;
    const same = found.get(why.message);
    if (same) same.entities.push(entity_name);
    else found.set(why.message, { key: row.key, why, entities: [entity_name] });
  }
  return [...found.values()];
}

/** An active entity whose row in force still says an option the panel retired (MNE-001-1307). */
export interface EntityOnRetiredOption {
  tenantId: string;
  entityId: string;
  entityName: string;
}

/** The entities whose row in force for `key` still says `retired`, where the key applies. It writes nothing. */
export async function entitiesOnRetiredOption(
  key: string, retired: string, scope: { tenantId?: string; entityId?: string } = {}
): Promise<EntityOnRetiredOption[]> {
  const rows = await rowsInForce({ ...scope, key });
  return rows
    .filter((r) => r.status === 'resolved' && r.resolved_value === retired && isPolicyShown(key, r.asked_jurisdiction as JurisdictionCode | null))
    .map((r) => ({ tenantId: r.tenant_id, entityId: r.entity_id, entityName: r.entity_name }));
}

type RowInForce = HeldRow & { entity_id: string; entity_name: string; tenant_id: string };

/** The row `getPolicy` picks of each key, for every active entity of the scope. */
async function rowsInForce(scope: { tenantId?: string; entityId?: string; key?: string }): Promise<RowInForce[]> {
  const { rows } = await query<RowInForce>(
    `SELECT e.id AS entity_id, e.name AS entity_name, e.tenant_id, e.asked_jurisdiction, p.*
       FROM (SELECT l.id, l.tenant_id, l.name,
                    ${askedJurisdictionSql('l.tenant_id', 'l.id', 'NULL')} AS asked_jurisdiction
               FROM legal_entities l
              WHERE l.is_active = true AND ($1::uuid IS NULL OR l.tenant_id = $1::uuid) AND ($2::uuid IS NULL OR l.id = $2::uuid)) e
       CROSS JOIN LATERAL (
         SELECT DISTINCT ON (key) key, status, resolved_value, default_value
           FROM policy_decisions
          WHERE tenant_id = e.tenant_id AND (entity_id IS NULL OR entity_id = e.id)
            AND (jurisdiction IS NULL OR jurisdiction = e.asked_jurisdiction)
            AND ($3::text IS NULL OR key = $3)
          ORDER BY key, entity_id IS NULL ASC, jurisdiction IS NULL ASC
       ) p
      ORDER BY p.key COLLATE "C", e.name COLLATE "C"`,
    [scope.tenantId ?? null, scope.entityId ?? null, scope.key ?? null]
  );
  return rows;
}
