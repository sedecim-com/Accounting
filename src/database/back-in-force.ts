import { parseArgs } from 'node:util';
import type pg from 'pg';
import { t } from '../i18n/index.js';
import { addRowsAfterTheEnd, GROUPING_CODES_TABLE, groupingCodesStateIn, type Days, type Run } from '../services/accounting/load-sat-grouping-codes.js';
import { C_CODAGRUP } from '../services/accounting/sat-agrupadores-catalogo.js';
import { daysRunningAt, type DaysRunning } from '../utils/calendar-date.js';
import { newerDatabaseText, newerMigrations, ownMigrations } from './newer-database.js';

// ============================================================
// MNE-001-1378 (#1428) · A GROUPING CODE SOMEBODY ENDED, BACK IN FORCE
//
// `npm run migrate` leaves such a code alone, so a person asks for it by name, with
// the command `doctor` prints:
//
//   npm run --silent migrate -- --back-in-force 102.01=2026-07-01/2026-12-31 --database=mnemosine@7123…
//
// It goes through the migrator because that reads the .env of the installation and
// connects as the owner of the tables; a shell that runs psql does neither, and psql
// without an address writes in whatever database it finds. It applies no migration.
//
// SECURITY: `--silent` belongs to the command. npm prints the line it is about to run,
// arguments included, before this file can refuse them, and an argument typed by
// mistake may be an address with its password.
// ============================================================

export interface BackInForce {
  /** Each code with the days of the row `doctor` said would put it back, as `daysText` writes them. */
  codes: ReadonlyMap<string, string>;
  /** The identity of the database `doctor` looked at. */
  database: string;
}

/** The reason nothing was written, as the person reads it. */
export class NothingWritten extends Error {}

/** Both ends of a row, so the command says all that will be written: `2026-07-01/2026-12-31`, or `2026-07-01/..` with no end. */
const daysText = ({ since, until }: Days): string => `${since}/${until ?? '..'}`;

export interface DatabaseIdentity {
  name: string;
  /** Who is connected, as SQL writes it: whoever needs the grant when `identity` is null. */
  role: string;
  /** `name@identifier`, or null where the server does not let the role read its identifier. */
  identity: string | null;
}

/**
 * The database a connection is in: its name and the identifier its server was born
 * with. The name alone does not tell two servers apart, and `doctor` connects with
 * DATABASE_URL and the migrator with MIGRATION_DATABASE_URL, so without the identifier
 * there is no identity, and nobody writes. It is no secret, and any role may read it
 * unless somebody took that right away.
 *
 * NOTE: a copy of the server's disk keeps its identifier. It is told apart only by the
 * name of the database, or by the days of the code when they are not the same there.
 */
export async function databaseIdentity(run: Run): Promise<DatabaseIdentity> {
  const { rows } = (await run('SELECT current_database() AS name, quote_ident(current_user) AS role', [])) as {
    rows: { name: string; role: string }[];
  };
  const [{ name, role }] = rows;
  const id = await run('SELECT system_identifier::text AS id FROM pg_control_system()', []).then(
    (r) => (r.rows[0] as { id: string | null }).id ?? '',
    (e: { severity?: string; code?: string }) => {
      // The server said no. One that is gone (no severity, or 57P0x) is another failure, and says so.
      if (e.severity === undefined || e.code?.startsWith('57P')) throw e;
      return '';
    }
  );
  return { name, role, identity: /^[1-9]\d*$/.test(id) ? `${name}@${id}` : null };
}

/** What is missing to prove which database this is, and who can give it. */
export const unprovenDatabase = ({ name, role }: DatabaseIdentity): string => t('database.back_in_force.unproven', { database: name, role });

