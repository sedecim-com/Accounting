import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { applyMigrations, MIGRATION_LOCK_NAME } from '../../src/database/migrate.js';

// The list of the SAT's grouping codes is loaded at the end of a run (MNE-001-1378),
// so an older copy must stop before it: it would write its own list over the one of
// a newer version. What stops it is the guard of MNE-001-1391 in the migrator.

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const DATABASE = `mnem_newer_${randomBytes(4).toString('hex')}`;

let admin: pg.Client;
let db: pg.Client;
let dir: string;

const connected = async (database: string): Promise<pg.Client> => {
  const url = new URL(ADMIN as string);
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
};
const folder = (name: string, files: Record<string, string>): string => {
  const at = path.join(dir, name);
  fs.mkdirSync(at);
  for (const [file, sql] of Object.entries(files)) fs.writeFileSync(path.join(at, file), sql);
  return at;
};
const applied = async () => (await db.query('SELECT filename FROM public.migrations ORDER BY id')).rows.map((r) => (r as { filename: string }).filename);
const codes = async () => (await db.query('SELECT 1 FROM sat_codigos_agrupadores')).rowCount;

beforeAll(async () => {
  admin = await connected('postgres');
  await admin.query(`CREATE DATABASE ${DATABASE}`);
  db = await connected(DATABASE);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnem-newer-'));
  await db.query(`CREATE TABLE sat_codigos_agrupadores (codigo varchar, nombre varchar, nivel smallint, codigo_padre varchar,
    naturaleza varchar, vigente_desde date, vigente_hasta date, PRIMARY KEY (codigo, vigente_desde))`);
});

afterAll(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin?.end();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('a copy older than the database, or with no migration of its own, applies no file, no policy and no list, and frees the lock', async () => {
  const hardeningPath = path.join(folder('policies', { 'policies.sql': 'CREATE TABLE hardened ();' }), 'policies.sql');
  const run = async (migrationsDir: string, policies: string | null = null) => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const ok = await applyMigrations(db, { migrationsDir, hardeningPath: policies, loadGroupingCodes: true });
      return { ok, said: JSON.stringify(said.mock.calls) };
    } finally {
      said.mockRestore();
    }
  };

  // The newer version migrated and loaded its list; one of its codes is taken away, so a load would show.
  expect(await run(folder('newer', { '001_a.sql': 'SELECT 1;', '003_c.sql': 'SELECT 1;' }))).toMatchObject({ ok: true });
  await db.query(`DELETE FROM sat_codigos_agrupadores WHERE codigo = '102.01'`);
  const before = { applied: await applied(), codes: await codes() };
  expect(before).toEqual({ applied: ['001_a.sql', '003_c.sql'], codes: 1079 });

  const older = await run(folder('older', { '001_a.sql': 'SELECT 1;', '002_b.sql': 'SELECT 1;' }), hardeningPath);
  expect(older.ok).toBe(false);
  expect(older.said).toContain('003_c.sql');
  const broken = await run(folder('broken', {}), hardeningPath);
  expect(broken.ok).toBe(false);
  expect(broken.said).toContain('has no migrations it can read in');

  expect({ applied: await applied(), codes: await codes() }).toEqual(before);
  expect((await db.query(`SELECT to_regclass('hardened') AS t`)).rows).toEqual([{ t: null }]);
  const held = await db.query('SELECT 1 FROM pg_locks WHERE locktype = $1 AND database = (SELECT oid FROM pg_database WHERE datname = $2)', ['advisory', DATABASE]);
  expect(held.rowCount, MIGRATION_LOCK_NAME).toBe(0);
});
