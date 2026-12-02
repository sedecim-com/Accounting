-- ============================================================
-- 366 · THE FUTA CREDIT REDUCTION STATES OF EACH YEAR COME FROM SCHEDULE A
--       (#1084, MNE-001-981, part 2 of 2)
--
-- A state that has not repaid the advances to its unemployment account reduces the
-- FUTA credit of every employer paying wages there: IRC §3302(c)(2)(A),
-- https://uscode.house.gov/us/usc/t26/s3302/, read on 2026-12-02: the credits «shall be
-- reduced— … by 5 percent of the tax imposed by section 3301 with respect to the wages
-- paid by such taxpayer during such taxable year which are attributable to such State»,
-- and by an additional 5 percent each succeeding consecutive year. The Department of
-- Labor determines the states and rates each November; its list did not open from here
-- (www.dol.gov served no list, oui.doleta.gov refused), so the rates are the IRS's own:
-- the Schedule A (Form 940) of each year, which prints them, read on irs.gov on
-- 2026-12-02 (the archived editions irs-prior/f940sa--YYYY.pdf; the 2026 one, «Created
-- 11/17/26», is byte for byte the current f940sa.pdf).
--
-- Two kinds of rows, from 1 January of each year, read by
-- src/services/payroll/usa/federal/futa-credit-reduction.ts:
--  · futa.credit_reduction.<state> — the rate (unit 'rate') of a state on the year's
--    list. A state that leaves the list gets a 0 row the year it leaves (NY in 2025,
--    VI in 2026), so that the timeline read on a pay date —the last known rate the
--    accrual uses— is not left on the old rate.
--  · futa.credit_reduction.list — how many states the year's list names (unit
--    'states'). It says the list of THAT year was loaded: Form 940 refuses a year
--    whose list row is not of that year (error.LEGAL_PARAMETER_NOT_IN_FORCE), and a
--    state with no row of a loaded year is not a credit reduction state that year.
--    A later year is loaded by a new migration with its own rows; nothing is updated.
--
-- WHAT IT DOES TO EXISTING DATA: inserts 11 rows of a global reference table (a base
-- that already holds one keeps it: the unique key of 080 and DO NOTHING). Nothing is
-- updated or deleted. Paychecks already calculated keep their FUTA; a run calculated
-- again in a credit reduction state accrues it (panel key us_futa_credit_reduction_accrual).
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change:
-- legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  -- 2024 · California, New York and the U.S. Virgin Islands
  ('US', 'futa.credit_reduction.list', '2024-01-01', '3', 'states', 'https://www.irs.gov/pub/irs-prior/f940sa--2024.pdf',
   'Schedule A (Form 940) for 2024, Instructions, Specific Instructions: «Credit reduction states for 2024. The credit reduction rate for California and New York is 0.009 (0.9%). The credit reduction rate for the U.S. Virgin Islands is 0.042 (4.2%).» Three states. Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.credit_reduction.CA', '2024-01-01', '0.0090', 'rate', 'https://www.irs.gov/pub/irs-prior/f940sa--2024.pdf',
   'Schedule A (Form 940) for 2024: «The credit reduction rate for California and New York is 0.009 (0.9%).» Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.credit_reduction.NY', '2024-01-01', '0.0090', 'rate', 'https://www.irs.gov/pub/irs-prior/f940sa--2024.pdf',
   'Schedule A (Form 940) for 2024: «The credit reduction rate for California and New York is 0.009 (0.9%).» Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.credit_reduction.VI', '2024-01-01', '0.0420', 'rate', 'https://www.irs.gov/pub/irs-prior/f940sa--2024.pdf',
   'Schedule A (Form 940) for 2024: «The credit reduction rate for the U.S. Virgin Islands is 0.042 (4.2%).» Read on irs.gov on 2026-12-02.'),
  -- 2025 · California and the U.S. Virgin Islands; New York leaves the list
  ('US', 'futa.credit_reduction.list', '2025-01-01', '2', 'states', 'https://www.irs.gov/pub/irs-prior/f940sa--2025.pdf',
   'Schedule A (Form 940) for 2025, Instructions, Specific Instructions: «Credit reduction states for 2025. The credit reduction rate for California is 0.012 (1.2%). The credit reduction rate for the U.S. Virgin Islands is 0.045 (4.5%).» Two states. Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.credit_reduction.CA', '2025-01-01', '0.0120', 'rate', 'https://www.irs.gov/pub/irs-prior/f940sa--2025.pdf',
   'Schedule A (Form 940) for 2025: «The credit reduction rate for California is 0.012 (1.2%).» Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.credit_reduction.NY', '2025-01-01', '0.0000', 'rate', 'https://www.irs.gov/pub/irs-prior/f940sa--2025.pdf',
   'Schedule A (Form 940) for 2025 names California and the U.S. Virgin Islands only («Credit reduction states for 2025. The credit reduction rate for California is 0.012 (1.2%). The credit reduction rate for the U.S. Virgin Islands is 0.045 (4.5%).»): New York is not a credit reduction state in 2025. Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.credit_reduction.VI', '2025-01-01', '0.0450', 'rate', 'https://www.irs.gov/pub/irs-prior/f940sa--2025.pdf',
   'Schedule A (Form 940) for 2025: «The credit reduction rate for the U.S. Virgin Islands is 0.045 (4.5%).» Read on irs.gov on 2026-12-02.'),
  -- 2026 · California only; the U.S. Virgin Islands leave the list
  ('US', 'futa.credit_reduction.list', '2026-01-01', '1', 'states', 'https://www.irs.gov/pub/irs-prior/f940sa--2026.pdf',
   'Schedule A (Form 940) for 2026 (Created 11/17/26), Instructions, Specific Instructions: «Credit reduction state for 2026. The credit reduction rate for California is 0.015 (1.5%).» Instructions for Form 940 (2026): «For 2026, California is the only credit reduction state.» One state. Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.credit_reduction.CA', '2026-01-01', '0.0150', 'rate', 'https://www.irs.gov/pub/irs-prior/f940sa--2026.pdf',
   'Schedule A (Form 940) for 2026: «The credit reduction rate for California is 0.015 (1.5%).» Read on irs.gov on 2026-12-02.'),
  ('US', 'futa.credit_reduction.VI', '2026-01-01', '0.0000', 'rate', 'https://www.irs.gov/pub/irs-prior/f940sa--2026.pdf',
   'Schedule A (Form 940) for 2026 names California only («Credit reduction state for 2026. The credit reduction rate for California is 0.015 (1.5%).»; Instructions for Form 940 (2026): «For 2026, California is the only credit reduction state.»): the U.S. Virgin Islands are not a credit reduction state in 2026. Read on irs.gov on 2026-12-02.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
