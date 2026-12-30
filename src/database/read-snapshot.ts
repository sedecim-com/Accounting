import type pg from 'pg';
import { getClient } from './connection.js';

/**
 * One snapshot for everything `run` reads, and no write possible: the
 * level travels in the BEGIN, so this cannot go through `withTransaction`
 * (it opens with a bare BEGIN and sets the tenant first). The tenant is set
 * the same way connection.ts does: set_config, local to the transaction.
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
