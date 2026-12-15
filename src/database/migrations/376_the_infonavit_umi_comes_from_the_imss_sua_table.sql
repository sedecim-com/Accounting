-- ============================================================
-- 376 · THE UMI OF AN INFONAVIT CREDIT IN «VECES» COMES WITH THE SCHEMA (#1076, MNE-001-925 part 3)
--
-- A credit in «veces» (infonavit_credit_type 'vsm') is a monthly factor of the
-- UMI. Until now it was refused by key (INFONAVIT_CREDIT_IN_TIMES_NOT_COMPUTED):
-- no official value of the UMI had been read. mx/infonavit-calculator.ts now
-- reads infonavit.umi_daily on each month of the contribution days of the
-- period, and only a row of THAT year: a day with no row of its year refuses by
-- key (error.LEGAL_PARAMETER_NOT_IN_FORCE), never the previous year's value.
--
-- THE SOURCE, as found on 2026-12-12 (#1076, comment 7657321928) and as far as
-- it was read again on 2026-12-15:
--   · The IMSS's current SUA, version 3.7.1, linked from
--     https://www.imss.gob.mx/patrones/sua/actualizacion («Si tienes instalado
--     SUA 3.7.0 o anterior, actualiza con el complemento 3.7.1», read
--     2026-12-15): https://www.imss.gob.mx/sites/all/statics/pdf/sua/VersionSUA371.exe,
--     sha256 ed4f9fb7dab0226e22ac35e5ca98dcc30e3fdfe4185ed2ad0332d710d331ebeb.
--     Unpacked without running it, it loads a table «Valor INFONAVIT» (ValINF,
--     columns Fec_Ini, Fec_Ter, Valor) with 100.81 from 01/01/2024, 01/01/2025
--     and 01/01/2026 (earlier: 2018 78.43, 2019 82.22, 2020 84.55, 2021 87.21,
--     2022 91.56, 2023 96.32; not loaded, no receipt needs them).
--   · IMSS, SUA frequently asked questions
--     (https://www.imss.gob.mx/preguntas-frecuentes/sistemas/sua, read
--     2026-12-15): «Deberás verificar la correcta captura de los datos del
--     Valor INFONAVIT, valores emitidos por el INFONAVIT.»
--   · IMSS procedure 1A14-003-010 names the discount type «Factor de descuento
--     (Veces de UMI, antes de Salario Mínimo General Mensual)», which is what
--     ties the SUA's «Valor INFONAVIT» to the UMI (as quoted on #1076; its
--     text was not reread on 2026-12-15).
--   · Consistent, with no figure printed: the decree of DOF 21-02-2025, eleventh
--     transitory article of the Ley del INFONAVIT (src/ai/docs/payroll.md): the
--     installments take «una actualización equivalente al cero por ciento» from
--     2025, so 2025 and 2026 repeat the 2024 value.
--
-- THE LIMITS, which each row's source note repeats: the figure is a data row of
-- a program the IMSS distributes, not a published sentence; the IMSS calls it
-- «Valor INFONAVIT», and the link to the UMI rests on the procedure above; no
-- official text read prints a monthly figure, the value is daily as the SUA's
-- daily UMA table is; the 1 January start is the SUA table's. The Infonavit's
-- own page could not be read from this environment.
--
-- NOT LOADED: 2027. No authority has published it. A 2027 payroll with a credit
-- in «veces» refuses until a row of 2027 is loaded by a new migration.
--
-- No backfill and no NULL: three whole rows. A base that already holds the key
-- on one of these dates keeps it (the unique key of 080 and DO NOTHING); nothing
-- else is read or written.
--
-- CONTRACT: schema data, compatible. Additive: three rows of a global reference
-- table. No row-level-security change: legal_parameters has no tenant by design
-- (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'infonavit.umi_daily', '2024-01-01', '100.8100', 'MXN', 'https://www.imss.gob.mx/sites/all/statics/pdf/sua/VersionSUA371.exe',
   'UMI of an INFONAVIT credit in «veces», pesos a day, the 2024 row. A data row of a program the IMSS distributes, not a published sentence: the IMSS SUA 3.7.1 (package sha256 ed4f9fb7dab0226e22ac35e5ca98dcc30e3fdfe4185ed2ad0332d710d331ebeb, linked from https://www.imss.gob.mx/patrones/sua/actualizacion), table ValINF, row 01/01/2024 → 100.81. The IMSS calls the table «Valor INFONAVIT» and its SUA FAQ «valores emitidos por el INFONAVIT»; the link to the UMI rests on IMSS procedure 1A14-003-010 («Factor de descuento (Veces de UMI, antes de Salario Mínimo General Mensual)»). No official text read prints a monthly figure; the 1 January start is the SUA table''s. Found 2026-12-12 (#1076).'),
  ('MX', 'infonavit.umi_daily', '2025-01-01', '100.8100', 'MXN', 'https://www.imss.gob.mx/sites/all/statics/pdf/sua/VersionSUA371.exe',
   'UMI of an INFONAVIT credit in «veces», pesos a day, the 2025 row. A data row of a program the IMSS distributes, not a published sentence: the IMSS SUA 3.7.1 (package sha256 ed4f9fb7dab0226e22ac35e5ca98dcc30e3fdfe4185ed2ad0332d710d331ebeb, linked from https://www.imss.gob.mx/patrones/sua/actualizacion), table ValINF, row 01/01/2025 → 100.81. The IMSS calls the table «Valor INFONAVIT» and its SUA FAQ «valores emitidos por el INFONAVIT»; the link to the UMI rests on IMSS procedure 1A14-003-010 («Factor de descuento (Veces de UMI, antes de Salario Mínimo General Mensual)»). The repeated value agrees with the 0 % update of the decree of DOF 21-02-2025 (LINFONAVIT, eleventh transitory article), which prints no figure. No official text read prints a monthly figure; the 1 January start is the SUA table''s. Found 2026-12-12 (#1076).'),
  ('MX', 'infonavit.umi_daily', '2026-01-01', '100.8100', 'MXN', 'https://www.imss.gob.mx/sites/all/statics/pdf/sua/VersionSUA371.exe',
   'UMI of an INFONAVIT credit in «veces», pesos a day, the 2026 row. A data row of a program the IMSS distributes, not a published sentence: the IMSS SUA 3.7.1 (package sha256 ed4f9fb7dab0226e22ac35e5ca98dcc30e3fdfe4185ed2ad0332d710d331ebeb, linked from https://www.imss.gob.mx/patrones/sua/actualizacion, available from 2026-03-02), table ValINF, row 01/01/2026 → 100.81. The IMSS calls the table «Valor INFONAVIT» and its SUA FAQ «valores emitidos por el INFONAVIT»; the link to the UMI rests on IMSS procedure 1A14-003-010 («Factor de descuento (Veces de UMI, antes de Salario Mínimo General Mensual)»). The repeated value agrees with the 0 % update of the decree of DOF 21-02-2025 (LINFONAVIT, eleventh transitory article), which prints no figure. No official text read prints a monthly figure; the 1 January start is the SUA table''s. It rules 2026 only: no 2027 value is published. Found 2026-12-12 (#1076).')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
