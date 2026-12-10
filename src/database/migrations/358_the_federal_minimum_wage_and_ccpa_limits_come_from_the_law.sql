-- ============================================================
-- 358 · THE FEDERAL MINIMUM WAGE AND THE CCPA LIMITS COME WITH THE SCHEMA (#123, MNE-001-327)
--
-- The garnishment cascade (garnishment-engine.ts) reads minimum_wage.federal_hourly,
-- ccpa.weekly_minimum_wage_multiple, ccpa.creditor_share and the four
-- ccpa.support_share.* from legal_parameters on the pay date, once per run and only
-- when a worker has a live order; the order writer reads the shares on the order's
-- start date. Without a row in force it refuses by key (error.LEGAL_PARAMETER_NOT_IN_FORCE).
-- Before, the engine carried the constants FMW_PER_HOUR = 7.25, 0.25, 30 × and
-- 0.50 / 0.55 / 0.60 / 0.65; the figures do not change, they move here.
--
-- THE LAW, as read on dol.gov on 2026-12-01:
--   · FLSA §6, on the WHD minimum wage page: "The federal minimum wage is $7.25 per
--     hour effective July 24, 2009."
--   · CCPA Title III, §303 (15 U.S.C. 1673), in WH Publication 1280 (Rev. 8/77),
--     "The Federal Wage Garnishment Law", linked from WHD's wage garnishment page.
--     Its footnote dates each text: Public Law 90-321, enacted 5/29/68, effective
--     7/1/70 (§303(a): 25 % or the excess over thirty times the federal minimum
--     hourly wage "in effect at the time the earnings are payable"); Public Law 95-30,
--     enacted 5/23/77, effective 6/1/77 (§303(b)(2): 50 % / 60 % for a support order,
--     deemed 55 % / 65 % for a period before the last twelve weeks).
--   · Fact Sheet #30 (December 2024) states the same figures today.
--
-- FOUR SUPPORT KEYS, NOT TWO AND AN ADDITION: §303(b)(2) states four figures
-- (50, 60, 55, 65), and the engine applies the one that answers the worker's two
-- facts. THE MULTIPLE IS ITS OWN KEY (unit hours): the floor is the multiple times the
-- federal minimum wage in force on the pay date. Other pay periods use the weekly
-- equivalent, which gives Fact Sheet #30's table (435.00 / 471.25 / 942.50).
--
-- No backfill and no NULL: seven whole rows. Pay dates before 2009-07-24 (the minimum
-- wage) or 1977-06-01 (the support shares) read no row and refuse. A base that already
-- holds one of these keys on one of these dates keeps it (the unique key of 080 and DO
-- NOTHING); nothing else is read or written.
--
-- CONTRACT: schema data, compatible. Additive: seven rows of a global reference
-- table. No row-level-security change: legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('US', 'minimum_wage.federal_hourly', '2009-07-24', '7.2500', 'USD',
   'https://www.dol.gov/agencies/whd/minimum-wage',
   'FLSA §6, U.S. Department of Labor, Wage and Hour Division, Minimum Wage: «The federal minimum wage provisions are contained in the Fair Labor Standards Act (FLSA). The federal minimum wage is $7.25 per hour effective July 24, 2009.» Read on dol.gov on 2026-12-01.'),
  ('US', 'ccpa.creditor_share', '1970-07-01', '0.2500', 'rate',
   'https://www.dol.gov/sites/dolgov/files/WHD/legacy/files/garn01.pdf',
   'CCPA §303(a) (15 U.S.C. 1673), Public Law 90-321, effective 7/1/70 (WH Publication 1280): the garnished part of disposable earnings for any workweek «may not exceed (1) 25 per centum of his disposable earnings for that week, or (2) the amount by which his disposable earnings for that week exceed thirty times the Federal minimum hourly wage prescribed by section 6(a)(1) of the Fair Labor Standards Act of 1938 in effect at the time the earnings are payable, whichever is less.» Fact Sheet #30 (December 2024, https://www.dol.gov/agencies/whd/fact-sheets/30-cppa): «the weekly amount may not exceed the lesser of two figures: 25% of the employee’s disposable earnings, or the amount by which an employee’s disposable earnings are greater than 30 times the federal minimum wage (currently $7.25 an hour).» Read on dol.gov on 2026-12-01.'),
  ('US', 'ccpa.weekly_minimum_wage_multiple', '1970-07-01', '30.0000', 'hours',
   'https://www.dol.gov/sites/dolgov/files/WHD/legacy/files/garn01.pdf',
   'CCPA §303(a)(2) (15 U.S.C. 1673), Public Law 90-321, effective 7/1/70 (WH Publication 1280): «the amount by which his disposable earnings for that week exceed thirty times the Federal minimum hourly wage prescribed by section 6(a)(1) of the Fair Labor Standards Act of 1938 in effect at the time the earnings are payable». Fact Sheet #30 (December 2024, https://www.dol.gov/agencies/whd/fact-sheets/30-cppa): «if the pay period is weekly and disposable earnings are $217.50 ($7.25 × 30) or less, there can be no garnishment.» Read on dol.gov on 2026-12-01.'),
  ('US', 'ccpa.support_share.supporting_other_family', '1977-06-01', '0.5000', 'rate',
   'https://www.dol.gov/sites/dolgov/files/WHD/legacy/files/garn01.pdf',
   'CCPA §303(b)(2)(A) (15 U.S.C. 1673), Public Law 95-30, effective 6/1/77 (WH Publication 1280): for a support order, «(A) where such individual is supporting his spouse or dependent child (other than a spouse or child with respect to whose support such order is used), 50 per centum of such individual’s disposable earnings for that week». Fact Sheet #30 (December 2024, https://www.dol.gov/agencies/whd/fact-sheets/30-cppa): «The garnishment law allows up to 50% of a worker’s disposable earnings to be garnished for these purposes if the worker is supporting another spouse or child». Read on dol.gov on 2026-12-01.'),
  ('US', 'ccpa.support_share.not_supporting_other_family', '1977-06-01', '0.6000', 'rate',
   'https://www.dol.gov/sites/dolgov/files/WHD/legacy/files/garn01.pdf',
   'CCPA §303(b)(2)(B) (15 U.S.C. 1673), Public Law 95-30, effective 6/1/77 (WH Publication 1280): for a support order, «(B) where such individual is not supporting such a spouse or dependent child described in clause (A), 60 per centum of such individual’s disposable earnings for that week». Fact Sheet #30 (December 2024, https://www.dol.gov/agencies/whd/fact-sheets/30-cppa): «or up to 60% if the worker is not.» Read on dol.gov on 2026-12-01.'),
  ('US', 'ccpa.support_share.supporting_other_family_arrears', '1977-06-01', '0.5500', 'rate',
   'https://www.dol.gov/sites/dolgov/files/WHD/legacy/files/garn01.pdf',
   'CCPA §303(b)(2) (15 U.S.C. 1673), Public Law 95-30, effective 6/1/77 (WH Publication 1280): «the 50 per centum specified in clause (A) shall be deemed to be 55 per centum and the 60 per centum specified in clause (B) shall be deemed to be 65 per centum, if and to the extent that such earnings are subject to garnishment to enforce a support order with respect to a period which is prior to the twelve-week period which ends with the beginning of such workweek.» Fact Sheet #30 (December 2024, https://www.dol.gov/agencies/whd/fact-sheets/30-cppa): «An additional 5% may be garnished for support payments more than l2 weeks in arrears.» (sic: the page prints a lowercase l). Read on dol.gov on 2026-12-01.'),
  ('US', 'ccpa.support_share.not_supporting_other_family_arrears', '1977-06-01', '0.6500', 'rate',
   'https://www.dol.gov/sites/dolgov/files/WHD/legacy/files/garn01.pdf',
   'CCPA §303(b)(2) (15 U.S.C. 1673), Public Law 95-30, effective 6/1/77 (WH Publication 1280): «the 50 per centum specified in clause (A) shall be deemed to be 55 per centum and the 60 per centum specified in clause (B) shall be deemed to be 65 per centum, if and to the extent that such earnings are subject to garnishment to enforce a support order with respect to a period which is prior to the twelve-week period which ends with the beginning of such workweek.» Fact Sheet #30 (December 2024, https://www.dol.gov/agencies/whd/fact-sheets/30-cppa): «An additional 5% may be garnished for support payments more than l2 weeks in arrears.» (sic: the page prints a lowercase l). Read on dol.gov on 2026-12-01.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
