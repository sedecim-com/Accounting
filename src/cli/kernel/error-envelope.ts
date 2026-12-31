import type { Command } from 'commander';
import { t, type MessageParams } from '../../i18n/index.js';
import { printableJson } from '../../utils/printable-text.js';
import { CliError } from './cli-error.js';
import { ERROR_SCHEMA_NAME, ERROR_SCHEMA_VERSION } from './output.js';

// ============================================================
// THE MACHINE ERROR (MNE-001-698 · #952 stage 1 · PRD-003 RF-36)
//
// A leaf asked for JSON promises JSON, and that promise covers its failure
// too: a gateway that runs the binary for a remote caller has to answer with
// what went wrong, and prose on stderr is not something it can read. So when
// the invocation asked for JSON, `reportError` writes ONE line of JSON on
// stderr instead of the prose:
//
//   {"schema":"mnemosine.error/1","exit_code":7,"key":"…","params":{…},
//    "message":"…","remedy":null}
//
//   · exit_code  the code the process exits with (the same as without --json).
//   · key/params the catalogue key and its holes, in English: stable, the same
//                in every language. null and {} when the error was written as
//                prose and has no key.
//   · message    what the person would read, in the active language.
//   · remedy     the lines the prose marks with «→», and the remedy
//                reportError adds; null when there is none.
//
// IT IS THE LAST LINE OF STDERR, not all of it: warnings and notes printed
// before the failure (the RLS notice, the `--user` notice) still go first. A
// leaf that carries on after an error writes one line per error.
//
// WHAT AN INTERNAL ERROR SAYS. A failure of the driver or of the system (a pg
// error, ECONNREFUSED) carries text written for the operator of the machine:
// SQL, a constraint, a host and port, a path. A machine error may travel to a
// remote caller, so it says `cli.error.internal` and a fixed sentence, never
// the raw text; the person reads it by running without --json. It is the
// choice the REST error handler makes for an unhandled error. Any other
// exception, written by this code, keeps its message: it was written for a
// person. Never a stack, never `detail` or `details`.
//
// AN ERROR OF THE PARSER TOO (MNE-001-787). A line that Commander or the root
// gate refuses never reaches `reportError` nor the `preAction` hook, so the
// entry block reads the flags off the raw line (`outputFlagsOf`) before parsing
// it, and the root's `exitOverride` and its gate write the envelope.
//
// Without --json NOTHING here runs: the prose is the one of before, byte for
// byte, and `tests/cli/json-error-envelope.spec.ts` pins it.
// ============================================================

/** One failure, as a machine reads it. */
export interface ErrorEnvelope {
  readonly schema: string;
  readonly exit_code: number;
  readonly key: string | null;
  readonly params: MessageParams;
  readonly message: string;
  readonly remedy: string | null;
}

/** What the caller already words itself: the provider branches of reportError, and its remedy redactor. */
export interface ToldError {
  readonly message?: string;
  readonly remedy?: string | null;
}

/**
 * The formats whose reader parses JSON. `--format json` is the same flag as
 * `--json` (`resolveFormat`); ndjson is JSON too, one value per line, so its
 * reader is the one that cannot parse prose either. csv, tsv, md, the table
 * and --quiet keep the prose.
 */
const MACHINE_FORMATS: ReadonlySet<string> = new Set(['json', 'ndjson']);

let machine = false;

/** What Commander's own `parseOptions` says to its command while it reads a line: each option, and one with no value. */
interface OptionReader {
  emit(event: string, value?: unknown): boolean;
  optionMissingArgument(): void;
}

/** Where Commander sends a line, as `_parseCommand` asks it. It publishes no reader of its default command (15.1.0). */
interface Dispatcher {
  _findCommand(name: string | undefined): Command | undefined;
  _getHelpCommand(): Command | null;
  readonly _defaultCommandName: string | null;
}

/**
 * The output flags of a line, read before Commander parses it: a line it
 * refuses has no parsed options to ask. The reader is Commander's own
 * `parseOptions`, command by command down the line as it goes itself, on a
 * stand-in that takes note instead of setting anything: so the value of an
 * option is not taken for a flag (`--output --json`), what follows `--` is
 * data, and the last `--format` wins.
 *
 * A line that names no command is one of the default command (`chat`), as for
 * Commander: `--entity --json` and `chat --entity --json` are the same line.
 * `toDefault` is false for a line the root gate refuses, which never gets there.
 *
 * Nobody declares what is left over (a family, an unknown command, `help`), so
 * there the text decides, as typed: the value of a `--format` is the argument
 * after it on the line, not the one left after it once Commander took what lay
 * between (`--format --continue json` asks for no JSON).
 */
