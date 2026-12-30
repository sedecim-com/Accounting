import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { backInForceCommand, databaseIdentity, putBackInForce, type BackInForce } from '../../src/database/back-in-force.js';
import { MIGRATION_LOCK_NAME } from '../../src/database/migrate.js';
import { groupingCodesStateIn, loadSatGroupingCodes, type Run } from '../../src/services/accounting/load-sat-grouping-codes.js';

// ============================================================
// MNE-001-1378 (#1428) · The two writers of the grouping codes over dates a
// person gave: the load, which leaves what somebody ended, and the act that puts
// it back in force, which writes only in the database it names.
//
// Two databases of their own, each with the two tables both read. The dates are
// fixed: the day is a parameter, and where the whole command runs, with the day of
// the machine, the ends are past and the next rows are of 2099.
// ============================================================

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL || (process.env.MIGRATION_DATABASE_URL as string);
const TAG = randomBytes(4).toString('hex');
const [BOOKS, OTHER] = [`mnem_1378_books_${TAG}`, `mnem_1378_other_${TAG}`];
const LIST = 'sat_codigos_agrupadores';
const DAY = '2026-12-24';
const ROOT = path.resolve(__dirname, '../..');

const at = (base: string): string => {
  const u = new URL(ADMIN);
  u.pathname = `/${base}`;
  return u.toString();
};
type Row = [since: string, until: string | null];

let admin: pg.Client;
const db: Record<string, pg.Client> = {};
let run: Run;

/** The rows of one code. */
const rowsOf = async (base = BOOKS, code = '102.01'): Promise<Row[]> =>
  (await db[base].query<{ since: string; until: string | null }>(
    `SELECT vigente_desde::text AS since, vigente_hasta::text AS until FROM ${LIST} WHERE codigo = $1 ORDER BY 1`, [code]
  )).rows.map((r) => [r.since, r.until]);
/** The whole list but 102.01, which has the rows given. */
async function given(rows: Row[], base = BOOKS): Promise<void> {
  await db[base].query(`TRUNCATE ${LIST}`);
  await loadSatGroupingCodes((sql, params) => db[base].query(sql, params), '2026-01-01', DAY);
  await db[base].query(`DELETE FROM ${LIST} WHERE codigo = '102.01'`);
  await add(rows, base);
}
async function add(rows: Row[], base = BOOKS): Promise<void> {
  for (const [since, until] of rows) {
    await db[base].query(`INSERT INTO ${LIST} (codigo, nombre, nivel, vigente_desde, vigente_hasta) VALUES ('102.01', 'By hand', 2, $1, $2)`, [since, until]);
  }
}
const whole = async (base: string): Promise<string[]> =>
  (await db[base].query<{ row: string }>(`SELECT t::text AS row FROM ${LIST} t ORDER BY 1`)).rows.map((r) => r.row);
const overlaps = async (): Promise<number> =>
  (await db[BOOKS].query(
    `SELECT 1 FROM ${LIST} a JOIN ${LIST} b ON a.codigo = b.codigo AND a.vigente_desde < b.vigente_desde
      WHERE a.vigente_desde <= coalesce(a.vigente_hasta, 'infinity') AND b.vigente_desde <= coalesce(b.vigente_hasta, 'infinity')
        AND b.vigente_desde <= coalesce(a.vigente_hasta, 'infinity')`
  )).rowCount ?? 0;
const inForce = async (day: string): Promise<number> =>
  (await rowsOf()).filter(([since, until]) => since <= day && (until === null || until >= day)).length;

beforeAll(async () => {
  admin = new pg.Client({ connectionString: at('postgres') });
  await admin.connect();
  for (const base of [BOOKS, OTHER]) {
    await admin.query(`CREATE DATABASE ${base} TEMPLATE template0`);
    db[base] = new pg.Client({ connectionString: at(base) });
    await db[base].connect();
    await db[base].query(`
      CREATE TABLE public.migrations (id serial PRIMARY KEY, filename varchar(255) UNIQUE NOT NULL);
      CREATE TABLE ${LIST} (codigo varchar(10), nombre varchar(255), nivel smallint, codigo_padre varchar(10),
        naturaleza char(1), vigente_desde date, vigente_hasta date, PRIMARY KEY (codigo, vigente_desde))`);
  }
  run = (sql, params) => db[BOOKS].query(sql, params);
}, 60_000);

afterAll(async () => {
  for (const base of [BOOKS, OTHER]) {
    await db[base]?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
  }
  await admin.end();
});

