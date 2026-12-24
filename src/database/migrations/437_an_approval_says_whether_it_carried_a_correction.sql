-- ============================================================
-- 437 · AN APPROVAL SAYS WHETHER IT CARRIED A CORRECTION (#1517 · MNE-001-1338)
--
-- The agreement between the shadow and the person decides whether an entity
-- may switch auto-posting on, and it counted an approval that corrected the
-- proposal as if the person had agreed with it. Whether there was a correction
-- was only in the text of review_notes, which also carries what the person
-- typed. Código de Comercio art. 33 inciso E asks for the controls that ensure
-- the correctness of the accounting record: this one needs a datum.
--
--   true   what posted is a corrected version of the proposal
--   false  the proposal posted as it was
--   NULL   not approved, or approved before this migration: the reader falls
--          back on the difference the approval stored in review_notes
--
-- WHAT IT DOES TO EXISTING DATA: nothing. No row is written.
--
-- CONTRACT: schema, additive. One nullable column and a CHECK on it.
-- ROLLBACK: DROP the constraint and the column.
-- ============================================================

ALTER TABLE ai_drafts ADD COLUMN approved_with_correction BOOLEAN;

ALTER TABLE ai_drafts ADD CONSTRAINT ck_ai_drafts_correction_is_of_an_approval
    CHECK (approved_with_correction IS NULL OR status = 'approved');

COMMENT ON COLUMN ai_drafts.approved_with_correction IS
    'Whether the person corrected the proposal before approving it (MNE-001-1338). NULL: not approved, or approved before migration 437.';
