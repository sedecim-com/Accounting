import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';

import { clientePropio } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-1388 (#1820) · What the migration that extends the border decrees to
// 2027-12-31 does to a base that already exists. Each test puts in a transaction the
// rows that base held, runs the file's own statements, reads, and rolls back.
//
// It removes the two repeals of 2027-01-01 that 376 loaded and no other row: a row
// somebody else put on that date stays and keeps deciding from its day.
// ============================================================

const DIR = join(process.cwd(), 'src/database/migrations');
/** Found by its name: its number can change at merge time. */
const FILE = (): string => readFileSync(
  join(DIR, readdirSync(DIR).filter((f) => f.endsWith('_the_border_region_rate_runs_to_the_end_of_2027.sql'))[0]), 'utf8'
);
const DOF_2025 = 'https://dof.gob.mx/nota_detalle.php?codigo=5777697&fecha=31/12/2025';
const DOF_2026 = 'https://dof.gob.mx/nota_detalle.php?codigo=5809123&fecha=28/12/2026';
const FIRM = 'https://example.invalid/mne-001-1388-row-of-the-firm';
const NORTH = 'vat.border_rate.northern';
const SOUTH = 'vat.border_rate.southern';

let db: pg.Client;

const insert = (key: string, from: string, value: string | null, url: string) =>
  db.query(
    `INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
     VALUES ('MX', $1, $2, $3, 'rate', $4, 'MNE-001-1388 test row')`, [key, from, value, url]
  );

/** The rows of a key from 2027 on, as `date value source`. */
const from2027 = async (key: string): Promise<string[]> =>
  (await db.query<{ row: string }>(
    `SELECT concat_ws(' ', effective_from::text, coalesce(value, 'NULL'), source_url) AS row
       FROM legal_parameters WHERE jurisdiction = 'MX' AND key = $1 AND effective_from >= '2027-01-01' ORDER BY effective_from`, [key]
  )).rows.map((r) => r.row);

/** Every other row of the table: the file must leave it as it was. */
const others = async (): Promise<string> =>
  (await db.query<{ md5: string }>(
    `SELECT md5(string_agg(p::text, '|' ORDER BY p::text)) AS md5 FROM legal_parameters p
      WHERE NOT (key IN ($1, $2) AND effective_from >= '2027-01-01')`, [NORTH, SOUTH]
  )).rows[0].md5;

beforeAll(async () => { db = await clientePropio(); });
afterAll(async () => { await db.end(); });
beforeEach(async () => {
  await db.query('BEGIN');
  await db.query(`DELETE FROM legal_parameters WHERE key IN ($1, $2) AND effective_from >= '2027-01-01'`, [NORTH, SOUTH]);
});
afterEach(async () => { await db.query('ROLLBACK'); });

describe('the migration that extends the border decrees to the end of 2027', () => {
  it('over the rows of 376, each end moves from 2027-01-01 to 2028-01-01 and nothing else changes', async () => {
    for (const key of [NORTH, SOUTH]) await insert(key, '2027-01-01', null, DOF_2025);
    const before = await others();
    await db.query(FILE());
    expect(await from2027(NORTH)).toEqual([`2028-01-01 NULL ${DOF_2026}`]);
    expect(await from2027(SOUTH)).toEqual([`2028-01-01 NULL ${DOF_2026}`]);
    expect(await others()).toBe(before);
  });

  it('a row of 2027-01-01 that 376 did not load stays: a rate, or a repeal with another source', async () => {
    await insert(NORTH, '2027-01-01', '0.0800', FIRM);
    await insert(SOUTH, '2027-01-01', null, FIRM);
    await db.query(FILE());
    expect(await from2027(NORTH)).toEqual([`2027-01-01 0.0800 ${FIRM}`, `2028-01-01 NULL ${DOF_2026}`]);
    expect(await from2027(SOUTH)).toEqual([`2027-01-01 NULL ${FIRM}`, `2028-01-01 NULL ${DOF_2026}`]);
  });

  it('a rate with the source of 376 is not its repeal and stays too', async () => {
    await insert(NORTH, '2027-01-01', '0.0800', DOF_2025);
    await db.query(FILE());
    expect(await from2027(NORTH)).toEqual([`2027-01-01 0.0800 ${DOF_2025}`, `2028-01-01 NULL ${DOF_2026}`]);
  });

  it('a row of 2028-01-01 the base already holds is kept as it is', async () => {
    await insert(NORTH, '2027-01-01', null, DOF_2025);
    await insert(NORTH, '2028-01-01', '0.0800', FIRM);
    await db.query(FILE());
    expect(await from2027(NORTH)).toEqual([`2028-01-01 0.0800 ${FIRM}`]);
  });
});
