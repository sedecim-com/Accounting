import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-976 · Migration 362 loads the Form W-4 Step 2 Checkbox Withholding Rate
// Schedules of Pub 15-T 2024, 2025 and 2026 into tax_tables, and the Worksheet 1A
// amounts of lines 1g and 1k into legal_parameters.
//
// The 2026 rows below are typed a second time from the 2026 Pub 15-T, page 11,
// right-hand half (columns A, B, C, D), not copied from the migration.
// ============================================================

const sql = (): string =>
  readFileSync(
    join(process.cwd(), 'src/database/migrations/362_the_w4_line_1g_and_the_step_2_checkbox_tables_come_from_the_irs.sql'),
    'utf8'
  );
const flat = (): string => sql().replace(/[ \t]+/g, ' ');

/** [filing status, order, at least, but less than, tentative amount, percentage]. */
const CHECKBOX_2026: Array<[string, number, number, number | null, string, string]> = [
  ['married_jointly', 1, 0, 16100, '0.00', '0.00'],
  ['married_jointly', 2, 16100, 28500, '0.00', '0.10'],
  ['married_jointly', 3, 28500, 66500, '1240.00', '0.12'],
  ['married_jointly', 4, 66500, 121800, '5800.00', '0.22'],
  ['married_jointly', 5, 121800, 217875, '17966.00', '0.24'],
  ['married_jointly', 6, 217875, 272325, '41024.00', '0.32'],
  ['married_jointly', 7, 272325, 400450, '58448.00', '0.35'],
  ['married_jointly', 8, 400450, null, '103291.75', '0.37'],
  ['single', 1, 0, 8050, '0.00', '0.00'],
  ['single', 2, 8050, 14250, '0.00', '0.10'],
  ['single', 3, 14250, 33250, '620.00', '0.12'],
  ['single', 4, 33250, 60900, '2900.00', '0.22'],
  ['single', 5, 60900, 108938, '8983.00', '0.24'],
  ['single', 6, 108938, 136163, '20512.00', '0.32'],
  ['single', 7, 136163, 328350, '29224.00', '0.35'],
  ['single', 8, 328350, null, '96489.63', '0.37'],
  ['head_of_household', 1, 0, 12075, '0.00', '0.00'],
  ['head_of_household', 2, 12075, 20925, '0.00', '0.10'],
  ['head_of_household', 3, 20925, 45800, '885.00', '0.12'],
  ['head_of_household', 4, 45800, 64925, '3870.00', '0.22'],
  ['head_of_household', 5, 64925, 112950, '8077.50', '0.24'],
  ['head_of_household', 6, 112950, 140175, '19603.50', '0.32'],
  ['head_of_household', 7, 140175, 332375, '28315.50', '0.35'],
  ['head_of_household', 8, 332375, null, '95585.50', '0.37'],
];

describe('migration 362 · the Step 2 checkbox schedules', () => {
  it.each(CHECKBOX_2026)('2026 %s bracket %i equals Pub 15-T (2026)', (fs, order, low, high, base, rate) => {
    const re = new RegExp(
      `\\(2026, '${fs}', ${order}, ${low}, ${high ?? 'NULL'}, ${base.replace('.', '\\.')}, ${rate.replace('.', '\\.')}\\)`
    );
    expect(flat()).toMatch(re);
  });

  it('loads eight brackets per filing status for 2024, 2025 and 2026, each quoting its Pub 15-T', () => {
    for (const year of [2024, 2025, 2026]) {
      for (const fs of ['married_jointly', 'single', 'head_of_household']) {
        expect(flat().match(new RegExp(`\\(${year}, '${fs}', \\d,`, 'g')), `${year} ${fs}`).toHaveLength(8);
      }
      expect(flat()).toContain(`(${year}, 'https://www.irs.gov/pub/irs-prior/p15t--${year}.pdf',`);
      expect(flat()).toContain(`IRS Publication 15-T (${year}), section 1, «${year} Percentage Method Tables for Automated Payroll Systems`);
    }
    expect(sql()).not.toMatch(/\(\d{4}, 'married_separately'/);
    expect(flat()).toContain(
      'Form W-4, Step 2, Checkbox, Withholding Rate Schedules: «Use these if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 IS checked.»'
    );
  });

  it('inserts under its own tax type and deletes nothing', () => {
    expect(flat()).toContain("SELECT 'US-FEDERAL', 'fit_w4_step2_checkbox', b.tax_year, b.filing_status, 'annual', b.bracket_order,");
    expect(flat()).toContain("jsonb_build_object('schedule', 'step_2_checkbox', 'source_url', s.url, 'source_note', s.note)");
    expect(sql()).not.toMatch(/^\s*(DELETE|UPDATE|DROP|ALTER)\b/m);
  });
});

describe('migration 362 · lines 1g and 1k of Worksheet 1A', () => {
  it.each(['2024', '2025', '2026'])('loads the three amounts of %s from its own Pub 15-T, quoting the worksheet', (year) => {
    const url = `https://www.irs.gov/pub/irs-prior/p15t--${year}.pdf`;
    for (const [key, value] of [
      ['fit.w4_line_1g.married_jointly', '12900.0000'],
      ['fit.w4_line_1g.other', '8600.0000'],
      ['fit.w4_line_1k.allowance', '4300.0000'],
    ]) {
      expect(flat()).toContain(`('US', '${key}', '${year}-01-01', '${value}', 'USD',\n '${url}',`);
    }
    expect(flat()).toContain(
      `IRS Publication 15-T (${year}), Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise»`
    );
    expect(flat()).toContain(`IRS Publication 15-T (${year}), Worksheet 1A, lines 1j and 1k: «Enter the number of allowances claimed on the employee`);
  });

  it('a base that already holds one keeps it', () => {
    expect(sql()).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(sql().match(/\('US', 'fit\.w4_line_1[gk]\.[a-z_]+', '\d{4}-01-01'/g)).toHaveLength(9);
  });
});