describe('the load over dates a person gave', () => {
  // `state`: ok, missing, or the end `doctor` names.
  const LEFT = { added: 0 };
  it.each<[string, Row[], { added: number; after?: Row[]; state: string }]>([
    ['absent', [], { added: 1, after: [['2026-01-01', null]], state: 'missing' }],
    ['ended from the day of the list', [['2026-01-01', '2026-06-30']], { ...LEFT, state: '2026-06-30' }],
    ['ended from another day', [['2026-01-14', '2026-06-30']], { ...LEFT, state: '2026-06-30' }],
    ['ended the day before', [['2026-01-14', '2026-12-23']], { ...LEFT, state: '2026-12-23' }],
    ['ending today', [['2026-01-14', '2026-12-24']], { ...LEFT, state: 'ok' }],
    ['open from another day', [['2026-01-14', null]], { ...LEFT, state: 'ok' }],
    ['ended, and corrected for a part of the year', [['2026-01-14', '2026-06-30'], ['2026-08-01', '2026-09-30']], { ...LEFT, state: '2026-09-30' }],
    ['of the list of 2025, ended with it', [['2025-01-01', '2025-12-31']],
      { added: 1, after: [['2025-01-01', '2025-12-31'], ['2026-01-01', null]], state: 'missing' }],
    ['of the list of 2025, ended the day this one starts', [['2025-01-01', '2026-01-01']], { ...LEFT, state: '2026-01-01' }],
    ['of the list of 2025, left open', [['2025-01-01', null]], { ...LEFT, state: 'ok' }],
    ['that starts later', [['2027-01-01', null]], { added: 1, after: [['2026-01-01', '2026-12-31'], ['2027-01-01', null]], state: 'missing' }],
    ['that starts tomorrow, twice dated', [['2026-12-25', '2026-12-31'], ['2027-02-01', null]],
      { added: 1, after: [['2026-01-01', '2026-12-24'], ['2026-12-25', '2026-12-31'], ['2027-02-01', null]], state: 'missing' }],
    ['ended, that starts again later', [['2026-01-14', '2026-06-30'], ['2027-01-01', null]], { ...LEFT, state: '2026-06-30' }],
    ['voided on the day of the list', [['2026-01-01', '2025-12-31']], { ...LEFT, state: '2025-12-31' }],
    ['voided on another day', [['2026-03-01', '2025-06-30']], { ...LEFT, state: '2025-06-30' }],
  ])('with a code %s', async (_what, rows, { added, after = rows, state }) => {
    await given(rows);
    // `doctor` says beforehand exactly what the command will do.
    const before = await groupingCodesStateIn(run, DAY);
    expect(before.missing).toEqual(state === 'missing' ? ['102.01'] : []);
    expect(before.ended).toEqual(state === 'missing' || state === 'ok' ? [] : [{ code: '102.01', until: state }]);

    expect(await loadSatGroupingCodes(run, '2026-01-01', DAY)).toEqual({ listed: 1080, added });
    expect(await rowsOf()).toEqual(after);
    expect(await overlaps()).toBe(0);
    expect((await groupingCodesStateIn(run, DAY)).missing).toEqual([]);
    expect((await loadSatGroupingCodes(run, '2026-01-01', DAY)).added).toBe(0);
  });

  it('a list of a later year overlaps nothing either', async () => {
    await given([['2026-01-01', '2026-12-31'], ['2027-06-01', null]]);
    expect((await loadSatGroupingCodes(run, '2027-01-01', DAY)).added).toBe(1);
    expect(await rowsOf()).toEqual([['2026-01-01', '2026-12-31'], ['2027-01-01', '2027-05-31'], ['2027-06-01', null]]);
  });
});