export function outputFlagsOf(argv: readonly string[], root: Command, toDefault = true): { readonly json: boolean; readonly format?: string } {
  const line = walk(argv, root, toDefault);
  let { json, format } = line;
  if (!line.rest.some((arg) => FORMAT_FLAG.test(arg))) return { json: json || typed(line.rest).includes('--json'), format };
  // The same line again, each of its `--format` carrying its own place instead
  // of a value. No command on the way declares it, or it would not be left, so
  // Commander does the same with it and what is left tells the places.
  const placed = walk(argv.map((arg, at) => arg.replace(TYPED_FORMAT, `$1=${String(at)}`)), root, toDefault);
  for (const arg of typed(placed.rest)) {
    if (arg === '--json') json = true;
    else if (FORMAT_FLAG.test(arg)) {
      const at = Number(arg.slice('--format='.length));
      format = TYPED_FORMAT.exec(argv[at])?.[2] ?? argv[at + 1] ?? format;
    }
  }
  return { json, format };
}

/** `--format` as Commander leaves it, with its value attached or not. */
const FORMAT_FLAG = /^--format(?:=|$)/;

/**
 * An argument Commander may leave a `--format` of: the flag itself, or a group of
 * short options that ends in it. From `-l-format=json` it takes `-l` and leaves
 * `--format=json`, an argument nobody typed. The value is the second group.
 */
const TYPED_FORMAT = /^(-[^-]*-format)(?:=([^]*))?$/;

/** What is left of a line up to its `--`: after it everything is data. */
function typed(rest: readonly string[]): readonly string[] {
  const end = rest.indexOf('--');
  return end < 0 ? rest : rest.slice(0, end);
}

/** A line read by the commands Commander sends it through: the flags they declare, and what none of them does. */
function walk(argv: readonly string[], root: Command, toDefault: boolean): { json: boolean; format?: string; rest: string[] } {
  let json = false;
  let format: string | undefined;
  let command: Command | undefined = root;
  let operands: string[] = [];
  let rest: string[] = [...argv];
  while (command) {
    const reader: Command & OptionReader = Object.assign(Object.create(command) as Command, {
      emit(event: string, value?: unknown) {
        if (event === 'option:json') json = true;
        else if (event === 'option:format' && typeof value === 'string') format = value;
        return true;
      },
      optionMissingArgument: () => undefined,
    });
    const read = reader.parseOptions(rest);
    operands = [...operands, ...read.operands];
    rest = read.unknown;
    const at: Dispatcher = command as unknown as Dispatcher;
    const named = at._findCommand(operands[0]);
    if (named) operands = operands.slice(1);
    const helps = operands[0] !== undefined && operands[0] === at._getHelpCommand()?.name();
    command = named ?? (toDefault && !helps && at._defaultCommandName ? at._findCommand(at._defaultCommandName) : undefined);
  }
  return { json, format, rest };
}

/**
 * Records whether THIS invocation asked for JSON. Called by the entry block
 * with the flags of the raw line, and first thing by the root `preAction` hook
 * with the parsed ones (src/cli/mnemosine.ts), so a refused line and a failure
 * of the hook itself are covered too. Process-wide on purpose: one process
 * runs one leaf.
 */
export function setErrorOutput(opts: { readonly json?: unknown; readonly format?: unknown }): void {
  machine =
    opts.json === true ||
    (typeof opts.format === 'string' && MACHINE_FORMATS.has(opts.format.trim().toLowerCase()));
}

export function machineErrorOutput(): boolean {
  return machine;
}

/** TESTS ONLY: back to prose, which is how a process is born. */
export function resetErrorOutput(): void {
  machine = false;
}

/** The domain error of the service layer, duck-typed so the kernel keeps no dependency on its hierarchy. */
interface ServiceError {
  readonly statusCode: number;
  readonly messageKey?: { readonly key: string; readonly params?: MessageParams };
  localized(): string;
}

function isServiceError(err: unknown): err is ServiceError {
  const e = err as Partial<ServiceError> | null;
  return typeof e?.statusCode === 'number' && typeof e.localized === 'function';
}

