-- ============================================================
-- 364 · THE FORM 941 DE MINIMIS THRESHOLDS COME FROM THE IRS (#1084, MNE-001-980, part 2)
--
-- `filing prepare --form 941` now checks a box of line 16 and gives the record of the
-- quarter's tax liability (the months, or Schedule B day by day). Two figures of the
-- instructions decide box 1 and are read from legal_parameters on the quarter's last day,
-- refusing by key (error.LEGAL_PARAMETER_NOT_IN_FORCE) on a date with no row in force:
--  · form_941.de_minimis_threshold — 2,500: «If line 12 is less than $2,500 or line 12 on
--    the prior quarterly return was less than $2,500, and you didn't incur a $100,000
--    next-day deposit obligation during the current quarter, check the first box»;
--  · form_941.de_minimis_record_threshold — 100,000: box 1 by the prior quarter with a
--    line 12 of «$100,000 or more» still owes the record of the liability.
-- (The $100,000 of the next-day obligation is not one of these: it is
-- federal_deposit.next_day_threshold of migration 361, and the 941 reads the deposits
-- MNE-001-979 marked next_day.)
-- One row per key and year, in force from 1 January, each quoted from the Instructions for
-- Form 941 of its year (Rev. March 2024, March 2025, March 2026), read on irs.gov on
-- 2026-12-02 as the archived editions irs-prior/i941--YYYY.pdf, the citation style of
-- 361; the 2026 file is byte for byte the current pub/irs-pdf/i941.pdf. The three editions
-- state the same figures.
--
-- What it does to existing data: inserts six rows of a global reference table, DO NOTHING
-- on the unique key of 080 (a base that already holds one keeps it). Nothing is updated or
-- deleted; filings already prepared keep their data until they are prepared again.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change: legal_parameters
-- has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'form_941.de_minimis_threshold', '2024-01-01', '2500.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/i941--2024.pdf',
   'Instructions for Form 941 (Rev. March 2024), Part 2, line 16 (Tax Liability for the Quarter), De minimis exception: «If line 12 is less than $2,500 or line 12 on the prior quarterly return was less than $2,500, and you didn''t incur a $100,000 next-day deposit obligation during the current quarter, check the first box on line 16 and go to Part 3.» Read on irs.gov on 2026-12-02.'),
  ('US', 'form_941.de_minimis_record_threshold', '2024-01-01', '100000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/i941--2024.pdf',
   'Instructions for Form 941 (Rev. March 2024), Part 2, line 16 (Tax Liability for the Quarter), De minimis exception: «If you meet the de minimis exception based on the prior quarter and line 12 for the current quarter is $100,000 or more, you must provide a record of your federal tax liability. If you’re a monthly schedule depositor, complete the deposit schedule on line 16. If you’re a semiweekly schedule depositor, attach Schedule B (Form 941).» Read on irs.gov on 2026-12-02.'),
  ('US', 'form_941.de_minimis_threshold', '2025-01-01', '2500.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/i941--2025.pdf',
   'Instructions for Form 941 (Rev. March 2025), Part 2, line 16 (Tax Liability for the Quarter), De minimis exception: «If line 12 is less than $2,500 or line 12 on the prior quarterly return was less than $2,500, and you didn''t incur a $100,000 next-day deposit obligation during the current quarter, check the first box on line 16 and go to Part 3.» Read on irs.gov on 2026-12-02.'),
  ('US', 'form_941.de_minimis_record_threshold', '2025-01-01', '100000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/i941--2025.pdf',
   'Instructions for Form 941 (Rev. March 2025), Part 2, line 16 (Tax Liability for the Quarter), De minimis exception: «If you meet the de minimis exception based on the prior quarter and line 12 for the current quarter is $100,000 or more, you must provide a record of your federal tax liability. If you’re a monthly schedule depositor, complete the deposit schedule on line 16. If you’re a semiweekly schedule depositor, attach Schedule B (Form 941).» Read on irs.gov on 2026-12-02.'),
  ('US', 'form_941.de_minimis_threshold', '2026-01-01', '2500.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/i941--2026.pdf',
   'Instructions for Form 941 (Rev. March 2026), Part 2, line 16 (Tax Liability for the Quarter), De minimis exception: «If line 12 is less than $2,500 or line 12 on the prior quarterly return was less than $2,500, and you didn’t incur a $100,000 next-day deposit obligation during the current quarter, check the first box on line 16 and go to Part 3.» Read on irs.gov on 2026-12-02.'),
  ('US', 'form_941.de_minimis_record_threshold', '2026-01-01', '100000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/i941--2026.pdf',
   'Instructions for Form 941 (Rev. March 2026), Part 2, line 16 (Tax Liability for the Quarter), De minimis exception: «If you meet the de minimis exception based on the prior quarter and line 12 for the current quarter is $100,000 or more, you must provide a record of your federal tax liability. If you’re a monthly schedule depositor, complete the deposit schedule on line 16. If you’re a semiweekly schedule depositor, attach Schedule B (Form 941).» Read on irs.gov on 2026-12-02.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
