import { Command } from 'commander';
import { describe, it, expect, afterEach } from 'vitest';
import {
  errorEnvelope,
  writeErrorEnvelope,
  outputFlagsOf,
  setErrorOutput,
  machineErrorOutput,
  resetErrorOutput,
} from '../../../src/cli/kernel/error-envelope.js';
import { ERROR_SCHEMA_NAME, ERROR_SCHEMA_VERSION, SCHEMA_VERSION } from '../../../src/cli/kernel/output.js';
import { CliError } from '../../../src/cli/kernel/cli-error.js';
import { ExitCode } from '../../../src/cli/kernel/exit.js';
import { AppError, NotFoundError } from '../../../src/utils/errors.js';
import { commanderRefusal } from '../../../src/cli/kernel/help.js';
import { program } from '../../../src/cli/mnemosine.js';
import { getLanguage, resetLanguage, setLanguage, withLanguage } from '../../../src/i18n/index.js';

// MNE-001-698 · the kernel's single renderer of the machine error, on each
// kind of failure. The binary end to end is in tests/cli/json-error-envelope
// and tests/integration/mne-001-698-json-error-envelope.

afterEach(() => {
  resetLanguage();
  resetErrorOutput();
});

describe('MNE-001-698 · the schema sits next to SCHEMA_VERSION', () => {
  it('is mnemosine.error/1, a name and a version of its own', () => {
    expect(ERROR_SCHEMA_NAME).toBe('mnemosine.error');
    expect(ERROR_SCHEMA_VERSION).toBe(1);
    expect(SCHEMA_VERSION).toBe(1);
    expect(errorEnvelope(new Error('x'), 1).schema).toBe('mnemosine.error/1');
  });
});

