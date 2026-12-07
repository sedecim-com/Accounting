import { describe, it, expect } from 'vitest';
import { format } from 'node:util';
import pg from 'pg';
import { safeErrorLog } from '../../src/utils/safe-error-log.js';

// ============================================================
// MNE-001-1127 (#91): an error becomes a log line that never carries what a
// row held. Synthetic identifiers only, obviously fake.
// ============================================================

const RFC = 'ZZZZ991127ZZ9';
const CURP = 'ZZZZ991127HZZZZZ09';
const NSS = '00000011271';

/** A Postgres error as node-postgres builds it from the server's fields. */
function pgError(message: string, fields: Record<string, unknown>): Error {
  const err = new pg.DatabaseError(message, message.length, 'error');
  return Object.assign(err, { severity: 'ERROR', file: 'execMain.c', line: '2109' }, fields);
}

const printed = (value: unknown) => format('%o', value);

describe('safeErrorLog', () => {
  it('a row constraint keeps the code, constraint, table and schema; never detail, where or the row', () => {
    const err = pgError('new row for relation "employees" violates check constraint "employees_probe"', {
      code: '23514',
      detail: `Failing row contains (1, ${RFC}, ${CURP}, ${NSS}).`,
      where: `SQL statement "INSERT INTO employees VALUES ('${RFC}')"`,
      internalQuery: `SELECT '${CURP}'`,
      schema: 'public',
      table: 'employees',
      constraint: 'employees_probe',
      routine: 'ExecConstraints',
    });
    const log = safeErrorLog(err);
    expect(log).toMatchObject({
      name: 'error',
      code: '23514',
      constraint: 'employees_probe',
      table: 'employees',
      schema: 'public',
      routine: 'ExecConstraints',
    });
    expect(log).not.toHaveProperty('detail');
    expect(log).not.toHaveProperty('where');
    const text = printed(log);
    for (const v of [RFC, CURP, NSS, 'Failing row']) expect(text).not.toContain(v);
  });

  it('a value quoted in the message is cut, also from the first line of the stack', () => {
    const err = pgError(`invalid input syntax for type numeric: "${NSS}"`, { code: '22P02', routine: 'float8in_internal' });
    const log = safeErrorLog(err);
    expect(log.message).toBe('invalid input syntax for type numeric: "…"');
    expect(log.stack?.split('\n')[0]).toBe('error: invalid input syntax for type numeric: "…"');
    expect(printed(log)).not.toContain(NSS);
  });

  it('a value with a quote inside it is cut whole, and so is one written without a colon', () => {
    const inner = pgError(`invalid input value for enum status: "a"${RFC}"`, { code: '22P02' });
    expect(printed(safeErrorLog(inner))).not.toContain(RFC);
    const range = pgError(`value "${NSS}" is out of range for type integer`, { code: '22003' });
    expect(safeErrorLog(range).message).toBe('value "…" is out of range for type integer');
  });

  it('the column of a not-null violation is kept, since it names the field and not its value', () => {
    const err = pgError('null value in column "rfc" of relation "employees" violates not-null constraint', {
      code: '23502',
      column: 'rfc',
      table: 'employees',
      detail: `Failing row contains (${CURP}).`,
    });
    expect(safeErrorLog(err)).toMatchObject({ code: '23502', column: 'rfc', table: 'employees' });
    expect(printed(safeErrorLog(err))).not.toContain(CURP);
  });

  it('a Postgres error wrapped as the cause of another is made safe too', () => {
    const cause = pgError('duplicate key value violates unique constraint "uq"', {
      code: '23505',
      detail: `Key (rfc)=(${RFC}) already exists.`,
      constraint: 'uq',
    });
    const log = safeErrorLog(new Error('insert failed', { cause }));
    expect(log.cause).toMatchObject({ code: '23505', constraint: 'uq' });
    expect(printed(log)).not.toContain(RFC);
  });

  it('an application error keeps name, message, code and stack, and none of its other fields', () => {
    const err = Object.assign(new TypeError('boom'), { code: 'ECONNREFUSED', params: [RFC], detail: CURP });
    const log = safeErrorLog(err);
    expect(log.name).toBe('TypeError');
    expect(log.message).toBe('boom');
    expect(log.code).toBe('ECONNREFUSED');
    expect(log.stack).toContain('TypeError: boom');
    expect(Object.keys(log).sort()).toEqual(['code', 'message', 'name', 'stack']);
  });

  it('the errors of an AggregateError are each made safe', () => {
    const inner = pgError('x', { code: '23514', detail: `Failing row contains (${NSS}).` });
    const log = safeErrorLog(new AggregateError([inner, new Error('two')], 'many'));
    expect(log.errors).toHaveLength(2);
    expect(printed(log)).not.toContain(NSS);
  });

  it('a thrown value that is not an Error says only its type, or the string itself', () => {
    expect(safeErrorLog({ rfc: RFC })).toEqual({ name: 'NonError', message: 'object' });
    expect(safeErrorLog('plain')).toEqual({ name: 'NonError', message: 'plain' });
    expect(safeErrorLog(undefined)).toEqual({ name: 'NonError', message: 'undefined' });
  });

  it('a cycle of causes stops', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    (a as Error & { cause?: unknown }).cause = b;
    expect(() => printed(safeErrorLog(a))).not.toThrow();
  });
});
