import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAY_RUN_TYPES } from '../../src/database/enums.js';
import { program, SalidaDeCommander } from '../../src/cli/mnemosine.js';
import { CATALOGS, LANGUAGES, messageParameters, resetLanguage, setLanguage, t, type TranslationKey as Key } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-1099 · WHAT THE TEXTS OF A VOID TELL A PERSON TO TYPE
//
// A refusal that names a command which is itself refused leaves the person
// where they were. So every command a text of `pay-run void`, `ptu void` or
// `ptu run` names is typed here, in both languages, into the program that
// ships: its parser and then its action, up to the first question it makes to
// the database. A flag that does not exist, an option the parser requires and
// one only the action requires all stop before that.
//
// No list of commands is written by hand: they are read from the texts.
// ============================================================

const database = vi.hoisted(() => ({ asked: 0, reached: 'the command reached the database' }));
vi.mock('../../src/database/connection.js', async (original) => {
  const ask = async (): Promise<never> => {
    database.asked += 1;
    throw new Error(database.reached);
  };
  return {
    ...(await original<typeof import('../../src/database/connection.js')>()),
    initDatabase: async () => ({ tunneled: false }),
    closeDatabase: async () => undefined,
    query: ask,
    withTransaction: ask,
  };
});

const ID = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d';
const NAME = program.name();
/** The texts of the acts this file answers for, by the start of their key. */
const FAMILIES = [
  'payrun.void.', 'payrun.create.', 'payrun.calculate.', 'help.pay_run.void.', 'ptu.void.', 'ptu.run.', 'help.ptu.void.', 'help.ptu.run.',
  'error.VALIDATION_ERROR.ptu.void.', 'error.VALIDATION_ERROR.ptu.run.',
];
const keys = (Object.keys(CATALOGS.en) as Key[]).filter((k) => FAMILIES.some((f) => k.startsWith(f)));

let folder: string;
let sheet: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'pay-run-void-'));
  sheet = join(folder, 'inputs.json');
  writeFileSync(sheet, JSON.stringify([{ employee_id: ID, earnings: [{ earning_type: 'salary', amount: 1 }] }]));
});
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
  resetLanguage();
});

/** The text as a person reads it: an id where it names an id, a year where it names one, and the type of run asked for. */
function said(key: Key, language: (typeof LANGUAGES)[number], type: (typeof PAY_RUN_TYPES)[number] = 'regular'): string {
  setLanguage(language);
  const params = Object.fromEntries(messageParameters(CATALOGS[language][key], key).map(({ name }) =>
    [name, name === 'year' ? 2025 : name === 'type' ? type : ['count', 'others', 'employees', 'entries'].includes(name) ? 1 : ID]));
  return t(key, params);
}

/** Between backticks, or a line of the examples of a help. */
const commandsOf = (text: string): string[] => [
  ...[...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]),
  ...text.split('\n').map((l) => l.trim()),
].filter((c) => c.startsWith(`${NAME} `));

/** What a person puts where the text leaves a blank, and the words between quotes as one. */
const wordsOf = (command: string): string[] =>
  (command.slice(NAME.length + 1).match(/(?:"[^"]*"|\S)+/g) ?? []).map((word) => word.replaceAll('"', ''))
    .map((word) => /^<(path|ruta|\w+\.json)>$/.test(word) ? sheet : /^<(why|motivo)>$/.test(word) ? 'Wrong wages' : /^<[^>]+>$/.test(word) ? ID : word);

/** Types it at a terminal, where the firm and the company are already chosen. */
async function typeIn(command: string): Promise<{ reached: boolean; said: string }> {
  database.asked = 0;
  const lines: string[] = [];
  const listen = (chunk: unknown): boolean => lines.push(String(chunk)) > 0;
  const spies = [
    vi.spyOn(process.stderr, 'write').mockImplementation(listen as typeof process.stderr.write),
    vi.spyOn(process.stdout, 'write').mockImplementation(listen as typeof process.stdout.write),
    vi.spyOn(console, 'error').mockImplementation((...a) => { listen(a.join(' ')); }),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit),
  ];
  const terminal = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    await program.parseAsync([...wordsOf(command), '--entity', ID], { from: 'user' });
  } catch (err) {
    if (err instanceof SalidaDeCommander) lines.push(err.message);
    else lines.push(String(err));
  } finally {
    process.stdin.isTTY = terminal;
    spies.forEach((s) => s.mockRestore());
  }
  return { reached: database.asked > 0 && lines.join().includes(database.reached), said: lines.join('') };
}

describe.each(LANGUAGES)('the texts of a void in %s', (language) => {
  beforeEach(() => setLanguage(language));

  const named = keys.flatMap((key) => commandsOf(said(key, language)).map((command) => [key, command] as const));

  it('name commands, those of the refusals of a paid and of a half calculated run among them', () => {
    const from = new Set(named.map(([key]) => key));
    expect([...from]).toEqual(expect.arrayContaining([
      'payrun.void.paid', 'payrun.void.calculating', 'payrun.void.done', 'payrun.create.regular_run_exists', 'ptu.void.done',
      'help.pay_run.void.footer', 'help.ptu.void.footer',
    ]));
  });

  it.each(named.filter(([, command]) => !command.endsWith(' review')))('%s: `%s` is accepted as it is written', async (_key, command) => {
    const typed = await typeIn(command);
    expect(typed.reached, typed.said).toBe(true);
  });

  it.each(PAY_RUN_TYPES)('after a run of type %s is voided, the command says that type and is accepted', async (type) => {
    const [command] = commandsOf(said('payrun.void.done', language, type));
    expect(command).toBe(`${NAME} pay-run create --period ${ID} --type ${type}`);
    const typed = await typeIn(command);
    expect(typed.reached, typed.said).toBe(true);
  });

  it('after a PTU run is voided, the run that takes its place is created as a bonus one', () => {
    expect(commandsOf(said('ptu.void.done', language))).toEqual([
      `${NAME} pay-run create --period <id> --type bonus`, `${NAME} ptu run <pay-run> --year 2025`,
    ]);
  });

  it('leave no parameter unfilled in a command', () => {
    for (const [key, command] of named) {
      expect(command, key).not.toMatch(/\{|\}|undefined/);
    }
  });
});

it('a command that lacks its required option does not reach the database, so the cases above can fail', async () => {
  for (const short of [`${NAME} pay-run create --type correction`, `${NAME} pay-run calculate ${ID}`, `${NAME} pay-run void ${ID}`, `${NAME} pay-run void ${ID} --because x`]) {
    expect((await typeIn(short)).reached, short).toBe(false);
  }
});
