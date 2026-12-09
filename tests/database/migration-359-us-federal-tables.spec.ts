import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-514 · Migration 359 loads the FIT STANDARD schedules of Pub 15-T 2024,
// 2025 and 2026 into tax_tables, the six FICA rates of Pub 15 (section 9) into
// legal_parameters, and takes 15 keys out of 009's US-FEDERAL row.
//
// The 2026 rows below are typed a second time from the 2026 Pub 15-T, page 12
// (columns A, B, C, D), not copied from the migration.
// ============================================================

const sql = (): string =>
  readFileSync(join(process.cwd(), 'src/database/migrations/359_the_fit_tables_and_fica_rates_come_from_the_irs.sql'), 'utf8');
const flat = (): string => sql().replace(/[ \t]+/g, ' ');

/** [filing status, order, at least, but less than, tentative amount, percentage]. */
const PUB_15T_2026: Array<[string, number, number, number | null, string, string]> = [
  ['married_jointly', 1, 0, 19300, '0.00', '0.00'],
  ['married_jointly', 2, 19300, 44100, '0.00', '0.10'],
  ['married_jointly', 3, 44100, 120100, '2480.00', '0.12'],
  ['married_jointly', 4, 120100, 230700, '11600.00', '0.22'],
  ['married_jointly', 5, 230700, 422850, '35932.00', '0.24'],
  ['married_jointly', 6, 422850, 531750, '82048.00', '0.32'],
  ['married_jointly', 7, 531750, 788000, '116896.00', '0.35'],
  ['married_jointly', 8, 788000, null, '206583.50', '0.37'],
  ['single', 1, 0, 7500, '0.00', '0.00'],
  ['single', 2, 7500, 19900, '0.00', '0.10'],
  ['single', 3, 19900, 57900, '1240.00', '0.12'],
  ['single', 4, 57900, 113200, '5800.00', '0.22'],
  ['single', 5, 113200, 209275, '17966.00', '0.24'],
  ['single', 6, 209275, 263725, '41024.00', '0.32'],
  ['single', 7, 263725, 648100, '58448.00', '0.35'],
  ['single', 8, 648100, null, '192979.25', '0.37'],
  ['head_of_household', 1, 0, 15550, '0.00', '0.00'],
  ['head_of_household', 2, 15550, 33250, '0.00', '0.10'],
  ['head_of_household', 3, 33250, 83000, '1770.00', '0.12'],
  ['head_of_household', 4, 83000, 121250, '7740.00', '0.22'],
  ['head_of_household', 5, 121250, 217300, '16155.00', '0.24'],
  ['head_of_household', 6, 217300, 271750, '39207.00', '0.32'],
  ['head_of_household', 7, 271750, 656150, '56631.00', '0.35'],
  ['head_of_household', 8, 656150, null, '191171.00', '0.37'],
];

const FICA: Array<[string, string, string]> = [
  ['ss.rate_employee', '0.0620', 'rate'],
  ['ss.rate_employer', '0.0620', 'rate'],
  ['medicare.rate_employee', '0.0145', 'rate'],
  ['medicare.rate_employer', '0.0145', 'rate'],
  ['medicare.additional_rate', '0.0090', 'rate'],
  ['medicare.additional_withholding_threshold', '200000.0000', 'USD'],
];

describe('migration 359 · FIT', () => {
  it.each(PUB_15T_2026)('2026 %s bracket %i equals Pub 15-T (2026)', (fs, order, low, high, base, rate) => {
    const re = new RegExp(
      `\\(2026, '${fs}', ${order}, ${low}, ${high ?? 'NULL'}, ${base.replace('.', '\\.')}, ${rate.replace('.', '\\.')}\\)`
    );
    expect(flat()).toMatch(re);
  });

  it('loads eight brackets per filing status for 2024, 2025 and 2026, and nothing for married_separately', () => {
    for (const year of [2024, 2025, 2026]) {
      for (const fs of ['married_jointly', 'single', 'head_of_household']) {
        expect(flat().match(new RegExp(`\\(${year}, '${fs}', \\d,`, 'g')), `${year} ${fs}`).toHaveLength(8);
      }
      expect(flat()).toContain(`(${year}, 'https://www.irs.gov/pub/irs-prior/p15t--${year}.pdf',`);
      expect(flat()).toContain(`IRS Publication 15-T (${year}), section 1, «${year} Percentage Method Tables for Automated Payroll Systems`);
    }
    expect(sql()).not.toMatch(/\(\d{4}, 'married_separately'/);
    expect(flat()).toContain(
      'STANDARD Withholding Rate Schedules: «Use these if the Form W-4 is from 2019 or earlier, or if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 is NOT checked.»'
    );
  });

  it('replaces the annual US-FEDERAL FIT rows of those years and statuses, and nothing else', () => {
    expect(flat()).toContain(
      "DELETE FROM tax_tables\n WHERE jurisdiction = 'US-FEDERAL' AND tax_type = 'fit' AND pay_frequency = 'annual'\n AND tax_year BETWEEN 2024 AND 2026\n AND filing_status IN ('single', 'married_jointly', 'head_of_household');"
    );
    expect(flat()).toContain("jsonb_build_object('schedule', 'standard', 'source_url', s.url, 'source_note', s.note)");
  });
});

describe('migration 359 · FICA', () => {
  it.each(['2024', '2025', '2026'])('loads the six rates of %s from its own Publication 15, quoting section 9', (year) => {
    const url = `https://www.irs.gov/pub/irs-prior/p15--${year}.pdf`;
    for (const [key, value, unit] of FICA) {
      expect(flat()).toContain(`('US', '${key}', '${year}-01-01', '${value}', '${unit}',\n '${url}',`);
    }
    expect(flat()).toContain(`IRS Publication 15 (${year}), section 9 (Withholding From Employees'' Wages): «For ${year}, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total).»`);
    expect(flat()).toContain('«The tax rate for Medicare is 1.45% (amount withheld) each for the employee and employer (2.9% total).');
    expect(flat()).toContain('you must withhold a 0.9% Additional Medicare Tax from wages you pay to an employee in excess of $200,000 in a calendar year.');
  });

  it('a base that already holds one keeps it', () => {
    expect(sql()).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(sql().match(/\('US', '(ss|medicare)\.[a-z_]+', '\d{4}-01-01'/g)).toHaveLength(18);
  });
});

describe('migration 359 · the 15 keys of 009', () => {
  it('takes them out of the US-FEDERAL row, and only them', () => {
    const keys = [
      'ss_rate_employee', 'ss_rate_employer', 'medicare_rate_employee', 'medicare_rate_employer',
      'additional_medicare_rate', 'additional_medicare_threshold_single',
      'additional_medicare_threshold_mfj', '401k_limit', '401k_catchup_age50',
      'hsa_limit_self', 'hsa_limit_family', 'fsa_medical_limit',
      'standard_deduction_single', 'standard_deduction_mfj', 'standard_deduction_hoh',
    ];
    const update = sql().slice(sql().indexOf('UPDATE tax_parameters'));
    expect(update).toMatch(/WHERE jurisdiction = 'US-FEDERAL';\s*$/);
    const removed = [...update.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).filter((k) => k !== 'US-FEDERAL');
    expect(removed).toEqual(keys);
  });
});
