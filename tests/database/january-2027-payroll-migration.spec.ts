import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LEGAL_PARAMETERS_SEED } from '../../src/services/jurisdiction/legal-parameters-seed.js';

// ============================================================
// MNE-001-637 (#953) · The migration that opens January 2027 and the seed of
// `legal_parameters` load the same two minimum-wage rows, word for word, so a
// migrated base and a seeded one agree. What the migration loads in a base is
// held by tests/integration/mne-001-637-january-2027-payroll.int.spec.ts.
// ============================================================

const DIR = join(process.cwd(), 'src/database/migrations');

/** Found by its name, not its number: the number can change at merge time. */
const sql = (): string => {
  const [file] = readdirSync(DIR).filter((f) => f.endsWith('_the_mexican_payroll_of_january_2027.sql'));
  return readFileSync(join(DIR, file), 'utf8');
};

describe('the January 2027 payroll migration', () => {
  it.each([
    ['minimum_wage.daily_general', '348.1200'],
    ['minimum_wage.daily_border_zone', '462.9100'],
  ])('loads the same 2027 %s row as the seed', (key, value) => {
    const row = LEGAL_PARAMETERS_SEED.find((p) => p.key === key && p.effectiveFrom === '2027-01-01');
    expect(row).toMatchObject({
      jurisdiction: 'MX', value, unit: 'MXN',
      sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5808309&fecha=21/12/2026',
    });
    const quoted = [row?.jurisdiction, row?.key, row?.effectiveFrom, row?.value, row?.unit, row?.sourceUrl, row?.sourceNote]
      .map((v) => `'${String(v).replace(/'/g, "''")}'`);
    expect(sql().replace(/\s+/g, ' ')).toContain(`(${quoted.join(', ')})`);
  });

  it('only inserts: no UPDATE, DELETE or DDL', () => {
    // Without the comments and the texts: a source note says «the last update».
    const statements = sql().replace(/--.*$/gm, '').replace(/'(?:[^']|'')*'/g, '');
    expect(statements.match(/INSERT INTO \w+/g)).toEqual([
      'INSERT INTO tax_parameters', 'INSERT INTO tax_tables', 'INSERT INTO legal_parameters',
    ]);
    expect(statements).not.toMatch(/\b(UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE)\b/i);
  });
});
