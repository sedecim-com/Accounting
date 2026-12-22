import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
// The module under test imports the DEFAULT export; failures are injected there.
import fsModule from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { setUserLocale, unsetUserLocale, userConfigPath } from '../../src/ai/providers/config.js';
import { languageInEffectLine } from '../../src/cli/lang-line.js';
import { DEFAULT_LOCALE, describeLocale, languageOfLocale, type LocaleDecision } from '../../src/i18n/locale.js';
import { t } from '../../src/i18n/index.js';
import { ExitCode } from '../../src/cli/kernel/exit.js';

// ============================================================
// `mnemosine lang` WRITES WHERE THE LOCALE IS READ (I11 · issue #153)
//
// The command used to write the key `language` into whatever file
// `loadConfigFile` considered active — project before user. The resolver reads
// the key `locale` from the USER's file ABOVE the project's, and only then
// falls back to `language` with its old order. Put those two facts together
// and the command was lying to the face of anybody who already had a `locale`:
//
//   $ cat ./mnemosine.config.json        → { "locale": "en-US" }
//   $ mnemosine lang es
//   ✔ Agent will now answer in Spanish (./mnemosine.config.json)
//   $ mnemosine lang
//   Agent response language: en          ← measured at 36663c8, before this
//
// The fix is one sentence long: the language belongs to the HUMAN, not to the
// repository, so it is written to `~/.mnemosine/config.json` — which is the
// same reason `describeLocale` reads the user's file first.
//
// TWO HALVES, AND THEY ARE TESTED DIFFERENTLY ON PURPOSE. The writer and the
// resolver are exercised IN PROCESS through the `home`/`cwd` options that
// `describeLocale` already accepts: no environment variable of the machine
// running this is touched, and the layering is the thing under test. The
// command itself is exercised by LAUNCHING THE REAL BINARY, because what is
// being claimed there — «four spellings are accepted and a fifth exits 2» — is
// a claim about the process, and a stub of the action would not make it.
// ============================================================

const REPO_ROOT = path.join(__dirname, '..', '..');
const TSX = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const CLI = path.join(REPO_ROOT, 'src', 'cli', 'mnemosine.ts');

/** The four spellings the resolver understands, and what each canonicalizes to. */
const ACCEPTED: ReadonlyArray<readonly [string, string]> = [
  ['es', 'es-MX'],
  ['en', 'en-US'],
  ['es-MX', 'es-MX'],
  ['en-US', 'en-US'],
];

let home: string;
let project: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-lang-home-'));
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-lang-proj-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

/** The project's `mnemosine.config.json`, the file that is versioned and shared. */
function writeProjectConfig(contents: Record<string, unknown>): string {
  const file = path.join(project, 'mnemosine.config.json');
  fs.writeFileSync(file, `${JSON.stringify(contents, null, 2)}\n`);
  return file;
}

function readUserConfig(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(userConfigPath(home), 'utf-8')) as Record<string, unknown>;
}

/**
 * The resolver, asked the way the binary asks it, with the two temporary
 * directories standing in for the real machine. `argv` and `env` are emptied
 * rather than defaulted: vitest pins `MNEMOSINE_LOCALE=en-US` for the whole
 * suite, and inheriting it would put an environment variable above everything
 * these cases are about.
 */
function resolve(): LocaleDecision {
  return describeLocale({
    argv: [],
    env: {},
    cwd: project,
    home,
    onWarning: () => undefined,
  });
}

/**
 * The real binary, on a machine whose HOME and working directory are the two
 * temporary ones. The database is deliberately unreachable: `lang` is in
 * `NO_DB_COMMANDS`, so if somebody ever reorders it to open a connection first,
 * these cases turn red instead of passing on whatever database is running.
 */
