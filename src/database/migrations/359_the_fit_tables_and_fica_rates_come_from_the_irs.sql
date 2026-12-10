-- ============================================================
-- 359 · THE FIT TABLES AND THE FICA RATES COME FROM THE IRS (#662, MNE-001-514, part 1)
--
-- Two federal sets of figures the US payroll withholds by, and 15 keys that leave the
-- tax_parameters row of 009.
--
-- 1. FIT. 009 seeded 24 annual brackets for 2026 as «Pub 15-T 2026 est.» (009:108-144):
--    single 0 % up to 6,300, married filing jointly up to 16,300, head of household up to
--    13,850. They are not the table of any year. They are deleted, and the STANDARD
--    Withholding Rate Schedules of the Annual Percentage Method tables are loaded for
--    2024, 2025 and 2026: 72 rows, one table per year and filing status. The FIT reads
--    the table of the year the wages are PAID (fit-calculator.ts, paymentYear,
--    MNE-001-327), so a 2024 or 2025 pay date now finds its own table instead of none.
--    Each row carries its source in `data` (source_url, source_note, schedule).
--    Out of this migration: the Form W-4 Step 2 checkbox schedules and the line 1g
--    amounts (MNE-001-976); married_separately (MNE-001-354; Pub 15-T prints one table
--    for «Single or Married Filing Separately»).
--
--    Source: IRS Publication 15-T, Federal Income Tax Withholding Methods, of each year,
--    section 1, «Percentage Method Tables for Automated Payroll Systems and Withholding
--    on Periodic Payments of Pensions and Annuities», STANDARD Withholding Rate Schedules:
--    «Use these if the Form W-4 is from 2019 or earlier, or if the Form W-4 is from 2020
--    or later and the box in Step 2 of Form W-4 is NOT checked.» Columns A (at least),
--    B (but less than), C (the tentative amount to withhold), D (plus this percentage).
--    Read on irs.gov on 2026-12-02. The 2026 URL is the archived edition
--    (irs-prior/p15t--2026.pdf), which stays when the current p15t.pdf turns to 2027; on
--    2026-12-02 both files were byte for byte the same.
--
-- 2. FICA. The five calculators read their rates from 009's tax_parameters row and fell
--    back to literals (0.062, 0.0145, 0.009, 200,000). Six keys of legal_parameters
--    replace them, read on the pay date; without a row in force the paycheck refuses by
--    key (error.LEGAL_PARAMETER_NOT_IN_FORCE). Source: IRS Publication 15 (Circular E),
--    Employer's Tax Guide, of each year, section 9 (Withholding From Employees' Wages),
--    read on irs.gov on 2026-12-02 (the files 355 and 356 cite).
--
-- 3. 009's US-FEDERAL row loses the 15 keys MNE-001-514 names: the six rates above (now
--    read from legal_parameters) and nine that no code reads (the married-filing-jointly
--    Additional Medicare threshold, which an employer does not withhold by; the 401(k),
--    HSA and FSA limits, which MNE-001-987 loads with their reader; the three standard
--    deductions, which line 1g of MNE-001-976 replaces). ss_wage_base and the futa_* keys
--    stay as 355 and 356 left them.
--
-- WHAT IT DOES TO EXISTING DATA: deletes the annual US-FEDERAL FIT rows of 2024-2026 for
-- the three filing statuses (on a migrated base, the 24 of 009) and inserts 72; inserts
-- 18 rows of legal_parameters (a base that already holds one keeps it: the unique key of
-- 080 and DO NOTHING); removes 15 keys from the US-FEDERAL tax_parameters rows. Nothing
-- else is read or written. Paychecks already calculated keep their figures.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change: tax_tables and
-- legal_parameters are global reference tables (008, 080).
-- ============================================================

-- ── 1 · FIT: the STANDARD schedules of Pub 15-T 2024, 2025 and 2026 ─────

DELETE FROM tax_tables
 WHERE jurisdiction = 'US-FEDERAL' AND tax_type = 'fit' AND pay_frequency = 'annual'
   AND tax_year BETWEEN 2024 AND 2026
   AND filing_status IN ('single', 'married_jointly', 'head_of_household');

