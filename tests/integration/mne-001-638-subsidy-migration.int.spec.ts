import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';

import { clientePropio } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-638 (#953) · What the migration that loads the employment subsidy of 2027
// does to a base that already holds one of its rows. Each test puts in a transaction
// the rows that base held, runs the file's own statements, reads, and rolls back.
//
// The decree is loaded whole or not at all: with the rate of 2026 on 1 January 2027 and
// the new cap, a fortnight of 6,000.00 withheld 211.41, which no text gives; the decree
// gives 162.14.
// ============================================================

const DIR = join(process.cwd(), 'src/database/migrations');
/** Found by its name: its number can change at merge time. */
const FILE = (): string => readFileSync(
  join(DIR, readdirSync(DIR).filter((f) => f.endsWith('_the_employment_subsidy_of_2027.sql'))[0]), 'utf8'
);
const RATE = 'employment_subsidy.uma_monthly_rate';
const CAP = 'employment_subsidy.monthly_income_cap';
const FIRM = 'https://example.invalid/mne-001-638-row-of-the-firm';
const DECREE = [`${CAP} 2027-01-01 12699.3900 MXN`, `${RATE} 2027-01-01 0.1782 rate`, `${RATE} 2027-02-01 0.1713 rate`];

let db: pg.Client;

const insert = (key: string, from: string, value: string | null, unit: string) =>
  db.query(
    `INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note, created_by)
     VALUES ('MX', $1, $2, $3, $4, $5, 'MNE-001-638 test row', $6)`, [key, from, value, unit, FIRM, randomUUID()]
  );

/** The rows of both keys from 2027 on, as `key date value unit`. */
const rows = async (): Promise<string[]> =>
  (await db.query<{ row: string }>(
    `SELECT concat_ws(' ', key, effective_from::text, coalesce(value, 'NULL'), unit) AS row FROM legal_parameters
      WHERE jurisdiction = 'MX' AND key IN ($1, $2) AND effective_from >= '2027-01-01' ORDER BY key COLLATE "C", effective_from`, [RATE, CAP]
  )).rows.map((r) => r.row);

/** Runs the file inside a savepoint, so what it left can be read after it stops. */
async function stopsWith(): Promise<string> {
  await db.query('SAVEPOINT file');
  const said = await db.query(FILE()).then(() => 'it did not stop', (e: Error) => e.message);
  await db.query('ROLLBACK TO SAVEPOINT file');
  return said;
}

beforeAll(async () => { db = await clientePropio(); });
afterAll(async () => { await db.end(); });
beforeEach(async () => {
  await db.query('BEGIN');
  await db.query(`DELETE FROM legal_parameters WHERE key IN ($1, $2) AND effective_from >= '2027-01-01'`, [RATE, CAP]);
});
afterEach(async () => { await db.query('ROLLBACK'); });

describe('the migration that loads the employment subsidy of 2027', () => {
  it('over a base with none of its rows, loads the three', async () => {
    await db.query(FILE());
    expect(await rows()).toEqual(DECREE);
  });

  it('a row that already states the figure of the decree stays, written its own way, and the others are loaded', async () => {
    await insert(RATE, '2027-01-01', '0.17820', 'rate');
    await insert(CAP, '2027-01-01', '12699.39', 'MXN');
    await db.query(FILE());
    expect(await rows()).toEqual([`${CAP} 2027-01-01 12699.39 MXN`, `${RATE} 2027-01-01 0.17820 rate`, DECREE[2]]);
    const { rowCount } = await db.query('SELECT 1 FROM legal_parameters WHERE source_url = $1 AND created_by IS NOT NULL', [FIRM]);
    expect(rowCount).toBe(2);
  });

  it.each([
    ['the rate of 2026 on 1 January', RATE, '2027-01-01', '0.1502', 'rate', 'states another figure, and the decree says 0.1782 rate'],
    ['the rate of January kept in February', RATE, '2027-02-01', '0.1782', 'rate', 'states another figure, and the decree says 0.1713 rate'],
    ['the cap of 2026', CAP, '2027-01-01', '11492.66', 'MXN', 'states another figure, and the decree says 12699.3900 MXN'],
    ['the right figure in another unit', RATE, '2027-01-01', '0.1782', 'percent', 'states another unit, and the decree says 0.1782 rate'],
    ['a percentage', RATE, '2027-01-01', '17.82', 'percent', 'states another unit, and the decree says 0.1782 rate'],
    ['the rate of 2026 in the middle of January', RATE, '2027-01-15', '0.1502', 'rate', 'states another figure, and the decree says 0.1782 rate'],
    ['the cap of 2026 in the middle of January', CAP, '2027-01-15', '11492.66', 'MXN', 'states another figure, and the decree says 12699.3900 MXN'],
    ['the rate of January past its month', RATE, '2027-02-15', '0.1782', 'rate', 'states another figure, and the decree says 0.1713 rate'],
    ['the last day of the year', CAP, '2027-12-31', '11492.66', 'MXN', 'states another figure, and the decree says 12699.3900 MXN'],
    ['a repeal', RATE, '2027-01-01', null, 'rate', 'states no figure, and the decree says 0.1782 rate'],
    ['a text that is no number', CAP, '2027-01-01', '12,699.39', 'MXN', 'states another figure, and the decree says 12699.3900 MXN'],
  ])('%s: it stops, names the row but nothing of what it holds, and loads nothing', async (_what, key, from, value, unit, said) => {
    await insert(key, from, value, unit);
    const before = await rows();
    const message = await stopsWith();
    expect(message).toContain(`${key} from ${from} ${said}`);
    for (const typed of [FIRM, 'example.invalid', 'test row', '11492.66', '0.1502', '17.82 ', 'percent']) expect(message).not.toContain(typed);
    expect(message).toContain('Nothing was changed.');
    expect(message).toContain('docs/RUNBOOK.md');
    expect(await rows()).toEqual(before);
  });

  it('a row in the middle of a month that states what the decree gives that day stays, and one of 2028 is not its matter', async () => {
    await insert(RATE, '2027-01-15', '0.1782', 'rate');
    await insert(RATE, '2027-02-15', '0.17130', 'rate');
    await insert(CAP, '2027-01-15', '12699.39', 'MXN');
    await insert(CAP, '2028-01-01', '13000.00', 'MXN');
    await db.query(FILE());
    expect(await rows()).toEqual([
      DECREE[0], `${CAP} 2027-01-15 12699.39 MXN`, `${CAP} 2028-01-01 13000.00 MXN`,
      DECREE[1], `${RATE} 2027-01-15 0.1782 rate`, DECREE[2], `${RATE} 2027-02-15 0.17130 rate`,
    ]);
  });

  it('two wrong rows are both named, and corrected as docs/RUNBOOK.md says the file loads the rest', async () => {
    await insert(RATE, '2027-01-01', '0.1502', 'rate');
    await insert(CAP, '2027-01-01', '11492.66', 'MXN');
    expect(await stopsWith()).toMatch(new RegExp(`${CAP} from 2027-01-01 .*; ${RATE} from 2027-01-01 `));
    await db.query(`UPDATE legal_parameters SET value = '0.1782' WHERE key = $1 AND effective_from = '2027-01-01'`, [RATE]);
    await db.query(`UPDATE legal_parameters SET value = '12699.3900' WHERE key = $1 AND effective_from = '2027-01-01'`, [CAP]);
    await db.query(FILE());
    expect(await rows()).toEqual(DECREE);
  });
});
