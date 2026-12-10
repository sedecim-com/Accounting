-- ============================================================
-- 361 · THE US DEPOSIT THRESHOLDS COME WITH THE SCHEMA, AND A STATE ROW MAY
--       CARRY NO DUE DATE (#1084, MNE-001-979)
--
-- An approved US pay run now books its Form 941 tax, its FUTA and each state tax in
-- employer_tax_liabilities with a deposit date. Two figures of the law decide those dates
-- and are read from legal_parameters on the pay date, refusing by key
-- (error.LEGAL_PARAMETER_NOT_IN_FORCE) on a date with no row in force:
--  · federal_deposit.next_day_threshold — $100,000 or more accumulated on a day of a
--    deposit period is due the next business day (IRS Publication 15, section 11);
--  · futa.deposit_threshold — FUTA of a quarter, with what was carried, is deposited only
--    when it is over $500 (section 14).
-- One row per key and year, in force from 1 January, each quoted from the Publication 15
-- of its year, read on irs.gov on 2026-12-02 (the archived editions irs-prior/p15--YYYY.pdf,
-- as migrations 355, 356 and 359 cite them); the three editions state the same figures.
--
-- THE DUE DATE OF A STATE ROW MAY BE UNKNOWN. Each state sets its own deposit schedule;
-- none of the five state sites tried from here opened (edd.ca.gov, tax.ny.gov,
-- twc.texas.gov, floridarevenue.com, tax.illinois.gov: refused), and a date typed from
-- memory would look certain. The row is still booked —it is money owed— with due_date
-- NULL, and the approval names the state in a finding. MNE-001-338 computes them.
--
-- What it does to existing data: six rows of a global reference table, DO NOTHING on the
-- unique key of 080 (a base that already holds one keeps it), and the NOT NULL of
-- employer_tax_liabilities.due_date is dropped: no existing row changes, every one keeps
-- its date. No backfill.
--
-- CONTRACT: schema data, compatible; a column becomes nullable. No row-level-security
-- change: legal_parameters has no tenant by design (080), and the policy of
-- employer_tax_liabilities does not read due_date.
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'federal_deposit.next_day_threshold', '2024-01-01', '100000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 11 (Depositing Taxes), $100,000 Next-Day Deposit Rule: «If you accumulate $100,000 or more in taxes on any day during a monthly or semiweekly deposit period (see Deposit period, earlier in this section), you must deposit the tax by the next business day, whether you’re a monthly or semiweekly schedule depositor.» Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.deposit_threshold', '2024-01-01', '500.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2024.pdf',
   'IRS Publication 15 (2024), section 14 (Federal Unemployment (FUTA) Tax), Depositing FUTA tax: «If your FUTA tax liability for any calendar quarter is $500 or less, you don''t have to deposit the tax. Instead, you may carry it forward and add it to the liability figured in the next quarter to see if you must make a deposit. If your FUTA tax liability for any calendar quarter is over $500 (including any FUTA tax carried forward from an earlier quarter), you must deposit the tax by EFT.» Read on irs.gov on 2026-12-02.'),
  ('US', 'federal_deposit.next_day_threshold', '2025-01-01', '100000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 11 (Depositing Taxes), $100,000 Next-Day Deposit Rule: «If you accumulate $100,000 or more in taxes on any day during a monthly or semiweekly deposit period (see Deposit period, earlier in this section), you must deposit the tax by the next business day, whether you’re a monthly or semiweekly schedule depositor.» Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.deposit_threshold', '2025-01-01', '500.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2025.pdf',
   'IRS Publication 15 (2025), section 14 (Federal Unemployment (FUTA) Tax), Depositing FUTA tax: «If your FUTA tax liability for any calendar quarter is $500 or less, you don''t have to deposit the tax. Instead, you may carry it forward and add it to the liability figured in the next quarter to see if you must make a deposit. If your FUTA tax liability for any calendar quarter is over $500 (including any FUTA tax carried forward from an earlier quarter), you must deposit the tax by EFT.» Read on irs.gov on 2026-12-02.'),
  ('US', 'federal_deposit.next_day_threshold', '2026-01-01', '100000.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 11 (Depositing Taxes), $100,000 Next-Day Deposit Rule: «If you accumulate $100,000 or more in taxes on any day during a monthly or semiweekly deposit period (see Deposit period, earlier in this section), you must deposit the tax by the next business day, whether you’re a monthly or semiweekly schedule depositor. The $100,000 tax liability threshold requiring a next-day deposit is determined before you consider any reduction of your liability for nonrefundable credits.» Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.deposit_threshold', '2026-01-01', '500.0000', 'USD',
   'https://www.irs.gov/pub/irs-prior/p15--2026.pdf',
   'IRS Publication 15 (2026), section 14 (Federal Unemployment (FUTA) Tax), Depositing FUTA tax: «If your FUTA tax liability for any calendar quarter is $500 or less, you don’t have to deposit the tax. Instead, you may carry it forward and add it to the liability figured in the next quarter to see if you must make a deposit. If your FUTA tax liability for any calendar quarter is over $500 (including any FUTA tax carried forward from an earlier quarter), you must deposit the tax by EFT.» Read on irs.gov on 2026-12-02.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;

ALTER TABLE employer_tax_liabilities
  ALTER COLUMN due_date DROP NOT NULL;
