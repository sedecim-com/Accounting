import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { applyMigrations, MIGRATION_LOCK_NAME } from '../../src/database/migrate';

/**
 * TWO `npm run migrate` AT ONCE APPLY EACH MIGRATION ONCE (#373 · MNE-001-108).
 *
 * The platform deploys with `kubectl apply`, and the migration runs as a
 * pre-step or a Job: two replicas, or two overlapping deploys, can start the
 * runner against the same database at the same moment. Each run reads
 * public.migrations, sees the same pending file, and both execute it. The
 * per-file transaction keeps the bookkeeping row unique, but the loser dies
 * on the duplicate (and a deploy goes red), and whatever the file did outside
 * transactional state (a sequence, a notification) happened twice.
 *
 * The bench is a scratch database and a scratch migrations directory, so the
 * runner's real loop runs without touching the suite's shared database. Every
 * scratch migration draws from a sequence: nextval is NOT rolled back, so its
 * last value counts executions, not commits. The tests share the database, so
 * each one numbers its files after the ones before it: a run whose last number
 * is below what is applied is an older copy, and it is refused (MNE-001-1391).
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL ||
  process.env.MIGRATION_DATABASE_URL ||
  process.env.DATABASE_URL;

const DATABASE = `mnem_lock_${randomBytes(4).toString('hex')}`;

const urlWithDatabase = (url: string, database: string): string => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};

let admin: pg.Client;
const clients: pg.Client[] = [];
let tmpRoot: string;

async function connect(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: urlWithDatabase(ADMIN as string, DATABASE) });
  await c.connect();
  clients.push(c);
  return c;
}

function migrationsDir(name: string, files: Record<string, string>): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir);
  for (const [file, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), sql);
  return dir;
}

async function executions(c: pg.Client, sequence: string): Promise<number> {
  const { rows } = await c.query<{ n: string; called: boolean }>(
    `SELECT last_value AS n, is_called AS called FROM ${sequence}`
  );
  return rows[0].called ? Number(rows[0].n) : 0;
}

beforeAll(async () => {
  if (!ADMIN) throw new Error('missing TEST_ADMIN_DATABASE_URL / MIGRATION_DATABASE_URL / DATABASE_URL');
  admin = new pg.Client({ connectionString: urlWithDatabase(ADMIN, 'postgres') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DATABASE}`);
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mnem-migrate-lock-'));
});

afterAll(async () => {
  for (const c of clients) await c.end().catch(() => undefined);
  if (admin) {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [DATABASE]
    );
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.end();
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('npm run migrate under an advisory lock', () => {
  it('two concurrent runs both succeed, and each migration executes exactly once', async () => {
    const setup = await connect();
    await setup.query('CREATE SEQUENCE concurrent_runs');
    const dir = migrationsDir('concurrent', {
      // The sleep holds the first run inside 001 long enough for the second
      // one to reach the same file if nothing stops it.
      '001_slow.sql': "SELECT nextval('concurrent_runs'); SELECT pg_sleep(0.5); CREATE TABLE lock_once (id int);",
      '002_count.sql': "SELECT nextval('concurrent_runs'); INSERT INTO lock_once VALUES (2);",
    });

    const [a, b] = await Promise.all([connect(), connect()]);
    const results = await Promise.all([
      applyMigrations(a, { migrationsDir: dir, hardeningPath: null }),
      applyMigrations(b, { migrationsDir: dir, hardeningPath: null }),
    ]);

    expect(results).toEqual([true, true]);
    expect(await executions(setup, 'concurrent_runs')).toBe(2);
    const { rows } = await setup.query<{ filename: string }>(
      'SELECT filename FROM public.migrations ORDER BY filename'
    );
    expect(rows.map((r) => r.filename)).toEqual(['001_slow.sql', '002_count.sql']);
  });

  it('a run waits while another holds the lock, then proceeds', async () => {
    const holder = await connect();
    await holder.query('CREATE SEQUENCE waiting_runs');
    const dir = migrationsDir('waiting', {
      '003_count.sql': "SELECT nextval('waiting_runs');",
    });
    await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [MIGRATION_LOCK_NAME]);

    const runner = await connect();
    let settled = false;
    const run = applyMigrations(runner, { migrationsDir: dir, hardeningPath: null }).finally(() => {
      settled = true;
    });
    try {
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);
      expect(await executions(holder, 'waiting_runs')).toBe(0);
    } finally {
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [MIGRATION_LOCK_NAME]);
    }
    expect(await run).toBe(true);
    expect(await executions(holder, 'waiting_runs')).toBe(1);
  });

  it('a failing migration still releases the lock', async () => {
    const dir = migrationsDir('failing', {
      '004_boom.sql': 'SELECT 1 / 0;',
    });
    const runner = await connect();
    expect(await applyMigrations(runner, { migrationsDir: dir, hardeningPath: null })).toBe(false);

    // The runner's session is still open, as it is in a Job that keeps its
    // connection until the process exits: the lock must be free NOW, from
    // any other session, not merely when the connection closes.
    const other = await connect();
    const { rows } = await other.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok',
      [MIGRATION_LOCK_NAME]
    );
    expect(rows[0].ok).toBe(true);
    await other.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [MIGRATION_LOCK_NAME]);
  });

  it('a run whose session no longer holds the lock at the end is red', async () => {
    // Through a transaction-mode pooler the lock is taken on one backend and
    // the unlock runs on another, where pg_advisory_unlock returns false and
    // only warns. The migration below drops the lock itself, which is the same
    // state seen from the runner: the unlock finds nothing to release.
    const dir = migrationsDir('not-held', {
      '005_drop_lock.sql': `SELECT pg_advisory_unlock(hashtextextended('${MIGRATION_LOCK_NAME}', 0));`,
    });
    const runner = await connect();
    expect(await applyMigrations(runner, { migrationsDir: dir, hardeningPath: null })).toBe(false);
  });
});

/**
 * The policies lock every table of an installation that is in use. In CI an
 * autovacuum held one of them and waited for the run (MNE-001-1378): PostgreSQL
 * aborted the run, and the policies were left for a person to run again.
 */
