-- ============================================================
-- 438 · THE TRAIL SAYS WHAT KIND OF ACTOR DID IT (#1517 · MNE-001-1339)
--
-- audit_log keeps the user a fact is attributed to and not who decided it: an
-- entry that an approval policy posted reads exactly like one its grantor
-- approved by hand. RCFF art. 33 apartado A fr. VIII asks for the information
-- of the records of every operation under the internal control and verification
-- systems, and this is part of it.
--
--   actor_type   person     somebody decided it: approved it in review, ran
--                           the command, called the API with their session
--                policy     an approval policy approved it, with nobody there
--                threshold  the auto-post of `ingest` did, under its cap and
--                           its minimum confidence
--                system     a task of the system
--                NULL       not known: every row written before this migration
--   actor_label  which one: the id of the policy, or the figures of the
--                threshold. A person is already named by user_id, which on the
--                row of a policy keeps who granted it.
--
-- WHAT IT DOES TO EXISTING DATA: nothing. The table is append-only (033) and
-- what was not kept is not guessed.
--
-- The one writer is registrarAuditoria (src/services/audit/audit-log.ts).
--
-- CONTRACT: schema, additive. Two nullable columns and the CHECKs on them. No
-- hash chain covers audit_log, so there is no version to widen.
-- ROLLBACK: DROP the constraints and the columns.
-- ============================================================

ALTER TABLE audit_log ADD COLUMN actor_type VARCHAR(10);
ALTER TABLE audit_log ADD COLUMN actor_label TEXT;

ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_type_check
    CHECK (actor_type IN ('person', 'policy', 'threshold', 'system'));

-- What acted with nobody there says which one it was, and a name needs a kind.
ALTER TABLE audit_log ADD CONSTRAINT ck_audit_log_actor_label
    CHECK (CASE WHEN actor_type IS NULL THEN actor_label IS NULL
                WHEN actor_type IN ('policy', 'threshold') THEN actor_label IS NOT NULL
                ELSE TRUE END);

COMMENT ON COLUMN audit_log.actor_type IS
    'What kind of actor did it: person, policy, threshold or system (MNE-001-1339). NULL: not known, the row is older than migration 438.';
COMMENT ON COLUMN audit_log.actor_label IS
    'Which policy (its id) or which threshold (its cap and confidence). user_id keeps the person the act is attributed to.';
