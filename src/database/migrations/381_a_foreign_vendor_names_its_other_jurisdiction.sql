-- ============================================================
-- 381 · A FOREIGN VENDOR NAMES ITS OTHER JURISDICTION (decision review #1516)
--
-- The DIOT batch layout for fiscal years 2025 onward (SAT, «Instructivo para
-- el armado del archivo de carga masiva, DIOT», Enero 2025, §3.1) gives the
-- foreign supplier (type 05) a country key from the §5 catalogue and, when
-- that key is ZZZ (Otro), a seventh field: «Especificar lugar de
-- jurisdicción fiscal», alphanumeric up to 300 positions, «Obligatorio cuando
-- el valor del campo País o jurisdicción de residencia fiscal sea ZZZ
-- (Otro)» and empty for any other country.
--
-- Migration 066 gave the vendor its country (`pais_residencia`) but no column
-- for that text, so a supplier resident in a jurisdiction the catalogue does
-- not list could not be written (sat-batch.ts refused it). This column holds
-- it. Its writer is `vendor create|edit --other-jurisdiction` and the REST
-- vendor routes, through vendor-service.ts, which also checks that it travels
-- only with ZZZ; the CHECK below says the same thing in the table.
--
-- CONTRACT: schema, compatible. One nullable column and one CHECK that every
-- existing row meets (the column is NULL in all of them). No data is changed
-- and no existing constraint is touched. `vendors` keeps its RLS policy by
-- `entity_id`.
-- ============================================================

ALTER TABLE vendors
    ADD COLUMN foreign_tax_jurisdiction VARCHAR(300),
    ADD CONSTRAINT vendors_foreign_tax_jurisdiction_only_for_zzz
        CHECK (foreign_tax_jurisdiction IS NULL OR pais_residencia = 'ZZZ');

COMMENT ON COLUMN vendors.foreign_tax_jurisdiction IS
  'DIOT 2025 §3.1 field 7, «Especificar lugar de jurisdicción fiscal»: the place of a foreign supplier whose country of residence is ZZZ (Otro). Required with ZZZ and NULL with any other country.';
