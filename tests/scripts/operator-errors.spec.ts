import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { format } from 'node:util';
import pg from 'pg';
import { logOperatorError } from '../../src/utils/safe-error-log.js';

// ============================================================
// MNE-001-1143 (#1345): what a person runs by hand (scripts/, migrate, seed)
// does not print the row a Postgres error quotes. Synthetic data only.
// ============================================================

const ROOT = path.resolve(__dirname, '../..');
const RFC = 'ZZZZ991143ZZ9';
const argv = process.argv;

const rowError = (): Error => Object.assign(
  new pg.DatabaseError('new row for relation "t" violates check constraint "t_check"', 60, 'error'),
  { severity: 'ERROR', code: '23514', table: 't', constraint: 't_check', detail: `Failing row contains (${RFC}).` },
);

function written(act: () => void): string {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  act();
  return spy.mock.calls.map((c) => format(...(c as unknown[]))).join('\n');
}

afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

describe('logOperatorError', () => {
  it('keeps the row out, also when the error is the cause of another, and names the flag', () => {
    for (const err of [rowError(), new Error('wrapped', { cause: rowError() })]) {
      const out = written(() => logOperatorError(err, 'Seed failed:'));
      expect(out).toMatch(/^Seed failed:/);
      expect(out).toContain('t_check');
      expect(out).not.toContain(RFC);
      expect(out).toContain('--show-row');
      vi.restoreAllMocks();
    }
  });

  it('prints the error whole with --show-row', () => {
    process.argv = [...argv, '--show-row'];
    expect(written(() => logOperatorError(rowError()))).toContain(RFC);
  });

  it('says nothing about a row when the error is not from Postgres', () => {
    const out = written(() => logOperatorError(new Error('no such file')));
    expect(out).toContain('no such file');
    expect(out).not.toContain('--show-row');
  });
});

describe('scripts/ and src/database/', () => {
  it('no caught error is handed whole to console.error', () => {
    const dirs = ['scripts', 'src/database'];
    const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.ts')).map((f) => `${d}/${f}`));
    expect(files.length).toBeGreaterThan(30);
    // A bare identifier as the last argument, named as the errors of this repo are.
    const whole = /console\.(?:error|warn|log)\((?:[^;]*,\s*)?(?:e|\w*(?:err|error|Err|Error))\s*\);/g;
    const found = files.flatMap((f) =>
      [...fs.readFileSync(path.join(ROOT, f), 'utf8').matchAll(whole)].map((m) => `${f}: ${m[0]}`));
    expect(found).toEqual([]);
  });
});
