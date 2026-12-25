-- ============================================================
-- 428 · THE UMI OF 2027 KEEPS THE VALUE OF THE CLOSE OF 2024, BY LAW (MNE-001-1237, #953)
--
-- An INFONAVIT credit in «veces» is a monthly factor times the UMI of its year
-- (migration 378). No row of 2027 was loaded, because no authority had published
-- one, so every Mexican pay run that held such a credit and a day from 1 January
-- 2027 was refused whole.
--
-- WHY 100.81. The law froze the installment of these credits:
--   · Ley del INFONAVIT, eleventh transitory article of the decree of DOF
--     21-02-2025: «El Instituto del Fondo Nacional de la Vivienda para los
--     Trabajadores, a partir de la entrada en vigor del presente Decreto, deberá
--     mantener la mensualidad de los créditos que hubiere otorgado al monto
--     correspondiente al cierre del ejercicio 2024 y a partir del ejercicio 2025
--     deberá aplicar una actualización equivalente al cero por ciento.» It names
--     no last year.
--   · Its art. 44, first paragraph, in the text of the same decree: «Estará
--     prohibida la actualización del saldo, el pago por concepto de amortización
--     o los accesorios de los créditos otorgados a las personas trabajadoras a
--     que se refiere la fracción II del artículo 42.»
-- The update of each year acts on the UMI, never on the factor, which only a new
-- withholding notice of the Infonavit changes (IMSS, SUA «Trabajadores»,
-- «Modificación al Valor del Descuento»). So only the UMI of the close of 2024
-- keeps the installment: 100.81 a day, the 2024 row of migration 378.
--
-- THE IMSS'S OWN PROGRAM AGREES. Its SUA 3.7.1 (migration 378 says how it was
-- read) repeats 100.81 for 2025 and for 2026, and its 2026 row, the last one, runs
-- from 01/01/2026 to 12/31/2999: until the IMSS updates that table, the program
-- itself discounts a day of 2027 with 100.81. An open end is not a published value
-- of 2027, so it supports the reading and is not its source.
--
-- THE SOURCE: the consolidated text of the Cámara de Diputados,
-- https://www.diputados.gob.mx/LeyesBiblio/pdf/LIFNVT.pdf (last reform DOF
-- 21-02-2025), read on 2026-12-24 and again on 2026-12-25.
--
-- THE LIMITS, which the row's note repeats. NO TEXT READ PRINTS A FIGURE FOR
-- 2027: this is the product's reading of the law, loaded by the owner's decision
-- of 25 December 2026. The Infonavit announces each year's value on its own
-- portal, which could not be read from this environment, and no announcement for
-- 2027 was found. IF IT PUBLISHES ANOTHER VALUE, THE PUBLISHED ONE RULES: a later
-- migration corrects this row (MNE-001-1390).
--
-- NOT LOADED: 2028. The UMI stays a value of its year, and a day of 2028 is
-- refused by key until its own row exists.
--
-- WHAT IT DOES TO EXISTING DATA: inserts one row. Nothing is updated or deleted;
-- a base that already holds the key on that date keeps its own. Paychecks already
-- calculated keep their figures.
--
-- CONTRACT: schema data, compatible. Additive: one row of a global reference
-- table. No row-level-security change: legal_parameters has no tenant by design
-- (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'infonavit.umi_daily', '2027-01-01', '100.8100', 'MXN', 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LIFNVT.pdf',
   'UMI of an INFONAVIT credit in «veces», pesos a day, the 2027 row. Not a published figure: the product''s reading of the law, by the owner''s decision of 2026-12-25 (#953). Ley del INFONAVIT, eleventh transitory article of the decree of DOF 21-02-2025: the Institute «deberá mantener la mensualidad de los créditos que hubiere otorgado al monto correspondiente al cierre del ejercicio 2024 y a partir del ejercicio 2025 deberá aplicar una actualización equivalente al cero por ciento», with no last year; its art. 44 forbids «la actualización del saldo, el pago por concepto de amortización o los accesorios». The update of each year acts on the UMI, never on the factor, which only a new withholding notice changes, so the UMI that keeps the installment is the one of the close of 2024: 100.81, the 2024 row (IMSS SUA 3.7.1, table ValINF, whose last row, from 01/01/2026, has no end: 12/31/2999). Text of the Cámara de Diputados read 2026-12-25. No 2027 value of the INFONAVIT was found that day, and its own portal, where it announces the value of each year, could not be read when this row was written; one the INFONAVIT publishes rules, and a later migration corrects this row.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
