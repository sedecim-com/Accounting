-- ============================================================
-- 423 · THE STATE PAYROLL TAX KNOWS EACH STATE'S DUE DAY AND WHAT ITS LAW LEAVES OUT
--       (#1778, MNE-001-1350 and MNE-001-1240)
--
-- Every state payroll tax row was due on the 17th, the day of the IMSS (LSS art. 39),
-- and was charged on everything paid. Each state sets its own day and its own
-- exemptions, so they are dated facts with their source, read on the pay date by
-- src/services/payroll/mx/isn-state-rules.ts:
--   isn.due_day.<state>                            the day of the month after the payment
--   isn.quarterly_up_to_workers.<state>            the workers up to which the state takes it by the quarter
--   isn.ptu_excluded.<state>                       1: profit sharing is out of the base
--   isn.risk_indemnity_by_law_excluded.<state>     1: a work-risk indemnity due by law is out
--   isn.risk_indemnity_by_contract_excluded.<state> 1: and one due by a contract
--
-- FIVE STATES, the ones whose official text was read on 2026-12-23: CMX, NLE, JAL, QUE
-- and BCN. A state without isn.due_day was not read: its rows get no due date and
-- nothing leaves its base, and the accrual says so. A fact missing for a state that
-- has its day is one its text does not grant (Baja California names no indemnity of a
-- work risk).
--
-- effective_from is the date of the text read, not the one the article was born: what
-- was in force before was not read. In Querétaro the published extract gives the date
-- of the reform (P.O. 23-12-2021) and not its entry into force; the first of the next
-- year is taken.
--
-- WHAT IT DOES TO EXISTING DATA: nothing. No liability already stored changes; the
-- accrual and `tax-deposit list` name the unpaid ones that do not follow these facts.
--
-- CONTRACT: schema data, compatible. Additive: rows of a global reference table, and a
-- base that already holds one keeps it. No row-level-security change: legal_parameters
-- has no tenant by design (080).
-- ROLLBACK: none needed; without these rows every state reads as one not read.
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'isn.due_day.cmx', '2024-01-01', '17.0000', 'day_of_next_month',
   'https://transparencia.finanzas.cdmx.gob.mx/repositorio/public/upload/repositorio/Tesoreria/123/b/Criterio_9/123_XV_Impuesto_sobre_nominas_2024.pdf',
   'State payroll tax. Código Fiscal de la Ciudad de México, art. 159: «se causará en el momento en que se realicen las erogaciones por el trabajo personal subordinado y se pagará mediante declaración […] a más tardar el día diecisiete del mes siguiente». Monthly. Read 2026-12-23: the chapter on this tax as the Secretaría de Administración y Finanzas publishes it for 2024. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.due_day.nle', '2023-01-26', '17.0000', 'day_of_next_month',
   'https://www.hcnl.gob.mx/trabajo_legislativo/leyes/pdf/LEY%20DE%20HACIENDA%20DEL%20ESTADO%20DE%20NUEVO%20LEON.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Nuevo León, art. 158: «a más tardar el día diecisiete del mes siguiente a aquél al que corresponda dicho pago». Monthly. The same article lets who owed up to 36,000.00 the year before pay by the quarter, on the 17th of April, July, October and January, with a written notice first: an option of the taxpayer that is not computed. Read 2026-12-23: text of the state Congress, last reform P.O. 25-01-2023, in force the day after. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.due_day.jal', '2024-04-16', '12.0000', 'day_of_next_month',
   'https://congresoweb.congresojal.gob.mx/bibliotecavirtual/legislacion/Leyes/Documentos_PDF-Leyes/Ley%20de%20Hacienda%20del%20Estado%20de%20Jalisco%20-160424.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Jalisco, art. 43: «a más tardar el día doce del mes siguiente en que se causó». Monthly. Read 2026-12-23: text of the state Congress of 16-04-2024, last reform of its art. 43 P.O. 24-02-2024. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.due_day.que', '2022-01-01', '22.0000', 'day_of_next_month',
   'https://asistenciasf.queretaro.gob.mx/sites/default/files/impuestos/pdf/1.1%20FUNDAMENTO%20LEGAL%20ISN.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Querétaro, art. 73 fr. IV (P.O. 30-09-2021): «a más tardar el día veintidós del mes siguiente al periodo al que corresponda el impuesto». Monthly. Read 2026-12-23: the articles of this tax as the Secretaría de Finanzas publishes them, last reform P.O. 23-12-2021. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.due_day.bcn', '2020-05-01', '25.0000', 'day_of_next_month',
   'https://www.bajacalifornia.gob.mx/Documentos/coplade/quienes-somos/Ley%20de%20Hacienda%20del%20Estado%20de%20BC.PDF',
   'State payroll tax. Ley de Hacienda del Estado de Baja California, art. 151-19: «a más tardar los días veinticinco, del mes siguiente al período correspondiente en que hagan o reciban los pagos base del gravamen, o de los meses de abril, julio, octubre y enero del año siguiente, tratándose de pagos trimestrales». Who pays by the quarter: isn.quarterly_up_to_workers.bcn. Read 2026-12-23: text of the state Congress, last reform P.O. 30-04-2020. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.quarterly_up_to_workers.bcn', '2020-05-01', '25.0000', 'workers',
   'https://www.bajacalifornia.gob.mx/Documentos/coplade/quienes-somos/Ley%20de%20Hacienda%20del%20Estado%20de%20BC.PDF',
   'State payroll tax. Ley de Hacienda del Estado de Baja California, art. 151-14 fr. I: the payments of the quarter are the base of who in the year before had «hasta veinticinco trabajadores como promedio mensual», and of anyone in the first year of operations. The text read does not say how the average is taken nor whether workers of other states count, so the figure is told and never applied. Read 2026-12-23: text of the state Congress, last reform P.O. 30-04-2020. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.ptu_excluded.cmx', '2024-01-01', '1.0000', 'yes',
   'https://transparencia.finanzas.cdmx.gob.mx/repositorio/public/upload/repositorio/Tesoreria/123/b/Criterio_9/123_XV_Impuesto_sobre_nominas_2024.pdf',
   'State payroll tax. Código Fiscal de la Ciudad de México, art. 157 fr. XIII: «No se causará el Impuesto sobre Nóminas, por las erogaciones que se realicen por concepto de: […] Las participaciones en las utilidades de la empresa». Read 2026-12-23: the chapter on this tax as the Secretaría de Administración y Finanzas publishes it for 2024. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.ptu_excluded.nle', '2023-01-26', '1.0000', 'yes',
   'https://www.hcnl.gob.mx/trabajo_legislativo/leyes/pdf/LEY%20DE%20HACIENDA%20DEL%20ESTADO%20DE%20NUEVO%20LEON.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Nuevo León, art. 160 fr. I a): exempt «Participaciones de los trabajadores en las utilidades de las empresas». Read 2026-12-23: text of the state Congress, last reform P.O. 25-01-2023, in force the day after. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.ptu_excluded.jal', '2024-04-16', '1.0000', 'yes',
   'https://congresoweb.congresojal.gob.mx/bibliotecavirtual/legislacion/Leyes/Documentos_PDF-Leyes/Ley%20de%20Hacienda%20del%20Estado%20de%20Jalisco%20-160424.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Jalisco, art. 44 fr. I a): exempt «Participaciones de los trabajadores en las utilidades de las empresas». Read 2026-12-23: text of the state Congress of 16-04-2024, last reform of its art. 43 P.O. 24-02-2024. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.ptu_excluded.que', '2022-01-01', '1.0000', 'yes',
   'https://asistenciasf.queretaro.gob.mx/sites/default/files/impuestos/pdf/1.1%20FUNDAMENTO%20LEGAL%20ISN.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Querétaro, art. 72 fr. IX: exempt «La participación de los trabajadores en las utilidades de la empresa». Read 2026-12-23: the articles of this tax as the Secretaría de Finanzas publishes them, last reform P.O. 23-12-2021. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.ptu_excluded.bcn', '2020-05-01', '1.0000', 'yes',
   'https://www.bajacalifornia.gob.mx/Documentos/coplade/quienes-somos/Ley%20de%20Hacienda%20del%20Estado%20de%20BC.PDF',
   'State payroll tax. Ley de Hacienda del Estado de Baja California, art. 151-18: «No quedan comprendidas dentro de las remuneraciones objeto del impuesto, las prestaciones de previsión social, las participaciones de los trabajadores en las utilidades de las empresas, ni las indemnizaciones por terminación de la relación laboral». Read 2026-12-23: text of the state Congress, last reform P.O. 30-04-2020. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.risk_indemnity_by_law_excluded.cmx', '2024-01-01', '1.0000', 'yes',
   'https://transparencia.finanzas.cdmx.gob.mx/repositorio/public/upload/repositorio/Tesoreria/123/b/Criterio_9/123_XV_Impuesto_sobre_nominas_2024.pdf',
   'State payroll tax. Código Fiscal de la Ciudad de México, art. 157 fr. IV: «las indemnizaciones por riesgos de trabajo de acuerdo a la ley aplicable». It names the law and no contract. Read 2026-12-23: the chapter on this tax as the Secretaría de Administración y Finanzas publishes it for 2024. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.risk_indemnity_by_law_excluded.nle', '2023-01-26', '1.0000', 'yes',
   'https://www.hcnl.gob.mx/trabajo_legislativo/leyes/pdf/LEY%20DE%20HACIENDA%20DEL%20ESTADO%20DE%20NUEVO%20LEON.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Nuevo León, art. 160 fr. I b): exempt «Indemnizaciones por riesgos o enfermedades profesionales, que se concedan de acuerdo con las leyes o contratos respectivos». Read 2026-12-23: text of the state Congress, last reform P.O. 25-01-2023, in force the day after. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.risk_indemnity_by_law_excluded.jal', '2024-04-16', '1.0000', 'yes',
   'https://congresoweb.congresojal.gob.mx/bibliotecavirtual/legislacion/Leyes/Documentos_PDF-Leyes/Ley%20de%20Hacienda%20del%20Estado%20de%20Jalisco%20-160424.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Jalisco, art. 44 fr. I b): exempt «Indemnizaciones por riesgos o enfermedades profesionales, que se concedan de acuerdo con las leyes o contratos respectivos». Read 2026-12-23: text of the state Congress of 16-04-2024, last reform of its art. 43 P.O. 24-02-2024. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.risk_indemnity_by_law_excluded.que', '2022-01-01', '1.0000', 'yes',
   'https://asistenciasf.queretaro.gob.mx/sites/default/files/impuestos/pdf/1.1%20FUNDAMENTO%20LEGAL%20ISN.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Querétaro, art. 72 fr. V: exempt «Las indemnizaciones por riesgos y enfermedades profesionales, que se concedan conforme a las leyes o contratos respectivos». Read 2026-12-23: the articles of this tax as the Secretaría de Finanzas publishes them, last reform P.O. 23-12-2021. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.risk_indemnity_by_contract_excluded.nle', '2023-01-26', '1.0000', 'yes',
   'https://www.hcnl.gob.mx/trabajo_legislativo/leyes/pdf/LEY%20DE%20HACIENDA%20DEL%20ESTADO%20DE%20NUEVO%20LEON.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Nuevo León, art. 160 fr. I b): exempt «Indemnizaciones por riesgos o enfermedades profesionales, que se concedan de acuerdo con las leyes o contratos respectivos». Read 2026-12-23: text of the state Congress, last reform P.O. 25-01-2023, in force the day after. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.risk_indemnity_by_contract_excluded.jal', '2024-04-16', '1.0000', 'yes',
   'https://congresoweb.congresojal.gob.mx/bibliotecavirtual/legislacion/Leyes/Documentos_PDF-Leyes/Ley%20de%20Hacienda%20del%20Estado%20de%20Jalisco%20-160424.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Jalisco, art. 44 fr. I b): exempt «Indemnizaciones por riesgos o enfermedades profesionales, que se concedan de acuerdo con las leyes o contratos respectivos». Read 2026-12-23: text of the state Congress of 16-04-2024, last reform of its art. 43 P.O. 24-02-2024. Loaded from that date; an earlier one was not read.'),
  ('MX', 'isn.risk_indemnity_by_contract_excluded.que', '2022-01-01', '1.0000', 'yes',
   'https://asistenciasf.queretaro.gob.mx/sites/default/files/impuestos/pdf/1.1%20FUNDAMENTO%20LEGAL%20ISN.pdf',
   'State payroll tax. Ley de Hacienda del Estado de Querétaro, art. 72 fr. V: exempt «Las indemnizaciones por riesgos y enfermedades profesionales, que se concedan conforme a las leyes o contratos respectivos». Read 2026-12-23: the articles of this tax as the Secretaría de Finanzas publishes them, last reform P.O. 23-12-2021. Loaded from that date; an earlier one was not read.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
