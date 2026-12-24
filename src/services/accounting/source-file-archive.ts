import { createHash } from 'node:crypto';
import type pg from 'pg';

// ============================================================
// MNE-001-954 (#1078) · THE FILE A MIGRATION LOAD WAS BUILT FROM
//
// `chart import` and `opening-balance import` keep the bytes they read and
// their SHA-256 in `migration_source_files` (migration 371), in the same
// transaction as the load, the way `sat package download` keeps the SAT's
// ZIPs (310). The audit rows of the load carry the fingerprint, which is the
// key back to the bytes.
//
// `customer import`, `vendor import` and `asset import` do the same since
// MNE-001-1270. Their loads made before it have the fingerprint and no row
// here: a reader that finds none says that the file was not kept.
//
// The CLI hands the services the file as a Buffer, so the fingerprint is the
// one the auditor computes on the file on disk. A caller that passes a string
// archives its UTF-8 bytes: the same bytes for a file that was UTF-8.
// ============================================================

/**
 * Which file of the migration a row holds. Values are English (docs/language.md rule 4).
 *
 * SECURITY: the employees' file has no kind here, on purpose. It carries RFC,
 * CURP and NSS, and these bytes are stored readable and never deleted.
 */
export type SourceFileKind = 'chart_of_accounts' | 'trial_balance' | 'customers' | 'vendors' | 'fixed_assets';

export interface SourceFile {
  bytes: Buffer;
  /** Lowercase hex, as `sha256sum` prints it. */
  sha256: string;
}

/** The bytes a load read and their fingerprint. */
export function sourceFileOf(content: string | Buffer): SourceFile {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** The text the XML readers parse, decoded as the CLI always decoded it. */
export function sourceText(content: string | Buffer): string {
  return typeof content === 'string' ? content : content.toString('utf8');
}

/**
 * Keeps the file inside the load's transaction. A file this entity already
 * archived under the same kind is left alone: the first row stays, and the
 * new audit row names the same fingerprint.
 */
export async function archiveSourceFile(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  kind: SourceFileKind,
  file: SourceFile,
  userId: string
): Promise<{ archived: boolean }> {
  const r = await client.query(
    `INSERT INTO migration_source_files
       (tenant_id, entity_id, kind, content, content_sha256, size_bytes, archived_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT ON CONSTRAINT uq_migration_source_files DO NOTHING`,
    [scope.tenantId, scope.entityId, kind, file.bytes, file.sha256, file.bytes.length, userId]
  );
  return { archived: r.rowCount === 1 };
}
