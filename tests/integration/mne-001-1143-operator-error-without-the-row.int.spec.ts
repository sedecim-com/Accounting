import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { format } from 'node:util';
import pg from 'pg';
import { applyMigrations } from '../../src/database/migrate';

/**
 * A MIGRATION THAT FAILS ON A ROW DOES NOT PRINT THE ROW (#1345 · MNE-001-1143).
 *
 * Postgres answers a broken constraint with «Failing row contains (…)», every
 * column of it, and the runner used to print the error whole. The bench is a
 * scratch database and a scratch migrations directory. The identifier is
 * synthetic and obviously fake.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL ||
  process.env.MIGRATION_DATABASE_URL ||
  process.env.DATABASE_URL;

const DATABASE = `mnem_row_${randomBytes(4).toString('hex')}`;
const RFC = 'ZZZZ991143ZZ9';
const BREAKS_A_CHECK = `
  CREATE TABLE workers_probe (id int, tax_id text, CONSTRAINT workers_probe_id_positive CHECK (id > 0));
  INSERT INTO workers_probe VALUES (-1, '${RFC}');`;

const urlWithDatabase = (url: string, database: string): string => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};

let admin: pg.Client;
let client: pg.Client;
let tmpRoot: string;
const argv = process.argv;

/** Runs the scratch directory through the real runner and returns what it wrote to stderr. */
async function run(options: { migration?: string; hardening?: string; flags?: string[] }): Promise<{ ok: boolean; err: string }> {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'run-'));
  const migrationsDir = path.join(dir, 'migrations');
  fs.mkdirSync(migrationsDir);
  // A copy without migrations does not reach its policies (MNE-001-1391).
  fs.writeFileSync(path.join(migrationsDir, options.migration ? '001_probe.sql' : '000_nothing.sql'), options.migration ?? 'SELECT 1;');
  const hardeningPath = options.hardening ? path.join(dir, 'policies.sql') : null;
  if (hardeningPath) fs.writeFileSync(hardeningPath, options.hardening as string);
  process.argv = [...argv, ...(options.flags ?? [])];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const ok = await applyMigrations(client, { migrationsDir, hardeningPath });
  return { ok, err: err.mock.calls.map((c) => format(...(c as unknown[]))).join('\n') };
}

beforeAll(async () => {
  if (!ADMIN) throw new Error('missing TEST_ADMIN_DATABASE_URL / MIGRATION_DATABASE_URL / DATABASE_URL');
  admin = new pg.Client({ connectionString: urlWithDatabase(ADMIN, 'postgres') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DATABASE}`);
  client = new pg.Client({ connectionString: urlWithDatabase(ADMIN, DATABASE) });
  await client.connect();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mnem-migrate-row-'));
});

afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await client?.end().catch(() => undefined);
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.end();
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('npm run migrate on a row that breaks a constraint', () => {
  it('names the code, the constraint and the table, never the row, and says how to ask for it', async () => {
    const { ok, err } = await run({ migration: BREAKS_A_CHECK });
    expect(ok).toBe(false);
    expect(err).toContain('Migration failed:');
    for (const kept of ['23514', 'workers_probe_id_positive', 'workers_probe']) expect(err).toContain(kept);
    expect(err).not.toContain(RFC);
    expect(err).not.toContain('Failing row');
    expect(err).toContain('--show-row');
  });

  it('the isolation policies, the last step, neither', async () => {
    const { ok, err } = await run({ hardening: BREAKS_A_CHECK });
    expect(ok).toBe(false);
    expect(err).toContain('Hardening failed:');
    expect(err).toContain('23514');
    expect(err).not.toContain(RFC);
  });

  it('prints the row to whoever types --show-row', async () => {
    const { ok, err } = await run({ migration: BREAKS_A_CHECK, flags: ['--show-row'] });
    expect(ok).toBe(false);
    expect(err).toContain(`Failing row contains (-1, ${RFC})`);
  });
});