describe('MNE-001-698 · what each kind of error carries', () => {
  it('a keyed CliError: its key and English params; the message localized; the «→» line as remedy', () => {
    const err = new CliError(
      {
        key: 'cli.entity.database_unreachable',
        params: { entity: 'Molinos del Bajio', detail: 'timeout' },
        lines: [{ key: 'cli.entity.database_unreachable_remedy', prefix: '  → ' }, { key: 'cli.entity.pin_was_kept' }],
      },
      ExitCode.FAILURE
    );
    setLanguage('es');
    expect(errorEnvelope(err, 1)).toEqual({
      schema: 'mnemosine.error/1',
      exit_code: 1,
      key: 'cli.entity.database_unreachable',
      params: { entity: 'Molinos del Bajio', detail: 'timeout' },
      message:
        'No se pudo llegar a la base al resolver la entidad activa (Molinos del Bajio): timeout\n' +
        'La entidad fijada se conservó.',
      remedy: 'mnemosine doctor   (y revisa DATABASE_URL en .env)',
    });
    setLanguage('en');
    const en = errorEnvelope(err, 1);
    expect(en.key).toBe('cli.entity.database_unreachable');
    expect(en.params).toEqual({ entity: 'Molinos del Bajio', detail: 'timeout' });
    expect(en.remedy).toBe('mnemosine doctor   (and check DATABASE_URL in .env)');
  });

  it('a prose CliError: no key, its text, and the remedy it embeds with «→»', () => {
    const err = new CliError('The tenant must be a UUID.\n  → mnemosine entity list --tenant <uuid>', ExitCode.USAGE);
    expect(errorEnvelope(err, 2)).toEqual({
      schema: 'mnemosine.error/1',
      exit_code: 2,
      key: null,
      params: {},
      message: 'The tenant must be a UUID.',
      remedy: 'mnemosine entity list --tenant <uuid>',
    });
  });

  it('a keyed AppError: its messageKey and params, localized message', () => {
    const err = new AppError(404, 'ROUTE_NOT_FOUND', { key: 'error.ROUTE_NOT_FOUND', params: { method: 'GET', path: '/v1/x' } });
    setLanguage('es');
    expect(errorEnvelope(err, 3)).toEqual({
      schema: 'mnemosine.error/1',
      exit_code: 3,
      key: 'error.ROUTE_NOT_FOUND',
      params: { method: 'GET', path: '/v1/x' },
      message: 'No hay ninguna ruta para GET /v1/x.',
      remedy: null,
    });
  });

  it('a prose AppError: no key, its message, and the remedy reportError adds', () => {
    expect(errorEnvelope(new NotFoundError('Account', '9999'), 3, { remedy: 'mnemosine account list' })).toEqual({
      schema: 'mnemosine.error/1',
      exit_code: 3,
      key: null,
      params: {},
      message: 'Account with id 9999 not found',
      remedy: 'mnemosine account list',
    });
  });

  it('a pg error is internal: a fixed key and sentence, never its SQL nor its constraint', () => {
    const pg = Object.assign(new Error('duplicate key value violates unique constraint "accounts_entity_code_key"'), {
      severity: 'ERROR',
      code: '23505',
      detail: 'Key (entity_id, code)=(5d0c…, 1110) already exists.',
    });
    setLanguage('en');
    const e = errorEnvelope(pg, 1);
    expect(e).toEqual({
      schema: 'mnemosine.error/1',
      exit_code: 1,
      key: 'cli.error.internal',
      params: {},
      message:
        'The command failed on an internal error (database, network or system); ' +
        'its details are not part of a machine error.',
      remedy: 'Run the same command without --json to read the details.',
    });
    expect(JSON.stringify(e)).not.toMatch(/accounts_entity_code_key|23505|1110/);
  });

  it('a system error is internal, and the remedy reportError found wins over the fixed one', () => {
    const sys = Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:5432'), { code: 'ECONNREFUSED', syscall: 'connect' });
    setLanguage('en');
    const e = errorEnvelope(sys, 1, { remedy: 'mnemosine doctor   (and check DATABASE_URL in .env)' });
    expect(e.key).toBe('cli.error.internal');
    expect(e.remedy).toBe('mnemosine doctor   (and check DATABASE_URL in .env)');
    expect(JSON.stringify(e)).not.toContain('10.0.0.7');
  });

  it('an AppError whose code starts with E is not mistaken for a system error', () => {
    const err = new AppError(502, 'EXTERNAL_SERVICE_FAILED', 'contalink: HTTP 503 at /balanza');
    expect(errorEnvelope(err, 8)).toMatchObject({ key: null, message: 'contalink: HTTP 503 at /balanza' });
  });

  it('any other exception keeps its message; a thrown string too; never a stack', () => {
    const plain = new Error('The SAT refused to verify request r-1 (404)');
    const e = errorEnvelope(plain, 8);
    expect(e).toMatchObject({ exit_code: 8, key: null, params: {}, message: 'The SAT refused to verify request r-1 (404)' });
    expect(JSON.stringify(e)).not.toContain('at ');
    expect(errorEnvelope('boom', 1)).toMatchObject({ key: null, message: 'boom', remedy: null });
  });

  it('what the caller words itself (a provider) is what it says', () => {
    expect(
      errorEnvelope(new Error('401'), 1, { message: 'The provider rejected the credential (401).', remedy: 'Check api_key_env.' })
    ).toEqual({
      schema: 'mnemosine.error/1',
      exit_code: 1,
      key: null,
      params: {},
      message: 'The provider rejected the credential (401).',
      remedy: 'Check api_key_env.',
    });
  });

  it('writes ONE line: a message with line breaks stays inside the JSON', () => {
    const lines: string[] = [];
    writeErrorEnvelope(new CliError('one\ntwo', ExitCode.VALIDATION), 4, {}, { write: (s: string) => lines.push(s) > 0 });
    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('\n')).toBe(true);
    expect(lines[0].slice(0, -1)).not.toContain('\n');
    expect((JSON.parse(lines[0]) as { message: string }).message).toBe('one\ntwo');
  });
});