describe('the policies cross with another process of the database', () => {
  const policies = (name: string, sql: string): string => {
    const file = path.join(tmpRoot, name);
    fs.writeFileSync(file, sql);
    return file;
  };
  const passes = async (c: pg.Client): Promise<number> => (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM crossed_first')).rows[0].n;

  beforeAll(async () => {
    const setup = await connect();
    await setup.query('CREATE TABLE crossed_first (id int); CREATE TABLE crossed_second (id int); CREATE SEQUENCE crossed_runs');
  });

  /** Holds the second table and, once the run waits for it, asks for the first: `times` deadlocks, of which the run is the one aborted. */
  async function cross(run: Promise<boolean>, other: pg.Client, watcher: pg.Client, times: number): Promise<boolean> {
    for (let i = 0; i < times; i++) {
      for (let n = 0; n < 400; n++) {
        const { rowCount } = await watcher.query(
          `SELECT 1 FROM pg_locks WHERE relation = 'crossed_second'::regclass AND mode = 'AccessExclusiveLock' AND NOT granted`
        );
        if (rowCount === 1) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      await other.query('SAVEPOINT once');
      await other.query('LOCK TABLE crossed_first IN ACCESS SHARE MODE');
      await other.query('ROLLBACK TO SAVEPOINT once');
    }
    await other.query('COMMIT');
    return run;
  }
  const SQL = `SELECT nextval('crossed_runs'); INSERT INTO crossed_first VALUES (1);
    LOCK TABLE crossed_first IN ACCESS EXCLUSIVE MODE; LOCK TABLE crossed_second IN ACCESS EXCLUSIVE MODE;`;

  it.each([[1, true, 1, 2], [2, true, 1, 3], [3, false, 0, 3]])(
    'aborted %i times by a deadlock: the run ends %s, and nothing is applied twice', async (times, ends, applied, tries) => {
      const [runner, other, watcher] = await Promise.all([connect(), connect(), connect()]);
      await watcher.query("TRUNCATE crossed_first; ALTER SEQUENCE crossed_runs RESTART");
      // It never looks for a deadlock itself, so the one aborted is always the run.
      await other.query("SET deadlock_timeout = '10min'");
      await other.query('BEGIN; LOCK TABLE crossed_second IN SHARE UPDATE EXCLUSIVE MODE');
      const dir = migrationsDir(`crossed-${times}`, { '005_drop_lock.sql': 'SELECT 1;' });
      const run = applyMigrations(runner, { migrationsDir: dir, hardeningPath: policies(`crossed-${times}.sql`, SQL) });
      expect(await cross(run, other, watcher, times)).toBe(ends);
      expect(await passes(watcher)).toBe(applied);
      expect(await executions(watcher, 'crossed_runs')).toBe(tries);
    }, 60_000);

  it('any other error is told at once and not tried again', async () => {
    const [runner, watcher] = await Promise.all([connect(), connect()]);
    await watcher.query('ALTER SEQUENCE crossed_runs RESTART');
    const dir = migrationsDir('crossed-other', { '005_drop_lock.sql': 'SELECT 1;' });
    expect(await applyMigrations(runner, { migrationsDir: dir, hardeningPath: policies('other.sql', "SELECT nextval('crossed_runs'); SELECT 1 / 0;") })).toBe(false);
    expect(await executions(watcher, 'crossed_runs')).toBe(1);
  });
});

/**
 * MNE-001-1378: the last step, the SAT's grouping codes, is inside the same lock.
 * Loaded after it, a newer version could get in between and this copy would then
 * write its list over a database it had not compared itself with.
 */
describe('the grouping codes are loaded under the same lock', () => {
  const GATE = 1378;
  const LOAD = { hardeningPath: null, loadGroupingCodes: true };
  const free = async (c: pg.Client): Promise<boolean> => {
    const { rows } = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [MIGRATION_LOCK_NAME]);
    if (rows[0].ok) await c.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [MIGRATION_LOCK_NAME]);
    return rows[0].ok;
  };
  const count = async (c: pg.Client): Promise<number> =>
    (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM sat_codigos_agrupadores')).rows[0].n;
  const until = async (done: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 200 && !(await done()); i++) await new Promise((r) => setTimeout(r, 25));
  };
  /** The table of 063, and a trigger with the body the case gives. */
  const table = (body: string): string => `
    DROP TABLE IF EXISTS sat_codigos_agrupadores;
    CREATE TABLE sat_codigos_agrupadores (codigo varchar(10), nombre varchar(255), nivel smallint, codigo_padre varchar(10),
      naturaleza char(1), vigente_desde date, vigente_hasta date, PRIMARY KEY (codigo, vigente_desde));
    CREATE OR REPLACE FUNCTION at_load() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NULL; END $$;
    CREATE TRIGGER at_load BEFORE INSERT ON sat_codigos_agrupadores FOR EACH STATEMENT EXECUTE FUNCTION at_load();`;

  it('another run does not enter until the load ends', async () => {
    const watcher = await connect();
    await watcher.query('SELECT pg_advisory_lock($1)', [GATE]);
    const dir = migrationsDir('list', { '006_list.sql': table(`PERFORM pg_advisory_xact_lock(${GATE});`) });
    // What a newer version would do as soon as it got the lock: one more file.
    const newer = migrationsDir('list-newer', {
      '006_list.sql': 'SELECT 1;',
      '007_seen.sql': 'CREATE TABLE seen_by_the_second AS SELECT count(*)::int AS n FROM sat_codigos_agrupadores;',
    });
    const [a, b] = await Promise.all([connect(), connect()]);
    const first = applyMigrations(a, { migrationsDir: dir, ...LOAD });
    let second: Promise<boolean> | undefined;
    try {
      // The first run is inside its load, held by the trigger, with no row in yet.
      await until(async () => (await watcher.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = ${GATE} AND NOT granted`)).rowCount === 1);
      expect(await count(watcher)).toBe(0);
      expect(await free(watcher)).toBe(false);
      second = applyMigrations(b, { migrationsDir: newer, ...LOAD });
      await new Promise((r) => setTimeout(r, 300));
      expect((await watcher.query("SELECT to_regclass('seen_by_the_second') AS t")).rows).toEqual([{ t: null }]);
    } finally {
      await watcher.query('SELECT pg_advisory_unlock($1)', [GATE]);
    }
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect((await watcher.query('SELECT n FROM seen_by_the_second')).rows).toEqual([{ n: 1080 }]);
    expect(await count(watcher)).toBe(1080);
    expect(await free(watcher)).toBe(true);
  }, 60_000);

  it('a load that fails is a red run and frees the lock at once, and a run that is red before it loads nothing', async () => {
    const dir = migrationsDir('list-fails', { '007_seen.sql': 'SELECT 1;', '008_list.sql': table(`RAISE EXCEPTION 'no room';`) });
    const runner = await connect();
    expect(await applyMigrations(runner, { migrationsDir: dir, ...LOAD })).toBe(false);
    // The session of the run is still open: the lock was released, not dropped with it.
    const other = await connect();
    expect(await free(other)).toBe(true);
    expect(await count(other)).toBe(0);

    // Refused for its version, and a migration that fails: the table would take the list now.
    await other.query('DROP TRIGGER at_load ON sat_codigos_agrupadores');
    const old = migrationsDir('list-old', { '006_list.sql': 'SELECT 1;' });
    expect(await applyMigrations(await connect(), { migrationsDir: old, ...LOAD })).toBe(false);
    expect(await count(other)).toBe(0);

    const broken = migrationsDir('list-broken', { '009_boom.sql': 'SELECT 1 / 0;' });
    expect(await applyMigrations(await connect(), { migrationsDir: broken, ...LOAD })).toBe(false);
    expect(await count(other)).toBe(0);
    expect(await free(other)).toBe(true);
  });
});
