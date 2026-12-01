-- ============================================================
-- 353 · THE PTU RATE COMES WITH THE SCHEMA, FROM THE COMISIÓN NACIONAL'S RESOLUTIONS (#111, MNE-001-854)
--
-- `ptu close` (MNE-001-298) reads the PTU share, ptu.rate, from legal_parameters at
-- 31 December of the year, and refuses by key (error.VALIDATION_ERROR.ptu.rate_unavailable)
-- on a date with no row in force. Until this migration no migration and no seed loaded the
-- row, so it refused on every install.
--
-- Figure, date and source, read on dof.gob.mx on 2026-12-01:
--   · The Sixth Comisión Nacional resolution (DOF 18-09-2020, SIDOF 5600763) found the
--     grounds to revise the share insufficient: it «deberá mantenerse en el 10% aplicable
--     sobre la renta gravable», and the determinations in force subsist. It has no
--     transitory article and dates nothing.
--   · The determination it keeps is the Fifth's (DOF 03-02-2009, SIDOF 5079190): «será del
--     diez por ciento aplicable sobre la renta gravable», in force the day after its
--     publication by its first transitory article: 2009-02-04, the effective_from below.
-- One row, then, and not a second one at 2020-09-18: that row would say a new figure began
-- when the Sixth says the old one subsists. The source_url is the Sixth, the latest act; the
-- note quotes both and gives the Fifth's address. A year that ends before 2009-02-04 still
-- refuses (not_yet_in_force): the Fourth resolution was not read, so it is not loaded.
--
-- The same row is in LEGAL_PARAMETERS_SEED (legal-parameters-seed.ts); a unit test holds the
-- two equal.
--
-- No backfill and no NULL to reason about: one whole row. A base that already holds a
-- ptu.rate row on 2009-02-04 keeps it untouched (the unique key of 080 and DO NOTHING);
-- nothing else is read or written, and no posted entry changes.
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
