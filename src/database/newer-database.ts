import fs from 'node:fs';
import path from 'node:path';
import { t, type Language } from '../i18n/index.js';
import { AppError } from '../utils/errors.js';

/** The migrations a newer version applied to the database: how many, and the file of the last one. */
export interface NewerMigrations {
  count: number;
  last: string;
}

/** The files that have a number, their first three digits, in its order. As text they sort the same. */
const numbered = (files: readonly string[]): string[] => files.filter((f) => /^\d{3}/.test(f)).sort();

/**
 * AN OLDER COPY DOES NOT WORK ON A DATABASE A NEWER VERSION MIGRATED (MNE-001-1391):
 * it would read and write past tables and guarantees it does not know.
 *
 * THE RULE IS THE NUMBER, NEVER THE NAME: the database holds an applied migration
 * numbered above the last one this copy carries. Files were renumbered and removed
 * after somebody could have applied them, so a name this copy does not know, at or
 * below its last number, is an earlier cut of the same program and stops nothing.
 */
export function newerAmong(applied: readonly string[], own: readonly string[]): NewerMigrations | null {
  const last = numbered(own).at(-1)?.slice(0, 3);
  const newer = last ? numbered(applied).filter((f) => f.slice(0, 3) > last) : [];
  return newer.length > 0 ? { count: newer.length, last: newer[newer.length - 1] } : null;
}

type Ask = (sql: string, params: unknown[]) => Promise<{ rows: { filename: string }[] }>;

/** Beside this module, in dev and in a build. */
const MIGRATIONS = path.join(__dirname, 'migrations');

/**
 * The migrations of this copy, in order, read ONCE by whoever asks: what is compared with the
 * database is the list that was found good. A copy without a numbered one (a build that lost its
 * SQL, a folder it cannot read) cannot compare itself with anything: it is a broken copy, never
 * a database to work on.
 */
export function ownMigrations(dir = MIGRATIONS): string[] {
  let own: string[] = [];
  let cause: unknown;
  try {
    own = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  } catch (err) {
    cause = err;
  }
  if (numbered(own).length > 0) return own;
  throw Object.assign(new AppError(500, 'MIGRATIONS_MISSING', { key: 'error.MIGRATIONS_MISSING', params: { dir } }), { cause });
}

/**
 * Asks the database, in one statement that brings only the files after the last one of
 * `own`. An error of the database is thrown: this is the migrator's.
 */
export async function newerMigrations(ask: Ask, own: readonly string[]): Promise<NewerMigrations | null> {
  const { rows } = await ask(
    'SELECT filename FROM public.migrations WHERE left(filename, 3) COLLATE "C" > $1',
    [numbered(own).at(-1)?.slice(0, 3)]
  );
  return newerAmong(rows.map((r) => r.filename), own);
}

/**
 * The same question for the terminal and the API, which go on as always when the database
 * cannot say: no table of migrations, no permission, no connection. Only that is forgiven: a
 * copy without its own migrations is thrown, because it is not the database failing to answer.
 */
export async function newerMigrationsIfItSays(ask: Ask): Promise<NewerMigrations | null> {
  const own = ownMigrations();
  return newerMigrations(ask, own).catch(() => null);
}

/** The refusal as the API and the migrator print it, in the operator's language unless one is given. */
export function newerDatabaseText(newer: NewerMigrations, language?: Language): string {
  return `${t('database.newer.refused', { ...newer }, language)}\n  → ${t('database.newer.way_out', {}, language)}`;
}
