import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { useThrowawayBackupKey, type BackupKeyForTests } from '../helpers/backup-key.js';

/**
 * AN OLDER COPY DOES NOT WORK ON A DATABASE A NEWER VERSION MIGRATED (MNE-001-1391 · #329).
 *
 * The program of this tree is the older copy. The terminal, the API and the migrator
 * run as a person runs them, each as a process of its own, and a preload writes down
 * every statement they send: "it reads nothing of the firm" is that list.
 */
const ADMIN = process.env.TEST_ADMIN_DATABASE_URL || (process.env.MIGRATION_DATABASE_URL as string);
const ROOT = path.resolve(__dirname, '..', '..');
const TERMINAL = 'src/cli/mnemosyne.ts';
const MIGRATOR = 'src/database/migrate.ts';
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_1391_${TAG}`;
const RESTORED = `mnem_1391_back_${TAG}`;

/** The last migration of this copy, its number, and the files of a version two ahead. */
const MINE = fs.readdirSync(path.join(ROOT, 'src/database/migrations')).filter((f) => f.endsWith('.sql')).sort().at(-1) as string;
const LAST = Number(MINE.slice(0, 3));
const NEXT = [`${LAST + 1}_a_table_this_copy_never_had.sql`, `${LAST + 2}_and_one_more.sql`];

const QUESTION = expect.stringContaining('FROM public.migrations WHERE') as string;
const MESSAGE =
  `A newer version of mnemosyne migrated this database: it has 2 migrations this copy does not know, the last ${NEXT[1]}. ` +
  'This copy stops here and leaves it as it was.';
const REMEDY =
  'Upgrade this copy to the version that migrated the database, or restore the backup made before that upgrade: ' +
  'docs/wiki/Production-upgrade.md, «Go back».';
/** A firm this database does not have, and the statement that looks one up. */
const ABSENT = '00000000-0000-4000-8000-000000001391';
const FIRM = /FROM tenants\s+WHERE id/;
const SAID = `${MESSAGE}\n  → ${REMEDY}\n`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosyne-1391-'));
let key: BackupKeyForTests;

const at = (base: string): string => Object.assign(new URL(ADMIN), { pathname: `/${base}` }).toString();
async function ask(base: string, sql: string, values?: unknown[]): Promise<unknown[]> {
  const c = new pg.Client({ connectionString: at(base) });
  await c.connect();
  try {
    return (await c.query<Record<string, unknown>>(sql, values)).rows;
  } finally {
    await c.end();
  }
}
const applied = (...files: string[]) => ask(DATABASE, 'INSERT INTO public.migrations (filename) SELECT unnest($1::text[])', [files]);

/** Runs one of the three. `sent` is every statement it sent, in order. */
const run = (entry: string, ...args: string[]) => runWith({}, entry, ...args);

/** The same with something more in its environment: a firm, or what the preload breaks. */
function runWith(more: { MNEMOSYNE_TENANT?: string; BREAK?: 'no file' | 'no folder' | 'the question' }, entry: string, ...args: string[]) {
  const [url, log] = [at(DATABASE), path.join(dir, 'sent.log')];
  fs.writeFileSync(log, '');
  const { status: code, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 120_000,
    env: {
      ...process.env, DATABASE_URL: url, MIGRATION_DATABASE_URL: url, BACKUP_DATABASE_URL: url, PORT: '0', HOME: dir, NO_COLOR: '1',
      MNEMOSYNE_NO_BANNER: '1', MNEMOSYNE_LOCALE: 'en-US', // Empty and not absent: an absent one is read again from the .env of the checkout.
      MNEMOSYNE_LANG: '', MNEMOSYNE_TENANT: '', MNEMOSYNE_ENTITY: '',
      STATEMENTS: log, NODE_OPTIONS: `--require ${path.join(dir, 'statements.cjs')}`, ...more,
    },
  });
  return { code, stdout, stderr, sent: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string) };
}

beforeAll(async () => {
  key = useThrowawayBackupKey();
  fs.writeFileSync(
    path.join(dir, 'statements.cjs'),
    `const { Client } = require(${JSON.stringify(require.resolve('pg'))});
     const fs = require('node:fs');
     const send = Client.prototype.query;
     Client.prototype.query = function (first, ...rest) {
       fs.appendFileSync(process.env.STATEMENTS, JSON.stringify(first.text ?? first) + '\\n');
       if (process.env.BREAK === 'the question' && typeof first === 'string' && first.includes('FROM public.migrations WHERE left')) {
         first = first.replace('public.migrations', 'public.a_table_that_is_not_there');
       }
       return send.call(this, first, ...rest);
     };
     const read = fs.readdirSync;
     fs.readdirSync = function (folder, ...rest) {
       if (!String(folder).endsWith('database/migrations')) return read.call(this, folder, ...rest);
       if (process.env.BREAK === 'no file') return [];
       return read.call(this, process.env.BREAK === 'no folder' ? folder + '-that-is-not-there' : folder, ...rest);
     };`
  );
  await ask('postgres', `CREATE DATABASE ${DATABASE}`);
  expect(run(MIGRATOR)).toMatchObject({ code: 0 });
  await ask(DATABASE, `INSERT INTO tenants (id, name, subdomain, schema_name, plan, is_active)
    VALUES (gen_random_uuid(), 'Firma Sintetica', 'it-1391', 'it_1391', 'enterprise', true)`);
}, 300_000);

afterAll(async () => {
  key.restore();
  for (const base of [DATABASE, RESTORED]) await ask('postgres', `DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
  fs.rmSync(dir, { recursive: true, force: true });
});

