import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-925 part 2 · Migration 360 loads the INFONAVIT damage insurance and
// the 20 % ceiling of the minimum-wage worker's discount, each quoted from its
// official text, INSERT only.
// Hand figures: 15.00 a bimester since the 1st bimester of 2006 (IMSS, SUA
// manual «Pago Global» and SUA FAQ); 20 % since 2012-02-11 (RIPAED art. 47,
// DOF 10-02-2012, in force the next day; LFT art. 97 fr. III).
// ============================================================

const FILE = 'src/database/migrations/360_the_infonavit_damage_insurance_and_the_minimum_wage_ceiling_come_from_the_law.sql';
const sql = (): string => readFileSync(join(process.cwd(), FILE), 'utf8');
const SUA_MANUAL = 'https://www.imss.gob.mx/sites/all/statics/sua/pdf/19_pago_global.pdf';
const RIPAED = 'https://dof.gob.mx/nota_detalle.php?codigo=5233352&fecha=10/02/2012';

describe('migration 360 · INFONAVIT damage insurance and minimum-wage ceiling', () => {
  it.each([
    ['infonavit.damage_insurance_per_bimester', '2006-01-01', '15.0000', 'MXN', SUA_MANUAL],
    ['infonavit.minimum_wage_discount_ceiling', '2012-02-11', '0.2000', 'rate', RIPAED],
  ])('loads %s from %s: %s %s', (key, from, value, unit, url) => {
    const flat = sql().replace(/\s+/g, ' ');
    expect(flat).toContain(`('MX', '${key}', '${from}', '${value}', '${unit}', '${url}',`);
  });

  it('quotes what it read, with the reading date', () => {
    const flat = sql().replace(/\s+/g, ' ');
    expect(flat).toContain('El importe a pagar por parte del trabajador es un importe fijo bimestral');
    expect(flat).toContain('Al realizar el cálculo de periodos bimestrales aparece un cobro de $15.00');
    expect(flat).toContain('el descuento para la amortización de su crédito no deberá ser superior al veinte por ciento del mismo');
    expect(flat).toContain('no podrán exceder el 20 por ciento del salario para préstamos');
    expect(flat).toContain('Read on 2026-12-02');
  });

  it('only inserts, and a base that already holds a row keeps it', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
    expect(body.match(/\('MX', 'infonavit\.[a-z_]+'/g)).toHaveLength(2);
  });

  it('loads no UMI: its value is published only by the Institute, whose site could not be read', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).not.toMatch(/umi/i);
  });
});
