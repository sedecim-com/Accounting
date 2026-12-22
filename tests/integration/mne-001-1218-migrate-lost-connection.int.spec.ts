import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import pg from 'pg';

/**
 * `npm run migrate` THAT LOSES ITS CONNECTION SAYS SO (MNE-001-1218 · #1080).
 *
 * The runner used to die on an unhandled `error` event of `pg`, with a stack
 * trace instead of its own message, and without saying that the last step, the
 * isolation policies, had not run. Here the real script runs as a process
 * against a scratch database, is held at a lock so that no migration starts,
 * and the server cuts its session, as a restart of PostgreSQL does.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const ADMIN = process.env.TEST_ADMIN_DATABASE_URL || (process.env.MIGRATION_DATABASE_URL as string);
const DATABASE = `mnem_1218_lost_${randomBytes(4).toString('hex')}`;

const at = (database: string): string => {
  const u = new URL(ADMIN);
  u.pathname = `/${database}`;
  return u.toString();
};

let admin: pg.Client;
let holder: pg.Client;

beforeAll(async () => {
  admin = new pg.Client({ connectionString: at('postgres') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DATABASE}`);
  holder = new pg.Client({ connectionString: at(DATABASE) });
  await holder.connect();
});

afterAll(async () => {
  await holder.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await admin.end();
});

/** Runs migrate, cuts its session once it waits on the lock `holder` has, and returns how it ended. */
async function cutWhileWaiting(): Promise<{ code: number | null; out: string }> {
  const child = spawn('npx', ['tsx', 'src/database/migrate.ts'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: at(DATABASE), MIGRATION_DATABASE_URL: at(DATABASE) },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { out += String(d); });
  const ended = new Promise<number | null>((resolve) => child.on('close', resolve));
  let cut = 0;
  while (cut === 0 && child.exitCode === null) {
    await new Promise((r) => setTimeout(r, 50));
    const r = await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
      [DATABASE]
    );
    cut = r.rowCount ?? 0;
  }
  return { code: await ended, out };
}

function saysWhatToDo(out: string): void {
  expect(out).toContain('Migration failed:');
  expect(out).not.toMatch(/Unhandled 'error' event/);
  expect(out).toMatch(/isolation policies, the last step, did not run/);
  expect(out).toMatch(/Run `npm run migrate` again .*before starting the program/);
}

describe('npm run migrate whose connection is cut', () => {
  it('while it migrates: its own message, a red exit, and to run it again', async () => {
    await holder.query('CREATE TABLE IF NOT EXISTS public.migrations (id serial, filename text, executed_at timestamptz)');
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE public.migrations');
    const { code, out } = await cutWhileWaiting();
    await holder.query('ROLLBACK');
    saysWhatToDo(out);
    expect(code).toBe(1);
  }, 60_000);

  it('while it waits for another run to finish: the same', async () => {
    await holder.query(`SELECT pg_advisory_lock(hashtextextended('mnemosine:migrate', 0))`);
    const { code, out } = await cutWhileWaiting();
    await holder.query('SELECT pg_advisory_unlock_all()');
    expect(out).toContain('Another migrate run holds the lock');
    saysWhatToDo(out);
    expect(code).toBe(1);
  }, 60_000);
});
