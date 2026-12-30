import type pg from 'pg';
import { getClient } from './connection.js';

/**
 * One snapshot for a paper that takes more than one statement to read, and no
 * write possible: what another session commits in between is in every figure
 * or in none. The level travels in the BEGIN, so this cannot go through
 * `withTransaction` (it opens with a bare BEGIN and sets the tenant first).
 * The tenant is set the same way connection.ts does: set_config, local to the
 * transaction.
 */
export async function inReadOnlySnapshot<T>(tenantId: string, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenantId]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
