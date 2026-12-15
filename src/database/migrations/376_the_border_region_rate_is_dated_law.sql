-- ============================================================
-- 376 · THE BORDER-REGION RATE IS DATED LAW (#1465 · MNE-001-922, option B)
--
-- The 8 % is not a LIVA rate (art. 2 is repealed): it is a credit of 50 % of the
-- art. 1 rate, applied directly on the rate, that two incentive decrees grant to
-- sales, services and leases from establishments in the northern border region
-- (DOF 31-12-2018, art. Décimo Primero, in force from 2019-01-01) and in the
-- southern one (DOF 30-12-2020, art. Décimo, in force from 2021-01-01). Each was
-- extended without a gap; the last time by the decree of DOF 31-12-2025, which
-- reforms both first transitory articles to «estará vigente hasta el 31 de
-- diciembre de 2026». Every text was read on dof.gob.mx on 2026-12-12, and the
-- DOF indexes of 2026 up to the issue of 11-12-2026 carry no extension for 2027.
--
-- WHAT IT ADDS
--   · four rows of legal_parameters: each region's 0.0800 from the day its
--     decree took effect, and a repeal (value NULL, 080) from 2027-01-01, the
--     day after the validity the text gives. No row covers a day no text does.
--   · legal_entities.border_region / _from / _evidence: the region the entity
--     declares (northern, southern or none), the date it applies from, and its
--     evidence (the aviso of the decree, art. Décimo Segundo fr. II north and
--     Décimo Primero fr. II south). All NULL = not declared; nothing is derived
--     from the postal code.
--
-- AN EXTENSION PUBLISHED LATER replaces the repeal of 2027-01-01, which
-- `legal-parameter import` refuses as a second value on that date: it enters
-- by a migration that removes these two NULL rows and loads the new end, citing
-- the new decree. Until then a CFDI at 8 % dated 2027 or later is refused by key.
--
-- CONTRACT: schema, compatible. Inserts into a global reference table with no
-- tenant (080) and nullable columns with no default on legal_entities: no
-- existing row is read or rewritten, and no row-level-security change.
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'vat.border_rate.northern', '2019-01-01', '0.0800', 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5547485&fecha=31/12/2018',
   'Decreto de estímulos fiscales región fronteriza norte, DOF 31-12-2018, art. Décimo Primero: a credit «equivalente al 50% de la tasa del impuesto al valor agregado prevista en el artículo 1o», applied directly on the rate (16 % × 50 % = 8 %), on sales, independent services and leases in establishments of the region of its art. Primero (reformed DOF 21-10-2022). In force from 1 January 2019 (its first transitory article). Read on dof.gob.mx on 2026-12-12.'),
  ('MX', 'vat.border_rate.northern', '2027-01-01', NULL, 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5777697&fecha=31/12/2025',
   'Decree of DOF 31-12-2025, ARTÍCULO PRIMERO: the first transitory article of the northern decree now reads «estará vigente hasta el 31 de diciembre de 2026». No extension for 2027 in the DOF up to the issue of 11-12-2026, read on dof.gob.mx on 2026-12-12: the credit ends on 2026-12-31.'),
  ('MX', 'vat.border_rate.southern', '2021-01-01', '0.0800', 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5609182&fecha=30/12/2020',
   'Decreto de estímulos fiscales región fronteriza sur, DOF 30-12-2020, art. Décimo: a credit «equivalente al 50% de la tasa del impuesto al valor agregado prevista en el artículo 1o.», applied directly on the rate (16 % × 50 % = 8 %), in establishments of the region of its art. Primero fr. III. In force from 1 January 2021 (its first transitory article). Read on dof.gob.mx on 2026-12-12.'),
  ('MX', 'vat.border_rate.southern', '2027-01-01', NULL, 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5777697&fecha=31/12/2025',
   'Decree of DOF 31-12-2025, ARTÍCULO SEGUNDO: the first transitory article of the southern decree now reads «estará vigente hasta el 31 de diciembre de 2026». No extension for 2027 in the DOF up to the issue of 11-12-2026, read on dof.gob.mx on 2026-12-12: the credit ends on 2026-12-31.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;

ALTER TABLE legal_entities
    ADD COLUMN border_region TEXT
        CONSTRAINT legal_entities_border_region_check
        CHECK (border_region IN ('northern', 'southern', 'none')),
    ADD COLUMN border_region_from DATE,
    ADD COLUMN border_region_evidence TEXT,
    ADD CONSTRAINT legal_entities_border_region_declared_check CHECK (
        (border_region IS NULL) = (border_region_from IS NULL)
        AND (border_region IS NULL OR border_region = 'none' OR btrim(coalesce(border_region_evidence, '')) <> '')
    );

COMMENT ON COLUMN legal_entities.border_region IS
  'Border region the entity declares for the VAT credit of the incentive decrees: northern, southern or none. NULL = not declared; a sale at 8 % is then refused.';
COMMENT ON COLUMN legal_entities.border_region_from IS
  'First day the declared border_region applies. A CFDI dated earlier is judged as not declared.';
COMMENT ON COLUMN legal_entities.border_region_evidence IS
  'Evidence of a northern or southern declaration: the folio or date of the aviso the decree requires.';