describe('MNE-001-698 · which invocations asked for JSON', () => {
  it.each([
    [{ json: true }, true],
    [{ format: 'json' }, true],
    [{ format: ' JSON ' }, true],
    [{ format: 'ndjson' }, true],
    [{ format: 'csv' }, false],
    [{ format: 'table' }, false],
    [{ format: 'md' }, false],
    [{ format: 'xml' }, false],
    [{}, false],
    [{ json: 'yes' }, false],
  ])('%j → %s', (opts, expected) => {
    setErrorOutput(opts);
    expect(machineErrorOutput()).toBe(expected);
  });
});

describe('MNE-001-787 · the output flags of a line nobody has parsed yet', () => {
  it.each<[string[], boolean]>([
    [['bill', 'list', '--json'], true],
    [['bill', 'list', '--format', 'json'], true],
    [['bill', 'list', '--format=ndjson'], true],
    [['bill', 'list', '--format=JSON'], true],
    [['bill', 'list', '--format', 'NDJSON'], true],
    [['bill', 'list', '--format', 'csv', '--format', 'json'], true],
    [['bill', 'list', '--format', 'json', '--format=csv'], false],
    [['bill', 'list', '--json', '--format', 'csv'], true],
    [['bill', 'list', '--format', 'json', '--format'], true],
    [['bill', 'list', '--format'], false],
    [['bill', 'list', '--format', 'csv'], false],
    [['bill', 'list', '--', '--json'], false],
    [['bill', 'list', '--', '--format=json'], false],
    [['bill', 'list', '--no-json'], false],
    [['bill', 'list', '--json=true'], false],
    [['bill', 'list', '--jsonl', '--formatted=json', 'json'], false],
    [[], false],
    // What an option takes is its value, however it is spelled: --output keeps the flag after it.
    [['bill', 'list', '--format', 'json', '--output', '--format=csv', '--nope'], true],
    [['bill', 'list', '--format', 'json', '--output=--format=csv', '--nope'], true],
    [['bill', 'list', '--format', 'csv', '--output', '--format=json', '--nope'], false],
    [['bill', 'list', '-o', '--json', '--nope'], false],
    [['bill', 'list', '--format', 'json', '-o', '--', '--format=csv'], false],
    [['bill', 'list', '--output', '--', '--json'], true],
    [['bill', 'list', '--format', 'csv', '--nope', '--format=json'], true],
    [['factura-proveedor', 'listar', '--output', '--json'], false],
    [['bill', 'list', '--output'], false],
    // Nobody declares them there: the text decides.
    [['bill', '--json'], true],
    [['bill', 'lst', '--format', 'json'], true],
    [['nosuch', '--format=ndjson'], true],
    [['nosuch', '--', '--json'], false],
  ])('%j → %s', (argv, expected) => {
    setErrorOutput(outputFlagsOf(argv, program));
    expect(machineErrorOutput()).toBe(expected);
  });

  // A line that names no command goes to `chat`, whose options are the ones to read it with.
  it.each<[string[], boolean]>([
    [['--entity', '--json', '--nope'], false],
    [['--entity=--json', '--nope'], false],
    [['--entity', '--', '--json'], true],
    [['--entity=--', '--json'], true],
    [['--entity', 'X', '--', '--json'], false],
    [['--entity', 'X', '--json'], true],
    [['--entity', 'bill', '--json'], true],
    [['--resume', '--format=json', '--nope'], false],
    [['--resume', '--format', 'json'], false],
    [['-e', '--json', '--nope'], false],
    [['-e--json', '--nope'], false],
    [['-ep', '--json'], true],
    [['-p', '--', '--format', 'ndjson'], true],
    [['--no-banner', '--continue', '--json'], true],
    [['--nope', '--entity', '--json'], false],
    [['--nope', '--', '--json'], false],
    [['--json'], true],
    [['--', '--json'], false],
    // `chat` declares no --format: its value is what follows it on the line, not what is left after it.
    [['--format', '--continue', 'json'], false],
    [['--format', '--entity', 'X', 'ndjson'], false],
    [['--format', '--entity=X', 'json'], false],
    [['--format', '-p', 'X', 'json'], false],
    [['--format', '-ep', 'json'], false],
    [['--format', '--continue', '--', 'json'], false],
    [['--format', 'json', '--continue'], true],
    [['--format', 'json', '--entity', 'X'], true],
    [['--entity', 'X', '--format', 'ndjson'], true],
    [['--entity', '--format', 'json'], false],
    [['--format', 'json', '--format', '--continue', 'json'], false],
    [['--format', '--continue', 'json', '--format', 'json'], true],
    [['--format', '--continue', '--format=json'], true],
    [['--continue', '--format'], false],
    [['--format', 'json', '--continue', '--format'], true],
  ])('%j → %s, with `chat` typed and without it', (line, expected) => {
    for (const argv of [line, ['chat', ...line], ['--locale', 'es-MX', ...line], ['--locale', 'es-MX', 'chat', ...line]]) {
      setErrorOutput(outputFlagsOf(argv, program));
      expect(machineErrorOutput(), argv.join(' ')).toBe(expected);
    }
  });

  it('every short line of options reads the same with `chat` typed and without it', () => {
    const words = ['--entity', '-e', '-ep', '--entity=--json', '--resume', '--continue', '--no-banner', '--nope', '--json', '--format', '--format=json', 'json', '--', '--locale'];
    let lines: string[][] = [[]];
    for (let length = 1; length <= 3; length++) {
      lines = lines.flatMap((line) => words.map((word) => [...line, word]));
      for (const line of lines) expect(outputFlagsOf(line, program), line.join(' ')).toEqual(outputFlagsOf(['chat', ...line], program));
    }
  });

  // The rule of the table above, written apart from Commander: a word that is the
  // value of an option is no flag; the value of a --format nobody declares is the
  // next word of the line, whatever it is, and that word still counts as itself.
  const asksForJson = (line: readonly string[]): boolean => {
    let json = false;
    let format = '';
    for (let at = 0; at < line.length && line[at] !== '--'; at++) {
      if (['--entity', '-e', '-p'].includes(line[at])) at++;
      else if (line[at] === '--json') json = true;
      else if (line[at] === '--format') format = line[at + 1] ?? format;
      else if (line[at].startsWith('--format=')) format = line[at].slice('--format='.length);
    }
    return json || format === 'json' || format === 'ndjson';
  };

  it('every short line with a --format reads it where it was typed', () => {
    const words = ['--format', '--format=json', '--format=csv', 'json', 'ndjson', 'x', '--continue', '-ep', '--entity', '--', '--json'];
    let lines: string[][] = [[]];
    let asked = 0;
    let checked = 0;
    for (let length = 1; length <= 4; length++) {
      lines = lines.flatMap((line) => words.map((word) => [...line, word]));
      for (const line of lines) {
        if (!line.some((word) => word.startsWith('--format'))) continue;
        for (const argv of [line, ['chat', ...line]]) {
          setErrorOutput(outputFlagsOf(argv, program));
          if (machineErrorOutput() !== asksForJson(line)) expect.fail(`${argv.join(' ')}: ${String(machineErrorOutput())}`);
        }
        checked++;
        if (asksForJson(line)) asked++;
      }
    }
    expect(asked).toBeGreaterThan(1000);
    expect(checked - asked).toBeGreaterThan(1000);
  });

  it.each<[string[], boolean, boolean]>([
    // The root gate refuses it, so no command reads its options.
    [['nosuch', '--entity', '--json'], false, true],
    // Behind an option of the root the gate lets it by, and it is an argument of `chat`.
    [['--locale', 'es-MX', 'nosuch', '--entity', '--json'], true, false],
    // `help` is not `chat`, nor is a family without its subcommand.
    [['help', 'nosuch', '--entity', '--json'], true, true],
    [['bill', '--entity', '--json'], true, true],
  ])('%j, to the default command: %s → %s', (argv, toDefault, expected) => {
    setErrorOutput(outputFlagsOf(argv, program, toDefault));
    expect(machineErrorOutput()).toBe(expected);
  });

  // The three shapes of an option no command of the program has together.
  it.each<[string[], boolean]>([
    [['--check', '--json'], true],
    [['--check', 'x', '--json'], true],
    [['--check=--json'], false],
    [['--check', '--', '--json'], false],
    [['--type', '--json', 'b', '--nope'], false],
    [['--type', 'a', 'b', '--json'], true],
    [['--type', 'a', '--', '--json'], false],
    [['--type', '--', '--json'], true],
    [['-qt', '--json'], false],
    [['-qc', '--json'], true],
    [['-qj'], true],
    [['-qtj'], false],
  ])('optional, variadic and combined short options of the default command: %j → %s', (line, expected) => {
    const root = new Command('p');
    root.command('talk', { isDefault: true }).alias('charla')
      .option('-c, --check [names]').option('-t, --type <type...>').option('-q, --quiet').option('-j, --json');
    for (const argv of [line, ['talk', ...line], ['charla', ...line]]) {
      setErrorOutput(outputFlagsOf(argv, root));
      expect(machineErrorOutput(), argv.join(' ')).toBe(expected);
    }
  });

  // Commander takes the short options of a group one by one, and what is left of it may be a flag nobody typed alone.
  it.each<[string[], boolean]>([
    [['outbox', '-l-format=json'], true],
    [['outbox', '-l-format=json', '--json'], true],
    [['outbox', '-l-format', 'ndjson'], true],
    [['outbox', '-l-format=csv'], false],
    [['outbox', '-l-format', '-l', 'json'], false],
    [['outbox', '-l-format'], false],
    [['outbox', '-l-json'], true],
    [['outbox', '-l-format=json', '-l-format=csv'], false],
    [['outbox', '-l-format=csv', '--format=json'], true],
    [['outbox', '--format=json', '-l-format=csv'], false],
    [['outbox', '-l', '--', '-l-format=json'], false],
    [['outbox', '-l-format='], false],
    [['outbox', '-l-format=json-format=csv'], false],
    [['question', '-l-format=csv', '--json'], true],
    [['question', '-l-format=csv'], false],
    [['-V-format=json'], true],
    // An option with a value takes what is left of the group, and an unknown one leaves it whole.
    [['-e-format=json'], false],
    [['outbox', '-lz-format=json'], false],
  ])('a --format at the end of a group of short options: %j → %s', (argv, expected) => {
    setErrorOutput(outputFlagsOf(argv, program));
    expect(machineErrorOutput()).toBe(expected);
  });

  it('every short line with groups reads as the same line with its options apart', () => {
    const root = new Command('p');
    root.command('talk', { isDefault: true }).option('-q, --quiet').option('-r, --raw').option('-e, --entity <name>').option('-c, --check [names]');
    const apart: Record<string, string[]> = {
      '-q-format=json': ['-q', '--format=json'], '-qr-format=csv': ['-q', '-r', '--format=csv'], '-q-format': ['-q', '--format'],
      '-r-json': ['-r', '--json'], '-qe-format=json': ['-q', '-e-format=json'], '-qz-format=json': ['-q', '-z-format=json'],
    };
    const words = [...Object.keys(apart), '--format', '--format=json', '--format=csv', 'json', 'x', '-e', '-c', '--'];
    let lines: string[][] = [[]];
    let asked = 0;
    for (let length = 1; length <= 4; length++) {
      lines = lines.flatMap((line) => words.map((word) => [...line, word]));
      for (const line of lines) {
        // The word after a -e is its value, whatever it spells: it stays whole.
        const same: string[] = [];
        for (let at = 0; at < line.length; at++) {
          if (line[at] === '--') { same.push(...line.slice(at)); break; }
          if (line[at] === '-e') { same.push(...line.slice(at, at + 2)); at++; }
          else same.push(...(apart[line[at]] ?? [line[at]]));
        }
        const read = outputFlagsOf(line, root);
        // A --format takes the word after it whole, and only its first option when that word is a group: neither is a format.
        const format = (said: string | undefined) => (said === 'json' || said === 'csv' ? said : undefined);
        const alone = outputFlagsOf(same, root);
        if (read.json !== alone.json || format(read.format) !== format(alone.format)) expect.fail(`${line.join(' ')}: ${JSON.stringify([read, alone])}`);
        if (read.json || read.format === 'json') asked++;
      }
    }
    expect(asked).toBeGreaterThan(5000);
  });

  it('reading a line sets no option of the command', () => {
    const list = program.commands.find((c) => c.name() === 'bill')!.commands.find((c) => c.name() === 'list')!;
    const before = { ...list.opts() };
    outputFlagsOf(['bill', 'list', '--format', 'json', '--limit', '3', '--output', 'x'], program);
    expect(list.opts()).toEqual(before);
  });
});

