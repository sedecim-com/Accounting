import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Command } from 'commander';

// MNE-001-1391 (#329) · whom the terminal stops on a database a newer version migrated, and what the terminal and the
// API do when the database cannot say. The rule, the refusal, the migrator and doctor are read against a real database
// in tests/integration/mne-001-1391-newer-database.int.spec.ts.

const db = vi.hoisted(() => ({ error: undefined as Error | undefined, asked: [] as string[] }));
vi.mock('../../src/database/connection.js', async (original) => ({
  ...(await original<object>()),
  initDatabase: async () => ({ tunneled: false }),
  closeDatabase: async () => undefined,
  query: async (sql: string) => {
    db.asked.push(sql);
    if (sql.includes('public.migrations')) throw db.error;
    return { rows: [] };
  },
}));

import { program, stopsOnANewerDatabase } from '../../src/cli/mnemosine.js';
import { bootstrap } from '../../src/index.js';

// A firm set in the shell or in the .env of the checkout adds statements of its own.
beforeEach(() => { vi.stubEnv('MNEMOSINE_TENANT', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const cannotSay = [
  ['it has no table of migrations', '42P01'],
  ['its role cannot read it', '42501'],
  ['there is no connection', 'ECONNREFUSED'],
];

it.each(cannotSay)('when the database cannot say, a command goes on as before: %s', async (_what, code) => {
  Object.assign(db, { asked: [], error: Object.assign(new Error(code), { code }) });
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  await program.parseAsync(['node', 'mnemosine', 'entity', 'list']);
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  exit.mockRestore();
  expect(db.asked).toEqual([expect.stringContaining('FROM public.migrations'), expect.stringContaining('FROM legal_entities')]);
});

it.each(cannotSay)('when the database cannot say, the API starts as before: %s', async (_what, code) => {
  Object.assign(db, { asked: [], error: Object.assign(new Error(code), { code }) });
  expect(typeof (await bootstrap()).listen).toBe('function');
  expect(db.asked[0]).toContain('FROM public.migrations');
});

it('only these still work there: say what is wrong, take a copy and bring one back, and what never asks the database', () => {
  const all = (c: Command): Command[] => [c, ...c.commands.flatMap(all)];
  const pathOf = (c: Command): string => (c.parent?.parent ? `${pathOf(c.parent)} ${c.name()}` : c.name());
  expect(program.commands.flatMap(all).filter((c) => !stopsOnANewerDatabase(c)).map(pathOf).sort()).toEqual([
    'backup create', 'backup list', 'backup restore', 'backup verify', 'completion', 'doctor', 'login', 'logout',
    'providers', 'providers approve', 'whoami',
  ]);
});
