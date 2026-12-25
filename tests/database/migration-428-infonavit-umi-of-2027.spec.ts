import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-1237 · Migration 428 loads the UMI of 2027 with the value of the
// close of 2024, because the law froze the installment of a credit in «veces»
// (Ley del INFONAVIT, art. 44 and the eleventh transitory article of the decree
// of DOF 21-02-2025). One row, INSERT only, and its note says that it is a
// reading of the law and that a value the INFONAVIT publishes rules.
// ============================================================

const migration = (file: string): string =>
  readFileSync(join(process.cwd(), 'src/database/migrations', file), 'utf8')
    .split('\n').filter((l) => !l.startsWith('--')).join('\n').replace(/\s+/g, ' ');
const body = migration('428_the_infonavit_umi_of_2027_keeps_the_close_of_2024.sql');

/** The UMI a migration loads from a day: the value of its row, or undefined. */
const umiFrom = (sql: string, day: string): string | undefined =>
  new RegExp(`\\('MX', 'infonavit\\.umi_daily', '${day}', '([0-9.]+)', 'MXN'`).exec(sql)?.[1];

describe('migration 428 · the UMI of 2027 of the INFONAVIT credit in «veces»', () => {
  it('loads one row, 2027-01-01, with the 2024 value of migration 378', () => {
    const rows = [...body.matchAll(/\('MX', '([a-z_.]+)', '(\d{4}-\d{2}-\d{2})'/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(rows).toEqual(['infonavit.umi_daily 2027-01-01']);
    expect(umiFrom(body, '2027-01-01')).toBe('100.8100');
    expect(umiFrom(body, '2027-01-01')).toBe(
      umiFrom(migration('378_the_infonavit_umi_comes_from_the_imss_sua_table.sql'), '2024-01-01')
    );
  });

  it('its source is the law, quoted, and its note states the limits', () => {
    expect(body).toContain("'https://www.diputados.gob.mx/LeyesBiblio/pdf/LIFNVT.pdf'");
    for (const needle of [
      'Not a published figure',
      'al monto correspondiente al cierre del ejercicio 2024',
      'una actualización equivalente al cero por ciento',
      'DOF 21-02-2025',
      'the owner\'\'s decision of 2026-12-25',
      'its own portal, where it announces the value of each year, could not be read',
      'one the INFONAVIT publishes rules',
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  it('only inserts, and a base that already holds the row keeps it', () => {
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/);
  });
});
