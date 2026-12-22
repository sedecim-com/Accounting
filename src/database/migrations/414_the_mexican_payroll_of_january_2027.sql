-- ============================================================
-- 414 · THE MEXICAN PAYROLL OF JANUARY 2027 HAS ITS PARAMETERS (MNE-001-637, #953)
--
-- No `tax_parameters` window of Mexico was in force after 2026-12-31 (080) and `tax_tables`
-- held no 2027 ISR tariff, so every Mexican pay run paid in January 2027 was refused. This
-- loads what January needs, and only that.
--
-- 1. tax_parameters, MX, 2027-01-01 to 2027-01-31: the February 2026 window with the two
--    minimum wages of 2027. The UMA stays 117.31 / 3,566.22 / 42,794.64: the 2027 UMA
--    rules from 1 February 2027 and is not published yet. That window is loaded by
--    MNE-001-638; until then a contribution day from 1 February 2027 is refused by key.
--
--    Source: CONASAMI, «RESOLUCIÓN del H. Consejo de Representantes de la Comisión Nacional
--    de los Salarios Mínimos que fija los salarios mínimos generales y profesionales que
--    habrán de regir a partir del 1º de enero de 2027», DOF 21-12-2026,
--    https://dof.gob.mx/nota_detalle.php?codigo=5808309&fecha=21/12/2026
--    third resolutive. General area 348.12: (315.04 + 11.83) × 1.065 = 348.1166. Northern
--    border 462.91: 440.87 × 1.05 = 462.9135. Its first resolutive lists the same border
--    municipalities as the 2026 resolution (DOF 09-12-2025, note 5775534).
--
-- 2. tax_tables, the 2027 ISR tariff in its five periodicities (55 rows): a COPY of the 2026
--    one, by the owner's decision of 12 December 2026. LISR art. 152, last paragraph
--    (Cámara de Diputados, last reform DOF 13-11-2026), updates the amounts of this tariff
--    and of art. 96 only «Cuando la inflación observada acumulada desde el último mes que
--    se utilizó en el cálculo de la última actualización […] exceda del 10%».
--      · INPC of November 2025: 142.645 (DOF 10-12-2025, note 5775730).
--      · INPC of November 2026: 148.176 (DOF 10-12-2026, note 5807262).
--      · 148.176 / 142.645 = 1.0388: 3.88 %, under 10 %. No update for 2027.
--    November 2025 is the last month of the previous update by its arithmetic: the 2026
--    tariff over the 2025 one, 844.59 / 746.04 = 1.1321, is the INPC of November 2025 over
--    that of November 2022 (125.997, DOF 09-12-2022), 1.1321.
--    The 2026 tariff is Anexo 8 of the RMF 2026, DOF 28-12-2025, note 5777219, part B. The
--    DOF had published no Anexo 8 for 2027 up to 22 December 2026. IF THE SAT PUBLISHES ONE
--    WITH OTHER AMOUNTS, THE PUBLISHED ONE RULES: a later migration loads it.
--
-- 3. legal_parameters, `minimum_wage.daily_general` and `minimum_wage.daily_border_zone` from
--    2027-01-01, word for word the rows of legal-parameters-seed.ts.
--
-- WHAT IT DOES TO EXISTING DATA: inserts 1 + 55 + 2 rows. Nothing is updated or deleted. A
-- base that already holds the window, a periodicity of the 2027 tariff or a row of the
-- legal book keeps its own. Paychecks already calculated keep their figures. It stops,
-- loading nothing, if the 2026 rows it copies are not the published ones.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change: the three are
-- global reference tables (008, 080).
-- ============================================================

-- ── 0 · What is copied is what was published ──

DO $source$
DECLARE
  matching INTEGER;
BEGIN
  -- First upper limit, last lower limit and last fixed quota of each table of Anexo 8, 2026.
  SELECT count(*) INTO matching
    FROM (VALUES
      ('daily',     27.78,  14001.39,   4391.07),
      ('weekly',    194.46, 98009.67,   30737.49),
      ('decenal',   277.80, 140013.81,  43910.70),
      ('quincenal', 416.70, 210020.71,  65866.05),
      ('monthly',   844.59, 425642.00, 133488.54)
    ) AS published (pay_frequency, first_high, last_low, last_quota)
   WHERE (SELECT count(*) FROM tax_tables t
           WHERE t.jurisdiction = 'MX' AND t.tax_type = 'isr' AND t.tax_year = 2026
             AND t.pay_frequency = published.pay_frequency) = 11
     AND EXISTS (SELECT 1 FROM tax_tables t
                  WHERE t.jurisdiction = 'MX' AND t.tax_type = 'isr' AND t.tax_year = 2026
                    AND t.pay_frequency = published.pay_frequency
                    AND t.bracket_order = 1 AND t.bracket_high = published.first_high)
     AND EXISTS (SELECT 1 FROM tax_tables t
                  WHERE t.jurisdiction = 'MX' AND t.tax_type = 'isr' AND t.tax_year = 2026
                    AND t.pay_frequency = published.pay_frequency
                    AND t.bracket_order = 11 AND t.bracket_low = published.last_low
                    AND t.base_tax = published.last_quota);
  IF matching <> 5 THEN
    RAISE EXCEPTION '414: only % of the 5 ISR tables of 2026 match Anexo 8 of the RMF 2026; the 2027 copy is not made', matching;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM tax_parameters
                  WHERE jurisdiction = 'MX' AND effective_from = DATE '2026-02-01'
                    AND (params ->> 'uma_daily')::numeric = 117.31
                    AND (params ->> 'uma_monthly')::numeric = 3566.22
                    AND (params ->> 'uma_annual')::numeric = 42794.64) THEN
    RAISE EXCEPTION '414: the February 2026 window of tax_parameters (MX, UMA 117.31) is missing; the January 2027 copy is not made';
  END IF;
