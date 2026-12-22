import type pg from 'pg';
import { query } from '../../database/connection.js';

// ============================================================
// MNE-001-1186 (#592) · WHO IMPORTED THE BATCH AN ENTRY CAME FROM.
//
// Segregation of duties restricts whoever PREPARED the work, and for an
// imported entry that is whoever imported its batch: the entry's own
// `created_by` is whoever posted it, because one act writes both. `batch post`
// and `batch reverse` read the importer from the batch header; `entry reverse`
// and `entry void` start from the entry, and this file walks back from it
// (entry → staged row → batch → importer) so the two unitary doors of
// posting.ts ask the same question with the same person.
//
// It imports nothing of the engine: posting.ts reads it, and batch-service.ts,
// which imports posting.ts, takes the join from here.
// ============================================================

/**
 * WHO IMPORTED BATCH `b`, AS A USER OF ITS TENANT (#592).
 *
 * `created_by` is VARCHAR(255) (migration 045). `entry import` writes the
 * importer's user id there; a batch staged from the terminal before
 * MNE-001-642 holds their e-mail instead, and the four-eyes lock compared
 * that e-mail with the poster's user id, so it never bit. Both forms resolve
 * here to the same user row, inside the batch's own tenant and in the
 * statement that already reads the header. The id match wins, so an e-mail
 * that spells somebody's id cannot stand in for them. `is_active` is not
 * asked: whoever imported is still that person after they are deactivated.
 */
export const IMPORTER_OF_B = `LEFT JOIN LATERAL (
         SELECT u.id, u.email
           FROM users u
          WHERE u.tenant_id = b.tenant_id
            AND (u.id::text = b.created_by OR u.email = b.created_by)
          ORDER BY (u.id::text = b.created_by) DESC
          LIMIT 1
       ) importer ON true`;

/**
 * The batch an entry was posted from and the user id of its importer (or the
 * raw `created_by` when it is no user of the tenant). `rowId` is the entry's
 * `source_id`: a batch entry carries its staged ROW there, not its batch.
 * Null when no batch of this tenant and entity holds that row. A null client
 * reads through the pool: the CLI's preview has no transaction.
 */
export async function importedBatchOf(
  client: pg.PoolClient | null,
  scope: { tenantId: string; entityId: string },
  rowId: string
): Promise<{ batchId: string; importer: string } | null> {
  const sql =
    `SELECT b.id AS batch_id, COALESCE(importer.id::text, b.created_by) AS importer
       FROM journal_entry_import_rows r
       JOIN journal_entry_import_batches b ON b.id = r.batch_id AND b.tenant_id = r.tenant_id
       ${IMPORTER_OF_B}
      WHERE r.id = $1 AND r.tenant_id = $2 AND b.entity_id = $3`;
  const params = [rowId, scope.tenantId, scope.entityId];
  const r = client
    ? await client.query<{ batch_id: string; importer: string }>(sql, params)
    : await query<{ batch_id: string; importer: string }>(sql, params);
  return r.rows[0] ? { batchId: r.rows[0].batch_id, importer: r.rows[0].importer } : null;
}