/**
 * What the PostgreSQL driver and its pool throw with text alone, no code, severity nor syscall: each one from its start,
 * as they write it, so that a sentence of this code that speaks of a connection is not taken for one of them.
 */
const DRIVER_TEXT = [
  /^Connection terminated(?:$| unexpectedly| due to connection timeout)/,
  /^Client (?:was closed|has encountered a connection error) and is not queryable/,
  /^(?:timeout expired$|timeout exceeded when trying to connect|Query read timeout)/,
  /^(?:The server does not support SSL connections|There was an error establishing an SSL connection)/,
  /^(?:Received unexpected \w+ message from backend|Unknown authenticationOk message type|SASL(?: channel binding)?: )/,
  /^Cannot use a pool after calling end on the pool/,
];
/** The codes Node gives a certificate it does not accept: they do not start with E, and carry no syscall. */
const CERTIFICATE_CODE = /^(?:CERT|CRL|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED|ERROR_IN_C|HOSTNAME_MISMATCH|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH)/;

/** Failures a caller knows to be internal by what it was doing, whatever they say. */
const known = new WeakSet<object>();

/** The same error, told as internal in the envelope; without --json it reads as it did. */
export function asInternal(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) known.add(err);
  return err;
}

/** A failure of the database driver or of the system, not of this code. */
export function isInternal(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if (known.has(err) || (err instanceof Error && DRIVER_TEXT.some((text) => text.test(err.message)))) return true;
  const { code, severity, syscall } = err as { code?: unknown; severity?: unknown; syscall?: unknown };
  // pg's DatabaseError: a severity and a five-character SQLSTATE.
  if (typeof severity === 'string' && typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return true;
  // Node's system errors (ECONNREFUSED, ENOENT…), and the AggregateError a dual-stack connect throws.
  return typeof syscall === 'string' || (typeof code === 'string' && (/^E[A-Z0-9_]+$/.test(code) || CERTIFICATE_CODE.test(code)));
}

/** Stands for an arrow that came in the data of a message, which marks no remedy: a code point Unicode reserves to say nothing. */
const TYPED_ARROW = '\uFDD0';

/** The head of a rendered message, and the lines it marks with «→». */
function split(text: string): { head: string; remedies: string[] } {
  const head: string[] = [];
  const remedies: string[] = [];
  for (const line of text.split('\n')) {
    const arrow = /^\s*→\s?(.*)$/.exec(line);
    if (arrow) remedies.push(arrow[1].trim());
    else head.push(line);
  }
  return { head: head.join('\n').trim(), remedies };
}

/** The envelope of one failure. Pure: it writes nothing. */
export function errorEnvelope(err: unknown, exitCode: number, told: ToldError = {}): ErrorEnvelope {
  let key: string | null = null;
  let params: MessageParams = {};
  let text: string;
  let internal = false;
  if (told.message !== undefined) {
    text = told.message;
  } else if (err instanceof CliError) {
    key = err.key ?? null;
    params = err.params;
    text = err.localized(undefined, (data) => data.replaceAll('→', TYPED_ARROW));
  } else if (isServiceError(err)) {
    key = err.messageKey?.key ?? null;
    params = { ...(err.messageKey?.params ?? {}) };
    text = err.localized();
  } else if (isInternal(err)) {
    key = 'cli.error.internal';
    text = t('cli.error.internal');
    internal = true;
  } else {
    text = err instanceof Error ? err.message : String(err);
  }
  const { head, remedies } = split(text);
  if (told.remedy) remedies.push(told.remedy);
  else if (internal) remedies.push(t('cli.error.internal_remedy'));
  return {
    schema: `${ERROR_SCHEMA_NAME}/${ERROR_SCHEMA_VERSION}`,
    exit_code: exitCode,
    key,
    params,
    message: head.replaceAll(TYPED_ARROW, '→'),
    remedy: remedies.length > 0 ? remedies.join('\n').replaceAll(TYPED_ARROW, '→') : null,
  };
}

/** The envelope as one line on stderr: the only write of this module. */
export function writeErrorEnvelope(
  err: unknown,
  exitCode: number,
  told: ToldError = {},
  out: Pick<NodeJS.WritableStream, 'write'> = process.stderr
): void {
  out.write(`${printableJson(JSON.stringify(errorEnvelope(err, exitCode, told)))}\n`);
}
