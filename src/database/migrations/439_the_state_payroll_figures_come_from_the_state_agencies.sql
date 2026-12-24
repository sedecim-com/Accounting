-- ============================================================
-- 439 · THE STATE PAYROLL FIGURES COME FROM THE STATE AGENCIES (#662, MNE-001-514, part 2)
--
-- 009 seeded 23 state rows for 2026 with no source: five tax_parameters rows (US-CA,
-- US-NY, US-IL, US-TX, US-FL) and 18 income tax brackets (nine of California, nine of
-- New York, single only). None of the 18 brackets is what its agency publishes for 2026,
-- nor are five of the figures the payroll read (California's SDI rate, New York's SUTA
-- wage base, and Illinois's SUTA wage base, SUTA rate and exemption).
--
-- This migration changes none of those rows. It loads the published figures as NEW rows,
-- each with its source, and the state engines read only these (state-figures.ts):
--
-- 1. legal_parameters, one key per figure and state, the state as the last segment:
--    suta.wage_base.<ST>, suta.new_employer_rate.<ST>, sdi.employee_rate.<ST>,
--    sit.flat_rate.<ST>, sit.personal_exemption.<ST>. Read on the PAY date.
-- 2. tax_tables, tax type 'sit_withholding': the agencies' annual WITHHOLDING schedules
--    for a single person. A type of its own because 009's 'sit' rows hold the same
--    natural key (417) and stay stored, unread.
--
-- 2026 is complete for the five states. 2027 is what the agencies had published when
-- this was written (2026-12-24): California complete; New York without its new employer
-- rate; Illinois without its new employer rate (below); Texas and Florida name no 2027
-- figure. A state and year with a figure missing is refused by key, never answered with
-- another year's.
--
-- NOT VERIFIED, SO NOT LOADED: the 2027 new employer rate of Illinois. The report EA-50
-- (11/2026) prints an entry rate of 3.750 % «includes the 0.550% Fund Building Rate», and
-- section 1506.6 of the Unemployment Insurance Act, as the IDES handbook of 09/2025
-- prints it, adds «an additional surcharge of 0.350%» for 2027 that the report does not
-- mention. Which of the two an employer owes is for IDES to say.
--
-- WHAT THE FIGURES ARE, AND WHAT IS STILL MISSING. The brackets are California's Method B
-- table 5 and New York's Method II annual schedule, with Method III from 1,077,550 (a
-- percentage of ALL the net wages: stored as a bracket whose base tax is its floor times
-- its rate). The rest of each method (California's low income exemption, standard
-- deduction and exemption credit; New York's deduction and exemptions; the 60 cents a
-- week New York law caps the disability contribution at; the allowances of Form IL-W-4)
-- is MNE-001-985. Seven keys of 009 no code reads stay out too, with no row here.
--
-- WHAT IT DOES TO EXISTING DATA: inserts 22 rows of legal_parameters and 46 of tax_tables.
-- It updates and deletes nothing. A base that already holds one of these rows with the
-- same figure keeps its own; with a different one the migration stops, names the rows
-- and changes nothing. Paychecks already calculated keep their figures.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change: tax_tables and
-- legal_parameters are global reference tables (008, 080).
-- ROLLBACK: DELETE FROM tax_tables WHERE tax_type = 'sit_withholding'; and the rows of
-- legal_parameters whose key is one of the five above with a state suffix.
-- ============================================================

CREATE TEMP TABLE state_figures_439 (
  jurisdiction text, key text, effective_from date, value text, unit text, source_url text, source_note text
) ON COMMIT DROP;

INSERT INTO state_figures_439 (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  -- California · Employment Development Department
  ('US', 'suta.wage_base.CA', '2026-01-01', '7000.0000', 'USD',
   'https://edd.ca.gov/siteassets/files/pdf_pub_ctr/de44.pdf',
   'EDD, California Employer''s Guide 2026, DE 44 Rev. 52 (4-26), page ii: «The 2026 taxable wage limit is $7,000 per employee.» Read on 2026-12-24.'),
  ('US', 'suta.new_employer_rate.CA', '2026-01-01', '0.0340', 'rate',
   'https://edd.ca.gov/siteassets/files/pdf_pub_ctr/de44.pdf',
   'EDD, California Employer''s Guide 2026, DE 44 Rev. 52 (4-26), page ii: «The UI tax rate for new employers is 3.4 percent (.034) for a period of two to three years.» Read on 2026-12-24.'),
  ('US', 'sdi.employee_rate.CA', '2026-01-01', '0.0130', 'rate',
   'https://edd.ca.gov/siteassets/files/pdf_pub_ctr/de44.pdf',
   'EDD, California Employer''s Guide 2026, DE 44 Rev. 52 (4-26), page ii: «The 2026 SDI withholding rate is 1.3 percent (.013), which provides for both State Disability Insurance (SDI) and Paid Family Leave (PFL) benefits.» «There is no SDI taxable wage limit beginning January 1, 2024.» Read on 2026-12-24.'),
  ('US', 'suta.wage_base.CA', '2027-01-01', '7000.0000', 'USD',
   'https://edd.ca.gov/en/payroll_taxes/rates_and_withholding/',
   'EDD, Contribution Rates, Withholding Schedules, and Meals and Lodging Values, UI Rate: «The UI rate schedule for 2027 is Schedule F+. […] The taxable wage limit is $7,000 per employee, per calendar year.» Read on 2026-12-24.'),
  ('US', 'suta.new_employer_rate.CA', '2027-01-01', '0.0340', 'rate',
   'https://edd.ca.gov/en/payroll_taxes/rates_and_withholding/',
   'EDD, Contribution Rates, Withholding Schedules, and Meals and Lodging Values, UI Rate, the section that gives the 2027 schedule: «New employers are assigned a 3.4 percent UI rate for two to three years.» Read on 2026-12-24.'),
  ('US', 'sdi.employee_rate.CA', '2027-01-01', '0.0140', 'rate',
   'https://edd.ca.gov/en/payroll_taxes/rates_and_withholding/',
   'EDD, Contribution Rates, Withholding Schedules, and Meals and Lodging Values, SDI Rate: «The SDI withholding rate for 2027 is 1.4 percent. Effective January 1, 2024, all wages are subject to SDI contributions.» Read on 2026-12-24.'),
  -- New York · Department of Taxation and Finance, Department of Labor, Workers' Compensation Law
  ('US', 'suta.wage_base.NY', '2026-01-01', '17600.0000', 'USD',
   'https://www.tax.ny.gov/pdf/current_forms/wt/nys45i.pdf',
   'New York State, Instructions for Form NYS-45, NYS-45-I (1/26), page 2: «The wage base for 2026 is $17,600.» Read on 2026-12-24.'),
  ('US', 'suta.new_employer_rate.NY', '2026-01-01', '0.0410', 'rate',
   'https://dol.ny.gov/bizserve/ui/prg/rate',
   'New York State Department of Labor, Unemployment Insurance Rate Information: «For 2026, the range of New York State unemployment insurance contribution rates is as follows», column «Total», «New Employer rate: 4.1%». The page does not split it; NYS-45-I (1/26) reports the 0.075% of the re-employment service fund on a line of its own and also calls their sum the rate. Read on 2026-12-24.'),
  ('US', 'sdi.employee_rate.NY', '2026-01-01', '0.0050', 'rate',
   'https://www.nysenate.gov/legislation/laws/WKC/209',
   'New York Workers'' Compensation Law, section 209(3)(a): «In no event may the employee''s weekly contribution for disability premium exceed one-half of one per centum of the employee''s wages paid to him or her, but not in excess of sixty cents per week.» The law names no year; the row is dated for the year it was read in force. The cap of sixty cents a week is not in this rate (MNE-001-985). Read on 2026-12-24.'),
  ('US', 'suta.wage_base.NY', '2027-01-01', '18600.0000', 'USD',
   'https://dol.ny.gov/bizserve/ui/prg/filing',
   'New York State Department of Labor, Unemployment Insurance Wage Base Figures: «Current Rate (2027): $18,600.» Read on 2026-12-24.'),
  ('US', 'sdi.employee_rate.NY', '2027-01-01', '0.0050', 'rate',
   'https://www.nysenate.gov/legislation/laws/WKC/209',
   'New York Workers'' Compensation Law, section 209(3)(a): «In no event may the employee''s weekly contribution for disability premium exceed one-half of one per centum of the employee''s wages paid to him or her, but not in excess of sixty cents per week.» The law names no year and no end; read in force on 2026-12-24. The cap of sixty cents a week is not in this rate (MNE-001-985).'),
  -- Illinois · Department of Revenue, Department of Employment Security
  ('US', 'sit.flat_rate.IL', '2026-01-01', '0.0495', 'rate',
   'https://tax.illinois.gov/content/dam/soi/en/web/tax/forms/withholding/documents/2026/il-700-t.pdf',
   'Illinois Department of Revenue, 2026 Booklet IL-700-T (R-12/25), page 3: «The income tax rate is 4.95 percent and the exemption allowance is $2,925.» Read on 2026-12-24.'),
  ('US', 'sit.personal_exemption.IL', '2026-01-01', '2925.0000', 'USD',
   'https://tax.illinois.gov/content/dam/soi/en/web/tax/forms/withholding/documents/2026/il-700-t.pdf',
   'Illinois Department of Revenue, 2026 Booklet IL-700-T (R-12/25), page 3: «The income tax rate is 4.95 percent and the exemption allowance is $2,925.» One allowance of Form IL-W-4, Line 1, a year. Read on 2026-12-24.'),
  ('US', 'suta.wage_base.IL', '2026-01-01', '14250.0000', 'USD',
   'https://ides.illinois.gov/content/dam/soi/en/web/ides/ides_forms_and_publications/EA-50_2026.pdf',
   'Illinois Department of Employment Security, 2026 State Experience Factor and Employers'' UI Contribution Rates, EA-50 (11/2025), Wage Limitation: «Only the first $14,250 of wages paid to a worker in the calendar year 2026 are subject to the payment of contributions.» Read on 2026-12-24.'),
  ('US', 'suta.new_employer_rate.IL', '2026-01-01', '0.0335', 'rate',
   'https://ides.illinois.gov/content/dam/soi/en/web/ides/ides_forms_and_publications/EA-50_2026.pdf',
   'Illinois Department of Employment Security, 2026 State Experience Factor and Employers'' UI Contribution Rates, EA-50 (11/2025), page 3: «Most employers who became liable for the payment of contributions on or after January 1, 2024 will pay at the entry rate of 3.350%.» «The above entry rate includes the 0.550% Fund Building Rate in effect for 2026.» New employers of NAICS sector 56 pay 3.450%. Read on 2026-12-24.'),
  ('US', 'sit.flat_rate.IL', '2027-01-01', '0.0495', 'rate',
   'https://tax.illinois.gov/content/dam/soi/en/web/tax/forms/withholding/documents/2027/il-700-t.pdf',
   'Illinois Department of Revenue, 2027 Booklet IL-700-T (R-12/26), «Effective January 1, 2027», page 3: «The income tax rate is 4.95 percent and the exemption allowance is $3,025.» Read on 2026-12-24.'),
  ('US', 'sit.personal_exemption.IL', '2027-01-01', '3025.0000', 'USD',
   'https://tax.illinois.gov/content/dam/soi/en/web/tax/forms/withholding/documents/2027/il-700-t.pdf',
   'Illinois Department of Revenue, 2027 Booklet IL-700-T (R-12/26), «Effective January 1, 2027», page 3: «The income tax rate is 4.95 percent and the exemption allowance is $3,025.» One allowance of Form IL-W-4, Line 1, a year. Read on 2026-12-24.'),
  ('US', 'suta.wage_base.IL', '2027-01-01', '14592.0000', 'USD',
   'https://ides.illinois.gov/content/dam/soi/en/web/ides/ides_forms_and_publications/EA-50-2027.pdf',
   'Illinois Department of Employment Security, 2027 State Experience Factor and Employers'' UI Contribution Rates, EA-50 (11/2026), Wage Limitation: «Only the first $14,592 of wages paid to a worker in the calendar year 2027 are subject to the payment of contributions.» Read on 2026-12-24.'),
  -- Texas · Workforce Commission
  ('US', 'suta.wage_base.TX', '2026-01-01', '9000.0000', 'USD',
   'https://www.twc.texas.gov/programs/unemployment-tax/tax-rates',
   'Texas Workforce Commission, Unemployment Insurance Tax Rates: «The maximum amount of taxable wages per employee per calendar year is set by statute and is currently $9,000.» The statute is the Texas Unemployment Compensation Act, section 201.082(1). Read on 2026-12-24.'),
  ('US', 'suta.new_employer_rate.TX', '2026-01-01', '0.0270', 'rate',
   'https://www.twc.texas.gov/programs/unemployment-tax/tax-rates',
   'Texas Workforce Commission, Unemployment Insurance Tax Rates, Entry-Level Rate: «For 2026, the entry-level rate is 2.70% for all groups with no exceptions.» Read on 2026-12-24.'),
  -- Florida · Department of Revenue
  ('US', 'suta.wage_base.FL', '2026-01-01', '7000.0000', 'USD',
   'https://floridarevenue.com/taxes/taxesfees/Pages/rt_rate.aspx',
   'Florida Department of Revenue, Reemployment Tax Rate Information: «The minimum and maximum tax rates for wages paid in 2026 are as follows (based on annual wages up to $7,000 per employee)». Read on 2026-12-24.'),
  ('US', 'suta.new_employer_rate.FL', '2026-01-01', '0.0270', 'rate',
   'https://floridarevenue.com/taxes/taxesfees/Pages/rt_rate.aspx',
   'Florida Department of Revenue, Reemployment Tax Rate Information: «When a new employer becomes liable for reemployment tax, the initial tax rate is 0.0270 (2.7%).» The page gives the rates for wages paid in 2026. Read on 2026-12-24.');

CREATE TEMP TABLE state_brackets_439 (
  jurisdiction text, tax_year int, bracket_order int, bracket_low numeric, bracket_high numeric,
  rate numeric, base_tax numeric
) ON COMMIT DROP;

INSERT INTO state_brackets_439 (jurisdiction, tax_year, bracket_order, bracket_low, bracket_high, rate, base_tax)
VALUES
  -- California 2026 · Method B, Table 5
  ('US-CA', 2026,  1,        0,    11079, 0.0110,      0.00),
  ('US-CA', 2026,  2,    11079,    26264, 0.0220,    121.87),
  ('US-CA', 2026,  3,    26264,    41452, 0.0440,    455.94),
  ('US-CA', 2026,  4,    41452,    57542, 0.0660,   1124.21),
  ('US-CA', 2026,  5,    57542,    72724, 0.0880,   2186.15),
  ('US-CA', 2026,  6,    72724,   371479, 0.1023,   3522.17),
  ('US-CA', 2026,  7,   371479,   445771, 0.1133,  34084.81),
  ('US-CA', 2026,  8,   445771,   742953, 0.1243,  42502.09),
  ('US-CA', 2026,  9,   742953,  1000000, 0.1353,  79441.81),
  ('US-CA', 2026, 10,  1000000,     NULL, 0.1463, 114220.27),
  -- California 2027 · Method B, Table 5
  ('US-CA', 2027,  1,        0,    11456, 0.0110,      0.00),
  ('US-CA', 2027,  2,    11456,    27157, 0.0220,    126.02),
  ('US-CA', 2027,  3,    27157,    42861, 0.0440,    471.44),
  ('US-CA', 2027,  4,    42861,    59498, 0.0660,   1162.42),
  ('US-CA', 2027,  5,    59498,    75197, 0.0880,   2260.46),
  ('US-CA', 2027,  6,    75197,   384109, 0.1023,   3641.97),
  ('US-CA', 2027,  7,   384109,   460927, 0.1133,  35243.67),
  ('US-CA', 2027,  8,   460927,   768213, 0.1243,  43947.15),
  ('US-CA', 2027,  9,   768213,  1000000, 0.1353,  82142.80),
  ('US-CA', 2027, 10,  1000000,     NULL, 0.1463, 113503.58),
  -- New York 2026 · Method II, lines 1 to 10, and Method III (base tax = floor × rate)
  ('US-NY', 2026,  1,        0,     8500, 0.0390,      0.00),
  ('US-NY', 2026,  2,     8500,    11700, 0.0440,    332.00),
  ('US-NY', 2026,  3,    11700,    13900, 0.0515,    472.00),
  ('US-NY', 2026,  4,    13900,    80650, 0.0540,    586.00),
  ('US-NY', 2026,  5,    80650,    96800, 0.0590,   4190.00),
  ('US-NY', 2026,  6,    96800,   107650, 0.0703,   5143.00),
  ('US-NY', 2026,  7,   107650,   157650, 0.0753,   5906.00),
  ('US-NY', 2026,  8,   157650,   215400, 0.0640,   9673.00),
  ('US-NY', 2026,  9,   215400,   265400, 0.1144,  13369.00),
  ('US-NY', 2026, 10,   265400,  1077550, 0.0735,  19091.00),
  ('US-NY', 2026, 11,  1077550,  5000000, 0.1045, 1077550 * 0.1045),
  ('US-NY', 2026, 12,  5000000, 25000000, 0.1110, 5000000 * 0.1110),
  ('US-NY', 2026, 13, 25000000,     NULL, 0.1170, 25000000 * 0.1170),
  -- New York 2027 · Method 2, lines 1 to 10, and Method 3 (base tax = floor × rate)
  ('US-NY', 2027,  1,        0,     8500, 0.0380,      0.00),
  ('US-NY', 2027,  2,     8500,    11700, 0.0430,    323.00),
  ('US-NY', 2027,  3,    11700,    13900, 0.0505,    461.00),
  ('US-NY', 2027,  4,    13900,    80650, 0.0530,    572.00),
  ('US-NY', 2027,  5,    80650,    96800, 0.0580,   4109.00),
  ('US-NY', 2027,  6,    96800,   107650, 0.0694,   5046.00),
  ('US-NY', 2027,  7,   107650,   157650, 0.0744,   5799.00),
  ('US-NY', 2027,  8,   157650,   215400, 0.0630,   9517.00),
  ('US-NY', 2027,  9,   215400,   265400, 0.1187,  13155.00),
  ('US-NY', 2027, 10,   265400,  1077550, 0.0735,  19091.00),
  ('US-NY', 2027, 11,  1077550,  5000000, 0.1045, 1077550 * 0.1045),
  ('US-NY', 2027, 12,  5000000, 25000000, 0.1110, 5000000 * 0.1110),
  ('US-NY', 2027, 13, 25000000,     NULL, 0.1170, 25000000 * 0.1170);

-- ── A base whose rows say something else stops here ─────────────────────

DO $conflicts$
DECLARE
  named text;
BEGIN
  SELECT string_agg(label, '; ' ORDER BY label COLLATE "C")
    INTO named
    FROM (
      SELECT format('legal_parameters %s from %s holds %s, published %s',
                    p.key, p.effective_from, coalesce(p.value, 'no value'), f.value) AS label
        FROM legal_parameters p
        JOIN state_figures_439 f USING (jurisdiction, key, effective_from)
       WHERE CASE WHEN p.value ~ '^-?\d+(\.\d+)?$' THEN p.value::numeric <> f.value::numeric ELSE true END
      UNION ALL
      SELECT format('tax_tables %s sit_withholding %s %s %s bracket %s from %s',
                    t.jurisdiction, t.tax_year, coalesce(t.filing_status, '-'), coalesce(t.pay_frequency, '-'),
                    t.bracket_order, t.effective_from)
        FROM tax_tables t
       WHERE t.tax_type = 'sit_withholding'
         AND t.jurisdiction IN ('US-CA', 'US-NY') AND t.tax_year IN (2026, 2027)
         AND coalesce(t.filing_status, 'single') = 'single'
         AND NOT EXISTS (
               SELECT 1 FROM state_brackets_439 b
                WHERE b.jurisdiction = t.jurisdiction AND b.tax_year = t.tax_year AND b.bracket_order = t.bracket_order
                  AND t.filing_status = 'single' AND t.pay_frequency = 'annual'
                  AND t.effective_from = make_date(b.tax_year, 1, 1)
                  AND t.effective_to = make_date(b.tax_year, 12, 31)
                  AND (t.bracket_low, t.rate, t.base_tax) = (b.bracket_low, b.rate, b.base_tax)
                  AND t.bracket_high IS NOT DISTINCT FROM b.bracket_high)
    ) different;
  IF named IS NOT NULL THEN
    RAISE EXCEPTION '439: this base already holds state payroll figures that are not the published ones: %. Nothing was changed. Compare each with its official source, correct or remove the wrong row and run the migrations again: docs/RUNBOOK.md, «Corregir una cifra de ley».', named
      USING ERRCODE = 'unique_violation';
  END IF;
END
$conflicts$;

-- ── 1 · legal_parameters ────────────────────────────────────────────────

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
SELECT jurisdiction, key, effective_from, value, unit, source_url, source_note
  FROM state_figures_439
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;

-- ── 2 · tax_tables: the annual withholding schedules, single ────────────

WITH source (jurisdiction, tax_year, schedule, bounds, url, note) AS (VALUES
  ('US-CA', 2026, 'method_b_table_5', 'over_but_not_over',
   'https://edd.ca.gov/siteassets/files/pdf_pub_ctr/26methb.pdf',
   'EDD, 2026 Withholding Schedules - Method B, page 7 of 10, Annual Payroll Period, «Method B - Table 5: Single Persons, Dual Income Married or Married with Multiple Employers». Read on 2026-12-24.'),
  ('US-CA', 2027, 'method_b_table_5', 'over_but_not_over',
   'https://edd.ca.gov/siteassets/files/pdf_pub_ctr/27methb.pdf',
   'EDD, 2027 Withholding Schedules - Method B, page 7 of 10, Annual Payroll Period, «Method B - Table 5: Single Persons, Dual Income Married or Married with Multiple Employers». Read on 2026-12-24.'),
  ('US-NY', 2026, 'method_ii_annual_and_iii', 'at_least_but_less_than',
   'https://www.tax.ny.gov/pdf/publications/withholding/nys50_t_nys.pdf',
   'New York State, Publication NYS-50-T-NYS (1/26), Method II Exact Calculation Method, Single, Annual Tax Rate Schedule, page 17, lines 1 to 10; from 1,077,550, Method III Top Income Tax Rates Method, Single, page 22, which multiplies all the annualized net wages by the rate. Read on 2026-12-24.'),
  ('US-NY', 2027, 'method_ii_annual_and_iii', 'at_least_but_less_than',
   'https://www.tax.ny.gov/forms/publications/2027/wt/nys50-t-nys-127.htm',
   'New York State, Publication NYS-50-T-NYS (1/27), Method 2 Exact Calculation Method, Single, Annual Tax Rate Schedule, lines 1 to 10; from 1,077,550, Method 3 Top Income Tax Rates Method, Single, which multiplies all the annualized net wages by the rate. Read on 2026-12-24.')
)
INSERT INTO tax_tables (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order,
                        bracket_low, bracket_high, rate, base_tax, data, effective_from, effective_to)
SELECT b.jurisdiction, 'sit_withholding', b.tax_year, 'single', 'annual', b.bracket_order,
       b.bracket_low, b.bracket_high, b.rate, b.base_tax,
       jsonb_build_object('schedule', s.schedule, 'bounds', s.bounds, 'source_url', s.url, 'source_note', s.note),
       make_date(b.tax_year, 1, 1), make_date(b.tax_year, 12, 31)
  FROM state_brackets_439 b JOIN source s USING (jurisdiction, tax_year)
ON CONFLICT DO NOTHING;
