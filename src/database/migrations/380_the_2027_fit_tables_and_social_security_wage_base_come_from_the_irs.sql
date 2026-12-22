-- ============================================================
-- 380 · THE 2027 FIT TABLES AND SOCIAL SECURITY WAGE BASE COME FROM THE IRS (#1515)
--
-- Two sets of 2027 federal figures the US payroll needs before its first 2027 pay date.
--
-- 1. FIT. The FIT reads the tax_tables of the year the wages are PAID
--    (fit-calculator.ts, schedule()) and refuses a year with no rows (requireBrackets);
--    359 and 362 loaded 2024-2026 only, so every US pay run dated 2027-01-01 or later
--    was refused. This loads the 2027 STANDARD Withholding Rate Schedules ('fit') and
--    the 2027 Form W-4, Step 2, Checkbox, Withholding Rate Schedules
--    ('fit_w4_step2_checkbox'): 48 rows, eight per schedule and filing status (married
--    filing jointly, single, head of household), effective 2027-01-01 to 2027-12-31,
--    each with its source in `data` (schedule, source_url, source_note), in the shape
--    of 359 and 362. Pub 15-T prints one column for «Single or Married Filing
--    Separately»; it is loaded as 'single', as 359 and 362 did. married_separately keeps
--    refusing until MNE-001-354 seeds it.
--
--    Source: IRS Publication 15-T (2027), Federal Income Tax Withholding Methods, dated
--    Dec 2, 2026, section 1, «2027 Percentage Method Tables for Automated Payroll Systems
--    and Withholding on Periodic Payments of Pensions and Annuities», page 11: the left
--    half, STANDARD Withholding Rate Schedules («Use these if the Form W-4 is from 2019
--    or earlier, or if the Form W-4 is from 2020 or later and the box in Step 2 of Form
--    W-4 is NOT checked. Also use these for Form W-4P from any year.»), and the right
--    half, Form W-4, Step 2, Checkbox, Withholding Rate Schedules («Use these if the
--    Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 IS checked.»).
--    Columns A (at least), B (but less than), C (the tentative amount to withhold),
--    D (plus this percentage). Read on 2026-12-15 from the copy of the current edition,
--    https://www.irs.gov/pub/irs-pdf/p15t.pdf; it moves to irs-prior/p15t--2027.pdf when
--    the 2028 edition is posted.
--
-- 2. Worksheet 1A, lines 1g and 1k, from 2027-01-01: the three keys of 362 with the
--    amounts the 2027 worksheet prints, the same as 2024-2026 («enter $12,900 if the
--    taxpayer is married filing jointly or $8,600 otherwise»; «Multiply line 1j by
--    $4,300»). A row of legal_parameters rules until the next one (080), so without
--    these the 2026 rows would answer 2027; they are loaded so that each year cites its
--    own Pub 15-T.
--
-- 3. ss.wage_base from 2027-01-01: 192,300.00. FICA reads it on the pay date
--    (fica-calculator.ts) and the W-2 on 31 December; without this row the 2026 row
--    (184,500.00, 355) answered 2027 pay dates. Source: IRS Publication 15 (2027),
--    early-release DRAFT dated Dec 8, 2026, section 9: «For 2027, the social security
--    tax rate is 6.2% (amount withheld) each for the employer and employee (12.4%
--    total). The social security wage base limit is $192,300.» Read on 2026-12-15 from
--    https://www.irs.gov/pub/irs-dft/p15--dft.pdf. A DRAFT: confirm the figure against
--    the final Pub 15 (2027) or SSA's 2027 contribution and benefit base when issued
--    (ssa.gov refuses this environment, as 355 says).
--
-- WHAT IT DOES TO EXISTING DATA: inserts 48 rows of tax_tables for tax year 2027, which
-- had none, and 4 rows of legal_parameters (a base that already holds one keeps it: the
-- unique key of 080 and DO NOTHING). Nothing is updated or deleted. Paychecks already
-- calculated keep their figures.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change: tax_tables and
-- legal_parameters are global reference tables (008, 080).
-- ============================================================

-- ── 1 · FIT: the STANDARD and Step 2 checkbox schedules of Pub 15-T 2027 ──

WITH source (tax_type, schedule, note) AS (VALUES
  ('fit', 'standard',
   'IRS Publication 15-T (2027), dated Dec 2, 2026, section 1, «2027 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities», STANDARD Withholding Rate Schedules: «Use these if the Form W-4 is from 2019 or earlier, or if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 is NOT checked.» Read on 2026-12-15.'),
  ('fit_w4_step2_checkbox', 'step_2_checkbox',
   'IRS Publication 15-T (2027), dated Dec 2, 2026, section 1, «2027 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities», Form W-4, Step 2, Checkbox, Withholding Rate Schedules: «Use these if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 IS checked.» Read on 2026-12-15.')
), bracket (tax_type, filing_status, bracket_order, bracket_low, bracket_high, base_tax, rate) AS (VALUES
  -- STANDARD · Married Filing Jointly
  ('fit', 'married_jointly',   1,      0,  20300,      0.00, 0.00),
  ('fit', 'married_jointly',   2,  20300,  45900,      0.00, 0.10),
  ('fit', 'married_jointly',   3,  45900, 124350,   2560.00, 0.12),
  ('fit', 'married_jointly',   4, 124350, 238550,  11974.00, 0.22),
  ('fit', 'married_jointly',   5, 238550, 436950,  37098.00, 0.24),
  ('fit', 'married_jointly',   6, 436950, 549400,  84714.00, 0.32),
  ('fit', 'married_jointly',   7, 549400, 813950, 120698.00, 0.35),
  ('fit', 'married_jointly',   8, 813950,   NULL, 213290.50, 0.37),
  -- STANDARD · Single or Married Filing Separately
  ('fit', 'single',            1,      0,   8000,      0.00, 0.00),
  ('fit', 'single',            2,   8000,  20800,      0.00, 0.10),
  ('fit', 'single',            3,  20800,  60025,   1280.00, 0.12),
  ('fit', 'single',            4,  60025, 117125,   5987.00, 0.22),
  ('fit', 'single',            5, 117125, 216325,  18549.00, 0.24),
  ('fit', 'single',            6, 216325, 272550,  42357.00, 0.32),
  ('fit', 'single',            7, 272550, 669375,  60349.00, 0.35),
  ('fit', 'single',            8, 669375,   NULL, 199237.75, 0.37),
  -- STANDARD · Head of Household
  ('fit', 'head_of_household', 1,      0,  16325,      0.00, 0.00),
  ('fit', 'head_of_household', 2,  16325,  34575,      0.00, 0.10),
  ('fit', 'head_of_household', 3,  34575,  85975,   1825.00, 0.12),
  ('fit', 'head_of_household', 4,  85975, 125425,   7993.00, 0.22),
  ('fit', 'head_of_household', 5, 125425, 224625,  16672.00, 0.24),
  ('fit', 'head_of_household', 6, 224625, 280875,  40480.00, 0.32),
  ('fit', 'head_of_household', 7, 280875, 677675,  58480.00, 0.35),
  ('fit', 'head_of_household', 8, 677675,   NULL, 197360.00, 0.37),
  -- Step 2 checkbox · Married Filing Jointly
  ('fit_w4_step2_checkbox', 'married_jointly',   1,      0,  16600,      0.00, 0.00),
  ('fit_w4_step2_checkbox', 'married_jointly',   2,  16600,  29400,      0.00, 0.10),
  ('fit_w4_step2_checkbox', 'married_jointly',   3,  29400,  68625,   1280.00, 0.12),
  ('fit_w4_step2_checkbox', 'married_jointly',   4,  68625, 125725,   5987.00, 0.22),
  ('fit_w4_step2_checkbox', 'married_jointly',   5, 125725, 224925,  18549.00, 0.24),
  ('fit_w4_step2_checkbox', 'married_jointly',   6, 224925, 281150,  42357.00, 0.32),
  ('fit_w4_step2_checkbox', 'married_jointly',   7, 281150, 413425,  60349.00, 0.35),
  ('fit_w4_step2_checkbox', 'married_jointly',   8, 413425,   NULL, 106645.25, 0.37),
  -- Step 2 checkbox · Single or Married Filing Separately
  ('fit_w4_step2_checkbox', 'single',            1,      0,   8300,      0.00, 0.00),
  ('fit_w4_step2_checkbox', 'single',            2,   8300,  14700,      0.00, 0.10),
  ('fit_w4_step2_checkbox', 'single',            3,  14700,  34313,    640.00, 0.12),
  ('fit_w4_step2_checkbox', 'single',            4,  34313,  62863,   2993.50, 0.22),
  ('fit_w4_step2_checkbox', 'single',            5,  62863, 112463,   9274.50, 0.24),
  ('fit_w4_step2_checkbox', 'single',            6, 112463, 140575,  21178.50, 0.32),
  ('fit_w4_step2_checkbox', 'single',            7, 140575, 338988,  30174.50, 0.35),
  ('fit_w4_step2_checkbox', 'single',            8, 338988,   NULL,  99618.88, 0.37),
  -- Step 2 checkbox · Head of Household
  ('fit_w4_step2_checkbox', 'head_of_household', 1,      0,  12463,      0.00, 0.00),
  ('fit_w4_step2_checkbox', 'head_of_household', 2,  12463,  21588,      0.00, 0.10),
  ('fit_w4_step2_checkbox', 'head_of_household', 3,  21588,  47288,    912.50, 0.12),
  ('fit_w4_step2_checkbox', 'head_of_household', 4,  47288,  67013,   3996.50, 0.22),
  ('fit_w4_step2_checkbox', 'head_of_household', 5,  67013, 116613,   8336.00, 0.24),
  ('fit_w4_step2_checkbox', 'head_of_household', 6, 116613, 144738,  20240.00, 0.32),
  ('fit_w4_step2_checkbox', 'head_of_household', 7, 144738, 343138,  29240.00, 0.35),
  ('fit_w4_step2_checkbox', 'head_of_household', 8, 343138,   NULL,  98680.00, 0.37)
)
INSERT INTO tax_tables (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order,
                        bracket_low, bracket_high, rate, base_tax, data, effective_from, effective_to)
SELECT 'US-FEDERAL', b.tax_type, 2027, b.filing_status, 'annual', b.bracket_order,
       b.bracket_low, b.bracket_high, b.rate, b.base_tax,
       jsonb_build_object('schedule', s.schedule, 'source_url', 'https://www.irs.gov/pub/irs-pdf/p15t.pdf', 'source_note', s.note),
       DATE '2027-01-01', DATE '2027-12-31'
  FROM bracket b JOIN source s USING (tax_type);

-- ── 2 · Worksheet 1A lines 1g and 1k, and the Social Security wage base, from 2027-01-01 ──

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'fit.w4_line_1g.married_jointly', '2027-01-01', '12900.0000', 'USD',
   'https://www.irs.gov/pub/irs-pdf/p15t.pdf',
   'IRS Publication 15-T (2027), dated Dec 2, 2026, Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise» Read on 2026-12-15.'),
  ('US', 'fit.w4_line_1g.other', '2027-01-01', '8600.0000', 'USD',
   'https://www.irs.gov/pub/irs-pdf/p15t.pdf',
   'IRS Publication 15-T (2027), dated Dec 2, 2026, Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise» Read on 2026-12-15.'),
  ('US', 'fit.w4_line_1k.allowance', '2027-01-01', '4300.0000', 'USD',
   'https://www.irs.gov/pub/irs-pdf/p15t.pdf',
   'IRS Publication 15-T (2027), dated Dec 2, 2026, Worksheet 1A, line 1k: «Multiply line 1j by $4,300» (if the employee HAS NOT submitted a Form W-4 for 2020 or later). Read on 2026-12-15.'),
  ('US', 'ss.wage_base', '2027-01-01', '192300.0000', 'USD',
   'https://www.irs.gov/pub/irs-dft/p15--dft.pdf',
   'IRS Publication 15 (2027), early-release DRAFT dated Dec 8, 2026, section 9 (Withholding From Employees'' Wages): «The wage base limit is the maximum wage subject to the tax for the year. […] For 2027, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total). The social security wage base limit is $192,300.» Read on 2026-12-15; to be confirmed against the final Pub 15 (2027) or SSA''s 2027 contribution and benefit base.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
