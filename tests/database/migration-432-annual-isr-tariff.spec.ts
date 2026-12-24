import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-934 (#1402), part 1 · the migration loads the 2026 annual tariff of
// LISR art. 152 as Anexo 8 of the RMF 2026 prints it (DOF 28-12-2025, heading
// II), and the income limit of art. 97 b). The figures below were copied from
// the annex, in its own notation, apart from the ones in the migration.
// ============================================================

const ANNEX = `
0.01|10,135.11|0|1.92
10,135.12|86,022.11|194.59|6.40
86,022.12|151,176.19|5,051.37|10.88
151,176.20|175,735.66|12,140.13|16.00
175,735.67|210,403.69|16,069.64|17.92
210,403.70|424,353.97|22,282.14|21.36
424,353.98|668,840.14|67,981.92|23.52
668,840.15|1,276,925.98|125,485.07|30.00
1,276,925.99|1,702,567.97|307,910.81|32.00
1,702,567.98|5,107,703.92|444,116.23|34.00
5,107,703.93|En adelante|1,601,862.46|35.00`;

const dir = join(process.cwd(), 'src/database/migrations');
const file = readdirSync(dir).find((n) => n.endsWith('_the_annual_isr_of_a_worker_has_its_tariff_and_its_limit.sql'));
const sql = readFileSync(join(dir, file ?? 'missing.sql'), 'utf8');

type Row = [low: number, high: number | null, fixed: number, percent: number];
const printed = ANNEX.trim().split('\n').map((l): Row => {
  const [low, high, fixed, percent] = l.replace(/,/g, '').split('|').map(Number);
  return [low, Number.isNaN(high) ? null : high, fixed, percent];
});
const loaded = [...sql.matchAll(/^ +\( ?(\d+), +([\d.]+)(?:::numeric)?, +([\d.]+|NULL)(?:::numeric)?, +([\d.]+)(?:::numeric)?, +([\d.]+)(?:::numeric)?\)/gm)]
  .map((m): Row => [Number(m[2]), m[3] === 'NULL' ? null : Number(m[3]), Number(m[5]), Number((Number(m[4]) * 100).toFixed(2))]);

describe('the 2026 annual tariff', () => {
  it('is the one of the annex, bracket by bracket', () => {
    expect(loaded).toHaveLength(11);
    expect(loaded).toEqual(printed);
  });

  it('is in force in 2026 only, and names where it was read', () => {
    expect(sql).toContain("DATE '2026-01-01', DATE '2026-12-31'");
    expect(sql).toContain("'https://dof.gob.mx/nota_detalle.php?codigo=5777219&fecha=28/12/2025'");
  });
});

describe('the income limit of LISR art. 97 b)', () => {
  it('is 400,000 MXN from the first day of the law, quoting it', () => {
    expect(sql).toContain("('MX', 'income_tax.annual_calculation.income_limit', '2014-01-01', '400000.0000', 'MXN',");
    expect(sql).toContain('que excedan de $400,000.00.»');
  });
});
