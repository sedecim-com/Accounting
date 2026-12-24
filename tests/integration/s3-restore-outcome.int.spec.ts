import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import {
  crearRespaldo,
  restaurarRespaldo,
  verificarRespaldo,
  type Manifiesto,
} from '../../src/services/backup/backup-service.js';
import { textIn } from '../../src/utils/errors.js';
import { contentOfSealed, useThrowawayBackupKey, type BackupKeyForTests } from '../helpers/backup-key.js';

/**
 * WHAT A RESTORE SAYS IS WHAT IT DID (MNE-001-975 · #1365).
 *
 * With the real pg_restore, and with the role the install page creates for
 * backups: LOGIN CREATEDB BYPASSRLS and pg_read_all_data, no superuser. A
 * restore that stopped half-way, or that leaves fewer objects than the backup
 * holds, is a failure in `backup restore` and in `backup verify --restore`; one
 * that only lacks what that role may not do is a good one.
 */

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL || (process.env.MIGRATION_DATABASE_URL as string);
const TAG = randomBytes(4).toString('hex');
const SOURCE = `mnem_975_src_${TAG}`;
const TARGET = `mnem_975_dst_${TAG}`;
const ROLE = `mnem_975_backup_${TAG}`;
const HELD = { tables: 4, policies: 1, keys: 4, checks: 1, triggers: 1 };

const at = (base: string, role?: string): string => {
  const u = new URL(ADMIN);
  u.pathname = `/${base}`;
  if (role) {
    u.username = role;
    u.password = 'p975';
  }
  return u.toString();
};

async function rows<T extends pg.QueryResultRow>(url: string, sql: string, values: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query<T>(sql, values)).rows;
  } finally {
    await c.end();
  }
}
const exists = async (base: string): Promise<boolean> =>
  (await rows(at('postgres'), 'SELECT 1 FROM pg_database WHERE datname = $1', [base])).length === 1;
const dropTarget = () => rows(at('postgres'), `DROP DATABASE IF EXISTS ${TARGET} WITH (FORCE)`);

const saved = { url: process.env.DATABASE_URL, backup: process.env.BACKUP_DATABASE_URL, path: process.env.PATH };
let mine: BackupKeyForTests;
let dir: string;
let backup: string;

const manifestOf = (file: string): Manifiesto => JSON.parse(fs.readFileSync(`${file}.manifiesto.json`, 'utf8')) as Manifiesto;

