-- ============================================================
-- 372 · A HAND ENTRY LINKS ITS VOUCHERS (#1068, MNE-001-875)
--
-- Only an entry born from a document carried its CFDI to the Anexo 24
-- journal file (polizas-service.ts: the bill, the invoice, the credit note,
-- the received note, the pay run, the payment). An entry typed by hand had a
-- free-text `reference` and nothing else, so a hand entry of 1,160.00 for a
-- vendor's invoice went out with no CompNal. CFF art. 28 fr. I A counts «la
-- documentación comprobatoria de los asientos respectivos» in the accounting,
-- and RCFF art. 33 B fr. III asks each entry to relate the operation «con los
-- folios asignados a los comprobantes fiscales o con la documentación
-- comprobatoria» (src/ai/docs/accounting.md quotes both, with their source).
--
-- journal_entry_supports holds that relation: one row per entry and CFDI,
-- written by `entry support add`, read by `entry support list` and by
-- `e-accounting voucher generate`, which declares each linked CFDI as a
-- CompNal of the entry.
--
--   · A TABLE BESIDE THE LEDGER. The entry is not touched: linking a voucher
--     to a POSTED entry writes here only, so the immutability triggers of
--     migration 041 stay as they are and the entry's rows keep their hash.
--     `journal_entries.attachments` (001) is not used: it has no writer and
--     no shape.
--   · THE CFDI IS ONE THIS ENTITY HOLDS (xml_documents, same entity): its
--     UUID, its counterparty's RFC, its total, currency and rate are read
--     from the CFDI when the file is generated, never typed. The service
--     writes the row with an INSERT ... SELECT that finds the entry and the
--     CFDI in the row's own entity, in the same statement (scope.ts).
--   · ONE ROW PER ENTRY AND CFDI. A second link of the same pair is a no-op.
--   · INSERT ONLY from the service; there is no leaf that removes a link yet.
--     No append-only trigger: that would put the table in the append_only
--     arrays of rls-policies.sql and provision-roles.sql, a critical path
--     this migration does not touch (as 352).
--
-- ADDITIVE. One new table and its index, nothing else: no existing table,
-- column, type, constraint, trigger or row changes. RLS: the table carries
-- entity_id and no tenant_id, so the loop of rls-policies.sql gives it the
-- tenant_isolation policy through legal_entities and its grants block grants
-- it to the app role, with no edit of that file. Rollback: drop the table.
--
-- CONTRACT: schema, compatible (one new table). SAT deliverable, compatible:
-- a hand entry with a linked CFDI gains its CompNal in PolizasPeriodo 1.3.
-- ============================================================

CREATE TABLE IF NOT EXISTS journal_entry_supports (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    journal_entry_id UUID NOT NULL REFERENCES journal_entries(id),
    xml_document_id UUID NOT NULL REFERENCES xml_documents(id),
    linked_by UUID NOT NULL REFERENCES users(id),
    linked_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT journal_entry_support_once
        UNIQUE (journal_entry_id, xml_document_id)
);

CREATE INDEX IF NOT EXISTS idx_journal_entry_supports_entity
    ON journal_entry_supports (entity_id, journal_entry_id);

COMMENT ON TABLE journal_entry_supports IS
    'MNE-001-875: the CFDI a hand entry is supported by (RCFF art. 33 B fr. III), one row per entry and CFDI. Written by `entry support add`; read by `entry support list` and by `e-accounting voucher generate`, which declares each as a CompNal. The entry itself is never touched.';
