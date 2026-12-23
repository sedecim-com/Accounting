-- ============================================================
-- 396 · AN AUTOMOBILE DEDUCTS UP TO THE CAP OF LISR ART. 36 FR. II
--       (MNE-001-916, #1069)
--
-- The tax schedule applied the class rate to the whole original investment:
-- a car of 400,000.00 at 25 % deducted 100,000.00 a year. The law lets it
-- deduct 25 % of 175,000.00 at most, 43,750.00 (250,000.00 for an electric
-- or hybrid car). The book schedule is not touched.
--
-- 1. THE ASSET STORES ITS TAX BASE AND WHERE IT CAME FROM. `asset create
--    --automobile` writes `tax_base` (the original investment the law lets
--    deduct: the cost, at most the cap in force on the acquisition date) and
--    `tax_base_parameter_id` (the `legal_parameters` row of that cap). NULL
--    on both is every other asset, which deducts on its cost as before.
--    No foreign key, on purpose: a row of `legal_parameters` is never deleted
--    (080: a law that changes is a new row), and the integration suite sets
--    that global table aside and restores it whole, ids included, by DELETE
--    and INSERT (tests/integration/helpers/catalogos-globales.ts), which a
--    foreign key from a tenant's asset would refuse.
--
-- 2. THE CAPS, DATED BY THE DECREE THAT SET EACH ONE. Read on 2026-12-18 in
--    the official texts of the Chamber of Deputies:
--    · LISR as published in the DOF on 11-12-2013, art. 36 fr. II: «hasta por
--      un monto de $130,000.00»; the decree in force on 1 January 2014.
--    · Decree of DOF 18-11-2015 (art. 36 fr. II, first paragraph): «hasta por
--      un monto de $175,000.00»; «El presente Decreto entrará en vigor el 1 de
--      enero de 2016.»
--    · Decree of DOF 30-11-2016 (same paragraph) adds «automóviles cuya
--      propulsión sea a través de baterías eléctricas recargables, así como
--      los automóviles eléctricos que además cuenten con motor de combustión
--      interna o con motor accionado por hidrógeno, sólo serán deducibles hasta
--      por un monto de $250,000.00»; in force on 1 January 2017.
--    · The text in force (https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf,
--      «Última Reforma DOF 13-11-2026») still reads 175,000.00 and 250,000.00;
--      the reform of DOF 13-11-2026 leaves fr. II as it is («I. y II. ...»).
--    Before 2017 an electric car had the general cap: the reader falls back to
--    it, so no electric row is dated before the law named one.
--
-- No backfill: an asset registered before this migration keeps NULL and its
-- schedule; nothing posted is read or written.
--
-- CONTRACT: schema, compatible. Two nullable columns on fixed_assets and three
-- rows of a global reference table (no tenant, no RLS change: 080).
-- ============================================================

ALTER TABLE fixed_assets
    ADD COLUMN IF NOT EXISTS tax_base DECIMAL(19,4) CHECK (tax_base > 0),
    ADD COLUMN IF NOT EXISTS tax_base_parameter_id UUID;

ALTER TABLE fixed_assets
    ADD CONSTRAINT fixed_assets_tax_base_has_its_source
        CHECK ((tax_base IS NULL) = (tax_base_parameter_id IS NULL)),
    ADD CONSTRAINT fixed_assets_tax_base_within_cost
        CHECK (tax_base IS NULL OR tax_base <= acquisition_cost);

COMMENT ON COLUMN fixed_assets.tax_base IS
  'Original investment the tax schedule applies its rate to when the law caps it (LISR art. 36 fr. II, automobiles): the cost, at most the cap in force on the acquisition date. NULL: the cost.';
COMMENT ON COLUMN fixed_assets.tax_base_parameter_id IS
  'The legal_parameters row of the cap tax_base was measured against.';

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'income_tax.investment_cap.automobile', '2014-01-01', '130000.0000', 'MXN',
   'https://www.diputados.gob.mx/LeyesBiblio/ref/lisr/LISR_orig_11dic13.pdf',
   'LISR art. 36 fr. II as published in the DOF on 11-12-2013: «Las inversiones en automóviles sólo serán deducibles hasta por un monto de $130,000.00.» In force on 1 January 2014. Not for a taxpayer whose business is renting cars and who uses them only for it (second paragraph).'),
  ('MX', 'income_tax.investment_cap.automobile', '2016-01-01', '175000.0000', 'MXN',
   'https://www.diputados.gob.mx/LeyesBiblio/ref/lisr/LISR_ref01_18nov15.pdf',
   'LISR art. 36 fr. II, first paragraph, reformed by the decree of DOF 18-11-2015: «hasta por un monto de $175,000.00». «El presente Decreto entrará en vigor el 1 de enero de 2016.» Unchanged in the text in force (https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, last reform DOF 13-11-2026).'),
  ('MX', 'income_tax.investment_cap.electric_automobile', '2017-01-01', '250000.0000', 'MXN',
   'https://www.diputados.gob.mx/LeyesBiblio/ref/lisr/LISR_ref02_30nov16.pdf',
   'LISR art. 36 fr. II, first paragraph, reformed by the decree of DOF 30-11-2016: cars propelled by rechargeable electric batteries, and electric cars that also have an internal-combustion or hydrogen engine, «sólo serán deducibles hasta por un monto de $250,000.00». In force on 1 January 2017. Unchanged in the text in force (last reform DOF 13-11-2026).')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
