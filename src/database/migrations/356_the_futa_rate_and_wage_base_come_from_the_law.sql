-- ============================================================
-- 356 · THE FUTA RATE AND WAGE BASE COME WITH THE SCHEMA (#123, MNE-001-327)
--
-- FUTA reads futa.wage_base, futa.rate and futa.max_credit_rate from legal_parameters on
-- the pay date, once per run, and charges the rate less the maximum credit on the wages
-- under the base; it refuses by key (error.LEGAL_PARAMETER_NOT_IN_FORCE) on a date with no
-- row in force. No migration loaded them, so without this every US pay run would refuse.
-- Before, the calculator read futa_wage_base and futa_rate_net from 009's 2026
-- tax_parameters row and fell back to the literals 7000 and 0.006 when they were missing.
--
-- Three keys, not one net rate: the law states the rate (6.0 %) and the credit for state
-- unemployment taxes (up to 5.4 %) apart, and a credit reduction state lowers the credit,
-- not the rate (Form 940, Schedule A; MNE-001-981 reads it per state and year).
--
-- One row per key and year, in force from 1 January: the base caps the wages PAID in a
-- calendar year. Each figure is quoted from the IRS Publication 15 (Circular E), Employer's
-- Tax Guide, of its year, section 14 (Federal Unemployment (FUTA) Tax), read on irs.gov on
-- 2026-12-01; the three editions state the same figures. The 2026 URL is the archived
-- edition (irs-prior/p15--2026.pdf), which stays when the current p15.pdf turns to 2027; on
-- 2026-12-01 both files were byte for byte the same.
--
-- No backfill and no NULL: nine whole rows. A base that already holds one of these keys on
-- one of these dates keeps it (the unique key of 080 and DO NOTHING); nothing else is read
-- or written. The futa_* keys of 009's 2026 tax_parameters row have no reader left and are
-- not touched here.
--
-- CONTRACT: schema data, compatible. Additive: nine rows of a global reference table. No
-- row-level-security change: legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'futa.wage_base', '2024-01-01', '7000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 14 (Federal Unemployment (FUTA) Tax): «For 2024, the FUTA tax rate is 6.0%. The tax applies to the first $7,000 you pay to each employee as wages during the year. The $7,000 is the federal wage base.» Read on irs.gov on 2026-12-01.'),
  ('US', 'futa.rate', '2024-01-01', '0.0600', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 14 (Federal Unemployment (FUTA) Tax): «For 2024, the FUTA tax rate is 6.0%. The tax applies to the first $7,000 you pay to each employee as wages during the year.» Read on irs.gov on 2026-12-01.'),
  ('US', 'futa.max_credit_rate', '2024-01-01', '0.0540', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 14 (Federal Unemployment (FUTA) Tax): «Generally, you can take a credit against your FUTA tax for amounts you paid into state unemployment funds. The credit may be as much as 5.4% of FUTA taxable wages. If you’re entitled to the maximum 5.4% credit, the FUTA tax rate after credit is 0.6%.» Read on irs.gov on 2026-12-01.'),
  ('US', 'futa.wage_base', '2025-01-01', '7000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 14 (Federal Unemployment (FUTA) Tax): «For 2025, the FUTA tax rate is 6.0%. The tax applies to the first $7,000 you pay to each employee as wages during the year. The $7,000 is the federal wage base.» Read on irs.gov on 2026-12-01.'),
  ('US', 'futa.rate', '2025-01-01', '0.0600', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 14 (Federal Unemployment (FUTA) Tax): «For 2025, the FUTA tax rate is 6.0%. The tax applies to the first $7,000 you pay to each employee as wages during the year.» Read on irs.gov on 2026-12-01.'),
  ('US', 'futa.max_credit_rate', '2025-01-01', '0.0540', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 14 (Federal Unemployment (FUTA) Tax): «Generally, you can take a credit against your FUTA tax for amounts you paid into state unemployment funds. The credit may be as much as 5.4% of FUTA taxable wages. If you’re entitled to the maximum 5.4% credit, the FUTA tax rate after credit is 0.6%.» Read on irs.gov on 2026-12-01.'),
  ('US', 'futa.wage_base', '2026-01-01', '7000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 14 (Federal Unemployment (FUTA) Tax): «For 2026, the FUTA tax rate is 6.0%. The tax applies to the first $7,000 you pay to each employee as wages during the year. The $7,000 is the federal wage base.» Read on irs.gov on 2026-12-01.'),
  ('US', 'futa.rate', '2026-01-01', '0.0600', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 14 (Federal Unemployment (FUTA) Tax): «For 2026, the FUTA tax rate is 6.0%. The tax applies to the first $7,000 you pay to each employee as wages during the year.» Read on irs.gov on 2026-12-01.'),
  ('US', 'futa.max_credit_rate', '2026-01-01', '0.0540', 'rate',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 14 (Federal Unemployment (FUTA) Tax): «Generally, you can take a credit against your FUTA tax for amounts you paid into state unemployment funds. The credit may be as much as 5.4% of FUTA taxable wages. If you’re entitled to the maximum 5.4% credit, the FUTA tax rate after credit is 0.6%.» Read on irs.gov on 2026-12-01.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