function run(
  args: string[],
  extraEnv: Record<string, string> = {}
): { status: number; stdout: string; stderr: string } {
  const env = { ...process.env };
  delete env.MNEMOSINE_LOCALE;
  delete env.MNEMOSINE_LANG;
  delete env.MNEMOSINE_TENANT;
  delete env.MNEMOSINE_ENTITY;
  const result = spawnSync(TSX, [CLI, ...args], {
    encoding: 'utf-8',
    cwd: project,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 90_000,
    env: {
      ...env,
      HOME: home,
      DATABASE_URL: 'postgresql://127.0.0.1:1/unreachable',
      MNEMOSINE_NO_BANNER: '1',
      NO_COLOR: '1',
      ...extraEnv,
    },
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** The first line a command printed: `lang`'s answer to «which language, and why». */
function firstLine(stdout: string): string {
  return stdout.split('\n')[0] ?? '';
}

describe('the locale is written to the file the resolver reads first', () => {
  it('creates ~/.mnemosine/config.json, and the directory holding it, when neither exists', () => {
    // The machine of a first day: choosing a language is one of the earliest
    // things anybody does, and `~/.mnemosine/` is not there yet. Failing on the
    // DIRECTORY rather than on the file is the shape of that bug, so the empty
    // home is the precondition worth stating out loud.
    expect(fs.existsSync(path.join(home, '.mnemosine'))).toBe(false);

    const written = setUserLocale('es-MX', home);

    expect(written.file).toBe(userConfigPath(home));
    expect(written.quarantined).toBeNull();
    expect(readUserConfig()).toEqual({ locale: 'es-MX' });
  });

  // ============================================================
  // A BROKEN FILE MUST NOT TRAP THE USER IN IT
  //
  // `writeConfigPatch` reads the file before patching it, so one comma too many
  // made `mnemosine lang es` die with a bare SyntaxError that did not even name
  // the file — while the RESOLVER, two steps earlier, skipped that same file
  // with a warning that did. `src/i18n/locale.ts` states the rule for the read
  // path in writing: dying over a stray comma is a new failure worse than the
  // defect. It holds for the write too, and more so — a person whose config
  // broke cannot fix it by choosing a language, which is what they came to do.
  // ============================================================
  it('quarantines an unreadable config instead of dying on it, and says where the copy is', () => {
    fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
    fs.writeFileSync(userConfigPath(home), '{ "locale": "es-MX",, }', 'utf8');

    const written = setUserLocale('en-US', home);

    expect(written.file).toBe(userConfigPath(home));
    expect(written.quarantined).not.toBeNull();
    // The evidence survives: the copy holds the bytes that were rejected.
    expect(fs.readFileSync(written.quarantined as string, 'utf8')).toBe('{ "locale": "es-MX",, }');
    // And the locale the user asked for is in force, on a clean file.
    expect(readUserConfig()).toEqual({ locale: 'en-US' });
  });

  it('keeps the quarantine copy stable: the same broken bytes map to the same name', () => {
    fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
    const broken = '{ "locale": "es-MX",, }';
    fs.writeFileSync(userConfigPath(home), broken, 'utf8');
    const first = setUserLocale('en-US', home).quarantined;
    fs.writeFileSync(userConfigPath(home), broken, 'utf8');
    const second = setUserLocale('en-US', home).quarantined;

    // Named by content hash, so a retry does not litter the home directory.
    expect(second).toBe(first);
  });

  it('wins over a project mnemosine.config.json that names another locale', () => {
    // THE CASE THAT MOTIVATED THE CHANGE. A firm commits `locale: en-US` in the
    // repository; the accountant who reads in Spanish types `mnemosine lang
    // es`. Before I11 the write landed in that very committed file as the key
    // `language`, which the resolver only consults BELOW `locale` — so the
    // answer stayed `en-US` and the success line was false.
    const projectFile = writeProjectConfig({ locale: 'en-US' });
    expect(resolve().locale).toBe('en-US');

    setUserLocale('es-MX', home);

    const after = resolve();
    expect(after.locale).toBe('es-MX');
    expect(after.kind).toBe('user-config');
    expect(after.label).toBe(`locale in ${userConfigPath(home)}`);
    // And the repository's file is left exactly as its owner committed it: the
    // old writer used to append `language` to it, editing a shared artifact to
    // express one person's preference.
    expect(JSON.parse(fs.readFileSync(projectFile, 'utf-8'))).toEqual({ locale: 'en-US' });
  });

  it('preserves the unrelated keys of the user config it updates', () => {
    fs.mkdirSync(path.dirname(userConfigPath(home)), { recursive: true });
    fs.writeFileSync(userConfigPath(home), JSON.stringify({ default_provider: 'ollama' }));

    setUserLocale('en-US', home);

    expect(readUserConfig()).toEqual({ default_provider: 'ollama', locale: 'en-US' });
  });

  it('never writes the legacy `language` key again, and that key is still READ', () => {
    // The key stops being WRITTEN; it does not stop being honoured. Anybody who
    // ran `mnemosine lang es` last week has `language` in a file and must keep
    // reading in Spanish until I24 retires the readers.
    writeProjectConfig({ language: 'en' });
    const beforeWrite = resolve();
    expect(beforeWrite.locale).toBe('en-US');
    expect(beforeWrite.kind).toBe('legacy-config');

    setUserLocale('es-MX', home);

    // The new key outranks the old one, which is the only way one command can
    // overrule what another one wrote years earlier...
    expect(resolve().locale).toBe('es-MX');
    // ...and nothing anywhere grew a `language` key to do it.
    expect(readUserConfig()).toEqual({ locale: 'es-MX' });
    expect(readUserConfig().language).toBeUndefined();
  });
});

// ============================================================
// A FAILED WRITE IS NOT A BROKEN FILE (Witness WIT-01, #286)
//
// The first version caught ANY throw from the write and treated it as a
// corrupt file: an EIO while writing a VALID config quarantined it, deleted
// it, and left `{ locale }` alone — tenant and provider gone, and «the file
// could not be read» reported for a file that was read perfectly well. The
// diagnosis now happens on the content, before writing; an I/O error
// propagates and the file on disk is left exactly as it was.
// ============================================================
describe('an I/O error while writing a valid config propagates and destroys nothing', () => {
  const VALID = { locale: 'en-US', tenant: 'synthetic-tenant', default_provider: 'ollama' };

  afterEach(() => vi.restoreAllMocks());

  for (const code of ['EIO', 'EACCES']) {
    it(`${code} on the write: explicit error, no quarantine, every key intact`, () => {
      fs.mkdirSync(path.dirname(userConfigPath(home)), { recursive: true });
      fs.writeFileSync(userConfigPath(home), JSON.stringify(VALID));
      const real = fsModule.writeFileSync.bind(fsModule);
      vi.spyOn(fsModule, 'writeFileSync').mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
        if (String(args[0]).startsWith(userConfigPath(home))) {
          throw Object.assign(new Error(`${code}: injected`), { code });
        }
        return real(...args);
      });

      expect(() => setUserLocale('es-MX', home)).toThrow(code);
      vi.restoreAllMocks();

      expect(readUserConfig()).toEqual(VALID);
      const siblings = fs.readdirSync(path.dirname(userConfigPath(home)));
      expect(siblings.filter((f) => f.includes('.rejected-'))).toEqual([]);
      expect(siblings.filter((f) => f.includes('.tmp-'))).toEqual([]);
    });
  }

  it('a rename that fails after the temporary was written leaves the old file whole', () => {
    fs.mkdirSync(path.dirname(userConfigPath(home)), { recursive: true });
    fs.writeFileSync(userConfigPath(home), JSON.stringify(VALID));
    vi.spyOn(fsModule, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
    });

    expect(() => setUserLocale('es-MX', home)).toThrow('EIO');
    vi.restoreAllMocks();

    expect(readUserConfig()).toEqual(VALID);
    expect(fs.readdirSync(path.dirname(userConfigPath(home))).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('a config the schema rejects is still quarantined, as before', () => {
    fs.mkdirSync(path.dirname(userConfigPath(home)), { recursive: true });
    fs.writeFileSync(userConfigPath(home), JSON.stringify({ locale: 'en-US', no_such_key: true }));

    const written = setUserLocale('es-MX', home);

    expect(written.quarantined).not.toBeNull();
    expect(readUserConfig()).toEqual({ locale: 'es-MX' });
  });
});

describe('the `lang` command, launched as the binary', () => {
  it(
    'accepts the four spellings and canonicalizes each one into the user file',
    () => {
      for (const [typed, canonical] of ACCEPTED) {
        const result = run(['lang', typed]);
        expect(result.status, `\`lang ${typed}\` failed: ${result.stderr}`).toBe(ExitCode.OK);
        expect(result.stdout).toContain(canonical);
        expect(readUserConfig()).toEqual({ locale: canonical });
      }
    },
    180_000
  );

  it(
    'refuses a fifth value with a usage error that names what it would take',
    () => {
      // English pinned: an empty environment falls to es-MX (DEFAULT_LOCALE), and
      // since MNE-001-219 this error is said in the user language.
      const result = run(['lang', 'klingon'], { MNEMOSINE_LOCALE: 'en-US' });

      // USAGE and not the generic 1: the contract of `src/cli/kernel/exit.ts`,
      // which this leaf is the historic example of.
      expect(result.status).toBe(ExitCode.USAGE);
      const said = result.stdout + result.stderr;
      expect(said).toContain('Unsupported language "klingon"');
      // A rejection that does not say what WOULD be accepted sends the reader
      // to `--help` to find out; the four spellings are four words.
      for (const [typed] of ACCEPTED) expect(said).toContain(typed);
      // And nothing was written on the way out.
      expect(fs.existsSync(userConfigPath(home))).toBe(false);
    },
    90_000
  );

  it(
    'says the same refusal in Spanish under es-MX (MNE-001-219)',
    () => {
      const result = run(['lang', 'klingon'], { MNEMOSINE_LOCALE: 'es-MX' });
      expect(result.status).toBe(ExitCode.USAGE);
      expect(result.stdout + result.stderr).toContain('Idioma no admitido «klingon». Opciones: ');
    },
    90_000
  );

  it(
    'reports back the language it just set, inside a project pinned to the other one',
    () => {
      // The end-to-end shape of the defect, through the process: two
      // invocations, the second one asking the question the first one answered.
      writeProjectConfig({ locale: 'en-US' });

      expect(run(['lang', 'es']).status).toBe(ExitCode.OK);
      const shown = run(['lang']);

      expect(shown.status).toBe(ExitCode.OK);
      expect(firstLine(shown.stdout)).toBe(
        'Idioma: español (es-MX), el del CLI y el del agente. ' +
          'Lo decide tu propia elección, guardada en ~/.mnemosine/config.json.'
      );
    },
    180_000
  );

  it(
    'still warns when the environment outranks the file it just wrote, and only then',
    () => {
      // The warning has to stay TRUE for the new key. Two config files can no
      // longer beat what was written — the user's file is the top of the file
      // ladder — so the environment and the flag are all that is left, and the
      // environment is the one worth a line: it survives the process.
      const shadowed = run(['lang', 'es'], { MNEMOSINE_LOCALE: 'en-US' });

      expect(shadowed.status).toBe(ExitCode.OK);
      expect(shadowed.stdout).toContain('MNEMOSINE_LOCALE=en-US is set and takes precedence');
      // The write itself happened; it is shadowed, not skipped. Unsetting the
      // variable is all the warning asks for, and it has to be enough.
      expect(readUserConfig()).toEqual({ locale: 'es-MX' });
      expect(firstLine(run(['lang']).stdout)).toContain('Idioma: español (es-MX), el del CLI y el del agente.');
    },
    180_000
  );
});

describe('with no entity in context, the binary reads the system default', () => {
  it(
    "`--help` opens with that language's usage word, and `lang` reports that language",
    () => {
      // Relative to DEFAULT_LOCALE on purpose (#652): no language or entity
      // variable, an empty folder and an empty HOME, which also hides a
      // ~/.mnemosine/state.json pinning an entity (#655).
      const expected = languageOfLocale(DEFAULT_LOCALE);
      const help = run(['--help']);
      expect(help.status, help.stderr).toBe(ExitCode.OK);
      expect(help.stdout.trimStart().split(/\s+/)[0]).toBe(t('cli.chrome.usage', {}, expected));
      const shown = run(['lang']);
      expect(shown.status, shown.stderr).toBe(ExitCode.OK);
      expect(firstLine(shown.stdout)).toBe(
        languageInEffectLine({ locale: DEFAULT_LOCALE, kind: 'default', label: null, raw: null }, expected, home)
      );
    },
    180_000
  );
});

// ============================================================
// `lang` NAMES THE RUNG, AND `lang --unset` GIVES THE CHOICE BACK (MNE-001-469 · #653)
//
// The CLI reads the same `locale` the agent does, so `lang` sets both, and its
// first line says so and says which rung decided. `--unset` removes the
// person's own choice from ~/.mnemosine/config.json and nothing else, so the
// next rung decides again: the entity's language, or the default.
// The expected lines are written by hand.
// ============================================================
describe('removing the saved language from the user file', () => {
  it('removes `locale` and the legacy `language`, and keeps every other key', () => {
    fs.mkdirSync(path.dirname(userConfigPath(home)), { recursive: true });
    fs.writeFileSync(
      userConfigPath(home),
      JSON.stringify({ default_provider: 'ollama', locale: 'en-US', language: 'en' })
    );

    const removed = unsetUserLocale(home);

    expect(removed).toEqual({ file: userConfigPath(home), removed: ['locale', 'language'] });
    expect(readUserConfig()).toEqual({ default_provider: 'ollama' });
  });

  it('writes nothing, and creates nothing, when there is no file', () => {
    expect(unsetUserLocale(home)).toEqual({ file: userConfigPath(home), removed: [] });
    expect(fs.existsSync(path.join(home, '.mnemosine'))).toBe(false);
  });

  it('leaves a file without a saved language byte for byte as it was', () => {
    fs.mkdirSync(path.dirname(userConfigPath(home)), { recursive: true });
    const bytes = '{"default_provider":"ollama"}';
    fs.writeFileSync(userConfigPath(home), bytes);

    expect(unsetUserLocale(home).removed).toEqual([]);
    expect(fs.readFileSync(userConfigPath(home), 'utf8')).toBe(bytes);
  });

  it('refuses a file that is not JSON, names it, and leaves it untouched', () => {
    fs.mkdirSync(path.dirname(userConfigPath(home)), { recursive: true });
    const broken = '{ "locale": "es-MX",, }';
    fs.writeFileSync(userConfigPath(home), broken);

    expect(() => unsetUserLocale(home)).toThrow(userConfigPath(home));
    expect(fs.readFileSync(userConfigPath(home), 'utf8')).toBe(broken);
  });
});

describe('`lang` names the rung that chose the language, launched as the binary', () => {
  it(
    'names the environment, the flag, the folder and the legacy key, each by its own phrase',
    () => {
      const env = run(['lang'], { MNEMOSINE_LOCALE: 'en-US' });
      expect(env.status, env.stderr).toBe(ExitCode.OK);
      expect(firstLine(env.stdout)).toBe(
        'Language: English (en-US), for the CLI and the agent. Decided by MNEMOSINE_LOCALE=en-US in the environment.'
      );

      const flag = run(['--locale', 'en-US', 'lang']);
      expect(flag.status, flag.stderr).toBe(ExitCode.OK);
      expect(firstLine(flag.stdout)).toBe(
        'Language: English (en-US), for the CLI and the agent. Decided by the --locale flag of this run.'
      );

      const projectFile = writeProjectConfig({ locale: 'en-US' });
      const folder = run(['lang']);
      expect(folder.status, folder.stderr).toBe(ExitCode.OK);
      expect(firstLine(folder.stdout)).toBe(
        `Language: English (en-US), for the CLI and the agent. Decided by this folder's ${projectFile}.`
      );

      writeProjectConfig({ language: 'en' });
      const legacy = run(['lang']);
      expect(legacy.status, legacy.stderr).toBe(ExitCode.OK);
      expect(firstLine(legacy.stdout)).toBe(
        `Language: English (en-US), for the CLI and the agent. Decided by the legacy "language" key in ${projectFile}.`
      );
    },
    360_000
  );

  it(
    'after `idioma es --yes`, says in Spanish that your own choice in ~/.mnemosine/config.json decides',
    () => {
      const set = run(['idioma', 'es', '--yes'], { MNEMOSINE_LOCALE: 'en-US' });
      expect(set.status, set.stderr).toBe(ExitCode.OK);
      expect(set.stdout).toContain(
        '✔ Language set to Spanish (es-MX) for the CLI and the agent, in ~/.mnemosine/config.json'
      );

      const shown = run(['lang']);
      expect(shown.status, shown.stderr).toBe(ExitCode.OK);
      expect(firstLine(shown.stdout)).toBe(
        'Idioma: español (es-MX), el del CLI y el del agente. ' +
          'Lo decide tu propia elección, guardada en ~/.mnemosine/config.json.'
      );
    },
    180_000
  );
});

describe('`lang --unset`, launched as the binary', () => {
  it(
    'removes your choice, keeps the other keys, and says which language now decides',
    () => {
      fs.mkdirSync(path.dirname(userConfigPath(home)), { recursive: true });
      fs.writeFileSync(userConfigPath(home), JSON.stringify({ default_provider: 'ollama', locale: 'en-US' }));

      const result = run(['lang', '--unset']);

      expect(result.status, result.stderr).toBe(ExitCode.OK);
      expect(readUserConfig()).toEqual({ default_provider: 'ollama' });
      // The run started in English (the file said so) and says so in English.
      const [done, now] = result.stdout.split('\n');
      expect(done).toBe('✔ Removed your language choice (locale) from ~/.mnemosine/config.json.');
      expect(now).toBe(
        languageInEffectLine({ locale: DEFAULT_LOCALE, kind: 'default', label: null, raw: null }, 'en', home)
      );
    },
    90_000
  );

  it(
    'with no saved language, says so and exits 0',
    () => {
      const result = run(['lang', '--unset'], { MNEMOSINE_LOCALE: 'en-US' });

      expect(result.status, result.stderr).toBe(ExitCode.OK);
      expect(firstLine(result.stdout)).toBe(
        'No language choice is saved in ~/.mnemosine/config.json; there is nothing to remove.'
      );
      expect(fs.existsSync(userConfigPath(home))).toBe(false);
    },
    90_000
  );

  it(
    'refuses a language beside --unset with a usage error, and writes nothing',
    () => {
      const result = run(['lang', '--unset', 'es'], { MNEMOSINE_LOCALE: 'en-US' });

      expect(result.status).toBe(ExitCode.USAGE);
      expect(result.stdout + result.stderr).toContain('--unset takes no language');
      expect(fs.existsSync(userConfigPath(home))).toBe(false);
    },
    90_000
  );
});

// ============================================================
// THE ENTITY IN CONTEXT, READ FROM THE STATE FILE (MNE-001-468 · #655)
//
// No database is reachable here: the language comes from what a previous
// command left in ~/.mnemosine/state.json, below everything the person chose.
// ============================================================
describe('with no language chosen, the binary follows the entity in context', () => {
  const US = { entityId: 'e-us', entityName: 'Synthetic US LLC', tag: 'en-US' };
  const MX = { entityId: 'e-mx', entityName: 'Sintetica SA', tag: 'es-MX' };
  const writeState = (state: Record<string, unknown>): void => {
    fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
    fs.writeFileSync(path.join(home, '.mnemosine', 'state.json'), JSON.stringify(state));
  };
  const usage = (env: Record<string, string> = {}): string => {
    const help = run(['--help'], env);
    expect(help.status, help.stderr).toBe(ExitCode.OK);
    return help.stdout.trimStart().split(/\s+/)[0];
  };

  it(
    'help speaks the pinned entity\'s language, and `lang` names the entity',
    () => {
      writeState({ entityId: US.entityId, entityName: US.entityName, entityLanguage: US });
      expect(usage()).toBe('Usage:');
      expect(firstLine(run(['lang']).stdout)).toBe(
        'Language: English (en-US), for the CLI and the agent. Decided by the language of the entity Synthetic US LLC.'
      );
      writeState({ entityId: MX.entityId, entityName: MX.entityName, entityLanguage: MX });
      expect(usage()).toBe('Uso:');
      const shown = firstLine(run(['lang']).stdout);
      expect(shown).toContain('es-MX');
      expect(shown).toContain('Sintetica SA');
    },
    180_000
  );

  it(
    'the environment, the person\'s file and the folder\'s file each win over it, and --unset gives it back',
    () => {
      writeState({ entityLanguage: US });
      expect(usage({ MNEMOSINE_LOCALE: 'es-MX' })).toBe('Uso:');
      expect(usage({ MNEMOSINE_LANG: 'es' })).toBe('Uso:');
      const project = writeProjectConfig({ locale: 'es-MX' });
      expect(usage()).toBe('Uso:');
      fs.rmSync(project);
      setUserLocale('es-MX', home);
      expect(usage()).toBe('Uso:');
      expect(run(['lang', '--unset']).status).toBe(ExitCode.OK);
      expect(usage()).toBe('Usage:');
    },
    240_000
  );

  it(
    'a language cached for another entity, or a broken state file, leaves the default',
    () => {
      const fallback = t('cli.chrome.usage', {}, languageOfLocale(DEFAULT_LOCALE));
      const other = DEFAULT_LOCALE === US.tag ? MX : US;
      writeState({ entityId: 'pinned-elsewhere', entityLanguage: other });
      expect(usage()).toBe(fallback);
      fs.writeFileSync(path.join(home, '.mnemosine', 'state.json'), '{ not json');
      expect(usage()).toBe(fallback);
    },
    180_000
  );
});
