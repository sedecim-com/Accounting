-- ============================================================
-- 413 · THE PTU RATE FROM 1997 TO THE FIFTH RESOLUTION (#111, MNE-001-1050)
--
-- Migration 353 loads ptu.rate from 2009-02-04, the Fifth Comisión Nacional resolution, so
-- `ptu close` refused a year that ended before (error.LEGAL_PARAMETER_NOT_IN_FORCE).
--
-- Read on dof.gob.mx on 2026-12-22: the Fourth resolution (DOF 26-12-1996) sets the same
-- 10 % and is in force from 1 January 1997 by its first transitory article. The Fifth abrogates
-- it. legal_parameters has no end date (080): the row in force is the latest that starts on or
-- before the date asked, so this one ends on 2009-02-03, where 353's begins.
--
-- One INSERT, no UPDATE: 353's row is not touched, and a base that already holds ptu.rate on
-- 1997-01-01 keeps its own (the unique key of 080 and DO NOTHING). The same row is in
-- LEGAL_PARAMETERS_SEED, held equal by a test.
--
-- CONTRACT: schema data, compatible. Additive: one row of a global reference table. No
-- row-level-security change: legal_parameters has no tenant by design (080).
-- ROLLBACK: none needed; without this row a year that ends before 2009-02-04 is refused again.
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'ptu.rate', '1997-01-01', '0.1000', 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=4907063&fecha=26/12/1996',
   'LFT art. 117: the workers share in the profits by the percentage the Comisión Nacional sets. Resolution of the Fourth Comisión Nacional para la Participación de los Trabajadores en las Utilidades de las Empresas, signed 10-12-1996, DOF 26-12-1996 (second publication), first resolution: «Los trabajadores participarán en un diez por ciento de las utilidades de las empresas en las que presten sus servicios», and the second takes as profit «la renta gravable, determinada según lo dispuesto en la Ley del Impuesto sobre la Renta». In force «el día 1 de enero de 1997» (its first transitory article), until the Fifth (DOF 03-02-2009, https://dof.gob.mx/nota_detalle.php?codigo=5079190&fecha=03/02/2009), whose second transitory article abrogates it and which has its own row from 04-02-2009. Both texts read on dof.gob.mx on 2026-12-22.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
