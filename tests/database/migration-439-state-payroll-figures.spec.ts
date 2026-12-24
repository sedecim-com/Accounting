import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-514 part 2 (#662) · Migration 439 loads the published state payroll figures of
// 2026 and 2027.
//
// Every figure below is typed a second time from the agencies' publications (EDD Method B
// Table 5 of 2026 and 2027, page 7; NYS-50-T-NYS of 1/26, pages 17 and 22, and of 1/27;
// DE 44 and the EDD rates page; NYS-45-I; the pages of the NY, IL, TX and FL agencies;
// IL-700-T of 2026 and 2027, page 3; EA-50 of 2026 and 2027), not copied from the migration.
// ============================================================

const sql = readFileSync(
  join(process.cwd(), 'src/database/migrations/439_the_state_payroll_figures_come_from_the_state_agencies.sql'),
  'utf8'
);
const flat = sql.replace(/[ \t]+/g, ' ');

/** [at least or over, tax on the floor, rate in percent]: a bracket ends where the next one starts. */
type Bracket = [number, string, string];

const PUBLISHED: Record<string, Bracket[]> = {
  "'US-CA', 2026": [
    [0, '0.00', '1.1'], [11079, '121.87', '2.2'], [26264, '455.94', '4.4'], [41452, '1124.21', '6.6'],
    [57542, '2186.15', '8.8'], [72724, '3522.17', '10.23'], [371479, '34084.81', '11.33'],
    [445771, '42502.09', '12.43'], [742953, '79441.81', '13.53'], [1000000, '114220.27', '14.63'],
  ],
  "'US-CA', 2027": [
    [0, '0.00', '1.1'], [11456, '126.02', '2.2'], [27157, '471.44', '4.4'], [42861, '1162.42', '6.6'],
    [59498, '2260.46', '8.8'], [75197, '3641.97', '10.23'], [384109, '35243.67', '11.33'],
    [460927, '43947.15', '12.43'], [768213, '82142.80', '13.53'], [1000000, '113503.58', '14.63'],
  ],
  "'US-NY', 2026": [
    [0, '0.00', '3.90'], [8500, '332.00', '4.40'], [11700, '472.00', '5.15'], [13900, '586.00', '5.40'],
    [80650, '4190.00', '5.90'], [96800, '5143.00', '7.03'], [107650, '5906.00', '7.53'], [157650, '9673.00', '6.40'],
    [215400, '13369.00', '11.44'], [265400, '19091.00', '7.35'],
    [1077550, '1077550 * 0.1045', '10.45'], [5000000, '5000000 * 0.1110', '11.10'], [25000000, '25000000 * 0.1170', '11.70'],
  ],
  "'US-NY', 2027": [
    [0, '0.00', '3.80'], [8500, '323.00', '4.30'], [11700, '461.00', '5.05'], [13900, '572.00', '5.30'],
    [80650, '4109.00', '5.80'], [96800, '5046.00', '6.94'], [107650, '5799.00', '7.44'], [157650, '9517.00', '6.30'],
    [215400, '13155.00', '11.87'], [265400, '19091.00', '7.35'],
    [1077550, '1077550 * 0.1045', '10.45'], [5000000, '5000000 * 0.1110', '11.10'], [25000000, '25000000 * 0.1170', '11.70'],
  ],
};

/** [key, year, value]: 22 rows. */
const FIGURES: Array<[string, number, string]> = [
  ['suta.wage_base.CA', 2026, '7000.0000'], ['suta.wage_base.CA', 2027, '7000.0000'],
  ['suta.new_employer_rate.CA', 2026, '0.0340'], ['suta.new_employer_rate.CA', 2027, '0.0340'],
  ['sdi.employee_rate.CA', 2026, '0.0130'], ['sdi.employee_rate.CA', 2027, '0.0140'],
  ['suta.wage_base.NY', 2026, '17600.0000'], ['suta.wage_base.NY', 2027, '18600.0000'],
  ['suta.new_employer_rate.NY', 2026, '0.0410'],
  ['sdi.employee_rate.NY', 2026, '0.0050'], ['sdi.employee_rate.NY', 2027, '0.0050'],
  ['sit.flat_rate.IL', 2026, '0.0495'], ['sit.flat_rate.IL', 2027, '0.0495'],
  ['sit.personal_exemption.IL', 2026, '2925.0000'], ['sit.personal_exemption.IL', 2027, '3025.0000'],
  ['suta.wage_base.IL', 2026, '14250.0000'], ['suta.wage_base.IL', 2027, '14592.0000'],
  ['suta.new_employer_rate.IL', 2026, '0.0335'],
  ['suta.wage_base.TX', 2026, '9000.0000'], ['suta.new_employer_rate.TX', 2026, '0.0270'],
  ['suta.wage_base.FL', 2026, '7000.0000'], ['suta.new_employer_rate.FL', 2026, '0.0270'],
];

describe('migration 439 · the withholding schedules', () => {
  it.each(Object.keys(PUBLISHED))('(%s) has the published brackets and no other', (table) => {
    const typed = PUBLISHED[table].map(([low, base, percent], i, all) =>
      `(${table}, ${i + 1}, ${low}, ${all[i + 1]?.[0] ?? 'NULL'}, ${(Number(percent) / 100).toFixed(4)}, ${base})`
    );
    expect(flat.match(new RegExp(`\\(${table}, \\d+, [^\\n]*?\\)(?=[,;]\\n)`, 'g'))).toEqual(typed);
  });
});

describe('migration 439 · legal_parameters', () => {
  it('loads the 22 published figures, each from 1 January of its year, and no other', () => {
    const loaded = [...flat.matchAll(/\('US', '([A-Za-z_.]+)', '(\d{4})-01-01', '([\d.]+)', '(?:rate|USD)',/g)]
      .map((m) => [m[1], Number(m[2]), m[3]].join(' '));
    expect(loaded.sort()).toEqual(FIGURES.map((x) => x.join(' ')).sort());
  });

  it('cites an https source of a state host and the day it was read, on every row', () => {
    const rows = sql.split(/\n(?= {2}\('US', ')/).slice(1);
    expect(rows).toHaveLength(22);
    for (const row of rows) {
      expect(row).toMatch(/https:\/\/(edd\.ca\.gov|www\.tax\.ny\.gov|dol\.ny\.gov|www\.nysenate\.gov|tax\.illinois\.gov|ides\.illinois\.gov|www\.twc\.texas\.gov|floridarevenue\.com)\//);
      expect(row).toContain('2026-12-24');
      expect(row).toMatch(/«.+»/);
    }
  });

  it('loads neither the Illinois nor the New York 2027 new employer rate, nor a 2027 figure of Texas or Florida', () => {
    expect(flat).not.toMatch(/'suta\.new_employer_rate\.(IL|NY|TX|FL)', '2027/);
    expect(flat).not.toMatch(/\.(TX|FL)', '2027/);
  });

  it('touches no stored row and no schema', () => {
    const code = sql.replace(/^--.*$/gm, '');
    expect(code).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b(?! DROP)(?<!ON COMMIT DROP)/i);
    expect(code).not.toMatch(/CREATE (?!TEMP TABLE)/i);
  });
});
