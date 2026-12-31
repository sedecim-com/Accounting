import { afterAll, describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ============================================================
// MNE-001-698 (#952, stage 1; PRD-003 RF-36) · WITH --json, AN ERROR IS
// ONE MACHINE ENVELOPE ON STDERR
//
// The real binary, as a child process, with an empty HOME and a database
// that cannot be reached: the two classes a leaf decides before or without a
// database, usage and an internal failure. The classes that need rows (not
// found, validation, blocked, conflict, permission, external) are in
// tests/integration/mne-001-698-json-error-envelope.int.spec.ts.
//
// Each case is asked twice. With --json the last line of stderr is the
// envelope and stdout is empty; without it stderr is the prose of today,
// byte for byte, written here by hand.
// ============================================================

const ROOT = path.join(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI = path.join(ROOT, 'src', 'cli', 'mnemosine.ts');
const DEAD_DATABASE = 'postgresql://127.0.0.1:1/unreachable';

interface Envelope {
  schema: string;
  exit_code: number;
  key: string | null;
  params: Record<string, string | number>;
  message: string;
  remedy: string | null;
}

interface Ended {
  status: number;
  stdout: string;
  stderr: string;
}

/** Asynchronous so that the two languages of one line can run at once. */
async function run(args: string[], locale = 'en-US'): Promise<Ended> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-698-'));
  try {
    const env = { ...process.env };
    delete env.MNEMOSINE_TENANT;
    delete env.MNEMOSINE_ENTITY;
    delete env.MNEMOSINE_LANG;
    const child = spawn(TSX, [CLI, ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 90_000,
      env: {
        ...env,
        HOME: home,
        DATABASE_URL: DEAD_DATABASE,
        MNEMOSINE_NO_BANNER: '1',
        MNEMOSINE_LOCALE: locale,
        NO_COLOR: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf-8').on('data', (text: string) => (stdout += text));
    child.stderr.setEncoding('utf-8').on('data', (text: string) => (stderr += text));
    const status = await new Promise<number>((resolve, reject) => {
      child.on('error', reject).on('close', (code) => resolve(code ?? -1));
    });
    return { status, stdout, stderr };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** The envelope is the last line of stderr: warnings and notes may come before it. */
function envelopeOf(stderr: string): Envelope {
  const lines = stderr.trimEnd().split('\n');
  return JSON.parse(lines[lines.length - 1]) as Envelope;
}

describe('MNE-001-698 · usage: the leaf refuses what was typed', () => {
  // Since MNE-001-809 the refusal is keyed: the envelope names its key and holes, and the message stays English.
  it('with --json: exit 2, stdout empty, one envelope with the English message and its key', async () => {
    const r = await run(['usage', '--since', '7w', '--json']);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stdout).toBe('');
    expect(envelopeOf(r.stderr)).toEqual({
      schema: 'mnemosine.error/1',
      exit_code: 2,
      key: 'platform.usage.since_invalid',
      params: { value: '7w' },
      message: 'Invalid --since value "7w". Use Nd (e.g. 7d, 30d) or YYYY-MM-DD.',
      remedy: null,
    });
  }, 120_000);

  it('without --json: the prose of today, byte for byte, and the same exit', async () => {
    const r = await run(['usage', '--since', '7w']);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('\nInvalid --since value "7w". Use Nd (e.g. 7d, 30d) or YYYY-MM-DD.\n');
  }, 120_000);
});

describe('MNE-001-698 · an internal error: the database does not answer', () => {
  it('with --json: exit 1, a fixed key, the remedy, and never the raw driver text', async () => {
    const r = await run(['account', 'list', '--json']);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stdout).toBe('');
    expect(envelopeOf(r.stderr)).toEqual({
      schema: 'mnemosine.error/1',
      exit_code: 1,
      key: 'cli.error.internal',
      params: {},
      message:
        'The command failed on an internal error (database, network or system); ' +
        'its details are not part of a machine error.',
      remedy: 'mnemosine doctor   (and check DATABASE_URL in .env)',
    });
    // The host, the port and the driver's own words stay out of it.
    expect(r.stderr).not.toContain('127.0.0.1');
    expect(r.stderr).not.toContain('ECONNREFUSED');
  }, 120_000);

  it('in es-MX the key and the params stay, and the message and the remedy are Spanish', async () => {
    const r = await run(['account', 'list', '--json'], 'es-MX');
    expect(r.status, r.stderr).toBe(1);
    const e = envelopeOf(r.stderr);
    expect(e.key).toBe('cli.error.internal');
    expect(e.params).toEqual({});
    expect(e.message).toBe(
      'El comando falló por un error interno (de la base de datos, la red o el sistema); ' +
        'sus detalles no forman parte de un error de máquina.'
    );
  }, 120_000);

  it('without --json: the prose of today, byte for byte, raw text and remedy included', async () => {
    const r = await run(['account', 'list']);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(
      '\nconnect ECONNREFUSED 127.0.0.1:1\n  → mnemosine doctor   (and check DATABASE_URL in .env)\n'
    );
  }, 120_000);
});

// ============================================================
// MNE-001-787 (#1398) · THE LINE ITSELF IS REFUSED
//
// The parser of arguments and the root gate answer before any leaf runs. With
// --json, --format json or --format ndjson on the line they leave the same
// envelope; without them, the prose of before, byte for byte.
// ============================================================

/** Both languages of one line: the parts a program reads are the same, and stdout is empty. */
async function refusedInBoth(args: string[]): Promise<{ en: Envelope; es: Envelope; stderr: string }> {
  const [english, spanish] = await Promise.all([run(args, 'en-US'), run(args, 'es-MX')]);
  for (const r of [english, spanish]) {
    expect(r.status, r.stderr).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr.split('mnemosine.error/1')).toHaveLength(2);
  }
  const en = envelopeOf(english.stderr);
  const es = envelopeOf(spanish.stderr);
  expect(en).toMatchObject({ schema: 'mnemosine.error/1', exit_code: 2 });
  expect({ ...es, message: '', remedy: '' }).toEqual({ ...en, message: '', remedy: '' });
  return { en, es, stderr: english.stderr };
}

describe('MNE-001-787 · with JSON asked for, a refused line leaves the envelope and nothing else', () => {
  it.each<[string[], Partial<Envelope>, Partial<Envelope>]>([
    [
      ['bill', 'list', '--json', '--limt', '3'],
      {
        key: 'cli.error.unknown_option', params: { flag: '--limt' },
        message: "error: unknown option '--limt'", remedy: '(Did you mean --limit?)',
      },
      { message: 'error: no existe la opción «--limt»', remedy: '(¿Querías decir --limit?)' },
    ],
    [
      ['bill', 'show', '--json'],
      {
        key: 'cli.error.missing_argument', params: { name: 'bill' },
        message: "error: missing required argument 'bill'", remedy: null,
      },
      { message: 'error: falta el argumento obligatorio «bill»', remedy: null },
    ],
    [
      ['bill', 'lst', '--json'],
      {
        key: 'cli.error.unknown_command', params: { name: 'lst' },
        message: "error: unknown command 'lst'", remedy: '(Did you mean list?)',
      },
      { message: 'error: no existe el comando «lst»', remedy: '(¿Querías decir list?)' },
    ],
    // The root gate, which Commander never sees, with and without a suggestion.
    [
      ['bil', '--json'],
      {
        key: 'cli.error.unknown_command', params: { name: 'bil' },
        message: "error: unknown command 'bil'", remedy: '(Did you mean bill?)',
      },
      { message: 'error: no existe el comando «bil»', remedy: '(¿Querías decir bill?)' },
    ],
    [['nosuch', '--json'], { key: 'cli.error.unknown_command', params: { name: 'nosuch' }, remedy: null }, {}],
    // A family, and the program alone, do not take --json: that is what they refuse.
    [['entry', '--json'], { key: 'cli.error.unknown_option', params: { flag: '--json' } }, {}],
    [['--json'], { key: 'cli.error.unknown_option', params: { flag: '--json' } }, {}],
    // What the table does not know: one key, with Commander's text.
    [
      ['bill', 'show', 'a', 'b', '--json'],
      {
        key: 'cli.error.usage',
        params: { detail: "too many arguments for 'show'. Expected 1 argument but got 2: a, b." },
        message: "error: the arguments are not valid: too many arguments for 'show'. Expected 1 argument but got 2: a, b.",
      },
      {
        message: "error: los argumentos no son válidos: too many arguments for 'show'. Expected 1 argument but got 2: a, b.",
      },
    ],
    // The parser of the option speaks the person's language in prose; as a parameter it is English in both.
    [
      ['bill', 'list', '--limit', 'x', '--json'],
      {
        key: 'cli.error.usage',
        params: {
          detail: "option '-n, --limit <n>' argument 'x' is invalid. --limit must be a non-negative whole number; got \"x\".",
        },
      },
      {},
    ],
    // The other spellings of the flag, and a Spanish alias.
    [['factura-proveedor', 'listar', '--nope', '--format=json'], { params: { flag: '--nope' } }, {}],
    [['bill', 'list', '--nope', '--format', 'table', '--format', 'NDJSON'], { params: { flag: '--nope' } }, {}],
    // The value of an option is not a flag of the line, in either spelling.
    [['bill', 'list', '--format', 'json', '--output', '--format=csv', '--nope'], { params: { flag: '--nope' } }, {}],
    [['bill', 'list', '--format', 'json', '--output=--format=csv', '--nope'], { params: { flag: '--nope' } }, {}],
    // Without a command the line is one of `chat`: `--` is the value of --entity, and --json the option it does not take.
    ...[['--entity', '--', '--json'], ['--entity=--', '--json']].flatMap((line) => [line, ['chat', ...line]])
      .map((line): [string[], Partial<Envelope>, Partial<Envelope>] => [line, { key: 'cli.error.unknown_option', params: { flag: '--json' } }, {}]),
    // `chat` has no --format, but the line asked for JSON with it.
    ...[['--format', 'json', '--continue'], ['chat', '--entity', 'X', '--format', 'ndjson']]
      .map((line): [string[], Partial<Envelope>, Partial<Envelope>] => [line, { key: 'cli.error.unknown_option', params: { flag: '--format' } }, {}]),
    // Commander takes `-l` out of the group and is left with a --format nobody typed alone.
    [['outbox', '-l-format=json', '--json'], { key: 'cli.error.unknown_option', params: { flag: '--format=json' } }, {}],
    [['question', '-l-format=csv', '--json'], { key: 'cli.error.unknown_option', params: { flag: '--format=csv' } }, {}],
    // A line of the argument is no remedy, though it starts with an arrow.
    [['bill', 'list', '--json', '--x\n→ y'], { params: { flag: '--x\n→ y' }, message: "error: unknown option '--x\n→ y'", remedy: null }, { message: 'error: no existe la opción «--x\n→ y»', remedy: null }],
    // Line breaks and control characters of an argument stay escaped inside the one line.
    [['bill', 'l\nst\u001b[31m', '--json'], { key: 'cli.error.unknown_command', params: { name: 'l\nst\u001b[31m' } }, {}],
  ])('%j', async (args, english, spanish) => {
    const { en, es, stderr } = await refusedInBoth(args);
    expect(en).toMatchObject(english);
    expect(es).toMatchObject(spanish);
    expect(stderr.trimEnd().split('\n')).toHaveLength(1);
  }, 240_000);

  it('help of a command that does not exist: the help, and the envelope as the last line', async () => {
    const { en, es, stderr } = await refusedInBoth(['help', 'nosuch', '--json']);
    expect(stderr).toMatch(/^Usage: mnemosine /);
    expect(en).toMatchObject({
      key: 'cli.error.usage_help_shown', params: {}, remedy: null,
      message: 'error: that line has no command to run; the help above shows the ones there are',
    });
    expect(es.message).toBe('error: esa línea no tiene ningún comando que ejecutar; la ayuda de arriba enseña los que hay');
  }, 240_000);

  it.each([[['bill', 'list', '--json', '--help']], [['--version', '--json']], [['-V-format=json']]])(
    'the help and the version that were asked for are no error: %j',
    async (args) => {
      const r = await run(args);
      expect(r.status).toBe(0);
      expect(r.stdout).not.toBe('');
      expect(r.stderr).toBe('');
    },
    120_000
  );
});

describe('MNE-001-787 · a refusal longer than a pipe holds reaches a reader that pauses', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-787-'));
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
  // NOTE: tsx starts esbuild with this stderr as its own, and a child that inherits a pipe leaves
  // it blocking: the write would wait for the reader. The installed program has no esbuild.
  const preload = path.join(home, 'no-esbuild-stderr.cjs');
  fs.writeFileSync(preload, `const c = require('node:child_process'); const { spawn } = c;
    c.spawn = (file, args, options) => spawn(file, args, /esbuild/.test(String(file)) ? { ...options, stdio: ['pipe', 'pipe', 'ignore'] } : options);`);

  it.each([
    ['the parser of a leaf', (long: string) => ['bill', 'list', '--json', `--${long}`], '--'],
    ['the root gate', (long: string) => [long, '--json'], ''],
  ])('%s', (_who, line, dashes) => {
    const long = 'x'.repeat(90_000);
    const r = spawnSync(
      'bash',
      ['-c', '{ "$@" 2>&1 >/dev/null; echo "exit $?" >&3; } 3>&2 | { head -c 4096; sleep 5; cat; }', 'bash', TSX, CLI, ...line(long)],
      {
        cwd: ROOT, encoding: 'utf-8', timeout: 170_000, maxBuffer: 1 << 24,
        env: { ...process.env, HOME: home, NODE_OPTIONS: `--require ${preload}`, DATABASE_URL: DEAD_DATABASE, MNEMOSINE_NO_BANNER: '1', MNEMOSINE_LOCALE: 'en-US', NO_COLOR: '1' },
      }
    );
    expect(r.stderr).toBe('exit 2\n');
    // Well over the 64 KiB of a pipe: the argument goes in the message and in the parameters.
    expect(r.stdout.length).toBeGreaterThan(180_000);
    expect(Object.values(envelopeOf(r.stdout).params)).toEqual([dashes + long]);
  }, 180_000);
});

describe('MNE-001-787 · without it, the prose of before, byte for byte', () => {
  it.each<[string[], string, string]>([
    // After `--` the text is data, for the parser and for the root gate.
    [['bill', 'lst', '--', '--json'], "error: unknown command 'lst'\n(Did you mean list?)\n", 'error: no existe el comando «lst»\n(¿Querías decir list?)\n'],
    [['bil', '--', '--json'], "error: unknown command 'bil'\n(Did you mean bill?)\n", 'error: no existe el comando «bil»\n(¿Querías decir bill?)\n'],
    [['bill', 'list', '--limt', '3', '--format', 'json', '--format', 'csv'], "error: unknown option '--limt'\n(Did you mean --limit?)\n", 'error: no existe la opción «--limt»\n(¿Querías decir --limit?)\n'],
    // And here --json is the value of --entity, or data: nobody asked for JSON.
    ...[['--entity', '--json', '--nope'], ['--entity=--json', '--nope']].flatMap((line) => [line, ['chat', ...line]])
      .map((line): [string[], string, string] => [line, "error: unknown option '--nope'\n", 'error: no existe la opción «--nope»\n']),
    ...[['--entity', 'X', '--', '--json'], ['chat', '--entity', 'X', '--', '--json']].map((line): [string[], string, string] => {
      const prose = "error: too many arguments for 'chat'. Expected 0 arguments but got 1: --json.\n";
      return [line, prose, prose];
    }),
    // The value of --format is what follows it on the line, and none of these is JSON.
    ...[['--format', '--continue', 'json'], ['chat', '--format', '--entity', 'X', 'ndjson'], ['--format', '--continue', '--', 'json']]
      .map((line): [string[], string, string] => [line, "error: unknown option '--format'\n", 'error: no existe la opción «--format»\n']),
    [['question', '-l-format=csv'], "error: unknown option '--format=csv'\n", 'error: no existe la opción «--format=csv»\n'],
    [['bill', 'show'], "error: missing required argument 'bill'\n", 'error: falta el argumento obligatorio «bill»\n'],
    [
      ['bill', 'list', '--limit', 'x'],
      "error: option '-n, --limit <n>' argument 'x' is invalid. --limit must be a non-negative whole number; got \"x\".\n",
      "error: option '-n, --limit <n>' argument 'x' is invalid. --limit tiene que ser un entero no negativo; llegó \"x\".\n",
    ],
    [
      ['bill', 'show', 'a', 'b'],
      "error: too many arguments for 'show'. Expected 1 argument but got 2: a, b.\n",
      "error: too many arguments for 'show'. Expected 1 argument but got 2: a, b.\n",
    ],
  ])('%j', async (args, english, spanish) => {
    const [en, es] = await Promise.all([run(args, 'en-US'), run(args, 'es-MX')]);
    expect(en).toEqual({ status: 2, stdout: '', stderr: english });
    expect(es).toEqual({ status: 2, stdout: '', stderr: spanish });
  }, 240_000);
});
