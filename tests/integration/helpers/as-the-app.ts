import pg from 'pg';
import { config } from '../../../src/config/index.js';
import { closeDatabase } from '../../../src/database/connection.js';

/**
 * THE SUITE'S DATABASE, SEEN BY THE ROLE OF THE APPLICATION.
 *
 * The suite connects as a superuser, and a superuser is asked for neither
 * privileges nor policies. These two put `mnemosine_app` in its place: a role
 * belongs to the cluster, so it is there wherever scripts/provision-roles.sql
 * ran (CI's integration job runs it, and so does scripts/setup.sh), and
 * rls-policies.sql granted it what an installation grants. Without the role
 * they fail: a spec that skipped would say nothing.
 */
export const APP_ROLE = 'mnemosine_app';

/** Runs one statement as the application, with or without a tenant set, and undoes it. */
export async function asTheApp<T extends pg.QueryResultRow = Record<string, unknown>>(
  admin: pg.Client,
  tenantId: string | null,
  sql: string,
  params: unknown[] = []
): Promise<pg.QueryResult<T>> {
  await admin.query('BEGIN');
  try {
    if (tenantId !== null) await admin.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenantId]);
    await admin.query(`SET LOCAL ROLE ${APP_ROLE}`);
    return await admin.query<T>(sql, params);
  } finally {
    await admin.query('ROLLBACK');
  }
}

/**
 * Points the program's own pool at the application's role, for a spec that runs
 * commands or services. Returns what puts the suite's pool back.
 */
export async function poolAsTheApp(): Promise<() => Promise<void>> {
  const database = config.database as { url: string };
  const suiteUrl = database.url;
  await closeDatabase();
  const u = new URL(suiteUrl);
  u.searchParams.set('options', `-c role=${APP_ROLE}`);
  database.url = u.toString();
  return async () => {
    await closeDatabase();
    database.url = suiteUrl;
  };
}
