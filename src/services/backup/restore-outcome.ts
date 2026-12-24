import pg from 'pg';
import type { Ended, PgArchive } from './pg-archive.js';

// ============================================================
// Whether a restore brought back the whole backup (MNE-001-975)
//
// Two questions, and both have to come out well: how pg_restore ended, and
// whether the new database has the objects the backup holds.
//
// CONTRACT: pg_restore goes on after an error by default («-e, --exit-on-error:
// exit on error, default is to continue», pg_restore --help). When it reaches
// the end like that, it exits 1 and its last line is «errors ignored on
// restore: N». Without that line it did not reach the end, whatever the
// database looks like. The words are read in English, so pg-archive.ts runs it
// with LC_ALL=C; those of the server come in the language of the server and are
// not read.
// ============================================================

/**
 * The extensions the migrations create. Without one of them the program does
 * not work, so a restore that could not create it is not whole.
 */
export const PROGRAM_EXTENSIONS = ['uuid-ossp', 'pgcrypto', 'pg_trgm'] as const;

/**
 * The commands a good restore may leave undone. Measured with the backup role
 * of the install page (CREATEDB and BYPASSRLS, no superuser). Owners and grants
 * are not here because `--no-owner --no-privileges` never asks for them.
 * - The comment of an extension that the administrator installed: only its
 *   owner may write it.
 * - An extension of the server and not of the program (pg_stat_statements),
 *   which only a superuser creates.
 * - A time limit of the session, which a newer pg_restore sets and an older
 *   server does not know: it is not part of the database.
 */
function isHarmless(command: string): boolean {
  if (/^COMMENT ON EXTENSION /.test(command) || /^SET \w+_timeout = 0;/.test(command)) return true;
  const extension = /^CREATE EXTENSION (?:IF NOT EXISTS )?"?([^"\s;]+)/.exec(command)?.[1];
  return extension !== undefined && !PROGRAM_EXTENSIONS.some((name) => name === extension);
}

export type HowItEnded =
  /** Everything, or everything but what `isHarmless` lists. */
  | { outcome: 'complete' }
  /** It reached the end, and these errors left something out. */
  | { outcome: 'with-errors'; errors: string[] }
  /** It did not reach the end: a signal, a file that ends early, a lost connection. */
  | { outcome: 'cut-short' };

export function howItEnded(e: Ended): HowItEnded {
  if (e.code === 0) return { outcome: 'complete' };
  const ignored = /^pg_restore: warning: errors ignored on restore: (\d+)\s*$/m.exec(e.stderr);
  if (e.code !== 1 || !ignored) return { outcome: 'cut-short' };
  const all = e.stderr.slice(0, ignored.index).split(/^pg_restore: error: /m).slice(1);
  const errors = all.filter((text) => !isHarmless(/^Command was: (.*)/m.exec(text)?.[1] ?? ''));
  // An error that could not be told apart counts as one.
  return errors.length === 0 && all.length === Number(ignored[1])
    ? { outcome: 'complete' }
    : { outcome: 'with-errors', errors: (errors.length > 0 ? errors : all).map((text) => text.trim()) };
}

/** `keys` are the primary, unique, foreign and exclusion constraints; `checks`, the CHECK ones. */
export const CONTENT_KINDS = ['tables', 'policies', 'keys', 'checks', 'triggers'] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];
/** How many objects of each kind a database has. */
export type Contents = Record<ContentKind, number>;

/** What belongs to an extension is not counted: neither does pg_dump write it. */
const COUNT = `
  WITH rel AS (
    SELECT c.oid, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d
                        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  )
  SELECT (SELECT count(*) FROM rel WHERE relkind IN ('r', 'p'))::int AS tables,
         (SELECT count(*) FROM pg_policy JOIN rel ON rel.oid = polrelid)::int AS policies,
         (SELECT count(*) FROM pg_constraint JOIN rel ON rel.oid = conrelid
           WHERE contype IN ('p', 'u', 'f', 'x'))::int AS keys,
         (SELECT count(*) FROM pg_constraint JOIN rel ON rel.oid = conrelid WHERE contype = 'c')::int AS checks,
         (SELECT count(*) FROM pg_trigger JOIN rel ON rel.oid = tgrelid WHERE NOT tgisinternal)::int AS triggers`;

export async function contentsOf(url: string): Promise<Contents> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<Contents>(COUNT)).rows[0];
  } finally {
    await client.end();
  }
}

/** How `pg_restore --list` names each kind. A CHECK goes inside its table there, so it is not listed. */
const LISTED: readonly (readonly [ContentKind, RegExp])[] = [
  ['tables', /^\d+; \d+ \d+ TABLE (?!DATA |ATTACH )/gm],
  ['policies', /^\d+; \d+ \d+ POLICY /gm],
  ['keys', /^\d+; \d+ \d+ (?:FK )?CONSTRAINT /gm],
  ['triggers', /^\d+; \d+ \d+ TRIGGER /gm],
];

/** What the archive's own table of contents says it holds; nothing when it cannot be read. */
export function contentsListed(toc: string): Partial<Contents> {
  if (!/^; Archive created at /m.test(toc)) return {};
  return Object.fromEntries(LISTED.map(([kind, entry]) => [kind, toc.match(entry)?.length ?? 0]));
}

/** What a backup says it holds: its manifest, or the file itself for a manifest older than MNE-001-975, or none. */
export async function contentsHeld(archive: PgArchive, recorded: Partial<Contents> | undefined): Promise<Partial<Contents>> {
  if (recorded && CONTENT_KINDS.every((kind) => Number.isInteger(recorded[kind]))) return recorded;
  return contentsListed((await archive.restore(['--list'], process.env)).stdout);
}

export interface Missing {
  kind: ContentKind;
  expected: number;
  restored: number;
}

/**
 * Fewer objects than the backup holds is a failure. More is not: a server whose
 * template database already had something gives it to every new one.
 */
export function compareContents(
  held: Partial<Contents>,
  restored: Contents
): { missing: Missing[]; notCompared: ContentKind[] } {
  const missing: Missing[] = [];
  const notCompared: ContentKind[] = [];
  for (const kind of CONTENT_KINDS) {
    const expected = held[kind];
    if (expected === undefined) notCompared.push(kind);
    else if (restored[kind] < expected) missing.push({ kind, expected, restored: restored[kind] });
  }
  return { missing, notCompared };
}