WITH source (tax_year, url, note) AS (VALUES
  (2024, 'https://www.irs.gov/pub/irs-prior/p15t--2024.pdf',
   'IRS Publication 15-T (2024), section 1, «2024 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities», STANDARD Withholding Rate Schedules: «Use these if the Form W-4 is from 2019 or earlier, or if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 is NOT checked.» Read on irs.gov on 2026-12-02.'),
  (2025, 'https://www.irs.gov/pub/irs-prior/p15t--2025.pdf',
   'IRS Publication 15-T (2025), section 1, «2025 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities», STANDARD Withholding Rate Schedules: «Use these if the Form W-4 is from 2019 or earlier, or if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 is NOT checked.» Read on irs.gov on 2026-12-02.'),
  (2026, 'https://www.irs.gov/pub/irs-prior/p15t--2026.pdf',
   'IRS Publication 15-T (2026), section 1, «2026 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities», STANDARD Withholding Rate Schedules: «Use these if the Form W-4 is from 2019 or earlier, or if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 is NOT checked.» Read on irs.gov on 2026-12-02.')
), bracket (tax_year, filing_status, bracket_order, bracket_low, bracket_high, base_tax, rate) AS (VALUES
  -- 2024 · Married Filing Jointly
  (2024, 'married_jointly',   1,      0,  16300,      0.00, 0.00),
  (2024, 'married_jointly',   2,  16300,  39500,      0.00, 0.10),
  (2024, 'married_jointly',   3,  39500, 110600,   2320.00, 0.12),
  (2024, 'married_jointly',   4, 110600, 217350,  10852.00, 0.22),
  (2024, 'married_jointly',   5, 217350, 400200,  34337.00, 0.24),
  (2024, 'married_jointly',   6, 400200, 503750,  78221.00, 0.32),
  (2024, 'married_jointly',   7, 503750, 747500, 111357.00, 0.35),
  (2024, 'married_jointly',   8, 747500,   NULL, 196669.50, 0.37),
  -- 2024 · Single or Married Filing Separately
  (2024, 'single',            1,      0,   6000,      0.00, 0.00),
  (2024, 'single',            2,   6000,  17600,      0.00, 0.10),
  (2024, 'single',            3,  17600,  53150,   1160.00, 0.12),
  (2024, 'single',            4,  53150, 106525,   5426.00, 0.22),
  (2024, 'single',            5, 106525, 197950,  17168.50, 0.24),
  (2024, 'single',            6, 197950, 249725,  39110.50, 0.32),
  (2024, 'single',            7, 249725, 615350,  55678.50, 0.35),
  (2024, 'single',            8, 615350,   NULL, 183647.25, 0.37),
  -- 2024 · Head of Household
  (2024, 'head_of_household', 1,      0,  13300,      0.00, 0.00),
  (2024, 'head_of_household', 2,  13300,  29850,      0.00, 0.10),
  (2024, 'head_of_household', 3,  29850,  76400,   1655.00, 0.12),
  (2024, 'head_of_household', 4,  76400, 113800,   7241.00, 0.22),
  (2024, 'head_of_household', 5, 113800, 205250,  15469.00, 0.24),
  (2024, 'head_of_household', 6, 205250, 257000,  37417.00, 0.32),
  (2024, 'head_of_household', 7, 257000, 622650,  53977.00, 0.35),
  (2024, 'head_of_household', 8, 622650,   NULL, 181954.50, 0.37),
  -- 2025 · Married Filing Jointly
  (2025, 'married_jointly',   1,      0,  17100,      0.00, 0.00),
  (2025, 'married_jointly',   2,  17100,  40950,      0.00, 0.10),
  (2025, 'married_jointly',   3,  40950, 114050,   2385.00, 0.12),
  (2025, 'married_jointly',   4, 114050, 223800,  11157.00, 0.22),
  (2025, 'married_jointly',   5, 223800, 411700,  35302.00, 0.24),
  (2025, 'married_jointly',   6, 411700, 518150,  80398.00, 0.32),
  (2025, 'married_jointly',   7, 518150, 768700, 114462.00, 0.35),
  (2025, 'married_jointly',   8, 768700,   NULL, 202154.50, 0.37),
  -- 2025 · Single or Married Filing Separately
  (2025, 'single',            1,      0,   6400,      0.00, 0.00),
  (2025, 'single',            2,   6400,  18325,      0.00, 0.10),
  (2025, 'single',            3,  18325,  54875,   1192.50, 0.12),
  (2025, 'single',            4,  54875, 109750,   5578.50, 0.22),
  (2025, 'single',            5, 109750, 203700,  17651.00, 0.24),
  (2025, 'single',            6, 203700, 256925,  40199.00, 0.32),
  (2025, 'single',            7, 256925, 632750,  57231.00, 0.35),
  (2025, 'single',            8, 632750,   NULL, 188769.75, 0.37),
  -- 2025 · Head of Household
  (2025, 'head_of_household', 1,      0,  13900,      0.00, 0.00),
  (2025, 'head_of_household', 2,  13900,  30900,      0.00, 0.10),
  (2025, 'head_of_household', 3,  30900,  78750,   1700.00, 0.12),
  (2025, 'head_of_household', 4,  78750, 117250,   7442.00, 0.22),
  (2025, 'head_of_household', 5, 117250, 211200,  15912.00, 0.24),
  (2025, 'head_of_household', 6, 211200, 264400,  38460.00, 0.32),
  (2025, 'head_of_household', 7, 264400, 640250,  55484.00, 0.35),
  (2025, 'head_of_household', 8, 640250,   NULL, 187031.50, 0.37),
  -- 2026 · Married Filing Jointly
  (2026, 'married_jointly',   1,      0,  19300,      0.00, 0.00),
  (2026, 'married_jointly',   2,  19300,  44100,      0.00, 0.10),
  (2026, 'married_jointly',   3,  44100, 120100,   2480.00, 0.12),
  (2026, 'married_jointly',   4, 120100, 230700,  11600.00, 0.22),
  (2026, 'married_jointly',   5, 230700, 422850,  35932.00, 0.24),
  (2026, 'married_jointly',   6, 422850, 531750,  82048.00, 0.32),
  (2026, 'married_jointly',   7, 531750, 788000, 116896.00, 0.35),
  (2026, 'married_jointly',   8, 788000,   NULL, 206583.50, 0.37),
  -- 2026 · Single or Married Filing Separately
  (2026, 'single',            1,      0,   7500,      0.00, 0.00),
  (2026, 'single',            2,   7500,  19900,      0.00, 0.10),
  (2026, 'single',            3,  19900,  57900,   1240.00, 0.12),
  (2026, 'single',            4,  57900, 113200,   5800.00, 0.22),
  (2026, 'single',            5, 113200, 209275,  17966.00, 0.24),
  (2026, 'single',            6, 209275, 263725,  41024.00, 0.32),
  (2026, 'single',            7, 263725, 648100,  58448.00, 0.35),
  (2026, 'single',            8, 648100,   NULL, 192979.25, 0.37),
  -- 2026 · Head of Household
  (2026, 'head_of_household', 1,      0,  15550,      0.00, 0.00),
  (2026, 'head_of_household', 2,  15550,  33250,      0.00, 0.10),
  (2026, 'head_of_household', 3,  33250,  83000,   1770.00, 0.12),
  (2026, 'head_of_household', 4,  83000, 121250,   7740.00, 0.22),
  (2026, 'head_of_household', 5, 121250, 217300,  16155.00, 0.24),
  (2026, 'head_of_household', 6, 217300, 271750,  39207.00, 0.32),
  (2026, 'head_of_household', 7, 271750, 656150,  56631.00, 0.35),
  (2026, 'head_of_household', 8, 656150,   NULL, 191171.00, 0.37)
)
INSERT INTO tax_tables (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order,
                        bracket_low, bracket_high, rate, base_tax, data, effective_from, effective_to)