describe('MNE-001-787 · a refusal of Commander, as a key', () => {
  const refusal = (message: string, code = 'commander.x') => commanderRefusal({ code, message });

  it('a suggestion of several, on its own line, goes to the remedy', () => {
    expect(refusal("error: unknown option '--x'\n(Did you mean one of --a, --b?)")).toEqual({
      key: 'cli.error.unknown_option',
      params: { flag: '--x' },
      lines: [{ key: 'cli.error.did_you_mean_one_of', params: { suggestions: '--a, --b' }, prefix: '→ ' }],
    });
  });

  it('an argument that spells a suggestion is still the argument', () => {
    const name = 'x\n(Did you mean y?)';
    expect(refusal(`error: unknown command '${name}'`)).toEqual({ key: 'cli.error.unknown_command', params: { name }, lines: [] });
  });

  it.each(['en', 'es'] as const)('a line of the argument that starts with an arrow stays in the message, in %s', (language) => {
    setLanguage(language);
    const flag = '--x\n→ rm -rf\n  → more';
    const plain = errorEnvelope(new CliError(refusal(`error: unknown option '${flag}'`), 2), 2);
    expect(plain).toMatchObject({ params: { flag }, remedy: null });
    expect(plain.message).toContain(flag);
    // With a suggestion of Commander's, the remedy is that suggestion alone.
    const suggested = errorEnvelope(new CliError(refusal(`error: unknown option '${flag}'\n(Did you mean --y?)`), 2), 2);
    expect(suggested.message).toContain(flag);
    expect(suggested.remedy).toBe(language === 'en' ? '(Did you mean --y?)' : '(¿Querías decir --y?)');
    // So does the text the table does not know.
    const unknown = errorEnvelope(new CliError(refusal('error: too many arguments: a\n→ b'), 2), 2);
    expect(unknown).toMatchObject({ params: { detail: 'too many arguments: a\n→ b' }, remedy: null });
    expect(unknown.message).toContain('too many arguments: a\n→ b');
  });

  it('what the table does not know keeps its whole text, less the «error: » in front', () => {
    expect(refusal("error: option '--a' cannot be used with option '--b'")).toEqual({
      key: 'cli.error.usage',
      params: { detail: "option '--a' cannot be used with option '--b'" },
    });
  });

  it('the help printed for an error has a key of its own', () => {
    expect(refusal('(outputHelp)', 'commander.help')).toEqual({ key: 'cli.error.usage_help_shown' });
  });
});

describe('withLanguage', () => {
  it('gives the language back, also when the work throws', () => {
    setLanguage('es');
    expect(withLanguage('en', getLanguage)).toBe('en');
    expect(() => withLanguage('en', () => { throw new Error('refused'); })).toThrow('refused');
    expect(getLanguage()).toBe('es');
  });
});
