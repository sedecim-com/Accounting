import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-937 · Migration 375 loads the LISR art. 93 caps of the PTU (15 UMA a
// year), the Sunday premium (1 UMA per Sunday) and social welfare (7 UMA
// raised to the year, past which 1), from 2016-01-28, the date 094, 106, 164
// and 357 use. INSERT only, quoting the texts read.
// ============================================================

const sql = (): string =>
  readFileSync(
    join(process.cwd(), 'src/database/migrations/375_the_ptu_sunday_premium_and_social_welfare_caps_come_from_art_93.sql'),
    'utf8'
  );

describe('migration 375 · the PTU, Sunday premium and social welfare caps', () => {
  it('loads the four caps in UMA from 2016-01-28 with the LISR as their source', () => {
    const flat = sql().replace(/\s+/g, ' ');
    for (const [key, value] of [
      ['income_tax.exempt_cap.ptu_uma', '15.0000'],
      ['income_tax.exempt_cap.sunday_premium_uma_per_sunday', '1.0000'],
      ['income_tax.social_welfare.income_limit_annual_uma', '7.0000'],
      ['income_tax.exempt_cap.social_welfare_annual_uma', '1.0000'],
    ]) {
      expect(flat).toContain(`('MX', '${key}', '2016-01-28', '${value}', 'UMA', 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',`);
    }
  });

  it('quotes fraction XIV, the social-welfare paragraph and the decree', () => {
    const flat = sql().replace(/^-- ?/gm, '').replace(/\s+/g, ' ');
    expect(flat).toContain('hasta por el equivalente a 15 días de salario mínimo general del área geográfica del trabajador, por cada uno de los conceptos señalados');
    expect(flat).toContain('por cada domingo que se labore');
    expect(flat).toContain('siete veces el salario mínimo general del área geográfica del contribuyente, elevado al año');
    expect(flat).toContain('un monto hasta de un salario mínimo general del área geográfica del contribuyente, elevado al año');
    expect(flat).toContain('se entenderán referidas a la Unidad de Medida y Actualización');
    expect(flat).toContain('DOF 13-11-2026');
  });

  it('only inserts, once per key, and a base that already holds a row keeps it', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE)\b/i);
    expect(body.match(/^ {2}\('MX', /gm)).toHaveLength(4);
  });
});
