import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { backInForceCommand, migratorArguments, NothingWritten } from '../../src/database/back-in-force.js';

// MNE-001-1378 · what `npm run migrate` was asked for. What it writes is in
// tests/integration/mne-001-1378-back-in-force.int.spec.ts.

const ENDED = [
  { code: '102.01', back: { since: '2026-07-01', until: null } },
  { code: '103', back: { since: '2026-10-01', until: '2026-12-31' } },
];
/** Stands for what a person would not want to see on a screen. */
const MARK = 's3cret';

describe('the arguments of the migrator', () => {
  it('with none, or only --show-row, it migrates', () => {
    expect(migratorArguments([])).toBeNull();
    expect(migratorArguments(['--show-row'])).toBeNull();
  });

  it.each(['books@7123', "it's my books; $(date) @1", '-books@7123', 'a@b@7123'])('reads back the command doctor prints for %s, through a shell', (database) => {
    const command = backInForceCommand(ENDED, database);
    expect(command).toMatch(/^npm run --silent migrate -- --back-in-force /);
    const typed = execFileSync('bash', ['-c', `printf '%s\\0' ${command.slice('npm run --silent migrate -- '.length)}`], { encoding: 'utf-8' });
    const asked = migratorArguments(typed.split('\0').slice(0, -1));
    expect(asked?.database).toBe(database);
    expect([...(asked?.codes ?? [])]).toEqual([['102.01', '2026-07-01/..'], ['103', '2026-10-01/2026-12-31']]);
  });

  it.each([
    ['an option it does not know', ['--back-in-forse', '102.01=2026-07-01/..']],
    ['a loose word', ['102.01']],
    ['no database', ['--back-in-force', '102.01=2026-07-01/..']],
    ['an empty database', ['--back-in-force', '102.01=2026-07-01/..', '--database', '']],
    ['two databases', ['--back-in-force', '102.01=2026-07-01/..', '--database', 'a', '--database', 'b']],
    ['a database and nothing to do in it', ['--database', 'books']],
    ['a code without its end', ['--back-in-force', '102.01', '--database', 'books']],
    ['an empty list', ['--back-in-force=', '--database', 'books']],
    ['a list with a pair that is not one', ['--back-in-force', '102.01=2026-07-01/..,103=june', '--database', 'books']],
    ['a code given twice', ['--back-in-force', '102.01=2026-07-01/..,102.01=2026-08-01/..', '--database', 'books']],
    ['a code with one day alone', ['--back-in-force', '102.01=2026-06-30', '--database', 'books@7123']],
    ['a mark where a code goes', ['--back-in-force', `${MARK}=2026-07-01/..`, '--database', 'books@7123']],
    ['a mark where a day goes', ['--back-in-force', `102.01=2026-07-01/${MARK}`, '--database', 'books@7123']],
    ['a mark as an option', [`--${MARK}`]],
    ['a mark as the value of an option that has none', [`--show-row=${MARK}`]],
    ['an address by itself', [`postgresql://ana:${MARK}@host/books`]],
  ])('with %s it does nothing, and does not repeat what was typed', (_what, argv) => refused(argv, /did nothing/, /no hizo nada/));

  // The rest of the command is right: what is refused is the database.
  it.each([
    ['nothing', ''],
    ['a name alone', `books_${MARK}`],
    ['an address', `postgresql://ana:${MARK}@host/books`],
    ['an address that ends like an identity', `postgresql://ana:${MARK}@7123`],
    ['the words libpq takes', `host=h user=ana password=${MARK}`],
    ['an identifier that is none', `${MARK}@host`],
    ['an identifier and more', `books@7123 password=${MARK}`],
    ['an identifier and a line more', `books@7123\n${MARK}`],
  ])('with %s for a database it says that it is not an identity, and does not repeat it', (_what, database) =>
    refused(
      ['--back-in-force', '102.01=2026-07-01/..', '--database', database],
      /in --database is not the identity of a database/, /en --database no es la identidad de una base/
    ));

  function refused(argv: string[], en: RegExp, es: RegExp): void {
    for (const [language, says] of [['en', en], ['es', es]] as const) {
      setLanguage(language);
      let said: unknown;
      try {
        migratorArguments(argv);
      } catch (e) {
        said = e;
      } finally {
        resetLanguage();
      }
      expect(said).toBeInstanceOf(NothingWritten);
      expect((said as Error).message).toMatch(says);
      expect((said as Error).message).not.toMatch(new RegExp(`${MARK}|ana|forse`));
    }
  }
});
