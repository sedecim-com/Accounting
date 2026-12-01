import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-328 · Migration 357 loads the separation exemption of LISR art. 93
// fr. XIII, 90 UMA per year of service from 2016-01-28, so that a base that
// only ran the migrations has every key with a reader in force (doctor's
// legal-parameters-in-force-today). INSERT only, quoting the two texts read.
// Hand figures: «noventa veces» = 90.0000; the desindexation decree was
// published in the DOF on 27-01-2016 and is in force «el día siguiente»,
// 2016-01-28, the date 094, 106 and 164 use.
// ============================================================

const sql = (): string =>
  readFileSync(
    join(process.cwd(), 'src/database/migrations/357_separation_payments_are_exempt_up_to_ninety_uma_a_year.sql'),
    'utf8'
  );

describe('migration 357 · the separation exemption cap', () => {
  it('loads 90 UMA from 2016-01-28 with the LISR as its source', () => {
    const flat = sql().replace(/\s+/g, ' ');
    expect(flat).toContain(
      "('MX', 'income_tax.exempt_cap.separation_uma_per_year_of_service', '2016-01-28', '90.0000', 'UMA', " +
        "'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',"
    );
  });

  it('quotes fraction XIII and the third transitory article of the decree', () => {
    const flat = sql().replace(/\s+/g, ' ');
    expect(flat).toContain('LISR art. 93 fr. XIII');
    expect(flat).toContain('hasta por el equivalente a noventa veces el salario mínimo general del área geográfica del contribuyente por cada año de servicio');
    expect(flat).toContain('Toda fracción de más de seis meses se considerará un año completo');
    expect(flat).toContain('DOF 27-01-2016');
    expect(flat).toContain('se entenderán referidas a la Unidad de Medida y Actualización');
    expect(flat).toContain('2026-12-01');
  });

  it('only inserts one row, and a base that already holds it keeps it', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
    expect(body.match(/'income_tax\.exempt_cap\.separation_uma_per_year_of_service'/g)).toHaveLength(1);
  });
});
