import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// #1515 · Migration 378 loads the 2027 STANDARD and Form W-4 Step 2 checkbox schedules
// of Pub 15-T (2027) into tax_tables, the 2027 rows of Worksheet 1A lines 1g and 1k,
// and the 2027 Social Security wage base of the draft Pub 15 (2027).
//
// The rows below are typed a second time from Pub 15-T (2027), page 11 (columns A, B,
// C, D of each half), not copied from the migration.
// ============================================================

const sql = (): string =>
  readFileSync(
    join(process.cwd(), 'src/database/migrations/378_the_2027_fit_tables_and_social_security_wage_base_come_from_the_irs.sql'),
    'utf8'
  );
const flat = (): string => sql().replace(/[ \t]+/g, ' ');

/** [tax type, filing status, order, at least, but less than, tentative amount, percentage]. */
type Row = [string, string, number, number, number | null, string, string];

const STANDARD_2027: Row[] = [
  ['fit', 'married_jointly', 1, 0, 20300, '0.00', '0.00'],
  ['fit', 'married_jointly', 2, 20300, 45900, '0.00', '0.10'],
  ['fit', 'married_jointly', 3, 45900, 124350, '2560.00', '0.12'],
  ['fit', 'married_jointly', 4, 124350, 238550, '11974.00', '0.22'],
  ['fit', 'married_jointly', 5, 238550, 436950, '37098.00', '0.24'],
  ['fit', 'married_jointly', 6, 436950, 549400, '84714.00', '0.32'],
  ['fit', 'married_jointly', 7, 549400, 813950, '120698.00', '0.35'],
  ['fit', 'married_jointly', 8, 813950, null, '213290.50', '0.37'],
  ['fit', 'single', 1, 0, 8000, '0.00', '0.00'],
  ['fit', 'single', 2, 8000, 20800, '0.00', '0.10'],
  ['fit', 'single', 3, 20800, 60025, '1280.00', '0.12'],
  ['fit', 'single', 4, 60025, 117125, '5987.00', '0.22'],
  ['fit', 'single', 5, 117125, 216325, '18549.00', '0.24'],
  ['fit', 'single', 6, 216325, 272550, '42357.00', '0.32'],
  ['fit', 'single', 7, 272550, 669375, '60349.00', '0.35'],
  ['fit', 'single', 8, 669375, null, '199237.75', '0.37'],
  ['fit', 'head_of_household', 1, 0, 16325, '0.00', '0.00'],
  ['fit', 'head_of_household', 2, 16325, 34575, '0.00', '0.10'],
  ['fit', 'head_of_household', 3, 34575, 85975, '1825.00', '0.12'],
  ['fit', 'head_of_household', 4, 85975, 125425, '7993.00', '0.22'],
  ['fit', 'head_of_household', 5, 125425, 224625, '16672.00', '0.24'],
  ['fit', 'head_of_household', 6, 224625, 280875, '40480.00', '0.32'],
  ['fit', 'head_of_household', 7, 280875, 677675, '58480.00', '0.35'],
  ['fit', 'head_of_household', 8, 677675, null, '197360.00', '0.37'],
];

const CHECKBOX_2027: Row[] = [
  ['fit_w4_step2_checkbox', 'married_jointly', 1, 0, 16600, '0.00', '0.00'],
  ['fit_w4_step2_checkbox', 'married_jointly', 2, 16600, 29400, '0.00', '0.10'],
  ['fit_w4_step2_checkbox', 'married_jointly', 3, 29400, 68625, '1280.00', '0.12'],
  ['fit_w4_step2_checkbox', 'married_jointly', 4, 68625, 125725, '5987.00', '0.22'],
  ['fit_w4_step2_checkbox', 'married_jointly', 5, 125725, 224925, '18549.00', '0.24'],
  ['fit_w4_step2_checkbox', 'married_jointly', 6, 224925, 281150, '42357.00', '0.32'],
  ['fit_w4_step2_checkbox', 'married_jointly', 7, 281150, 413425, '60349.00', '0.35'],
  ['fit_w4_step2_checkbox', 'married_jointly', 8, 413425, null, '106645.25', '0.37'],
  ['fit_w4_step2_checkbox', 'single', 1, 0, 8300, '0.00', '0.00'],
  ['fit_w4_step2_checkbox', 'single', 2, 8300, 14700, '0.00', '0.10'],
  ['fit_w4_step2_checkbox', 'single', 3, 14700, 34313, '640.00', '0.12'],
  ['fit_w4_step2_checkbox', 'single', 4, 34313, 62863, '2993.50', '0.22'],
  ['fit_w4_step2_checkbox', 'single', 5, 62863, 112463, '9274.50', '0.24'],
  ['fit_w4_step2_checkbox', 'single', 6, 112463, 140575, '21178.50', '0.32'],
  ['fit_w4_step2_checkbox', 'single', 7, 140575, 338988, '30174.50', '0.35'],
  ['fit_w4_step2_checkbox', 'single', 8, 338988, null, '99618.88', '0.37'],
  ['fit_w4_step2_checkbox', 'head_of_household', 1, 0, 12463, '0.00', '0.00'],
  ['fit_w4_step2_checkbox', 'head_of_household', 2, 12463, 21588, '0.00', '0.10'],
  ['fit_w4_step2_checkbox', 'head_of_household', 3, 21588, 47288, '912.50', '0.12'],
  ['fit_w4_step2_checkbox', 'head_of_household', 4, 47288, 67013, '3996.50', '0.22'],
  ['fit_w4_step2_checkbox', 'head_of_household', 5, 67013, 116613, '8336.00', '0.24'],
  ['fit_w4_step2_checkbox', 'head_of_household', 6, 116613, 144738, '20240.00', '0.32'],
  ['fit_w4_step2_checkbox', 'head_of_household', 7, 144738, 343138, '29240.00', '0.35'],
  ['fit_w4_step2_checkbox', 'head_of_household', 8, 343138, null, '98680.00', '0.37'],
];

