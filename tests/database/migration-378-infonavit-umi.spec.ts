import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-925 part 3 · Migration 378 loads the UMI a credit in «veces» is
// converted with: the «Valor INFONAVIT» table (ValINF) of the IMSS's SUA 3.7.1,
// 100.81 a day from 2024-01-01, 2025-01-01 and 2026-01-01, INSERT only, and no
// row for 2027, which no authority had published (migration 428 loads it, by law).
// ============================================================

const FILE = 'src/database/migrations/378_the_infonavit_umi_comes_from_the_imss_sua_table.sql';
const sql = (): string => readFileSync(join(process.cwd(), FILE), 'utf8');
const body = (): string => sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
const SUA_371 = 'https://www.imss.gob.mx/sites/all/statics/pdf/sua/VersionSUA371.exe';

describe('migration 378 · the UMI of the INFONAVIT credit in «veces»', () => {
  it.each(['2024-01-01', '2025-01-01', '2026-01-01'])('loads infonavit.umi_daily from %s: 100.81 pesos a day', (from) => {
    const flat = body().replace(/\s+/g, ' ');
    expect(flat).toContain(`('MX', 'infonavit.umi_daily', '${from}', '100.8100', 'MXN', '${SUA_371}',`);
  });

  it('loads those three rows and no other: no 2027 value, nothing before 2024', () => {
    const rows = [...body().matchAll(/\('MX', '([a-z_.]+)', '(\d{4}-\d{2}-\d{2})'/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(rows).toEqual(['infonavit.umi_daily 2024-01-01', 'infonavit.umi_daily 2025-01-01', 'infonavit.umi_daily 2026-01-01']);
  });

  it('each source note states its limits: a data row of an IMSS program, with its version, hash and table', () => {
    const notes = body().replace(/\s+/g, ' ');
    for (const needle of [
      'SUA 3.7.1',
      'ed4f9fb7dab0226e22ac35e5ca98dcc30e3fdfe4185ed2ad0332d710d331ebeb',
      'ValINF',
      '«Valor INFONAVIT»',
      'valores emitidos por el INFONAVIT',
      '1A14-003-010',
      'not a published sentence',
    ]) {
      expect(notes.split(needle).length - 1, needle).toBe(3);
    }
  });

  it('only inserts, and a base that already holds a row keeps it', () => {
    expect(body()).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    // Case-sensitive: the notes speak of the decree's «0 % update», a word, not a statement.
    expect(body()).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/);
  });
});
