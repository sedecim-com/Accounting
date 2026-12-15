-- ============================================================
-- 375 · THE PTU, THE SUNDAY PREMIUM AND SOCIAL WELFARE HAVE THEIR ART. 93
--       CAPS (#1466, MNE-001-937)
--
-- Migrations 094, 106, 164 and 357 loaded the other LISR art. 93 caps. The
-- PTU, the Sunday premium and social welfare were taxed whole: no row said
-- how much of them the law exempts. Their readers are isr-exemption.ts and
-- social-welfare-exemption.ts.
--
-- THE LAW. LISR art. 93, as read on 2026-12-12 in the text published by the
-- Chamber of Deputies (last reform DOF 13-11-2026); the manual
-- src/ai/docs/payroll.md carries these paragraphs whole.
--
--   Fr. XIV: "[...] y la participación de los trabajadores en las utilidades
--   de las empresas, hasta por el equivalente a 15 días de salario mínimo
--   general del área geográfica del trabajador, por cada uno de los
--   conceptos señalados. Tratándose de primas dominicales hasta por el
--   equivalente de un salario mínimo general del área geográfica del
--   trabajador por cada domingo que se labore."
--
--   After the fractions: "La exención aplicable a los ingresos obtenidos por
--   concepto de prestaciones de previsión social se limitará cuando la suma
--   de los ingresos por la prestación de servicios personales subordinados
--   [...] y el monto de la exención exceda de una cantidad equivalente a
--   siete veces el salario mínimo general del área geográfica del
--   contribuyente, elevado al año; cuando dicha suma exceda de la cantidad
--   citada, solamente se considerará como ingreso no sujeto al pago del
--   impuesto un monto hasta de un salario mínimo general del área geográfica
--   del contribuyente, elevado al año."
--
-- THE VALUES ARE IN UMA, NOT IN PESOS, for the reason 094 gives: the peso
-- figure is computed on the payment date from the UMA in force that day. The
-- two social-welfare rows count UMA RAISED TO THE YEAR; how a year is raised
-- (the daily UMA × 365 or the annual UMA INEGI publishes) is the panel key
-- `social_welfare_annual_uma`, not law stored here.
--
-- THE DATE is the one 094, 106, 164 and 357 use. The desindexation decree,
-- as read on 2026-12-12 on dof.gob.mx (DOF 27-01-2016): "Primero.- El
-- presente Decreto entrará en vigor el día siguiente al de su publicación en
-- el Diario Oficial de la Federación." and "Tercero.- A la fecha de entrada
-- en vigor del presente Decreto, todas las menciones al salario mínimo como
-- unidad de cuenta, índice, base, medida o referencia [...] se entenderán
-- referidas a la Unidad de Medida y Actualización." So these UMA figures are
-- true from 2016-01-28; an earlier payment date reads no row and fails
-- closed.
--
-- INSERT ONLY: four rows of a global reference table, idempotent through the
-- unique key of 080 (ON CONFLICT DO NOTHING). No DDL, and nothing existing is
-- read, changed or removed.
--
-- CONTRACT: schema data, compatible. No row-level-security change:
-- legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'income_tax.exempt_cap.ptu_uma', '2016-01-28', '15.0000', 'UMA',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 93 fr. XIV: the PTU (participación de los trabajadores en las utilidades de las empresas) is exempt «hasta por el equivalente a 15 días de salario mínimo general del área geográfica del trabajador, por cada uno de los conceptos señalados», per calendar year and a cap of its own; the excess is taxed (fr. XV). In UMA since the desindexation decree (DOF 27-01-2016, third transitory article). Read on diputados.gob.mx and dof.gob.mx on 2026-12-12.'),
  ('MX', 'income_tax.exempt_cap.sunday_premium_uma_per_sunday', '2016-01-28', '1.0000', 'UMA',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 93 fr. XIV: «Tratándose de primas dominicales hasta por el equivalente de un salario mínimo general del área geográfica del trabajador por cada domingo que se labore»; the excess is taxed (fr. XV). In UMA since the desindexation decree (DOF 27-01-2016, third transitory article). Read on diputados.gob.mx and dof.gob.mx on 2026-12-12.'),
  ('MX', 'income_tax.social_welfare.income_limit_annual_uma', '2016-01-28', '7.0000', 'UMA',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 93, paragraph after the fractions: the social-welfare exemption is limited when the year''s income for subordinated personal services plus the exemption exceeds «siete veces el salario mínimo general del área geográfica del contribuyente, elevado al año», and the limit never leaves that sum below it. In UMA raised to the year since the desindexation decree (DOF 27-01-2016, third transitory article). Read on diputados.gob.mx and dof.gob.mx on 2026-12-12.'),
  ('MX', 'income_tax.exempt_cap.social_welfare_annual_uma', '2016-01-28', '1.0000', 'UMA',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 93, paragraph after the fractions: past the limit, only «un monto hasta de un salario mínimo general del área geográfica del contribuyente, elevado al año» of social welfare is exempt. In UMA raised to the year since the desindexation decree (DOF 27-01-2016, third transitory article). Read on diputados.gob.mx and dof.gob.mx on 2026-12-12.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
