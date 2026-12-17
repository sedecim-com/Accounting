-- ============================================================
-- 382 · A DRAFT OPENING KEEPS ITS DOCUMENTS FOR `entry post` (decision review #1510)
--
-- Under `apertura_modo_de_carga = borrador` the opening load leaves the
-- entry as a draft and writes no invoice and no bill: one hanging from a
-- draft would be collectable, or payable, before its balance is in the
-- ledger. But posting the draft had nothing to write them from, so the open
-- documents of `--subledger` never became invoices or bills, and the IVA the
-- opening parks as not yet collected (LIVA art. 1o.-B) or not yet paid
-- (art. 5o. fr. III) had no document whose collection or payment releases it.
--
-- opening_documents is that plan, written by the load on its own draft, in
-- the load's transaction: the invoices and bills it validated (base, IVA,
-- rate, `opening_iva_pending`, the takeovers of a reversed opening), without
-- its findings. `postJournalEntry` writes them in the transaction that posts
-- the draft (opening-draft-documents.ts), so the ledger and the subledgers
-- are born together or not at all, as under `contabilizar`.
--
-- NULL on every other entry, and on an opening posted in the load's own act
-- (its documents were written then). Once the draft is posted the value is
-- covered by journal_entries_posteado_inmutable (041) like every other
-- column: it stays as the record of what the post wrote. The attestation
-- hash reads named columns only, so no hash changes.
--
-- NULLABLE, NO DEFAULT, NOT BACKFILLED. A draft opening loaded before this
-- column existed keeps NULL and posts as it did: with no documents.
--
-- NO INDEX. The only reader reaches the entry by its primary key.
--
-- CONTRACT: schema, compatible. Additive: one nullable column on a table
-- whose tenant_isolation policy already covers it; rls-policies.sql is
-- untouched. Rollback: drop the column.
--
-- IDEMPOTENT. IF NOT EXISTS: a second run adds nothing.
-- ============================================================

ALTER TABLE journal_entries
    ADD COLUMN IF NOT EXISTS opening_documents JSONB;

COMMENT ON COLUMN journal_entries.opening_documents IS
    'Written by the opening load (decision review #1510) on a draft opening under apertura_modo_de_carga = borrador: the invoices and bills it planned, which postJournalEntry writes when it posts the draft. NULL on every other entry.';
