-- ============================================================
-- WHICH CFDI ARE STORED MORE THAN ONCE, IN UPPER AND IN LOWER CASE
--
-- Migration 420 keeps one row per CFDI whatever the letter case of its UUID,
-- and stops on an installation that holds one twice. This lists them before
-- upgrading. It only reads: the whole script is one READ ONLY transaction.
--
--   sudo -u postgres psql -X -d mnemosine < scripts/cfdi-case-pairs.sql
--
-- No rows: the migration will not stop. One line per row otherwise, the rows of
-- one CFDI together: docs/RUNBOOK.md, «Un CFDI guardado dos veces», says what to
-- do with them.
--
-- It needs a role that reads every firm (postgres). With one that row security
-- would filter it fails instead of answering that there is nothing.
-- ============================================================
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
SET LOCAL row_security = off;

WITH kept AS (
  SELECT 'xml_documents' AS kept_in, x.id, x.entity_id, x.cfdi_uuid, 0 AS node, x.created_at,
         (SELECT string_agg(COALESCE('bill ' || b.bill_number, 'entry ' || je.entry_number), ', ')
            FROM pre_registrations p
            LEFT JOIN bills b ON b.id = p.bill_id
            LEFT JOIN journal_entries je ON je.id = p.journal_entry_id
           WHERE p.xml_document_id = x.id) AS produced
    FROM xml_documents x
  UNION ALL
  SELECT 'cfdi_classifications', c.id, c.entity_id, c.cfdi_uuid, 0, c.created_at,
         (SELECT 'entry ' || je.entry_number FROM journal_entries je WHERE je.id = c.journal_entry_id)
    FROM cfdi_classifications c
  UNION ALL
  SELECT 'vendor_payments', p.id, p.entity_id, p.cfdi_uuid, p.cfdi_pago_indice, p.created_at,
         'payment ' || p.payment_number || ' (' || p.status || ')'
    FROM vendor_payments p WHERE p.cfdi_uuid IS NOT NULL
  UNION ALL
  SELECT 'customer_payments', p.id, p.entity_id, p.cfdi_uuid, p.cfdi_pago_indice, p.created_at,
         'receipt ' || p.payment_number || ' (' || p.status || ')'
    FROM customer_payments p WHERE p.cfdi_uuid IS NOT NULL
), counted AS (
  SELECT kept.*, count(*) OVER (PARTITION BY kept_in, entity_id, lower(cfdi_uuid), node) AS times
    FROM kept WHERE node IS NOT NULL
)
SELECT c.kept_in AS "table", le.name AS entity, c.cfdi_uuid AS uuid, c.id, c.created_at::date AS stored, c.produced
  FROM counted c
  JOIN legal_entities le ON le.id = c.entity_id
 WHERE c.times > 1
 ORDER BY c.kept_in COLLATE "C", c.entity_id, lower(c.cfdi_uuid) COLLATE "C", c.created_at, c.id;

ROLLBACK;
