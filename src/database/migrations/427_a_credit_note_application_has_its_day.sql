-- ============================================================
-- 427 · A CREDIT NOTE'S APPLICATION HAS ITS DAY (MNE-001-1304, #1782)
--
-- An application was dated by the instant its row was written, so one captured
-- in September for a credit settled in August left the invoice owing it at the
-- end of August. `credit-note apply --date` states the day, as `receipt apply`
-- does since migration 332, and this column keeps it: a DATE on the entity's
-- calendar, the twin of `unapplied_on` (414).
--
-- NULL is a row written before the column. It is read by the day of its
-- `created_at` in the entity's zone, as until now, so no balance already shown
-- moves. No default and no backfill.
--
-- CONTRACT: schema, compatible. One nullable column; no row is read or
-- written, so row-level security has nothing to hide here.
-- ============================================================

ALTER TABLE credit_note_applications
    ADD COLUMN IF NOT EXISTS applied_on DATE;

COMMENT ON COLUMN credit_note_applications.applied_on IS
  'Day the note was applied, on the entity''s calendar. NULL: written before the column; its day is created_at in the entity''s zone.';