describe('migration 378 · the 2027 schedules of Pub 15-T', () => {
  it.each([...STANDARD_2027, ...CHECKBOX_2027])('%s %s bracket %i equals Pub 15-T (2027)', (type, fs, order, low, high, base, rate) => {
    const re = new RegExp(
      `\\('${type}', '${fs}', ${order}, ${low}, ${high ?? 'NULL'}, ${base.replace('.', '\\.')}, ${rate.replace('.', '\\.')}\\)`
    );
    expect(flat()).toMatch(re);
  });

  it('loads 48 rows, eight per schedule and filing status, and no married_separately', () => {
    for (const type of ['fit', 'fit_w4_step2_checkbox']) {
      for (const fs of ['married_jointly', 'single', 'head_of_household']) {
        expect(flat().match(new RegExp(`\\('${type}', '${fs}', \\d,`, 'g')), `${type} ${fs}`).toHaveLength(8);
      }
    }
    expect(sql()).not.toMatch(/'married_separately',/);
  });

  it('dates every row 2027-01-01 to 2027-12-31 and carries schedule and source in data', () => {
    expect(flat()).toContain("SELECT 'US-FEDERAL', b.tax_type, 2027, b.filing_status, 'annual', b.bracket_order,");
    expect(flat()).toContain("DATE '2027-01-01', DATE '2027-12-31'");
    expect(flat()).toContain("jsonb_build_object('schedule', s.schedule, 'source_url', 'https://www.irs.gov/pub/irs-pdf/p15t.pdf', 'source_note', s.note)");
    expect(flat()).toContain("('fit', 'standard',");
    expect(flat()).toContain("('fit_w4_step2_checkbox', 'step_2_checkbox',");
    expect(flat()).toContain(
      'STANDARD Withholding Rate Schedules: «Use these if the Form W-4 is from 2019 or earlier, or if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 is NOT checked.»'
    );
    expect(flat()).toContain(
      'Form W-4, Step 2, Checkbox, Withholding Rate Schedules: «Use these if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 IS checked.»'
    );
  });
});

describe('migration 378 · legal_parameters from 2027-01-01', () => {
  it.each([
    ['fit.w4_line_1g.married_jointly', '12900.0000', 'https://www.irs.gov/pub/irs-pdf/p15t.pdf'],
    ['fit.w4_line_1g.other', '8600.0000', 'https://www.irs.gov/pub/irs-pdf/p15t.pdf'],
    ['fit.w4_line_1k.allowance', '4300.0000', 'https://www.irs.gov/pub/irs-pdf/p15t.pdf'],
    ['ss.wage_base', '192300.0000', 'https://www.irs.gov/pub/irs-dft/p15--dft.pdf'],
  ])('%s is %s, from its source', (key, value, url) => {
    expect(flat()).toContain(`('US', '${key}', '2027-01-01', '${value}', 'USD',\n '${url}',`);
  });

  it('quotes the 2027 worksheet and the draft Pub 15 (2027), and says the wage base is a draft', () => {
    expect(flat()).toContain(
      'IRS Publication 15-T (2027), dated Dec 2, 2026, Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise»'
    );
    expect(flat()).toContain('Worksheet 1A, line 1k: «Multiply line 1j by $4,300»');
    expect(flat()).toContain('IRS Publication 15 (2027), early-release DRAFT dated Dec 8, 2026');
    expect(flat()).toContain('The social security wage base limit is $192,300.»');
  });

  it('is insert-only, and a base that already holds a row keeps it', () => {
    expect(sql()).not.toMatch(/^\s*(DELETE|UPDATE|DROP|ALTER|TRUNCATE)\b/im);
    expect(sql()).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(sql().match(/\('US', '[a-z0-9_.]+', '2027-01-01'/g)).toHaveLength(4);
  });
});
