import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LEGAL_PARAMETERS_SEED } from '../../src/services/jurisdiction/legal-parameters-seed.js';

// ============================================================
// MNE-001-638 (#953) · The migration that loads the employment subsidy of 2027
// and the seed of `legal_parameters` hold the same three rows, word for word,
// so a migrated base and a seeded one agree. What a paycheck does with them is
// held by tests/integration/mne-001-638-subsidy-of-2027.int.spec.ts.
// ============================================================

const DIR = join(process.cwd(), 'src/database/migrations');

/** Found by its name, not its number: the number can change at merge time. */
const sql = (): string => {
  const [file] = readdirSync(DIR).filter((f) => f.endsWith('_the_employment_subsidy_of_2027.sql'));
  return readFileSync(join(DIR, file), 'utf8');
};

const ROWS = [
  ['employment_subsidy.uma_monthly_rate', '2027-01-01', '0.1782', 'rate', '«por 17.82%, en sustitución del porcentaje de 17.13%»'],
  ['employment_subsidy.uma_monthly_rate', '2027-02-01', '0.1713', 'rate', '17.13 %'],
  ['employment_subsidy.monthly_income_cap', '2027-01-01', '12699.3900', 'MXN', '12,699.39'],
] as const;

describe('the migration of the employment subsidy of 2027', () => {
  it.each(ROWS)('loads the same %s row from %s as the seed', (key, from, value, unit, said) => {
    const row = LEGAL_PARAMETERS_SEED.find((p) => p.key === key && p.effectiveFrom === from);
    expect(row).toMatchObject({
      jurisdiction: 'MX', value, unit, sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5809124&fecha=28/12/2026',
    });
    expect(row?.sourceNote).toContain(said);
    expect(row?.sourceNote).toContain('Read on 2026-12-29');
    const quoted = [row?.jurisdiction, row?.key, row?.effectiveFrom, row?.value, row?.unit, row?.sourceUrl, row?.sourceNote]
      .map((v) => `'${String(v).replace(/'/g, "''")}'`);
    expect(sql().replace(/\s+/g, ' ')).toContain(`(${quoted.join(', ')})`);
  });

  it('only inserts, three rows, and keeps a row a base already holds', () => {
    const statements = sql().replace(/--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''").replace(/\s+/g, ' ');
    expect(statements.match(/INSERT INTO \w+/g)).toEqual(['INSERT INTO legal_parameters']);
    expect(statements.slice(statements.indexOf('INSERT INTO')).match(/\(''(?:, '')+\)/g)).toHaveLength(ROWS.length);
    expect(statements).toMatch(/ON CONFLICT \(jurisdiction, key, effective_from\) DO NOTHING;/);
    expect(statements).not.toMatch(/\b(UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE)\b/i);
  });
});