describe('a code somebody ended, back in force', () => {
  const act = async (until: string, over: Partial<BackInForce> = {}, today = DAY): Promise<string> =>
    putBackInForce(
      db[BOOKS],
      { codes: new Map([['102.01', until]]), database: await databaseIdentity(run), ...over },
      { lockName: MIGRATION_LOCK_NAME, today }
    );

  it.each<[string, Row[], string, Row[]]>([
    ['from the day after its end', [['2026-01-14', '2026-06-30']], '2026-06-30', [['2026-01-14', '2026-06-30'], ['2026-07-01', null]]],
    ['up to the next row it has', [['2026-01-01', '2026-06-30'], ['2027-01-01', null]], '2026-06-30',
      [['2026-01-01', '2026-06-30'], ['2026-07-01', '2026-12-31'], ['2027-01-01', null]]],
    ['after its last row', [['2026-01-14', '2026-06-30'], ['2026-08-01', '2026-09-30']], '2026-09-30',
      [['2026-01-14', '2026-06-30'], ['2026-08-01', '2026-09-30'], ['2026-10-01', null]]],
    ['after the start of a voided one', [['2026-01-01', '2025-12-31']], '2025-12-31', [['2026-01-01', '2025-12-31'], ['2026-01-02', null]]],
  ])('goes on %s, and nothing that was there changes', async (_what, rows, until, after) => {
    await given(rows);
    const before = await whole(BOOKS);
    const said = await act(until);
    expect(said).toContain(`1 grouping code is back in force in ${BOOKS}@`);
    expect(await rowsOf()).toEqual(after);
    expect(await overlaps()).toBe(0);
    expect(await inForce(DAY)).toBe(1);
    const now = await whole(BOOKS);
    expect(before.filter((row) => !now.includes(row))).toEqual([]);
    expect(now).toHaveLength(before.length + 1);
    // A second run is refused: it is in force.
    await expect(act(until)).rejects.toThrow(/Nothing was written[\s\S]*102\.01: it is in force already/);
    expect(await whole(BOOKS)).toEqual(now);
  });

  it.each<[string, Row[], Partial<BackInForce>, RegExp]>([
    ['corrected since, for a part of the year that is not over', [['2026-01-14', '2026-06-30'], ['2026-10-01', '2026-12-31']], {}, /in force already/],
    ['corrected since, for a part that is over', [['2026-01-14', '2026-06-30'], ['2026-08-01', '2026-09-30']], {}, /its last end is 2026-09-30 now/],
    ['whose end is another one now', [['2026-01-14', '2026-07-31']], {}, /its last end is 2026-07-31 now/],
    ['that is missing', [], {}, /npm run migrate loads it/],
    ['with no free day left', [['2026-01-14', '2026-06-30'], ['2026-12-24', '2026-06-30'], ['2026-12-25', null]], {}, /no free day/],
    ['foreign to the list, with one that is right', [['2026-01-14', '2026-06-30']],
      { codes: new Map([['102.01', '2026-06-30'], ['199.99', '2026-06-30']]) }, /199\.99: it is not on the list/],
    ['in another database', [['2026-01-14', '2026-06-30']], { database: `${OTHER}@1` }, new RegExp(`asked for the database ${OTHER}@1, .* connects to ${BOOKS}@\\d+`)],
    ['in one of the same name on another server', [['2026-01-14', '2026-06-30']], { database: `${BOOKS}@1` }, /asked for the database/],
    ['named without its server', [['2026-01-14', '2026-06-30']], { database: BOOKS }, /asked for the database/],
  ])('refuses all of it for a code %s', async (_what, rows, over, said) => {
    await given(rows);
    const before = await whole(BOOKS);
    await expect(act('2026-06-30', over)).rejects.toThrow(said);
    expect(await whole(BOOKS)).toEqual(before);
    // The connection is left free: no transaction and no lock behind it.
    expect((await db[OTHER].query('SELECT 1')).rowCount).toBe(1);
    expect((await db[BOOKS].query("SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND (locktype = 'advisory' OR mode = 'ShareRowExclusiveLock')")).rowCount).toBe(0);
  });

  it('waits for a correction somebody is writing at that moment, and then sees it', async () => {
    await given([['2026-01-14', '2026-06-30']]);
    const person = new pg.Client({ connectionString: at(BOOKS) });
    await person.connect();
    try {
      await person.query('BEGIN');
      await person.query(`INSERT INTO ${LIST} (codigo, nombre, nivel, vigente_desde, vigente_hasta) VALUES ('102.01', 'October', 2, '2026-10-01', '2026-12-31')`);
      const asked = act('2026-06-30').then(() => 'written', (e: Error) => e.message);
      const waiting = async () => (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [BOOKS])).rowCount;
      while ((await waiting()) === 0) await new Promise((r) => setTimeout(r, 25));
      await person.query('COMMIT');
      expect(await asked).toMatch(/in force already/);
    } finally {
      await person.end();
    }
    expect(await rowsOf()).toEqual([['2026-01-14', '2026-06-30'], ['2026-10-01', '2026-12-31']]);
  }, 30_000);

  it('where the server does not let a role read its identifier, the name goes alone, and is not taken for the whole', async () => {
    await given([['2026-01-14', '2026-06-30']]);
    await db[BOOKS].query('REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC');
    try {
      await db[BOOKS].query('SET ROLE mnemosine_verifier');
      const seen = await databaseIdentity(run);
      await db[BOOKS].query('RESET ROLE');
      expect(seen).toBe(BOOKS);
      await expect(act('2026-06-30', { database: seen })).rejects.toThrow(/Nothing was written/);
    } finally {
      await db[BOOKS].query('RESET ROLE; GRANT EXECUTE ON FUNCTION pg_control_system() TO PUBLIC');
    }
  });

  it('an older copy writes nothing in a database a newer version migrated', async () => {
    await given([['2026-01-14', '2026-06-30']]);
    await db[BOOKS].query("INSERT INTO public.migrations (filename) VALUES ('999_newer.sql')");
    try {
      await expect(act('2026-06-30')).rejects.toThrow(/newer version/);
      expect(await rowsOf()).toEqual([['2026-01-14', '2026-06-30']]);
    } finally {
      await db[BOOKS].query('DELETE FROM public.migrations');
    }
  });
});