END
$source$;

-- ── 1 · The window of January 2027 ──

INSERT INTO tax_parameters (jurisdiction, tax_year, params, effective_from, effective_to)
SELECT 'MX', 2027,
       params || '{"salario_minimo_general_diario": 348.12, "salario_minimo_frontera_diario": 462.91}'::jsonb,
       DATE '2027-01-01', DATE '2027-01-31'
  FROM tax_parameters
 WHERE jurisdiction = 'MX' AND effective_from = DATE '2026-02-01'
ON CONFLICT (jurisdiction, effective_from) DO NOTHING;

-- ── 2 · The 2027 ISR tariff ──

INSERT INTO tax_tables (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order,
                        bracket_low, bracket_high, rate, base_tax, data, effective_from, effective_to)
SELECT t.jurisdiction, t.tax_type, 2027, t.filing_status, t.pay_frequency, t.bracket_order,
       t.bracket_low, t.bracket_high, t.rate, t.base_tax,
       t.data || jsonb_build_object(
         'source_url', 'https://dof.gob.mx/nota_detalle.php?codigo=5777219&fecha=28/12/2025',
         'source_note',
         'A copy of the 2026 tariff (Anexo 8 of the RMF 2026, part B, DOF 28-12-2025, note 5777219) under LISR '
         'art. 152, last paragraph: the amounts are updated only when the accumulated inflation since the last '
         'update exceeds 10 %. INPC of November 2026, 148.176 (DOF 10-12-2026, note 5807262), over that of November '
         '2025, 142.645 (DOF 10-12-2025, note 5775730) = 1.0388, 3.88 %. No Anexo 8 for 2027 published up to '
         '2026-12-22; if one is, it rules.'),
       DATE '2027-01-01', DATE '2027-12-31'
  FROM tax_tables t
 WHERE t.jurisdiction = 'MX' AND t.tax_type = 'isr' AND t.tax_year = 2026
   AND t.pay_frequency IN ('daily', 'weekly', 'decenal', 'quincenal', 'monthly')
   AND NOT EXISTS (SELECT 1 FROM tax_tables loaded
                    WHERE loaded.jurisdiction = 'MX' AND loaded.tax_type = 'isr' AND loaded.tax_year = 2027
                      AND loaded.pay_frequency = t.pay_frequency);

-- ── 3 · The two minimum wages in the legal book ──

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'minimum_wage.daily_general', '2027-01-01', '348.1200', 'MXN',
   'https://dof.gob.mx/nota_detalle.php?codigo=5808309&fecha=21/12/2026',
   'General minimum wage 2027: $348.12 a day in the Zona del Salario Mínimo General, set by the resolution of the Consejo de Representantes of CONASAMI dated 07-12-2026, DOF 21-12-2026, in force from 1 January 2027. Third resolutive: «En 10.5% en la Zona del Salario Mínimo General (ZSMG), con lo que será de 348.12 pesos por jornada diaria de trabajo; que se compone de 11.83 pesos de MIR más un aumento por fijación de 6.5%.» Read on 2026-12-22.'),
  ('MX', 'minimum_wage.daily_border_zone', '2027-01-01', '462.9100', 'MXN',
   'https://dof.gob.mx/nota_detalle.php?codigo=5808309&fecha=21/12/2026',
   'Minimum wage of the Zona Libre de la Frontera Norte 2027: $462.91 a day, same CONASAMI resolution, DOF 21-12-2026, in force from 1 January 2027. Third resolutive: «En 5.0% en la Zona Libre de la Frontera Norte (ZLFN), con lo que será de 462.91 pesos por jornada diaria de trabajo. En este caso el MIR es de cero pesos.» Its municipalities are those of the 2026 resolution. Read on 2026-12-22.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
