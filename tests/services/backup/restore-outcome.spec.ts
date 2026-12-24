import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Ended } from '../../../src/services/backup/pg-archive.js';
import {
  compareContents,
  contentsListed,
  howItEnded,
  PROGRAM_EXTENSIONS,
} from '../../../src/services/backup/restore-outcome.js';

/**
 * MNE-001-975: how pg_restore ended, read from what pg_restore 16.15 wrote with
 * the backup role of the install page. The runs themselves are in
 * tests/integration/s3-restore-outcome.int.spec.ts.
 */
const ended = (stderr: string, code: Ended['code'] = 1, signal: string | null = null): Ended => ({ code, signal, stdout: '', stderr });
const error = (says: string, command: string): string =>
  `pg_restore: error: could not execute query: ERROR:  ${says}\nCommand was: ${command}\n\n\n`;
const ignored = (n: number): string => `pg_restore: warning: errors ignored on restore: ${n}\n`;

const COMMENT = error('must be owner of extension pg_trgm', "COMMENT ON EXTENSION pg_trgm IS 'text similarity';");
const SERVER_EXTENSION = error(
  'permission denied to create extension "pg_stat_statements"\nHINT:  Must be superuser to create this extension.',
  'CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA public;'
);
const NEWER_CLIENT = error('unrecognized configuration parameter "transaction_timeout"', 'SET transaction_timeout = 0;');
const FUNCTION = error('permission denied for language internal', 'CREATE FUNCTION public.whole(integer) RETURNS integer');

describe('how pg_restore ended', () => {
  it.each([
    ['without errors', ended('', 0)],
    ['with the comment of an extension of the administrator', ended(COMMENT + ignored(1))],
    ['without an extension of the server', ended(SERVER_EXTENSION + COMMENT + ignored(2))],
    ['with a time limit that this server does not know', ended(NEWER_CLIENT + ignored(1))],
  ])('complete: %s', (_name, e) => {
    expect(howItEnded(e)).toEqual({ outcome: 'complete' });
  });

  it.each([
    ['a signal', ended('', null, 'SIGKILL')],
    ['a signal, seen by a shell', ended('', 137)],
    ['a file that ends early', ended('pg_restore: error: could not read from input file: end of file\n')],
    ['errors and then a stop', ended(`${COMMENT}pg_restore: error: could not read from input file: end of file\n`)],
    ['no words', ended('')],
    ['no pg_restore', ended('', 'ENOENT')],
  ])('cut short: %s', (_name, e) => {
    expect(howItEnded(e)).toEqual({ outcome: 'cut-short' });
  });

  it('with errors: it names those that leave something out, and only those', () => {
    const r = howItEnded(ended(COMMENT + FUNCTION + ignored(2)));
    expect(r).toEqual({ outcome: 'with-errors', errors: [expect.stringContaining('language internal')] });
  });

  it.each(PROGRAM_EXTENSIONS)('with errors: %s, which the program needs', (name) => {
    const create = error(`extension "${name}" is not available`, `CREATE EXTENSION IF NOT EXISTS ${name.includes('-') ? `"${name}"` : name} WITH SCHEMA public;`);
    expect(howItEnded(ended(create + ignored(1))).outcome).toBe('with-errors');
  });

  it('with errors: rows that did not go in, and an error that cannot be told apart', () => {
    const copy = 'pg_restore: error: COPY failed for table "accounts": ERROR:  invalid input syntax\nCONTEXT:  COPY accounts, line 1\n';
    expect(howItEnded(ended(copy + ignored(1))).outcome).toBe('with-errors');
    expect(howItEnded(ended(COMMENT + ignored(2))).outcome).toBe('with-errors');
  });

  it('the extensions of the program are the ones its migrations create', () => {
    const dir = path.resolve(__dirname, '../../../src/database/migrations');
    const created = new Set<string>();
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql'))) {
      const sql = readFileSync(path.join(dir, file), 'utf8').replace(/--.*$/gm, '');
      for (const m of sql.matchAll(/CREATE EXTENSION (?:IF NOT EXISTS )?"?([\w-]+)/gi)) created.add(m[1]);
    }
    expect([...created].sort()).toEqual([...PROGRAM_EXTENSIONS].sort());
  });
});

describe('what a backup holds against what was restored', () => {
  const TOC = `;
; Archive created at 2026-12-23 21:29:48 UTC
;     TOC Entries: 1803
;
2; 3079 16385 EXTENSION - pg_trgm
216; 1259 16500 TABLE public accounts postgres
217; 1259 16510 TABLE public tenants postgres
4001; 0 16500 TABLE DATA public accounts postgres
4100; 2606 16600 CONSTRAINT public tenants tenants_pkey postgres
4101; 2606 16601 FK CONSTRAINT public accounts accounts_tenant_id_fkey postgres
4102; 2620 16602 TRIGGER public accounts untouched postgres
4103; 3256 16603 POLICY public accounts own postgres
4104; 0 16500 ROW SECURITY public accounts postgres
`;
  const HELD = { tables: 2, policies: 1, keys: 2, triggers: 1 };

  it('the table of contents of the file says four of the five kinds, and nothing when it is not one', () => {
    expect(contentsListed(TOC)).toEqual(HELD);
    expect(contentsListed('')).toEqual({});
  });

  it('names what is missing and what was not compared; more than it held is not a loss', () => {
    const restored = { tables: 3, policies: 0, keys: 2, checks: 9, triggers: 1 };
    expect(compareContents(HELD, restored)).toEqual({
      missing: [{ kind: 'policies', expected: 1, restored: 0 }],
      notCompared: ['checks'],
    });
    expect(compareContents({}, restored)).toEqual({
      missing: [],
      notCompared: ['tables', 'policies', 'keys', 'checks', 'triggers'],
    });
  });
});
