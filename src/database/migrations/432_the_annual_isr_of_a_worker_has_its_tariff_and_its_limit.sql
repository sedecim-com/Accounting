-- ============================================================
-- 432 · THE ANNUAL ISR OF A WORKER HAS ITS TARIFF, ITS INCOME LIMIT AND ITS
--       OPENING FIGURES (MNE-001-934 part 1, #1402)
--
-- LISR art. 97 has the employer compute the annual tax of each worker with the
-- tariff of art. 152, and exempts it from doing so in three cases. Nothing here
-- held that tariff nor that limit, and a payroll adopted in the middle of a year
-- had nowhere to state what it paid before.
--
-- 1. tax_tables, MX, `isr`, `annual`, 2026: the eleven brackets of Anexo 8 of
--    the RMF 2026, DOF 28-12-2025, note 5777219, «II. Tarifa para el cálculo del
--    impuesto correspondiente al ejercicio de 2026 a que se refieren los
--    artículos 97 y 152 de la Ley del ISR, así como la regla 3.17.1.»
--    https://dof.gob.mx/nota_detalle.php?codigo=5777219&fecha=28/12/2025
--    The rate is stored as a fraction. It is in force from 2026-01-01 to
--    2026-12-31: no other year is loaded, and a year without its tariff is
--    refused by key.
--
-- 2. legal_parameters, `income_tax.annual_calculation.income_limit`: 400,000.00
--    MXN from 2014-01-01, the day the law took effect. LISR art. 97, last
--    paragraph, b) (Cámara de Diputados, last reform DOF 13-11-2026):
--    «Hayan obtenido ingresos anuales por los conceptos a que se refiere este
--    Capítulo que excedan de $400,000.00.» It is written in pesos in the
--    law and nothing indexes it.
--
-- 3. payroll_opening_ytd (385) takes four Mexican bases next to the four US
--    ones: `isr_total_income`, `isr_taxable_income`, `isr_withheld` and
--    `employment_subsidy`, the four figures of the year paid before the system
--    that the annual tax counts. The CHECK is only widened: every row it
--    accepted before is still accepted.
--
-- WHAT IT DOES TO EXISTING DATA: inserts 11 + 1 rows. Nothing is updated or
-- deleted, and a base that already holds one of the rows keeps its own.
--
-- CONTRACT: schema data and one wider CHECK, compatible. No row-level-security
-- change: the two reference tables are global (008, 080) and 385 keeps its policy.
-- ============================================================

-- ── 1 · The 2026 annual tariff ──

INSERT INTO tax_tables (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order,
                        bracket_low, bracket_high, rate, base_tax, data, effective_from, effective_to)
SELECT 'MX', 'isr', 2026, NULL, 'annual', b.bracket_order, b.low, b.high, b.rate, b.fixed,
       jsonb_build_object(
         'source_url', 'https://dof.gob.mx/nota_detalle.php?codigo=5777219&fecha=28/12/2025',
         'source_note',
         'Anexo 8 of the RMF 2026, DOF 28-12-2025, heading II: the tariff of LISR arts. 97 and 152 for the year '
         '2026. Read on 2026-12-23.'),
       DATE '2026-01-01', DATE '2026-12-31'
  FROM (VALUES
    ( 1,       0.01::numeric,   10135.11::numeric, 0.0192::numeric,       0.00::numeric),
    ( 2,   10135.12,            86022.11,          0.0640,              194.59),
    ( 3,   86022.12,           151176.19,          0.1088,             5051.37),
    ( 4,  151176.20,           175735.66,          0.1600,            12140.13),
    ( 5,  175735.67,           210403.69,          0.1792,            16069.64),
    ( 6,  210403.70,           424353.97,          0.2136,            22282.14),
    ( 7,  424353.98,           668840.14,          0.2352,            67981.92),
    ( 8,  668840.15,          1276925.98,          0.3000,           125485.07),
    ( 9, 1276925.99,          1702567.97,          0.3200,           307910.81),
    (10, 1702567.98,          5107703.92,          0.3400,           444116.23),
    (11, 5107703.93,                NULL,          0.3500,          1601862.46)
  ) AS b (bracket_order, low, high, rate, fixed)
 WHERE NOT EXISTS (SELECT 1 FROM tax_tables loaded
                    WHERE loaded.jurisdiction = 'MX' AND loaded.tax_type = 'isr' AND loaded.tax_year = 2026
                      AND loaded.pay_frequency = 'annual');

-- ── 2 · The income limit of the annual calculation ──

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'income_tax.annual_calculation.income_limit', '2014-01-01', '400000.0000', 'MXN',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 97, last paragraph, b): the employer does not compute the annual tax of workers who «Hayan obtenido ingresos anuales por los conceptos a que se refiere este Capítulo que excedan de $400,000.00.» Art. 98 fr. III e) has the same workers file their own annual return. Text with last reform DOF 13-11-2026, read on 2026-12-23.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;

-- ── 3 · The Mexican opening figures ──

ALTER TABLE payroll_opening_ytd DROP CONSTRAINT payroll_opening_ytd_base_check;
ALTER TABLE payroll_opening_ytd ADD CONSTRAINT payroll_opening_ytd_base_check
  CHECK (base IN ('social_security', 'medicare', 'futa', 'suta',
                  'isr_total_income', 'isr_taxable_income', 'isr_withheld', 'employment_subsidy'));

COMMENT ON TABLE payroll_opening_ytd IS
  'What the employer paid a worker in a calendar year before it ran payroll in this system, per base. US bases (social_security, medicare, futa, suta by state): the wages subject to each yearly cap, uncapped; the year-to-date readers add the row in force (highest seq per employee, year, base and state) to the paychecks (IRS Pub 15 §9; decision review #1515), and the W-2 and Form 940 of a year with one are refused until they carry them. Mexican bases (isr_total_income, isr_taxable_income, isr_withheld, employment_subsidy; migration 432): the four figures the annual ISR of LISR art. 97 adds to the paychecks. Append-only (trigger): a correction is a new row.';
COMMENT ON COLUMN payroll_opening_ytd.wages IS
  'The amount of the year paid before the system for the base. US bases: the wages subject to it, uncapped, as paychecks.taxable_wages_fica or taxable_wages_futa hold them. Mexican bases: the total income of wages, its taxable part, the ISR withheld and the employment subsidy caused.';