it('a name it does not know, at or below its last number, stops nothing: the same answer, with one statement more', async () => {
  const before = run(TERMINAL, 'entity', 'list', '--json');
  // On develop 625d6e62 it sends one statement, the list itself.
  expect(before).toMatchObject({ code: 0, sent: [QUESTION, expect.stringContaining('FROM legal_entities')] });
  // Files were renumbered and removed after somebody could have applied them.
  await applied('060_a_name_of_an_earlier_cut.sql', `${LAST}_the_same_number_under_another_name.sql`, '04_a_number_of_two_digits.sql');
  expect(run(TERMINAL, 'entity', 'list', '--json')).toEqual(before);
  const again = run(MIGRATOR);
  expect(again).toMatchObject({ code: 0, stderr: '' });
  expect(again.stdout).toContain('All migrations complete.\n  Applying isolation policies...\n');
}, 240_000);

describe('a database with two migrations above the last one of this copy', () => {
  beforeAll(async () => {
    await applied(...NEXT);
    // The newer version left a table that is only read, by a policy with the usual name. And one file of this copy
    // is missing there, so its migrator has something to apply.
    await ask(DATABASE, `CREATE TABLE newer_book (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);
      ALTER TABLE newer_book ENABLE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON newer_book FOR SELECT
        USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
      DELETE FROM public.migrations WHERE filename = '${MINE}'`);
  });

  it.each(['entity list', 'chat', 'jobs run-due', 'subscription delivery sweep --all-tenants --live --yes'])(
    'the terminal refuses it before it reads anything of the firm: %s',
    (line) => {
      expect(run(TERMINAL, ...line.split(' '))).toEqual({ code: 5, stdout: '', stderr: `\n${SAID}`, sent: [QUESTION] });
    },
    130_000
  );

  it('with --json the refusal is the usual envelope, by its key', () => {
    expect(JSON.parse(run(TERMINAL, 'entity', 'list', '--json').stderr)).toMatchObject({
      exit_code: 5, key: 'database.newer.refused', params: { count: 2, last: NEXT[1] }, message: MESSAGE, remedy: REMEDY,
    });
  }, 130_000);

  it('help, completion and doctor work; doctor fails its migrations check, and asks the database nothing more', () => {
    for (const line of ['--help', 'completion bash']) {
      expect(run(TERMINAL, ...line.split(' ')), line).toMatchObject({ code: 0, stderr: '', sent: [] });
    }
    const doctor = run(TERMINAL, 'doctor', '--json');
    expect(doctor).toMatchObject({ code: 1, stderr: '' });
    expect((JSON.parse(doctor.stdout) as { checks: unknown[] }).checks).toContainEqual({
      id: 'migrations-applied', name: 'Migrations', level: 'fail', fix: REMEDY,
      detail: `1 unapplied: ${MINE} · 2 of a newer version, the last ${NEXT[1]}; the other checks of the database did not run`,
    });
    // The version, the order of its text and, as always, the applied files.
    expect([doctor.sent.length, doctor.sent[2]]).toEqual([3, 'SELECT filename FROM public.migrations']);
  }, 240_000);

  it('a backup is made, listed, checked by restoring it, and restored: the documented way back, which looks up no firm first', async () => {
    // A firm of the shell or of the .env that this database does not have: it was looked up, and warned about, before.
    const way = (...args: string[]) => {
      const r = runWith({ MNEMOSYNE_TENANT: ABSENT }, TERMINAL, 'backup', ...args);
      expect(r, args[0]).toMatchObject({ code: 0 });
      expect(r.stderr, args[0]).not.toContain(ABSENT);
      expect(r.sent.filter((s) => FIRM.test(s)), args[0]).toEqual([]);
      return r;
    };
    way('create', '--target', dir);
    const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.dump')) as string);
    expect(way('list', '--target', dir, '--json').stdout).toContain(NEXT[1]);
    way('verify', '--restore', file);
    way('restore', file, '--target', RESTORED, '--yes');
    expect(await ask(RESTORED, 'SELECT name FROM tenants')).toEqual([{ name: 'Firma Sintetica' }]);
    // What each one checks by itself stays: a copy of the whole database is not of one firm.
    for (const leaf of ['create', 'list']) {
      expect(run(TERMINAL, 'backup', leaf, '--target', dir, '--tenant', ABSENT), leaf).toMatchObject({ code: 2, sent: [] });
    }
  }, 400_000);

  it('providers approve, which is of this machine, reads nothing of the firm set in the environment', async () => {
    const [{ id }] = (await ask(DATABASE, 'SELECT id FROM tenants')) as { id: string }[];
    const without = run(TERMINAL, 'providers', 'approve', 'none');
    for (const tenant of [id, ABSENT]) {
      const r = runWith({ MNEMOSYNE_TENANT: tenant }, TERMINAL, 'providers', 'approve', 'none');
      expect({ ...r, sent: [] }).toEqual({ ...without, sent: [] });
      // The role of the connection is all it asks, in a transaction that names the firm.
      expect(r.sent.filter((s) => s.includes('FROM'))).toEqual([expect.stringContaining('FROM pg_roles')]);
    }
  }, 240_000);

  it.each(['no file', 'no folder'] as const)('a copy with %s of migrations stops too, in the terminal and in the API, without asking', (BREAK) => {
    const terminal = runWith({ BREAK }, TERMINAL, 'entity', 'list');
    expect(terminal).toMatchObject({ stdout: '', sent: [] });
    expect(terminal.code).toBeGreaterThan(0);
    expect(terminal.stderr).toContain('has no migrations it can read in');
    const api = runWith({ BREAK }, 'src/index.ts');
    expect(api).toMatchObject({ code: 1, sent: [] });
    expect(api.stdout + api.stderr).toContain('has no migrations it can read in');
    expect(api.stdout).not.toContain('server_started');
  }, 240_000);

  it('the API ends with code 1 before it listens: the key in its log, the way out on stderr', () => {
    const api = run('src/index.ts');
    expect(api).toMatchObject({ code: 1, sent: [QUESTION] });
    expect(api.stdout).not.toContain('server_started');
    const [, logged] = /^\S+ error newer_database (\{.*\})$/m.exec(api.stdout) ?? [];
    expect(JSON.parse(logged)).toEqual({ key: 'database.newer.refused', count: 2, last: NEXT[1] });
    expect(api.stderr).toContain(SAID);
  }, 130_000);

  const state = async () => [
    await ask(DATABASE, 'SELECT * FROM pg_policies ORDER BY schemaname, tablename, policyname'),
    await ask(DATABASE, 'SELECT filename FROM public.migrations ORDER BY id'),
  ];

  it.each([
    ['no file', 'has no migrations it can read in'],
    ['no folder', 'has no migrations it can read in'],
    ['the question', '42P01'],
  ] as const)('npm run migrate that cannot know it (%s) ends in red the same: no file, no policy, and the lock released', async (BREAK, said) => {
    const before = await state();
    const migrate = runWith({ BREAK }, MIGRATOR);
    expect(await state()).toEqual(before);
    expect(migrate).toMatchObject({ code: 1, stdout: '' });
    expect(migrate.stderr).toContain(said);
    expect(migrate.sent.at(-1)).toContain('pg_advisory_unlock');
    expect(migrate.sent.join('\n')).not.toContain('CREATE POLICY');
  }, 130_000);

  it('npm run migrate ends in red before any file and before the isolation policies: both stay as they were', async () => {
    const before = await state();
    const migrate = run(MIGRATOR);
    expect(await state()).toEqual(before);
    expect(migrate).toMatchObject({ code: 1, stdout: '', stderr: SAID });
  }, 130_000);
});