describe('the command `doctor` prints, whatever the shell has', () => {
  let home: string;
  let command: string;
  const ENDED: Row[] = [['2026-01-14', '2026-06-30']];

  /**
   * Types the arguments of the command where `.env` of the person says `file` and the shell has
   * `shell`. The other database is the one libpq, and so psql, would take by itself.
   */
  function typed(file: Record<string, string>, shell: Record<string, string>): { code: number | null; out: string } {
    fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
    fs.writeFileSync(path.join(home, '.mnemosine', '.env'), Object.entries(file).map(([k, v]) => `${k}=${v}\n`).join(''));
    const { DATABASE_URL: _a, MIGRATION_DATABASE_URL: _b, ...env } = process.env;
    const u = new URL(at(OTHER));
    const libpq = { PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: OTHER };
    const r = spawnSync(path.join(ROOT, 'node_modules/.bin/tsx'), [path.join(ROOT, 'src/database/migrate.ts'), ...command.slice('npm run migrate -- '.length).split(' ')], {
      cwd: home, encoding: 'utf-8', env: { ...env, ...libpq, HOME: home, ...shell },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  }

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1378-'));
    // The same code ended on the same day in both: only the name of the database tells them apart.
    await given(ENDED);
    await given(ENDED, OTHER);
    command = backInForceCommand([{ code: '102.01', until: '2026-06-30' }], await databaseIdentity(run));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  const books = (): Record<string, string> => ({ DATABASE_URL: at(BOOKS), MIGRATION_DATABASE_URL: at(BOOKS) });
  it.each<[string, () => Record<string, string>, () => Record<string, string>]>([
    ['the variable only in the file', books, () => ({})],
    ['the variable absent, and the one of the program in its place', () => ({ DATABASE_URL: at(BOOKS) }), () => ({})],
    ['the variable empty in the shell', books, () => ({ MIGRATION_DATABASE_URL: '' })],
    ['the variable set in the shell', () => ({}), books],
  ])('writes in the database it was given for, and in no other, with %s', async (_what, file, shell) => {
    const other = await whole(OTHER);
    const r = typed(file(), shell());
    expect(r.out).toContain('102.01: 2026-07-01 – …');
    expect(r.code).toBe(0);
    expect(await rowsOf(BOOKS)).toEqual([...ENDED, ['2026-07-01', null]]);
    expect(await whole(OTHER)).toEqual(other);
  }, 60_000);

  it.each<[string, () => Record<string, string>, () => Record<string, string>, RegExp]>([
    ['the variable of another database in the shell', books, () => ({ MIGRATION_DATABASE_URL: at(OTHER) }), /connects to mnem_1378_other_/],
    ['the variable of another database in the file', () => ({ DATABASE_URL: at(BOOKS), MIGRATION_DATABASE_URL: at(OTHER) }), () => ({}), /connects to mnem_1378_other_/],
    // Then the configuration falls to its default for development, which is neither.
    ['no variable at all', () => ({}), () => ({}), /connects to|failed/],
  ])('writes in no database with %s, and prints no address', async (_what, file, shell, said) => {
    const before = [await whole(BOOKS), await whole(OTHER)];
    const r = typed(file(), shell());
    expect(r.code).toBe(1);
    expect(r.out).toMatch(said);
    expect(r.out).not.toMatch(/postgres(ql)?:\/\//);
    expect(r.out).not.toContain('Executing');
    expect([await whole(BOOKS), await whole(OTHER)]).toEqual(before);
  }, 60_000);

  it('an argument the migrator does not know stops it before it migrates', async () => {
    command = 'npm run migrate -- --back-in-forse 102.01=2026-06-30';
    const r = typed(books(), {});
    expect(r).toMatchObject({ code: 1, out: expect.stringContaining('did nothing') as string });
    expect(r.out).not.toContain('Executing');
    expect(await rowsOf()).toEqual(ENDED);
  }, 60_000);
});
