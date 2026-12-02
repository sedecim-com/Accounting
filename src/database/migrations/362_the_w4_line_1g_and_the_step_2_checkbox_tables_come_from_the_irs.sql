-- ============================================================
-- 362 · THE W-4 LINE 1G AND THE STEP 2 CHECKBOX TABLES COME FROM THE IRS (#91, MNE-001-976, part 1)
--
-- The FIT follows Worksheet 1A of Pub 15-T (fit-calculator.ts). 359 loaded the STANDARD
-- schedules; this migration loads what the worksheet still needed:
--
-- 1. The Form W-4, Step 2, Checkbox, Withholding Rate Schedules of 2024, 2025 and 2026:
--    72 rows of tax_tables, one table per year and filing status, under their own tax
--    type, 'fit_w4_step2_checkbox', so the STANDARD tables of 'fit' stay as they are.
--    Each row carries its source in `data` (source_url, source_note, schedule).
--    married_separately is not loaded: Pub 15-T prints one table for «Single or
--    Married Filing Separately» (MNE-001-354).
--
--    Source: IRS Publication 15-T, Federal Income Tax Withholding Methods, of each year,
--    section 1, «Percentage Method Tables for Automated Payroll Systems and Withholding
--    on Periodic Payments of Pensions and Annuities», right-hand half: «Form W-4, Step 2,
--    Checkbox, Withholding Rate Schedules (Use these if the Form W-4 is from 2020 or later
--    and the box in Step 2 of Form W-4 IS checked.)» Columns A (at least), B (but less
--    than), C (the tentative amount to withhold), D (plus this percentage). Read on irs.gov
--    on 2026-12-02. The 2026 URL is the archived edition (irs-prior/p15t--2026.pdf), which
--    stays when the current p15t.pdf turns to 2027; on 2026-12-02 both files were byte for
--    byte the same.
--
-- 2. Three keys of legal_parameters, from 1 January of each year, read by the FIT on the
--    pay date, once per run; without a row in force a paycheck refuses by key
--    (error.LEGAL_PARAMETER_NOT_IN_FORCE):
--      fit.w4_line_1g.married_jointly  12,900   line 1g, Step 2 box not checked, married filing jointly
--      fit.w4_line_1g.other             8,600   line 1g, Step 2 box not checked, any other status
--      fit.w4_line_1k.allowance         4,300   line 1k, each allowance of a W-4 of 2019 or earlier
--    Source: Worksheet 1A of the same editions. The three amounts are the same in 2024,
--    2025 and 2026. They replace the standard_deduction_* keys 359 took out of 009's row.
--
-- WHAT IT DOES TO EXISTING DATA: inserts 72 rows of tax_tables under a tax type no row
-- had, and 9 rows of legal_parameters (a base that already holds one keeps it: the
-- unique key of 080 and DO NOTHING). Nothing is updated or deleted. Paychecks already
-- calculated keep their figures; a run calculated again withholds by the worksheet.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change: tax_tables and
-- legal_parameters are global reference tables (008, 080).
-- ============================================================

-- ── 1 · FIT: the Step 2 checkbox schedules of Pub 15-T 2024, 2025 and 2026 ──

WITH source (tax_year, url, note) AS (VALUES
  (2024, 'https://www.irs.gov/pub/irs-prior/p15t--2024.pdf',
   'IRS Publication 15-T (2024), section 1, «2024 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities», Form W-4, Step 2, Checkbox, Withholding Rate Schedules: «Use these if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 IS checked» Read on irs.gov on 2026-12-02.'),
  (2025, 'https://www.irs.gov/pub/irs-prior/p15t--2025.pdf',
   'IRS Publication 15-T (2025), section 1, «2025 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities», Form W-4, Step 2, Checkbox, Withholding Rate Schedules: «Use these if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 IS checked» Read on irs.gov on 2026-12-02.'),
  (2026, 'https://www.irs.gov/pub/irs-prior/p15t--2026.pdf',
   'IRS Publication 15-T (2026), section 1, «2026 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities», Form W-4, Step 2, Checkbox, Withholding Rate Schedules: «Use these if the Form W-4 is from 2020 or later and the box in Step 2 of Form W-4 IS checked.» Read on irs.gov on 2026-12-02.')
), bracket (tax_year, filing_status, bracket_order, bracket_low, bracket_high, base_tax, rate) AS (VALUES
  -- 2024 · Married Filing Jointly
  (2024, 'married_jointly',   1,      0,  14600,      0.00, 0.00),
  (2024, 'married_jointly',   2,  14600,  26200,      0.00, 0.10),
  (2024, 'married_jointly',   3,  26200,  61750,   1160.00, 0.12),
  (2024, 'married_jointly',   4,  61750, 115125,   5426.00, 0.22),
  (2024, 'married_jointly',   5, 115125, 206550,  17168.50, 0.24),
  (2024, 'married_jointly',   6, 206550, 258325,  39110.50, 0.32),
  (2024, 'married_jointly',   7, 258325, 380200,  55678.50, 0.35),
  (2024, 'married_jointly',   8, 380200,   NULL,  98334.75, 0.37),
  -- 2024 · Single or Married Filing Separately
  (2024, 'single',            1,      0,   7300,      0.00, 0.00),
  (2024, 'single',            2,   7300,  13100,      0.00, 0.10),
  (2024, 'single',            3,  13100,  30875,    580.00, 0.12),
  (2024, 'single',            4,  30875,  57563,   2713.00, 0.22),
  (2024, 'single',            5,  57563, 103275,   8584.25, 0.24),
  (2024, 'single',            6, 103275, 129163,  19555.25, 0.32),
  (2024, 'single',            7, 129163, 311975,  27839.25, 0.35),
  (2024, 'single',            8, 311975,   NULL,  91823.63, 0.37),
  -- 2024 · Head of Household
  (2024, 'head_of_household', 1,      0,  10950,      0.00, 0.00),
  (2024, 'head_of_household', 2,  10950,  19225,      0.00, 0.10),
  (2024, 'head_of_household', 3,  19225,  42500,    827.50, 0.12),
  (2024, 'head_of_household', 4,  42500,  61200,   3620.50, 0.22),
  (2024, 'head_of_household', 5,  61200, 106925,   7734.50, 0.24),
  (2024, 'head_of_household', 6, 106925, 132800,  18708.50, 0.32),
  (2024, 'head_of_household', 7, 132800, 315625,  26988.50, 0.35),
  (2024, 'head_of_household', 8, 315625,   NULL,  90977.25, 0.37),
  -- 2025 · Married Filing Jointly
  (2025, 'married_jointly',   1,      0,  15000,      0.00, 0.00),
  (2025, 'married_jointly',   2,  15000,  26925,      0.00, 0.10),
  (2025, 'married_jointly',   3,  26925,  63475,   1192.50, 0.12),
  (2025, 'married_jointly',   4,  63475, 118350,   5578.50, 0.22),
  (2025, 'married_jointly',   5, 118350, 212300,  17651.00, 0.24),
  (2025, 'married_jointly',   6, 212300, 265525,  40199.00, 0.32),
  (2025, 'married_jointly',   7, 265525, 390800,  57231.00, 0.35),
  (2025, 'married_jointly',   8, 390800,   NULL, 101077.25, 0.37),
  -- 2025 · Single or Married Filing Separately
  (2025, 'single',            1,      0,   7500,      0.00, 0.00),
  (2025, 'single',            2,   7500,  13463,      0.00, 0.10),
  (2025, 'single',            3,  13463,  31738,    596.25, 0.12),
  (2025, 'single',            4,  31738,  59175,   2789.25, 0.22),
  (2025, 'single',            5,  59175, 106150,   8825.50, 0.24),
  (2025, 'single',            6, 106150, 132763,  20099.50, 0.32),
  (2025, 'single',            7, 132763, 320675,  28615.50, 0.35),
  (2025, 'single',            8, 320675,   NULL,  94384.88, 0.37),
  -- 2025 · Head of Household
  (2025, 'head_of_household', 1,      0,  11250,      0.00, 0.00),
  (2025, 'head_of_household', 2,  11250,  19750,      0.00, 0.10),
  (2025, 'head_of_household', 3,  19750,  43675,    850.00, 0.12),
  (2025, 'head_of_household', 4,  43675,  62925,   3721.00, 0.22),
  (2025, 'head_of_household', 5,  62925, 109900,   7956.00, 0.24),
  (2025, 'head_of_household', 6, 109900, 136500,  19230.00, 0.32),
  (2025, 'head_of_household', 7, 136500, 324425,  27742.00, 0.35),
  (2025, 'head_of_household', 8, 324425,   NULL,  93515.75, 0.37),
  -- 2026 · Married Filing Jointly
  (2026, 'married_jointly',   1,      0,  16100,      0.00, 0.00),
  (2026, 'married_jointly',   2,  16100,  28500,      0.00, 0.10),
  (2026, 'married_jointly',   3,  28500,  66500,   1240.00, 0.12),
  (2026, 'married_jointly',   4,  66500, 121800,   5800.00, 0.22),
  (2026, 'married_jointly',   5, 121800, 217875,  17966.00, 0.24),
  (2026, 'married_jointly',   6, 217875, 272325,  41024.00, 0.32),
  (2026, 'married_jointly',   7, 272325, 400450,  58448.00, 0.35),
  (2026, 'married_jointly',   8, 400450,   NULL, 103291.75, 0.37),
  -- 2026 · Single or Married Filing Separately
  (2026, 'single',            1,      0,   8050,      0.00, 0.00),
  (2026, 'single',            2,   8050,  14250,      0.00, 0.10),
  (2026, 'single',            3,  14250,  33250,    620.00, 0.12),
  (2026, 'single',            4,  33250,  60900,   2900.00, 0.22),
  (2026, 'single',            5,  60900, 108938,   8983.00, 0.24),
  (2026, 'single',            6, 108938, 136163,  20512.00, 0.32),
  (2026, 'single',            7, 136163, 328350,  29224.00, 0.35),
  (2026, 'single',            8, 328350,   NULL,  96489.63, 0.37),
  -- 2026 · Head of Household
  (2026, 'head_of_household', 1,      0,  12075,      0.00, 0.00),
  (2026, 'head_of_household', 2,  12075,  20925,      0.00, 0.10),
  (2026, 'head_of_household', 3,  20925,  45800,    885.00, 0.12),
  (2026, 'head_of_household', 4,  45800,  64925,   3870.00, 0.22),
  (2026, 'head_of_household', 5,  64925, 112950,   8077.50, 0.24),
  (2026, 'head_of_household', 6, 112950, 140175,  19603.50, 0.32),
  (2026, 'head_of_household', 7, 140175, 332375,  28315.50, 0.35),
  (2026, 'head_of_household', 8, 332375,   NULL,  95585.50, 0.37)
)
INSERT INTO tax_tables (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order,
                        bracket_low, bracket_high, rate, base_tax, data, effective_from, effective_to)
SELECT 'US-FEDERAL', 'fit_w4_step2_checkbox', b.tax_year, b.filing_status, 'annual', b.bracket_order,
       b.bracket_low, b.bracket_high, b.rate, b.base_tax,
       jsonb_build_object('schedule', 'step_2_checkbox', 'source_url', s.url, 'source_note', s.note),
       make_date(b.tax_year, 1, 1), make_date(b.tax_year, 12, 31)
  FROM bracket b JOIN source s USING (tax_year);

-- ── 2 · Worksheet 1A: lines 1g and 1k, from 1 January of each year ──────

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'fit.w4_line_1g.married_jointly', '2024-01-01', '12900.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2024.pdf',
   'IRS Publication 15-T (2024), Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.w4_line_1g.other', '2024-01-01', '8600.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2024.pdf',
   'IRS Publication 15-T (2024), Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.w4_line_1k.allowance', '2024-01-01', '4300.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2024.pdf',
   'IRS Publication 15-T (2024), Worksheet 1A, lines 1j and 1k: «Enter the number of allowances claimed on the employee''s most recent Form W-4» «Multiply line 1j by $4,300» (if the employee HAS NOT submitted a Form W-4 for 2020 or later). Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.w4_line_1g.married_jointly', '2025-01-01', '12900.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2025.pdf',
   'IRS Publication 15-T (2025), Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.w4_line_1g.other', '2025-01-01', '8600.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2025.pdf',
   'IRS Publication 15-T (2025), Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.w4_line_1k.allowance', '2025-01-01', '4300.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2025.pdf',
   'IRS Publication 15-T (2025), Worksheet 1A, lines 1j and 1k: «Enter the number of allowances claimed on the employee''s most recent Form W-4» «Multiply line 1j by $4,300» (if the employee HAS NOT submitted a Form W-4 for 2020 or later). Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.w4_line_1g.married_jointly', '2026-01-01', '12900.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2026.pdf',
   'IRS Publication 15-T (2026), Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.w4_line_1g.other', '2026-01-01', '8600.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2026.pdf',
   'IRS Publication 15-T (2026), Worksheet 1A, line 1g: «If the box in Step 2 of Form W-4 is checked, enter -0-. If the box is not checked, enter $12,900 if the taxpayer is married filing jointly or $8,600 otherwise» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.w4_line_1k.allowance', '2026-01-01', '4300.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15t--2026.pdf',
   'IRS Publication 15-T (2026), Worksheet 1A, lines 1j and 1k: «Enter the number of allowances claimed on the employee’s most recent Form W-4» «Multiply line 1j by $4,300» (if the employee HAS NOT submitted a Form W-4 for 2020 or later). Read on irs.gov on 2026-12-02.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