/** Runs `act` with a pg_restore that does `script` when it restores; `$real` is the real one. */
async function withPgRestore<T>(script: string, act: () => Promise<T>): Promise<T> {
  const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
  const real = execFileSync('sh', ['-c', 'command -v pg_restore'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(bin, 'pg_restore'),
    `#!/bin/sh\nreal='${real}'\ncase "$*" in *--dbname*) ;; *) exec "$real" "$@" ;; esac\n${script}\n`,
    { mode: 0o755 }
  );
  process.env.PATH = `${bin}:${saved.path}`;
  try {
    return await act();
  } finally {
    process.env.PATH = saved.path;
  }
}
/**
 * A pg_restore newer than the server, as in CI (17 or later against 15), sets a
 * time limit that server does not know, and says so on every restore.
 */
const NOTHING_BUT_A_TIME_LIMIT = /^pg_restore: error: [^\n]*"transaction_timeout"\nCommand was: SET transaction_timeout = 0;\s+pg_restore: warning: errors ignored on restore: 1$/;
function expectWhole(r: Awaited<ReturnType<typeof restaurarRespaldo>>): void {
  expect(r).toMatchObject({ creada: true, notCompared: [] });
  if (r.notice !== null) expect(r.notice).toMatch(NOTHING_BUT_A_TIME_LIMIT);
}
/** What such a pg_restore does before it stops: the harmless warning is already said. */
const NEWER_CLIENT = `echo 'pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"' >&2; echo 'Command was: SET transaction_timeout = 0;' >&2`;

/** Everything but policies, triggers and foreign keys, which go at the end. */
const ALL_BUT_THE_END = '"$real" --section=pre-data --section=data "$@"';

beforeAll(async () => {
  mine = useThrowawayBackupKey();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-975-'));
  await rows(at('postgres'), `CREATE ROLE ${ROLE} LOGIN CREATEDB BYPASSRLS PASSWORD 'p975'`);
  await rows(at('postgres'), `GRANT pg_read_all_data TO ${ROLE}`);
  await rows(at('postgres'), `CREATE DATABASE ${SOURCE} TEMPLATE template0`);
  await rows(
    at(SOURCE),
    `CREATE TABLE migrations (filename text); INSERT INTO migrations VALUES ('001_first.sql');
     CREATE TABLE tenants (id int PRIMARY KEY); INSERT INTO tenants VALUES (1);
     CREATE TABLE legal_entities (id text PRIMARY KEY, name text);
     CREATE TABLE accounts (id int PRIMARY KEY, tenant_id int REFERENCES tenants (id), code text CHECK (code <> ''));
     ALTER TABLE accounts ENABLE ROW LEVEL SECURITY; ALTER TABLE accounts FORCE ROW LEVEL SECURITY;
     CREATE POLICY own ON accounts USING (tenant_id = 1);
     CREATE FUNCTION untouched() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER untouched BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION untouched();`
  );
  process.env.DATABASE_URL = at(SOURCE);
  process.env.BACKUP_DATABASE_URL = at(SOURCE, ROLE);
  backup = (await crearRespaldo({ destino: path.join(dir, 'backups'), nombre: 'whole' })).archivo;
}, 120_000);

afterAll(async () => {
  mine.restore();
  process.env.PATH = saved.path;
  process.env.DATABASE_URL = saved.url;
  if (saved.backup === undefined) delete process.env.BACKUP_DATABASE_URL;
  else process.env.BACKUP_DATABASE_URL = saved.backup;
  await dropTarget();
  await rows(at('postgres'), `DROP DATABASE IF EXISTS ${SOURCE} WITH (FORCE)`);
  await rows(at('postgres'), `DROP ROLE IF EXISTS ${ROLE}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a whole restore', () => {
  it('the manifest says how many objects the backup holds, and the restored database has them', async () => {
    expect(manifestOf(backup).contents).toEqual(HELD);
    expect(await verificarRespaldo(backup)).toMatchObject({ restauro: true, missing: [], notCompared: [] });
    expect(manifestOf(backup).verificacion).toMatchObject({ restauro: true });
    expectWhole(await restaurarRespaldo(backup, TARGET));
    await dropTarget();
  }, 60_000);

  it('is still good without an extension of the server that the backup role may not create, and says so', async () => {
    await rows(at(SOURCE), 'CREATE EXTENSION pg_stat_statements');
    try {
      const file = (await crearRespaldo({ destino: path.join(dir, 'extension'), nombre: 'x' })).archivo;
      expect(manifestOf(file).contents, 'what an extension brings is not counted').toEqual(HELD);
      const r = await restaurarRespaldo(file, TARGET);
      expect(r.notice).toContain('permission denied to create extension "pg_stat_statements"');
      expect(await verificarRespaldo(file)).toMatchObject({ restauro: true });
    } finally {
      await rows(at(SOURCE), 'DROP EXTENSION pg_stat_statements');
      await dropTarget();
    }
  }, 60_000);

  it('the real schema, whole, with that role', async () => {
    process.env.DATABASE_URL = saved.url;
    try {
      const file = (await crearRespaldo({ destino: path.join(dir, 'real'), nombre: 'real' })).archivo;
      const { contents } = manifestOf(file);
      for (const kind of ['tables', 'policies', 'keys', 'checks', 'triggers'] as const) {
        expect(contents![kind], kind).toBeGreaterThan(50);
      }
      expectWhole(await restaurarRespaldo(file, TARGET));
    } finally {
      process.env.DATABASE_URL = at(SOURCE);
      await dropTarget();
    }
  }, 180_000);
});

describe('a restore that stopped half-way is a failure', () => {
  it('by a signal: verify says it did not restore, the manifest too, and restore leaves no database', async () => {
    await withPgRestore(`${ALL_BUT_THE_END}\nkill -9 $$`, async () => {
      const r = await verificarRespaldo(backup);
      expect(r).toMatchObject({ restauro: false, entidadesRevisadas: 0 });
      expect(textIn(r.detalle, 'en')).toContain('SIGKILL');
      expect(manifestOf(backup).verificacion).toMatchObject({ restauro: false });
      await expect(restaurarRespaldo(backup, TARGET)).rejects.toThrow(/did not finish.*SIGKILL/s);
    });
    expect(await exists(TARGET)).toBe(false);
  }, 60_000);

  it('by a signal, after a harmless warning: the warning does not hide the signal', async () => {
    await withPgRestore(`${ALL_BUT_THE_END}\n${NEWER_CLIENT}\nkill -9 $$`, async () => {
      const r = await verificarRespaldo(backup);
      expect(r.restauro).toBe(false);
      expect(textIn(r.detalle, 'en')).toMatch(/signal SIGKILL.*transaction_timeout/s);
      expect(manifestOf(backup).verificacion?.detalle).not.toContain('transaction_timeout');
    });
  }, 60_000);

  it('because the file is cut: the same in both commands', async () => {
    const plain = path.join(dir, 'cut.dump');
    const content = await contentOfSealed(backup, mine.file);
    fs.writeFileSync(plain, content.subarray(0, content.byteLength - 20));
    const r = await verificarRespaldo(plain, { allowUnsealed: true });
    expect(r.restauro).toBe(false);
    expect(r.detalle).toContain('could not read from input file');
    await expect(restaurarRespaldo(plain, TARGET, { allowUnsealed: true })).rejects.toThrow(/did not finish.*could not read from input file/s);
    expect(await exists(TARGET)).toBe(false);
  }, 60_000);
});

describe('a restore that finished with less than the backup holds is a failure', () => {
  const missing = [
    { kind: 'policies', expected: 1, restored: 0 },
    { kind: 'keys', expected: 4, restored: 0 },
    { kind: 'triggers', expected: 1, restored: 0 },
  ];

  it('says what is missing, and keeps the database it named so that what came out can be copied', async () => {
    await withPgRestore(ALL_BUT_THE_END, async () => {
      const r = await verificarRespaldo(backup);
      expect(r).toMatchObject({ restauro: false, missing });
      expect(manifestOf(backup).verificacion).toMatchObject({ restauro: false });
      await expect(restaurarRespaldo(backup, TARGET)).rejects.toThrow(
        /not whole.*0 of 1 isolation policies.*0 of 4 keys.*0 of 1 triggers/s
      );
    });
    expect(await exists(TARGET)).toBe(true);
    await dropTarget();
  }, 60_000);

  it('an older manifest is compared with what the file itself lists, and what it does not list is named', async () => {
    const older = path.join(dir, 'older.dump');
    fs.copyFileSync(backup, older);
    const { contents: _contents, ...rest } = manifestOf(backup);
    fs.writeFileSync(`${older}.manifiesto.json`, JSON.stringify(rest));
    expect(await verificarRespaldo(older)).toMatchObject({ restauro: true, missing: [], notCompared: ['checks'] });
    await withPgRestore(ALL_BUT_THE_END, async () => {
      expect(await verificarRespaldo(older)).toMatchObject({ restauro: false, missing });
    });
  }, 60_000);

  it('an object that role may not create, and that is not counted, is a failure too', async () => {
    await rows(at(SOURCE), `CREATE FUNCTION whole(int) RETURNS int LANGUAGE internal AS 'int4abs'`);
    try {
      const file = (await crearRespaldo({ destino: path.join(dir, 'function'), nombre: 'x' })).archivo;
      expect(await verificarRespaldo(file)).toMatchObject({ restauro: false, missing: [] });
      await expect(restaurarRespaldo(file, TARGET)).rejects.toThrow(/not whole.*permission denied for language internal/s);
    } finally {
      await rows(at(SOURCE), 'DROP FUNCTION whole(int)');
      await dropTarget();
    }
  }, 60_000);
});
