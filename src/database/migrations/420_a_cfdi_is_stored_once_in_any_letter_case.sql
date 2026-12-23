-- ============================================================
-- 420 · A CFDI IS STORED ONCE, IN WHICHEVER LETTER CASE (#1080)
--
-- The UUID of a CFDI names the same document in upper and in lower case
-- (Anexo 20 allows both). The unique keys of the four tables that keep one row
-- per CFDI compared it letter by letter: an entity could hold the two spellings
-- as two documents. Each key is now on (entity_id, lower(cfdi_uuid)):
--
--   xml_documents          the CFDI itself
--   cfdi_classifications   what the classifier decided about it
--   vendor_payments        the payment node of a received REP, by its place
--   customer_payments      the payment node of an issued REP, by its place
--
-- sat_cfdi_census is not here: its column is of type uuid, which has no case.
--
-- AN INSTALLATION THAT HOLDS ONE TWICE STOPS HERE, with its CFDIs named and
-- nothing changed: which of the two rows stays depends on what was posted from
-- each, and a person decides it. scripts/cfdi-case-pairs.sql lists them
-- beforehand and changes nothing. The steps are in docs/RUNBOOK.md, «Un CFDI
-- guardado dos veces».
--
-- UNDER RLS. Migrations run as mnemosine_owner, which does not bypass row
-- security, and the four tables have it forced. The count below opts in with
-- SET LOCAL and reads one tenant at a time, by its GUC; it also names the
-- tenant in its WHERE, so a superuser reads each row once. A unique index is
-- built and checked over every row, whatever the policies say.
--
-- WHAT GOES, because the new key takes its place:
--   · the two indexes of 345: same columns, not unique.
--   · the UNIQUE of 015 on cfdi_classifications. The classifier writes with
--     ON CONFLICT on the new key; a second unique key can turn two runs over
--     one CFDI at the same time into an error instead of one row updated.
-- uq_xml_documents_entity_cfdi (046) and the two uq_*_payments_rep (036) stay:
-- no ON CONFLICT names them, and they serve a lookup by the exact text.
--
-- NOT CONCURRENTLY: migrate.ts runs each file in one transaction (see 345).
--
-- CONTRACT: schema. No row changes. The program of this version is the one that
-- writes with the new key: the two go together.
-- ROLLBACK: DROP the four indexes, CREATE the two of 345, and
--   ALTER TABLE cfdi_classifications ADD UNIQUE (entity_id, cfdi_uuid).
-- ============================================================

SET LOCAL row_security = on;

DO $twice$
DECLARE
  t record;
  found text[];
  named text[] := '{}';
BEGIN
  FOR t IN SELECT id FROM tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);
    SELECT array_agg(label ORDER BY label COLLATE "C")
      INTO found
      FROM (
        SELECT format('%s, entity %s: %s', s.kept_in, s.entity_id,
                      string_agg(s.cfdi_uuid, ' and ' ORDER BY s.cfdi_uuid COLLATE "C")) AS label
          FROM (
            SELECT 'xml_documents' AS kept_in, entity_id, cfdi_uuid, 0 AS node FROM xml_documents
            UNION ALL
            SELECT 'cfdi_classifications', entity_id, cfdi_uuid, 0 FROM cfdi_classifications
            UNION ALL
            SELECT 'vendor_payments', entity_id, cfdi_uuid, cfdi_pago_indice FROM vendor_payments WHERE cfdi_uuid IS NOT NULL
            UNION ALL
            SELECT 'customer_payments', entity_id, cfdi_uuid, cfdi_pago_indice FROM customer_payments WHERE cfdi_uuid IS NOT NULL
          ) s
          JOIN legal_entities le ON le.id = s.entity_id AND le.tenant_id = t.id
         -- A payment with no node number is held to no key, before and after this file.
         WHERE s.node IS NOT NULL
         GROUP BY s.kept_in, s.entity_id, lower(s.cfdi_uuid), s.node
        HAVING count(*) > 1
      ) twice;
    named := named || COALESCE(found, '{}');
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);

  IF cardinality(named) > 0 THEN
    RAISE EXCEPTION '420: % CFDI(s) are stored more than once, in upper and in lower case: %. Nothing was changed. Keep one row of each and run the migrations again: docs/RUNBOOK.md, «Un CFDI guardado dos veces».',
      cardinality(named),
      array_to_string(named[1:10], '; ') || CASE WHEN cardinality(named) > 10 THEN '; …' ELSE '' END
      USING ERRCODE = 'unique_violation';
  END IF;
END
$twice$;

CREATE UNIQUE INDEX uq_xml_documents_entity_cfdi_any_case
    ON xml_documents (entity_id, lower(cfdi_uuid));
CREATE UNIQUE INDEX uq_cfdi_classifications_entity_cfdi_any_case
    ON cfdi_classifications (entity_id, lower(cfdi_uuid));
CREATE UNIQUE INDEX uq_vendor_payments_rep_any_case
    ON vendor_payments (entity_id, lower(cfdi_uuid), cfdi_pago_indice) WHERE cfdi_uuid IS NOT NULL;
CREATE UNIQUE INDEX uq_customer_payments_rep_any_case
    ON customer_payments (entity_id, lower(cfdi_uuid), cfdi_pago_indice) WHERE cfdi_uuid IS NOT NULL;

DROP INDEX idx_xml_documents_entity_cfdi_lower;
DROP INDEX idx_cfdi_classifications_entity_cfdi_lower;
ALTER TABLE cfdi_classifications DROP CONSTRAINT cfdi_classifications_entity_id_cfdi_uuid_key;

COMMENT ON INDEX uq_xml_documents_entity_cfdi_any_case IS
  'One row per CFDI and entity: the UUID is compared in any letter case. Readers write lower(cfdi_uuid) = lower($n).';
COMMENT ON INDEX uq_cfdi_classifications_entity_cfdi_any_case IS
  'One trail per CFDI and entity, in any letter case: the key of the classifier''s ON CONFLICT.';
COMMENT ON INDEX uq_vendor_payments_rep_any_case IS
  'One payment per node of a received REP, in any letter case.';
COMMENT ON INDEX uq_customer_payments_rep_any_case IS
  'One payment per node of an issued REP, in any letter case.';
