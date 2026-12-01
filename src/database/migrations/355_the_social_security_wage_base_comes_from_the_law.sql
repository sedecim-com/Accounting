-- ============================================================
-- 355 · THE SOCIAL SECURITY WAGE BASE COMES WITH THE SCHEMA (#91, MNE-001-275)
--
-- FICA (employee and employer) reads ss.wage_base from legal_parameters on the pay date,
-- and box 3 of the W-2 on 31 December of its year; both refuse by key
-- (error.LEGAL_PARAMETER_NOT_IN_FORCE) on a date with no row in force. No migration loaded
-- it, so without this every US pay run and W-2 would refuse. Before, the cap had three
-- sources and none right: 168,600 in 009's 2026 tax_parameters row and as a fallback
-- literal of fica-calculator.ts, and {2026: 183600} in w2-generator.ts.
--
-- One row per year, in force from 1 January: the base caps the wages PAID in a calendar
-- year («the maximum wage subject to the tax for the year», Publication 15). Each figure
-- is quoted from the IRS Publication 15 (Circular E), Employer's Tax Guide, of its year,
-- read on irs.gov on 2026-12-01. The acceptance asks for the SSA «Contribution and Benefit
-- Base» page; ssa.gov refuses automated requests from this environment, so this DEVIATES:
-- the source is the IRS's official employer guide, which states the base of each year and
-- is what an employer withholds by. The 2026 URL is the archived edition
-- (irs-prior/p15--2026.pdf), which stays when the current p15.pdf turns to 2027; on
-- 2026-12-01 both files were byte for byte the same.
--
-- No backfill and no NULL: three whole rows. A base that already holds ss.wage_base on one
-- of these dates keeps it (the unique key of 080 and DO NOTHING); nothing else is read or
-- written. The ss_wage_base key of 009's 2026 tax_parameters row (168,600) has no reader
-- left and is not touched here.
--
-- CONTRACT: schema data, compatible. Additive: three rows of a global reference table. No
-- row-level-security change: legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'ss.wage_base', '2024-01-01', '168600.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 9 (Withholding From Employees'' Wages): «The wage base limit is the maximum wage subject to the tax for the year. […] For 2024, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total). The social security wage base limit is $168,600.» Read on irs.gov on 2026-12-01.'),
  ('US', 'ss.wage_base', '2025-01-01', '176100.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 9 (Withholding From Employees'' Wages): «The wage base limit is the maximum wage subject to the tax for the year. […] For 2025, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total). The social security wage base limit is $176,100.» Read on irs.gov on 2026-12-01.'),
  ('US', 'ss.wage_base', '2026-01-01', '184500.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 9 (Withholding From Employees'' Wages): «The wage base limit is the maximum wage subject to the tax for the year. […] For 2026, the social security tax rate is 6.2% (amount withheld) each for the employer and employee (12.4% total). The social security wage base limit is $184,500.» Read on irs.gov on 2026-12-01.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
