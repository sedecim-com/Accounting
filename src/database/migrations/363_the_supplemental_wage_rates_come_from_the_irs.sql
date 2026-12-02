-- ============================================================
-- 363 · THE SUPPLEMENTAL WAGE RATES COME FROM THE IRS (#91, MNE-001-977)
--
-- A US paycheck with supplemental wages (a bonus, a commission: a line marked
-- is_supplemental, or any line of a bonus run) withholds its federal income tax by IRS
-- Publication 15, section 7 «Supplemental Wages» (supplemental-wages.ts). Three figures
-- of that section are read from legal_parameters on the pay date, once per run, refusing
-- by key (error.LEGAL_PARAMETER_NOT_IN_FORCE) on a date with no row in force; no rate
-- lives in the code:
--   fit.supplemental.optional_flat_rate   0.22       method 1a, «a flat 22% (no other
--                                                    percentage allowed)», only when income
--                                                    tax was withheld from the regular wages
--                                                    in the current or preceding year
--   fit.supplemental.mandatory_flat_rate  0.37       on the excess over the threshold,
--                                                    «without regard to the employee's Form W-4»
--   fit.supplemental.mandatory_threshold  1,000,000  supplemental wages of the calendar year
-- One row per key and year, in force from 1 January, each quoted from the Publication 15
-- of its year, read on irs.gov on 2026-12-02 (the archived editions irs-prior/p15--YYYY.pdf,
-- as migrations 355, 356, 359 and 361 cite them; on 2026-12-02 the current p15.pdf was byte
-- for byte the 2026 edition). The three editions state the same figures. Which of the two
-- optional methods a firm uses (flat rate or aggregate) is not law: it is the panel key
-- us_supplemental_wage_method.
--
-- WHAT IT DOES TO EXISTING DATA: inserts nine rows of a global reference table, DO NOTHING
-- on the unique key of 080 (a base that already holds one keeps it). Nothing is updated
-- or deleted. Paychecks already calculated keep their figures; a run calculated again
-- withholds by section 7.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change:
-- legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'fit.supplemental.optional_flat_rate', '2024-01-01', '0.2200', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 7 (Supplemental Wages), Supplemental wages identified separately from regular wages: «1. If you withheld income tax from an employee''s regular wages in the current or immediately preceding calendar year, you can use one of the following methods for the supplemental wages. a. Withhold a flat 22% (no other percentage allowed).» «2. If you didn''t withhold income tax from the employee''s regular wages in the current or immediately preceding calendar year, use method 1b.» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.supplemental.mandatory_flat_rate', '2024-01-01', '0.3700', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 7 (Supplemental Wages), Withholding on supplemental wages when an employee receives more than $1 million of supplemental wages from you during the calendar year: «If a supplemental wage payment, together with other supplemental wage payments made to the employee during the calendar year, exceeds $1 million, the excess is subject to withholding at 37% (or the highest rate of income tax for the year). Withhold using the 37% rate without regard to the employee''s Form W-4.» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.supplemental.mandatory_threshold', '2024-01-01', '1000000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 7 (Supplemental Wages), Withholding on supplemental wages when an employee receives more than $1 million of supplemental wages from you during the calendar year: «If a supplemental wage payment, together with other supplemental wage payments made to the employee during the calendar year, exceeds $1 million, the excess is subject to withholding at 37% (or the highest rate of income tax for the year). Withhold using the 37% rate without regard to the employee''s Form W-4.» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.supplemental.optional_flat_rate', '2025-01-01', '0.2200', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 7 (Supplemental Wages), Supplemental wages identified separately from regular wages: «1. If you withheld income tax from an employee''s regular wages in the current or immediately preceding calendar year, you can use one of the following methods for the supplemental wages. a. Withhold a flat 22% (no other percentage allowed).» «2. If you didn''t withhold income tax from the employee''s regular wages in the current or immediately preceding calendar year, use method 1b.» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.supplemental.mandatory_flat_rate', '2025-01-01', '0.3700', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 7 (Supplemental Wages), Withholding on supplemental wages when an employee receives more than $1 million of supplemental wages from you during the calendar year: «If a supplemental wage payment, together with other supplemental wage payments made to the employee during the calendar year, exceeds $1 million, the excess is subject to withholding at 37% (or the highest rate of income tax for the year). Withhold using the 37% rate without regard to the employee''s Form W-4.» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.supplemental.mandatory_threshold', '2025-01-01', '1000000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 7 (Supplemental Wages), Withholding on supplemental wages when an employee receives more than $1 million of supplemental wages from you during the calendar year: «If a supplemental wage payment, together with other supplemental wage payments made to the employee during the calendar year, exceeds $1 million, the excess is subject to withholding at 37% (or the highest rate of income tax for the year). Withhold using the 37% rate without regard to the employee''s Form W-4.» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.supplemental.optional_flat_rate', '2026-01-01', '0.2200', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 7 (Supplemental Wages), Supplemental wages identified separately from regular wages: «1. If you withheld income tax from an employee’s regular wages in the current or immediately preceding calendar year, you can use one of the following methods for the supplemental wages. a. Withhold a flat 22% (no other percentage allowed).» «2. If you didn’t withhold income tax from the employee’s regular wages in the current or immediately preceding calendar year, use method 1b.» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.supplemental.mandatory_flat_rate', '2026-01-01', '0.3700', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 7 (Supplemental Wages), Withholding on supplemental wages when an employee receives more than $1 million of supplemental wages from you during the calendar year: «If a supplemental wage payment, together with other supplemental wage payments made to the employee during the calendar year, exceeds $1 million, the excess is subject to withholding at 37% (or the highest rate of income tax for the year). Withhold using the 37% rate without regard to the employee’s Form W-4.» Read on irs.gov on 2026-12-02.'),
  ('US', 'fit.supplemental.mandatory_threshold', '2026-01-01', '1000000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 7 (Supplemental Wages), Withholding on supplemental wages when an employee receives more than $1 million of supplemental wages from you during the calendar year: «If a supplemental wage payment, together with other supplemental wage payments made to the employee during the calendar year, exceeds $1 million, the excess is subject to withholding at 37% (or the highest rate of income tax for the year). Withhold using the 37% rate without regard to the employee’s Form W-4.» Read on irs.gov on 2026-12-02.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