SELECT 'US-FEDERAL', 'fit', b.tax_year, b.filing_status, 'annual', b.bracket_order,
       b.bracket_low, b.bracket_high, b.rate, b.base_tax,
       jsonb_build_object('schedule', 'standard', 'source_url', s.url, 'source_note', s.note),
       make_date(b.tax_year, 1, 1), make_date(b.tax_year, 12, 31)
  FROM bracket b JOIN source s USING (tax_year);

-- ── 2 · FICA: six keys of legal_parameters, from 1 January of each year ──

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'ss.rate_employee', '2024-01-01', '0.0620', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 9 (Withholding From Employees'' Wages): «For 2024, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total).» Read on irs.gov on 2026-12-02.'),
  ('US', 'ss.rate_employer', '2024-01-01', '0.0620', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 9 (Withholding From Employees'' Wages): «For 2024, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total).» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.rate_employee', '2024-01-01', '0.0145', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 9 (Withholding From Employees'' Wages): «The tax rate for Medicare is 1.45% (amount withheld) each for the employee and employer (2.9% total). There is no wage base limit for Medicare tax; all covered wages are subject to Medicare tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.rate_employer', '2024-01-01', '0.0145', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 9 (Withholding From Employees'' Wages): «The tax rate for Medicare is 1.45% (amount withheld) each for the employee and employer (2.9% total). There is no wage base limit for Medicare tax; all covered wages are subject to Medicare tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.additional_rate', '2024-01-01', '0.0090', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 9 (Withholding From Employees'' Wages): «In addition to withholding Medicare tax at 1.45%, you must withhold a 0.9% Additional Medicare Tax from wages you pay to an employee in excess of $200,000 in a calendar year. […] Additional Medicare Tax is only imposed on the employee. There is no employer share of Additional Medicare Tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.additional_withholding_threshold', '2024-01-01', '200000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 9 (Withholding From Employees'' Wages): «you must withhold a 0.9% Additional Medicare Tax from wages you pay to an employee in excess of $200,000 in a calendar year. You’re required to begin withholding Additional Medicare Tax in the pay period in which you pay wages in excess of $200,000 to an employee and continue to withhold it each pay period until the end of the calendar year.» Read on irs.gov on 2026-12-02.'),
  ('US', 'ss.rate_employee', '2025-01-01', '0.0620', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 9 (Withholding From Employees'' Wages): «For 2025, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total).» Read on irs.gov on 2026-12-02.'),
  ('US', 'ss.rate_employer', '2025-01-01', '0.0620', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 9 (Withholding From Employees'' Wages): «For 2025, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total).» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.rate_employee', '2025-01-01', '0.0145', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 9 (Withholding From Employees'' Wages): «The tax rate for Medicare is 1.45% (amount withheld) each for the employee and employer (2.9% total). There is no wage base limit for Medicare tax; all covered wages are subject to Medicare tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.rate_employer', '2025-01-01', '0.0145', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 9 (Withholding From Employees'' Wages): «The tax rate for Medicare is 1.45% (amount withheld) each for the employee and employer (2.9% total). There is no wage base limit for Medicare tax; all covered wages are subject to Medicare tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.additional_rate', '2025-01-01', '0.0090', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 9 (Withholding From Employees'' Wages): «In addition to withholding Medicare tax at 1.45%, you must withhold a 0.9% Additional Medicare Tax from wages you pay to an employee in excess of $200,000 in a calendar year. […] Additional Medicare Tax is only imposed on the employee. There is no employer share of Additional Medicare Tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.additional_withholding_threshold', '2025-01-01', '200000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 9 (Withholding From Employees'' Wages): «you must withhold a 0.9% Additional Medicare Tax from wages you pay to an employee in excess of $200,000 in a calendar year. You’re required to begin withholding Additional Medicare Tax in the pay period in which you pay wages in excess of $200,000 to an employee and continue to withhold it each pay period until the end of the calendar year.» Read on irs.gov on 2026-12-02.'),
  ('US', 'ss.rate_employee', '2026-01-01', '0.0620', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 9 (Withholding From Employees'' Wages): «For 2026, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total).» Read on irs.gov on 2026-12-02.'),
  ('US', 'ss.rate_employer', '2026-01-01', '0.0620', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 9 (Withholding From Employees'' Wages): «For 2026, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total).» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.rate_employee', '2026-01-01', '0.0145', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 9 (Withholding From Employees'' Wages): «The tax rate for Medicare is 1.45% (amount withheld) each for the employee and employer (2.9% total). There is no wage base limit for Medicare tax; all covered wages are subject to Medicare tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.rate_employer', '2026-01-01', '0.0145', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 9 (Withholding From Employees'' Wages): «The tax rate for Medicare is 1.45% (amount withheld) each for the employee and employer (2.9% total). There is no wage base limit for Medicare tax; all covered wages are subject to Medicare tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.additional_rate', '2026-01-01', '0.0090', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 9 (Withholding From Employees'' Wages): «In addition to withholding Medicare tax at 1.45%, you must withhold a 0.9% Additional Medicare Tax from wages you pay to an employee in excess of $200,000 in a calendar year. […] Additional Medicare Tax is only imposed on the employee. There is no employer share of Additional Medicare Tax.» Read on irs.gov on 2026-12-02.'),
  ('US', 'medicare.additional_withholding_threshold', '2026-01-01', '200000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 9 (Withholding From Employees'' Wages): «you must withhold a 0.9% Additional Medicare Tax from wages you pay to an employee in excess of $200,000 in a calendar year. You’re required to begin withholding Additional Medicare Tax in the pay period in which you pay wages in excess of $200,000 to an employee and continue to withhold it each pay period until the end of the calendar year.» Read on irs.gov on 2026-12-02.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;

-- ── 3 · The 15 keys leave 009's US-FEDERAL row ──────────────────────────

UPDATE tax_parameters
   SET params = params - ARRAY[
         'ss_rate_employee', 'ss_rate_employer', 'medicare_rate_employee', 'medicare_rate_employer',
         'additional_medicare_rate', 'additional_medicare_threshold_single',
         'additional_medicare_threshold_mfj', '401k_limit', '401k_catchup_age50',
         'hsa_limit_self', 'hsa_limit_family', 'fsa_medical_limit',
         'standard_deduction_single', 'standard_deduction_mfj', 'standard_deduction_hoh']
 WHERE jurisdiction = 'US-FEDERAL';
