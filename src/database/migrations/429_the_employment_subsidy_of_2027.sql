-- ============================================================
-- 429 · THE EMPLOYMENT SUBSIDY OF 2027 (MNE-001-638, #953)
--
-- The last rows loaded were those of the 2026 decree (migration 095), so a
-- paycheck paid from 1 January 2027 took 15.02 % and the cap of 11,492.66.
--
-- Source: «DECRETO por el que se modifica el diverso que otorga el subsidio para el
-- empleo», DOF 28-12-2026, note 5809124, read on 2026-12-29,
-- https://dof.gob.mx/nota_detalle.php?codigo=5809124&fecha=28/12/2026
-- in force from 1 January 2027 (its Primero transitorio).
--
--   · employment_subsidy.uma_monthly_rate — 17.82 % in January 2027 (its Segundo
--     transitorio), applied to the 2026 UMA, which rules until 31 January:
--     3,566.22 × 17.82 % = 635.50 a month. 17.13 % from 1 February 2027 (its
--     Artículo Único), applied to the UMA in force.
--   · employment_subsidy.monthly_income_cap — 12,699.39 from 1 January 2027.
--
-- NOT LOADED: the 2027 UMA, in force from 1 February and not published yet. Until
-- its rows exist a Mexican paycheck paid from that day is still refused by key,
-- TAX_PARAMETERS_MISSING (080, 407), so the February rate is never multiplied by
-- the 2026 UMA.
--
-- WHAT IT DOES TO EXISTING DATA: inserts three rows. Nothing is updated or deleted.
-- A row the base already holds on any day of 2027 stays when it states the figure the
-- decree gives that day and its unit. IF IT STATES ANOTHER, THE FILE STOPS, names it and
-- loads nothing. The day matters, not only the three dates below: the payroll reads the
-- last row in force, so a rate of 2026 dated 15 January would rule from that day beside
-- the cap of 2027, and withhold a figure no text gives. docs/RUNBOOK.md, «Corregir una
-- cifra de ley», says how to correct that row. The message gives the key, the day and the
-- reason, never what the row holds: its texts are whatever somebody typed. Paychecks
-- already calculated keep their figures; a run not approved yet takes the new ones when
-- it is calculated again.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change:
-- legal_parameters is a global reference table (080). It changes the ISR withheld,
-- the net pay and the SubsidioCausado of the payroll CFDI of 2027.
-- ROLLBACK: a new migration that deletes, of the three keys and dates, only the rows this
-- file inserted: `created_by` empty and the URL and note written below. One a person
-- imported has an author or another note, and stays.
-- ============================================================

DO $discrepancies$
DECLARE
  named text;
BEGIN
  SELECT string_agg(
           p.key || ' from ' || p.effective_from::text || ' states '
             || CASE WHEN p.value IS NULL THEN 'no figure' WHEN p.unit <> d.unit THEN 'another unit' ELSE 'another figure' END
             || ', and the decree says ' || d.value || ' ' || d.unit,
           '; ' ORDER BY p.key COLLATE "C", p.effective_from)
    INTO named
    FROM legal_parameters p
    JOIN (VALUES
      ('employment_subsidy.uma_monthly_rate', DATE '2027-01-01', DATE '2027-02-01', '0.1782', 'rate'),
      ('employment_subsidy.uma_monthly_rate', DATE '2027-02-01', DATE '2028-01-01', '0.1713', 'rate'),
      ('employment_subsidy.monthly_income_cap', DATE '2027-01-01', DATE '2028-01-01', '12699.3900', 'MXN')
    ) AS d (key, since, until, value, unit)
      ON d.key = p.key AND p.effective_from >= d.since AND p.effective_from < d.until
   WHERE p.jurisdiction = 'MX'
     AND (p.unit <> d.unit
          -- 0.17820 is the figure of the decree; a repeal and a text that is no number are not.
          OR CASE WHEN p.value ~ '^[0-9]+([.][0-9]+)?$' THEN p.value::numeric <> d.value::numeric ELSE true END);
  IF named IS NOT NULL THEN
    RAISE EXCEPTION '429: legal_parameters already holds rows for the employment subsidy of 2027 that are not the decree''s: %. Nothing was changed. Correct them against the DOF of 28-12-2026 and run the migrations again: docs/RUNBOOK.md, «Corregir una cifra de ley».', named;
  END IF;
END
$discrepancies$;

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'employment_subsidy.uma_monthly_rate', '2027-01-01', '0.1782', 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5809124&fecha=28/12/2026',
   '«Decreto por el que se modifica el diverso que otorga el subsidio para el empleo», DOF 28-12-2026, Segundo transitorio: in January 2027 the monthly UMA is multiplied «por 17.82%, en sustitución del porcentaje de 17.13%». The UMA in force that month is still the 2026 one, 3,566.22 (= 635.50 rounded once to the cent). Read on 2026-12-29.'),
  ('MX', 'employment_subsidy.uma_monthly_rate', '2027-02-01', '0.1713', 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5809124&fecha=28/12/2026',
   '«Decreto por el que se modifica el diverso que otorga el subsidio para el empleo», DOF 28-12-2026, Artículo Único: the monthly subsidy is 17.13 % of the monthly UMA; for periods shorter than a month it is divided by 30.4 and multiplied by the days. In force from 1 January 2027, and from 1 February for this rate (its Segundo transitorio gives January another one). Its recitals give 635.38 a month for it. How to round is the policy subsidio_al_empleo_redondeo. Read on 2026-12-29.'),
  ('MX', 'employment_subsidy.monthly_income_cap', '2027-01-01', '12699.3900', 'MXN',
   'https://dof.gob.mx/nota_detalle.php?codigo=5809124&fecha=28/12/2026',
   '«Decreto por el que se modifica el diverso que otorga el subsidio para el empleo», DOF 28-12-2026, Artículo Único: only workers whose monthly income does not exceed 12,699.39 receive the subsidy. Replaces the 11,492.66 of the DOF 31-12-2025 decree from 1 January 2027 (its Primero transitorio). Read on 2026-12-29.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
