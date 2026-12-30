import { parseArgs } from 'node:util';
import type pg from 'pg';
import { t } from '../i18n/index.js';
import { addRowsAfterTheEnd, GROUPING_CODES_TABLE, groupingCodesStateIn, type Run } from '../services/accounting/load-sat-grouping-codes.js';
import { C_CODAGRUP } from '../services/accounting/sat-agrupadores-catalogo.js';
import { toCalendarDate } from '../utils/calendar-date.js';
import { newerDatabaseText, newerMigrations, ownMigrations } from './newer-database.js';

// ============================================================
// MNE-001-1378 (#1428) · A GROUPING CODE SOMEBODY ENDED, BACK IN FORCE
//
// `npm run migrate` leaves such a code alone, so a person asks for it by name, with
// the command `doctor` prints:
//
//   npm run migrate -- --back-in-force 102.01=2026-06-30 --database mnemosine@7123…
//
// It goes through the migrator because that reads the .env of the installation and
// connects as the owner of the tables; a shell that runs psql does neither, and psql
// without an address writes in whatever database it finds. It applies no migration.
// ============================================================

export interface BackInForce {
  /** Each code with the last end `doctor` saw. */
  codes: ReadonlyMap<string, string>;
  /** What `databaseIdentity` said to `doctor`. */
  database: string;
}

/** The reason nothing was written, as the person reads it. */
export class NothingWritten extends Error {}

/**
 * The database a connection is in: its name and the identifier its server was born
 * with. The name alone does not tell two servers apart, and `doctor` connects with
 * DATABASE_URL and the migrator with MIGRATION_DATABASE_URL. The identifier is no
 * secret. Where the server does not let the role read it, the name goes alone.
 *
 * NOTE: a copy of the server's disk keeps its identifier. It is told apart only by the
 * name of the database, or by the end of the code when it is not the same there.
 */
export async function databaseIdentity(run: Run): Promise<string> {
  const { rows } = (await run('SELECT current_database() AS name', [])) as { rows: { name: string }[] };
  const { name } = rows[0];
  return run('SELECT system_identifier::text AS id FROM pg_control_system()', []).then(
    (r) => `${name}@${(r.rows[0] as { id: string }).id}`,
    () => name
  );
}

/** The command, ready to paste. */
export function backInForceCommand(ended: readonly { code: string; until: string }[], database: string): string {
  const quoted = /^[\w.@-]+$/.test(database) ? database : `'${database.replaceAll("'", `'\\''`)}'`;
  return `npm run migrate -- --back-in-force ${ended.map((e) => `${e.code}=${e.until}`).join(',')} --database ${quoted}`;
}

/**
 * What the migrator was asked for: null is to migrate. Anything it does not know ends
 * the run before it connects. SECURITY: the refusal does not repeat what was typed,
 * which may be an address with its password.
 */
export function migratorArguments(argv: string[]): BackInForce | null {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        // logOperatorError reads this one.
        'show-row': { type: 'boolean' },
        'back-in-force': { type: 'string', multiple: true },
        database: { type: 'string', multiple: true },
      },
    });
    const { 'back-in-force': asked = [], database = [] } = values;
    if (asked.length === 0 && database.length === 0) return null;
    const pairs = asked.flatMap((list) => list.split(',')).map((pair) => /^(\d{3}(?:\.\d{2})?)=(\d{4}-\d{2}-\d{2})$/.exec(pair));
    const codes = new Map(pairs.flatMap((pair) => (pair ? [[pair[1], pair[2]] as const] : [])));
    // A pair that is not one, or a code given twice, is not guessed at.
    if (codes.size > 0 && codes.size === pairs.length && database.length === 1 && database[0] !== '' && !database[0].includes('://')) {
      return { codes, database: database[0] };
    }
  } catch {
    // parseArgs: an option it does not know, one with no value, a loose word.
  }
  throw new NothingWritten(t('database.back_in_force.usage'));
}

/**
 * Work on the list with nobody else writing in it, whatever the program: a hand-written
 * INSERT waits until this ends, and one that got there first is waited for and then read.
 * `before` runs in the same transaction, before the list is taken.
 */
export async function holdingTheList<T>(client: pg.ClientBase, work: () => Promise<T>, before?: () => Promise<void>): Promise<T> {
  // READ COMMITTED: what is read after the lock is what the others left.
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await before?.();
    await client.query(`LOCK TABLE ${GROUPING_CODES_TABLE} IN SHARE ROW EXCLUSIVE MODE`);
    const done = await work();
    await client.query('COMMIT');
    return done;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * Does what was asked, all of it or nothing, and returns what it did as text. What
 * `doctor` saw is compared again here, with the list held: another database, a code in
 * force by now or an end that is no longer the same one stop it.
 */
export async function putBackInForce(
  client: pg.ClientBase,
  { codes, database }: BackInForce,
  options: { lockName: string; today?: string }
): Promise<string> {
  const { lockName, today = toCalendarDate(new Date()) } = options;
  const run: Run = (sql, params) => client.query(sql, params);
  const actual = await databaseIdentity(run);
  if (actual !== database) {
    throw new NothingWritten(t('database.back_in_force.other_database', { asked: database, actual }));
  }
  const refuse = (reasons: string[]): never => {
    throw new NothingWritten([t('database.back_in_force.refused', { database }), ...reasons].join('\n'));
  };
  const why = (code: string, reason: string, until = '') => t('database.back_in_force.reason', { code, reason, until });

  const added = await holdingTheList(
    client,
    async () => {
      const state = await groupingCodesStateIn(run, today);
      const ended = new Map(state.ended.map((e) => [e.code, e.until]));
      const reasons = [...codes].flatMap(([code, until]) => {
        const last = ended.get(code);
        if (last === until) return [];
        if (last !== undefined) return [why(code, 'changed', last)];
        if (state.missing.includes(code)) return [why(code, 'missing')];
        return [why(code, C_CODAGRUP.some((a) => a.codigo === code) ? 'in_force' : 'not_listed')];
      });
      if (reasons.length > 0) refuse(reasons);
      const rows = await addRowsAfterTheEnd(run, [...codes.keys()], today);
      const without = [...codes.keys()].filter((code) => !rows.some((row) => row.code === code));
      if (without.length > 0) refuse(without.map((code) => why(code, 'no_room')));
      return rows;
    },
    async () => {
      // The lock of the migrations, and the question every run asks inside it (MNE-001-1391).
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockName]);
      const newer = await newerMigrations(run, ownMigrations());
      if (newer) throw new NothingWritten(newerDatabaseText(newer));
    }
  );
  return [
    t('database.back_in_force.done', { count: added.length, database }),
    ...added.map((row) => `  ${row.code}: ${row.since} – ${row.until ?? '…'}`),
  ].join('\n');
}