/** The command, ready to paste. */
export function backInForceCommand(codes: readonly { code: string; back: Days }[], database: string): string {
  const quoted = /^[\w.@-]+$/.test(database) ? database : `'${database.replaceAll("'", `'\\''`)}'`;
  return `npm run --silent migrate -- --back-in-force ${codes.map((c) => `${c.code}=${daysText(c.back)}`).join(',')} --database=${quoted}`;
}

/**
 * What the migrator was asked for: null is to migrate. Anything it does not know ends
 * the run before it connects. SECURITY: no refusal of this file repeats what was typed,
 * which may be an address with its password: what they name comes from the database or
 * from the list of the SAT.
 */
export function migratorArguments(argv: string[]): BackInForce | null {
  let refusal: Parameters<typeof t>[0] = 'database.back_in_force.usage';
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
    const pairs = asked.flatMap((list) => list.split(',')).map((pair) => /^(\d{3}(?:\.\d{2})?)=(\d{4,}-\d{2}-\d{2}\/(?:\.\.|\d{4,}-\d{2}-\d{2}))$/.exec(pair));
    const codes = new Map(pairs.flatMap((pair) => (pair ? [[pair[1], pair[2]] as const] : [])));
    // A pair that is not one, or a code given twice, is not guessed at.
    if (codes.size > 0 && codes.size === pairs.length && database.length === 1) {
      // A name alone proves nothing, and an address is not a name.
      if (/^[^]+@[1-9]\d*$/.test(database[0]) && !database[0].includes('://')) return { codes, database: database[0] };
      refusal = 'database.back_in_force.not_an_identity';
    }
  } catch {
    // parseArgs: an option it does not know, one with no value, a loose word.
  }
  throw new NothingWritten(t(refusal));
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
 * `doctor` saw is compared again here, with the list held: a database that is another one
 * or cannot be told, a code in force by now, or a row that would not have the same days,
 * first and last, stop it.
 */
export async function putBackInForce(
  client: pg.ClientBase,
  { codes, database }: BackInForce,
  options: { lockName: string; days?: DaysRunning }
): Promise<string> {
  const { lockName, days = daysRunningAt(new Date()) } = options;
  const run: Run = (sql, params) => client.query(sql, params);
  const actual = await databaseIdentity(run);
  if (actual.identity === null) {
    throw new NothingWritten(t('database.back_in_force.no_proof', { why: unprovenDatabase(actual) }));
  }
  if (actual.identity !== database) {
    throw new NothingWritten(t('database.back_in_force.other_database', { actual: actual.identity }));
  }
  const why = (code: string, reason: string, { since = '', until = null, day = '' }: Partial<Days> & { day?: string } = {}) =>
    t('database.back_in_force.reason', { code, reason, since, until: until ?? 'none', day });

  const { added, uncovered } = await holdingTheList(
    client,
    async () => {
      const state = await groupingCodesStateIn(run, days);
      const ended = new Map(state.ended.map((e) => [e.code, e]));
      const missing = new Set(state.missing);
      const reasons: string[] = [];
      const rows: (Days & { code: string })[] = [];
      // The codes of the list, not those that were typed: a refusal names only the first.
      for (const { codigo: code } of C_CODAGRUP) {
        const asked = codes.get(code);
        if (asked === undefined) continue;
        const now = ended.get(code);
        if (now === undefined) reasons.push(why(code, missing.has(code) ? 'missing' : 'in_force'));
        else if (now.back === null) reasons.push(why(code, 'voided', { day: now.uncovered }));
        else if (daysText(now.back) !== asked) reasons.push(why(code, 'changed', now.back));
        else rows.push({ code, ...now.back });
      }
      const foreign = codes.size - rows.length - reasons.length;
      if (foreign > 0) reasons.push(t('database.back_in_force.not_listed', { count: foreign }));
      if (reasons.length > 0) {
        throw new NothingWritten([t('database.back_in_force.refused', { database }), ...reasons].join('\n'));
      }
      const count = await addRowsAfterTheEnd(run, rows);
      if (count !== rows.length) throw new Error(`${count} rows added for ${rows.length} grouping codes`);
      // One row covers one gap: with another one in the days running now, the code is not whole yet.
      const after = await groupingCodesStateIn(run, days);
      return { added: rows, uncovered: after.ended.filter((e) => rows.some((row) => row.code === e.code)) };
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
    ...uncovered.map((e) => t('database.back_in_force.still_uncovered', { code: e.code, day: e.uncovered })),
  ].join('\n');
}
