/**
 * SECURITY: an error as a log line that never carries what a row held
 * (MNE-001-1127, #91).
 *
 * Logging an error object whole prints every own field. A Postgres error
 * (node-postgres `DatabaseError`) carries `detail`, which for a CHECK or
 * NOT NULL violation is «Failing row contains (…)» with every column of the
 * row: for a Mexican employee, the RFC, the CURP and the NSS in clear. `where`
 * and `internalQuery` can quote the statement and its values too.
 *
 * So the line is built from an allowlist, never by spreading the error:
 *  - every error: `name`, `message`, `stack`, and `code` when it is a string;
 *  - a Postgres error also: `severity`, `constraint`, `table`, `column`,
 *    `schema`, `dataType`, `routine`. They name things, never values. Its
 *    message, and the first line of its stack, lose everything between the
 *    first and the last double quote: a data exception quotes the value
 *    («invalid input syntax for type numeric: "…"», «value "…" is out of
 *    range»), and a value may hold a quote itself. The identifiers that cut
 *    also takes are the fields above;
 *  - `cause` and the `errors` of an AggregateError, made safe the same way.
 *
 * NOTE: the message of an error that is not Postgres's stays as written. It is
 * the application's own text, and the stack it heads is what makes an
 * unhandled error debuggable; whatever it says, the log already said before.
 */

export interface SafeErrorLog {
  name: string;
  message: string;
  code?: string;
  severity?: string;
  constraint?: string;
  table?: string;
  column?: string;
  schema?: string;
  dataType?: string;
  routine?: string;
  stack?: string;
  cause?: SafeErrorLog;
  errors?: SafeErrorLog[];
}

const PG_FIELDS = ['severity', 'constraint', 'table', 'column', 'schema', 'dataType', 'routine'] as const;

/** A SQLSTATE is five digits or capitals, and only a server error has a `severity`. */
function isPgError(err: Error & Record<string, unknown>): boolean {
  return typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) && typeof err.severity === 'string';
}

/** Everything between the first and the last double quote, gone. */
function stripQuoted(message: string): string {
  return message.replace(/"[\s\S]*"/, '"…"');
}

const MAX_DEPTH = 3;

function build(err: unknown, depth: number, seen: Set<unknown>): SafeErrorLog {
  if (!(err instanceof Error)) {
    return { name: 'NonError', message: typeof err === 'string' ? err : typeof err };
  }
  seen.add(err);
  const fields = err as Error & Record<string, unknown>;
  const pgErr = isPgError(fields);
  const message = pgErr ? stripQuoted(err.message) : err.message;
  const out: SafeErrorLog = { name: err.name, message };
  if (typeof fields.code === 'string') out.code = fields.code;
  if (pgErr) {
    for (const k of PG_FIELDS) {
      if (typeof fields[k] === 'string') out[k] = fields[k];
    }
  }
  if (typeof err.stack === 'string') {
    // The frames follow the first line «name: message»; for Postgres that line is rebuilt.
    const at = err.stack.indexOf('\n    at ');
    out.stack = pgErr ? `${err.name}: ${message}${at < 0 ? '' : err.stack.slice(at)}` : err.stack;
  }
  if (depth < MAX_DEPTH) {
    const { cause } = fields;
    if (cause !== undefined && !seen.has(cause)) out.cause = build(cause, depth + 1, seen);
    if (err instanceof AggregateError) {
      out.errors = (err.errors as unknown[]).filter((e) => !seen.has(e)).map((e) => build(e, depth + 1, seen));
    }
  }
  return out;
}

/** The loggable form of any thrown value: see the header for what it keeps. */
export function safeErrorLog(err: unknown): SafeErrorLog {
  return build(err, 0, new Set());
}

/** Typed on a command a person runs by hand to see the row its error quotes. A flag, never a variable: a variable stays set. */
const SHOW_ROW = '--show-row';

/** Whether the error, its cause or one of its parts came from the database server. */
export const fromPostgres = (log: SafeErrorLog): boolean =>
  log.severity !== undefined || (log.cause !== undefined && fromPostgres(log.cause)) || (log.errors ?? []).some(fromPostgres);

/**
 * Prints the error that ended a script, `npm run migrate` or `npm run seed`
 * (MNE-001-1143): without the row, and saying how to ask for it. The whole
 * error is printed only to whoever typed `--show-row`.
 */
export function logOperatorError(err: unknown, ...prefix: string[]): void {
  if (process.argv.includes(SHOW_ROW)) {
    console.error(...prefix, err);
    return;
  }
  const safe = safeErrorLog(err);
  console.error(...prefix, safe);
  if (fromPostgres(safe)) {
    console.error(
      `What else the database said (its detail, its hint, the values) is not printed: it can quote a row, with personal data. ` +
      `To see it, run the same command again with ${SHOW_ROW}, where nobody else reads the output.`
    );
  }
}
