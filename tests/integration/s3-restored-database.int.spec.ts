import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { COLLATION_COLUMNS, readCollation, type CollationRow } from '../../src/database/ci-collation.js';
import {
  crearRespaldo,
  restaurarRespaldo,
  verificarRespaldo,
  type ResultadoRestauracion,
} from '../../src/services/backup/backup-service.js';
import { useThrowawayBackupKey, type BackupKeyForTests } from '../helpers/backup-key.js';

/**
 * WHAT `backup restore` LEAVES (MNE-001-1218 · #1080).
 *
 * The new database stores and sorts text as the one that was dumped, not as the
 * server happens to by default, and the result says what is left before the
 * program can use it. The source here is a scratch database with a collation no
 * cluster has by default, and the restore runs as a role like the one the
 * install page creates for backups: CREATEDB and BYPASSRLS, no superuser.
 */

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL || (process.env.MIGRATION_DATABASE_URL as string);
const TAG = randomBytes(4).toString('hex');
const SOURCE = `mnem_1218_src_${TAG}`;
const RESTORED = `mnem_1218_dst_${TAG}`;
const ELSEWHERE = `mnem_1218_far_${TAG}`;
const ROLE = `mnem_1218_backup_${TAG}`;
const OWNER = `mnem_1218_owner_${TAG}`;
/** Not the declared one (MNE-001-786), so that a fallback cannot pass for it. */
const ICU = 'es-MX';

