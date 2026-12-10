-- ============================================================
-- 357 · SEPARATION PAYMENTS ARE EXEMPT UP TO 90 UMA A YEAR (#123, MNE-001-328)
--
-- `doctor` fails (legal-parameters-in-force-today) when a key with a reader has
-- no figure in force today. income_tax.exempt_cap.separation_uma_per_year_of_service,
-- read by the settlement (separation-isr.ts), was loaded only by the law seed
-- (MNE-001-375, #194), so an install that ran only the migrations failed
-- `doctor`, and `init`'s last step with it. It joins the other LISR art. 93
-- caps here, for the reason 082 and 094 give: a migrated-but-unseeded install
-- must not lack the law. The seed keeps its row; both write the same figure.
--
-- THE LAW. LISR art. 93 fr. XIII, as read on 2026-12-01 in the text published
-- by the Chamber of Deputies (last reform DOF 13-11-2026; the fraction carries
-- no reform note, so it is the text of the law of 2014):
--
--   "Los que obtengan las personas que han estado sujetas a una relación
--    laboral en el momento de su separación, por concepto de primas de
--    antigüedad, retiro e indemnizaciones u otros pagos, [...] hasta por el
--    equivalente a noventa veces el salario mínimo general del área
--    geográfica del contribuyente por cada año de servicio [...]. Los años de
--    servicio serán los que se hubieran considerado para el cálculo de los
--    conceptos mencionados. Toda fracción de más de seis meses se considerará
--    un año completo. Por el excedente se pagará el impuesto en los términos
--    de este Título."
--
-- THE VALUE IS IN UMA, NOT IN PESOS, for the reason 094 gives: the peso figure
-- is computed at the termination date from the UMA in force that day.
--
-- THE DATE is the one 094, 106 and 164 use. The desindexation decree, as read
-- on 2026-12-01 on dof.gob.mx (DOF 27-01-2016), says in its transitory
-- articles: "Primero.- El presente Decreto entrará en vigor el día siguiente
-- al de su publicación en el Diario Oficial de la Federación." and "Tercero.-
-- A la fecha de entrada en vigor del presente Decreto, todas las menciones al
-- salario mínimo como unidad de cuenta, índice, base, medida o referencia para
-- determinar la cuantía de las obligaciones y supuestos previstos en las leyes
-- federales, [...] se entenderán referidas a la Unidad de Medida y
-- Actualización." So "90 UMA" is true from 2016-01-28; an earlier termination
-- date reads no row and the settlement says so (separation-isr.ts).
--
-- No backfill and no NULL: one whole row. A base that already holds this key
-- on this date (the law seed) keeps its row (the unique key of 080 and DO
-- NOTHING); nothing else is read or written.
--
-- CONTRACT: schema data, compatible. Additive: one row of a global reference
-- table. No row-level-security change: legal_parameters has no tenant by
-- design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'income_tax.exempt_cap.separation_uma_per_year_of_service', '2016-01-28', '90.0000', 'UMA',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 93 fr. XIII: seniority premiums, retirement, indemnities and other separation payments are exempt «hasta por el equivalente a noventa veces el salario mínimo general del área geográfica del contribuyente por cada año de servicio»; «Toda fracción de más de seis meses se considerará un año completo»; the excess is taxed. In UMA since the desindexation decree (DOF 27-01-2016, third transitory article: such mentions of the minimum wage «se entenderán referidas a la Unidad de Medida y Actualización»), in force the next day. Read on diputados.gob.mx and dof.gob.mx on 2026-12-01.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
