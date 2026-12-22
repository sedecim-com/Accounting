-- ============================================================
-- 414 · A CREDIT NOTE'S APPLICATION CAN BE UNDONE (#1695 · MNE-001-1233)
--
-- 049 left credit_note_applications with no closure, because no command undid
-- one. `credit-note unapply` does, and these are the columns it writes: the
-- twins of what 049 gave payment_allocations and 105 payment_applications.
--
-- An undone row is history: it is never deleted, and it keeps who undid it,
-- when and why. The day is a DATE, not an instant: the operator may date it
-- (`--date`), and a midnight read in another zone is another day. An "as of"
-- reader asks `unapplied_on IS NULL OR unapplied_on > <cut-off>`, and every
-- sum that means "what is applied" asks `unapplied_on IS NULL`.
--
-- Pure DDL: every existing row stays live, and no row is read or written, so
-- RLS has nothing to hide here.
-- ============================================================

ALTER TABLE credit_note_applications
    ADD COLUMN IF NOT EXISTS unapplied_on DATE,
    ADD COLUMN IF NOT EXISTS unapplied_by UUID REFERENCES users(id),
    ADD COLUMN IF NOT EXISTS unapply_reason TEXT;

-- NOTE: the three are set together or not at all, as in 105: a closure without
-- its author or its reason is a silent correction.
ALTER TABLE credit_note_applications
    DROP CONSTRAINT IF EXISTS credit_note_applications_unapply_complete,
    ADD CONSTRAINT credit_note_applications_unapply_complete
        CHECK ((unapplied_on IS NULL) = (unapplied_by IS NULL)
           AND (unapplied_on IS NULL) = (unapply_reason IS NULL));

COMMENT ON COLUMN credit_note_applications.unapplied_on IS
  'Day the application was undone by `credit-note unapply`, on the entity''s calendar. NULL = live. From that day the row no longer lowers its invoice.';
COMMENT ON COLUMN credit_note_applications.unapplied_by IS
  'User who undid the application. Set together with unapplied_on.';
COMMENT ON COLUMN credit_note_applications.unapply_reason IS
  'Why it was undone, as the operator wrote it. Set together with unapplied_on.';
