-- ============================================================
-- 360 · THE INFONAVIT DAMAGE INSURANCE AND THE MINIMUM-WAGE CEILING COME WITH THE SCHEMA (#1076, MNE-001-925)
--
-- The INFONAVIT credit discount (mx/infonavit-calculator.ts) reads two keys of
-- legal_parameters on each month of the contribution days of the period:
-- infonavit.damage_insurance_per_bimester, added to every credit it computes,
-- and infonavit.minimum_wage_discount_ceiling, only for a worker who earns the
-- minimum wage of their zone. Without a row in force the paycheck refuses by key
-- (error.LEGAL_PARAMETER_NOT_IN_FORCE). Before, neither existed: no insurance was
-- withheld and the minimum-wage worker's discount had no ceiling.
--
-- THE TEXTS, as read on 2026-12-02:
--   · IMSS, «SUA · Pago Global», page 15 (the SUA manual, imss.gob.mx): "El
--     importe a pagar por parte del trabajador es un importe fijo bimestral, que
--     no tiene nada que ver con el importe del crédito o con el importe de su
--     amortización. El Patrón estará obligado a efectuar el descuento en cada
--     pago que haga al trabajador, por la parte proporcional que le corresponda
--     a ese pago para completar en el bimestre, por el pago de la cuota del
--     Seguro de Daños a la Vivienda." and "Este Pago de la Póliza de Daños a la
--     Vivienda se agregará a partir del 1° bimestre de 2006".
--   · IMSS, SUA frequently asked questions (imss.gob.mx): "Al realizar el
--     cálculo de periodos bimestrales aparece un cobro de $15.00" / "El
--     INFONAVIT solicitó se incluyera este cobro para el Seguro de Daños de
--     Vivienda."
--   · Reglamento de Inscripción, Pago de Aportaciones y Entero de Descuentos al
--     INFONAVIT (DOF 10-02-2012, dof.gob.mx; first transitory article: in force
--     the day after its publication; the reform of DOF 28-09-2017 does not touch
--     art. 47), art. 47: "Cuando las percepciones del trabajador acreditado sean
--     de un salario mínimo general de la zona geográfica donde presta sus
--     servicios, el descuento para la amortización de su crédito no deberá ser
--     superior al veinte por ciento del mismo, independientemente de la
--     modalidad de descuento que se informe a través de la cédula de
--     determinación o aviso de retención."
--   · Ley Federal del Trabajo (diputados.gob.mx, last reform DOF 14-05-2026),
--     art. 97 fr. III: the discounts for loans of the Fund "no podrán exceder el
--     20 por ciento del salario para préstamos y 30 por ciento del salario para
--     rentas."
--
-- THE DATES. The ceiling rules from 2012-02-11, the day after RIPAED's
-- publication. The insurance rules from 2006-01-01, the first bimester the manual
-- names; the FAQ that states 15.00 carries no date, so the row says so, and an
-- earlier amount, if there was one, is not loaded. A date before either reads no
-- row and refuses.
--
-- NOT LOADED: the UMI, which a credit in «veces» needs. The Institute publishes
-- it on its own site, which could not be opened; DOF and gob.mx carry no value.
-- That credit stays refused by key (part 1).
--
-- No backfill and no NULL: two whole rows. A base that already holds one of
-- these keys on one of these dates keeps it (the unique key of 080 and DO
-- NOTHING); nothing else is read or written.
--
-- CONTRACT: schema data, compatible. Additive: two rows of a global reference
-- table. No row-level-security change: legal_parameters has no tenant by design
-- (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'infonavit.damage_insurance_per_bimester', '2006-01-01', '15.0000', 'MXN',
   'https://www.imss.gob.mx/sites/all/statics/sua/pdf/19_pago_global.pdf',
   'Damage insurance of an INFONAVIT credit, a fixed amount a bimester the SUA adds to every amortization. IMSS, «SUA · Pago Global», p. 15: «El importe a pagar por parte del trabajador es un importe fijo bimestral, que no tiene nada que ver con el importe del crédito o con el importe de su amortización. El Patrón estará obligado a efectuar el descuento en cada pago que haga al trabajador, por la parte proporcional que le corresponda a ese pago para completar en el bimestre, por el pago de la cuota del Seguro de Daños a la Vivienda.» and «Este Pago de la Póliza de Daños a la Vivienda se agregará a partir del 1° bimestre de 2006». IMSS, SUA frequently asked questions (https://www.imss.gob.mx/preguntas-frecuentes/sistemas/sua): «Al realizar el cálculo de periodos bimestrales aparece un cobro de $15.00» / «El INFONAVIT solicitó se incluyera este cobro para el Seguro de Daños de Vivienda.» The FAQ does not date the amount; the date is the manual''s first bimester. Read on 2026-12-02.'),
  ('MX', 'infonavit.minimum_wage_discount_ceiling', '2012-02-11', '0.2000', 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5233352&fecha=10/02/2012',
   'Reglamento de Inscripción, Pago de Aportaciones y Entero de Descuentos al INFONAVIT (DOF 10-02-2012, in force the next day), art. 47: «Cuando las percepciones del trabajador acreditado sean de un salario mínimo general de la zona geográfica donde presta sus servicios, el descuento para la amortización de su crédito no deberá ser superior al veinte por ciento del mismo, independientemente de la modalidad de descuento que se informe a través de la cédula de determinación o aviso de retención.» Ley Federal del Trabajo art. 97 fr. III (https://www.diputados.gob.mx/LeyesBiblio/pdf/LFT.pdf, last reform DOF 14-05-2026): these discounts «no podrán exceder el 20 por ciento del salario para préstamos y 30 por ciento del salario para rentas.» Read on 2026-12-02.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
