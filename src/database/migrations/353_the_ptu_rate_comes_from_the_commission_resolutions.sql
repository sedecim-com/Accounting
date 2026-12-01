-- ============================================================
-- 353 · THE PTU RATE COMES WITH THE SCHEMA (#111, MNE-001-854)
--
-- `ptu close` reads ptu.rate from legal_parameters at 31 December and refuses by key
-- (error.LEGAL_PARAMETER_NOT_IN_FORCE) on a date with no row in force. No migration and no
-- seed loaded it, so it refused on every install.
--
-- Read on dof.gob.mx on 2026-12-01: the Sixth Comisión Nacional resolution (DOF 18-09-2020)
-- keeps the share «en el 10% aplicable sobre la renta gravable» and dates nothing; the
-- determination it keeps is the Fifth's (DOF 03-02-2009), in force the day after its
-- publication (first transitory article): 2009-02-04, the effective_from. One row, not a
-- second at 2020-09-18, which would say a new figure began then. source_url is the Sixth;
-- the note quotes both. The same row is in LEGAL_PARAMETERS_SEED, held equal by a test.
--
-- No backfill and no NULL: one whole row. A base that already holds ptu.rate on 2009-02-04
-- keeps it (the unique key of 080 and DO NOTHING); nothing else is read or written.
--
-- CONTRACT: schema data, compatible. Additive: one row of a global reference table. No
-- row-level-security change: legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'ptu.rate', '2009-02-04', '0.1000', 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5600763&fecha=18/09/2020',
   'LFT art. 117: the workers share in the profits by the percentage the Comisión Nacional sets. Resolution of the Sixth Comisión Nacional para la Participación de los Trabajadores en las Utilidades de las Empresas, signed 09-09-2020, DOF 18-09-2020: the share «deberá mantenerse en el 10% aplicable sobre la renta gravable», and the determinations in force subsist; it sets no date. The 10 % in force is the Fifth Comisión Nacional resolution (DOF 03-02-2009, https://dof.gob.mx/nota_detalle.php?codigo=5079190&fecha=03/02/2009): «será del diez por ciento aplicable sobre la renta gravable», in force the day after its publication (its first transitory article), 04-02-2009. Both texts read on dof.gob.mx on 2026-12-01.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