const at = (base: string, role?: string): string => {
  const u = new URL(ADMIN);
  u.pathname = `/${base}`;
  if (role) {
    u.username = role;
    u.password = 'p1218';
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

/** Encoding and collation of a database. */
const textOf = async (base: string) =>
  (
    await rows<CollationRow & { encoding: string }>(
      at('postgres'),
      `SELECT pg_encoding_to_char(encoding) AS encoding, ${COLLATION_COLUMNS} FROM pg_database d WHERE datname = $1`,
      [base]
    )
  )[0];

const saved = { url: process.env.DATABASE_URL, backup: process.env.BACKUP_DATABASE_URL };
let dir: string;
let dump: string;
let restored: ResultadoRestauracion;
let mine: BackupKeyForTests;

beforeAll(async () => {
  mine = useThrowawayBackupKey();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-restored-'));
  await rows(at('postgres'), `CREATE ROLE ${ROLE} LOGIN CREATEDB BYPASSRLS PASSWORD 'p1218'`);
  await rows(at('postgres'), `GRANT pg_read_all_data TO ${ROLE}`);
  await rows(at('postgres'), `CREATE ROLE ${OWNER} NOLOGIN`);
  await rows(
    at('postgres'),
    `CREATE DATABASE ${SOURCE} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE '${ICU}'`
  );
  await rows(
    at(SOURCE),
    `CREATE TABLE migrations (filename text); INSERT INTO migrations VALUES ('001_first.sql');
     CREATE TABLE tenants (id int); CREATE TABLE legal_entities (id text, name text);
     CREATE FUNCTION refresh_reporting_views(TEXT[], BOOLEAN) RETURNS void LANGUAGE sql AS 'SELECT';`
  );
  process.env.DATABASE_URL = at(SOURCE);
  process.env.BACKUP_DATABASE_URL = at(SOURCE, ROLE);
  dump = (await crearRespaldo({ destino: dir, nombre: 'source' })).archivo;
  restored = await restaurarRespaldo(dump, RESTORED);
}, 120_000);

afterAll(async () => {
  mine.restore();
  process.env.DATABASE_URL = saved.url;
  if (saved.backup === undefined) delete process.env.BACKUP_DATABASE_URL;
  else process.env.BACKUP_DATABASE_URL = saved.backup;
  for (const base of [SOURCE, RESTORED, ELSEWHERE]) {
    await rows(at('postgres'), `DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
  }
  await rows(at('postgres'), `DROP ROLE IF EXISTS ${ROLE}`);
  await rows(at('postgres'), `DROP ROLE IF EXISTS ${OWNER}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the restored database stores and sorts text as its source', () => {
  it('has the encoding and collation the dump declares, and says so', async () => {
    expect(await textOf(RESTORED)).toEqual(await textOf(SOURCE));
    expect(restored.textOrder).toMatchObject({ fromDump: true, refusal: null, collation: `icu:${ICU}` });
    expect(restored.textOrder.source).toContain(`ICU_LOCALE = '${ICU}'`);
  });

  it('so does the throwaway database of verify --restore', async () => {
    // The throwaway database is gone when verify returns: it is seen from inside,
    // in the name PostgreSQL itself gives to the collation of the database.
    const seen: string[] = [];
    const watch = new pg.Client({ connectionString: at('postgres') });
    await watch.connect();
    let done = false;
    const verifying = verificarRespaldo(dump).finally(() => { done = true; });
    while (!done) {
      const r = await watch.query<CollationRow>(
        `SELECT ${COLLATION_COLUMNS}
           FROM pg_database d WHERE datname LIKE 'mnemosine_verif_%' AND pg_get_userbyid(datdba) = $1`,
        [ROLE]
      );
      seen.push(...r.rows.map((x) => readCollation(x).name));
    }
    await watch.end();
    expect((await verifying).restauro).toBe(true);
    expect(new Set(seen)).toEqual(new Set([`icu:${ICU}`]));
  }, 60_000);

  it('a server without that collation restores anyway, and the result says what it refused', async () => {
    // The dump of a database whose locale this server lacks: the archive keeps
    // the CREATE DATABASE uncompressed, so two letters are changed in place.
    // It is a dump of its own, not a sealed backup, which cannot be changed.
    const bytes = execFileSync('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--dbname', at(SOURCE)]);
    const place = bytes.indexOf(" LOCALE = '");
    expect(place).toBeGreaterThan(0);
    bytes.write('zz', place + " LOCALE = '".length, 'latin1');
    const foreign = path.join(dir, 'foreign.dump');
    fs.writeFileSync(foreign, bytes);

    const r = await restaurarRespaldo(foreign, ELSEWHERE, { allowUnsealed: true });
    expect(r.sealed).toBe(false);
    expect(r.textOrder.fromDump).toBe(false);
    expect(r.textOrder.refusal).toMatch(/locale/);
    // Not the cluster's default, whatever it is, but the order a deployment declares.
    const { order, name } = readCollation(await textOf(ELSEWHERE));
    expect(order).not.toBe('other');
    expect(r.textOrder.collation).toBe(name);
  }, 60_000);
});

describe('what is left before the program can use it', () => {
  it('names the role that owns everything, which is the one that restored', async () => {
    expect(restored.restoredAs).toBe(ROLE);
    expect(restored.nextSteps.map((s) => s.step)).toEqual(['roles', 'owner', 'env', 'isolation', 'doctor']);
  });

  it('the SQL of the owner step leaves nothing to that role', async () => {
    // The real owner belongs to the whole cluster, so a disposable one stands in for it.
    const run = restored.nextSteps.find((s) => s.step === 'owner')!.run!;
    const statements = [...run.matchAll(/-c '([^']+)'/g)].map((m) => m[1].replace('mnemosine_owner', OWNER));
    expect(statements).toHaveLength(3);
    for (const sql of statements) await rows(at(RESTORED), sql);

    const left = await rows(
      at(RESTORED),
      `SELECT relname AS name FROM pg_class WHERE pg_get_userbyid(relowner) = $1
       UNION ALL SELECT proname FROM pg_proc WHERE pg_get_userbyid(proowner) = $1
       UNION ALL SELECT datname FROM pg_database WHERE datname = '${RESTORED}' AND pg_get_userbyid(datdba) IN ($1, '${OWNER}')`,
      [ROLE]
    );
    expect(left).toEqual([]);
    const [fn] = await rows<{ open: boolean }>(
      at(RESTORED),
      `SELECT has_function_privilege('public', 'refresh_reporting_views(text[],boolean)', 'EXECUTE') AS open`
    );
    expect(fn.open).toBe(false);
  });

  it('a restore by the superuser of the cluster asks for one by a backup role', async () => {
    process.env.BACKUP_DATABASE_URL = at(SOURCE);
    try {
      const [me] = await rows<{ oid: number; name: string }>(
        at('postgres'),
        `SELECT oid::int AS oid, rolname AS name FROM pg_roles WHERE rolname = current_user`
      );
      await rows(at('postgres'), `DROP DATABASE IF EXISTS ${ELSEWHERE} WITH (FORCE)`);
      const r = await restaurarRespaldo(dump, ELSEWHERE);
      expect(r.restoredAs).toBe(me.name);
      expect(r.nextSteps[0].step).toBe(me.oid === 10 ? 'restore-as-backup-role' : 'roles');
    } finally {
      process.env.BACKUP_DATABASE_URL = at(SOURCE, ROLE);
    }
  }, 60_000);
});
