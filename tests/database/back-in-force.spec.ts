import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { backInForceCommand, migratorArguments, NothingWritten } from '../../src/database/back-in-force.js';

// MNE-001-1378 · what `npm run migrate` was asked for. What it writes is in
// tests/integration/mne-001-1378-back-in-force.int.spec.ts.

const ENDED = [{ code: '102.01', until: '2026-06-30' }, { code: '103', until: '2026-09-30' }];

describe('the arguments of the migrator', () => {
  it('with none, or only --show-row, it migrates', () => {
    expect(migratorArguments([])).toBeNull();
    expect(migratorArguments(['--show-row'])).toBeNull();
  });

  it.each(['books@7123', 'books', "it's my books; $(date) @1"])('reads back the command doctor prints for %s, through a shell', (database) => {
    const command = backInForceCommand(ENDED, database);
    expect(command).toMatch(/^npm run migrate -- --back-in-force /);
    const typed = execFileSync('bash', ['-c', `printf '%s\\0' ${command.slice('npm run migrate -- '.length)}`], { encoding: 'utf-8' });
    const asked = migratorArguments(typed.split('\0').slice(0, -1));
    expect(asked?.database).toBe(database);
    expect([...(asked?.codes ?? [])]).toEqual([['102.01', '2026-06-30'], ['103', '2026-09-30']]);
  });

  it.each([
    ['an option it does not know', ['--back-in-forse', '102.01=2026-06-30']],
    ['a loose word', ['102.01']],
    ['no database', ['--back-in-force', '102.01=2026-06-30']],
    ['an empty database', ['--back-in-force', '102.01=2026-06-30', '--database', '']],
    ['two databases', ['--back-in-force', '102.01=2026-06-30', '--database', 'a', '--database', 'b']],
    ['a database and nothing to do in it', ['--database', 'books']],
    ['a code without its end', ['--back-in-force', '102.01', '--database', 'books']],
    ['an empty list', ['--back-in-force=', '--database', 'books']],
    ['a list with a pair that is not one', ['--back-in-force', '102.01=2026-06-30,103=june', '--database', 'books']],
    ['a code given twice', ['--back-in-force', '102.01=2026-06-30,102.01=2026-07-31', '--database', 'books']],
    ['an address for a database', ['--back-in-force', '102.01=2026-06-30', '--database', 'postgresql://ana:s3cret@host/books']],
    ['an address by itself', ['postgresql://ana:s3cret@host/books']],
  ])('with %s it does nothing, and does not repeat what was typed', (_what, argv) => {
    let said: unknown;
    try {
      migratorArguments(argv);
    } catch (e) {
      said = e;
    }
    expect(said).toBeInstanceOf(NothingWritten);
    expect((said as Error).message).toContain('did nothing');
    expect((said as Error).message).not.toMatch(/s3cret|forse/);
  });
});
