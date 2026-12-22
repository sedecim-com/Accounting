import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import pg from 'pg';
import type { CheckResult } from '../../src/ai/doctor-service.js';
import { createDatabaseSortingAsCi } from '../../src/database/ci-collation.js';

// ============================================================
// MNE-001-786 (#1293) · DOCTOR SAYS WHEN THE DATABASE IS NOT BORN WITH THE
// DECLARED ORDER OF TEXT, AND CHANGES NOTHING
//
// Two real databases on the suite's server: one born by byte (collation "C"),
// as on a cluster of the distribution's own package, and one born by the rule
// of src/database/ci-collation.ts. Doctor reads each through the application's
// own pool, so the module is loaded again with DATABASE_URL on that database.
// ============================================================

const id = crypto.randomBytes(4).toString('hex');
const BY_BYTE = `mnemosine_it_c_${id}`;
const DECLARED = `mnemosine_it_d_${id}`;
const withDatabase = (database: string): string => {
  const u = new URL(process.env.__IT_ADMIN_URL__!);
  u.pathname = `/${database}`;
  return u.toString();
};

async function checkOn(database: string): Promise<CheckResult> {
  const before = process.env.DATABASE_URL;
  process.env.DATABASE_URL = withDatabase(database);
  vi.resetModules();
  const { checkTextOrder } = await import('../../src/ai/doctor-service.js');
  const { closeDatabase } = await import('../../src/database/connection.js');
  try {
    return await checkTextOrder();
  } finally {
    await closeDatabase();
    process.env.DATABASE_URL = before;
    vi.resetModules();
  }
}

describe('MNE-001-786 — doctor and the order of text of a deployment', () => {
  let admin: pg.Client;
  const rowOf = async (database: string): Promise<unknown> =>
    (await admin.query('SELECT to_jsonb(d) AS row FROM pg_database d WHERE datname = $1', [database])).rows[0];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: withDatabase('postgres') });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${BY_BYTE} TEMPLATE template0 LOCALE_PROVIDER libc LOCALE 'C'`);
    await createDatabaseSortingAsCi(admin, DECLARED, `CREATE DATABASE ${DECLARED}`);
  });
  afterAll(async () => {
    for (const database of [BY_BYTE, DECLARED]) await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.end();
  });

  it('warns, with the remedy, on a database that sorts by byte, and leaves it as it was', async () => {
    const before = await rowOf(BY_BYTE);
    const r = await checkOn(BY_BYTE);
    expect([r.id, r.level]).toEqual(['database-text-collation', 'warn']);
    expect(r.detail).toContain('sorts text as C');
    expect(r.detail).toContain('en_US.utf8');
    expect(r.fix).toContain('docs/RUNBOOK.md');
    expect(await rowOf(BY_BYTE)).toEqual(before);
  });

  it('is content with a database born by the declared rule, stand-in included', async () => {
    const r = await checkOn(DECLARED);
    expect([r.level, r.fix]).toEqual(['ok', undefined]);
  });
});
