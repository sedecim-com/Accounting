-- ============================================================
-- 435 · THE PANEL KEEPS EVERY ANSWER IT WAS GIVEN (#1520 · MNE-001-1342)
--
-- policy_decisions holds one row per question and scope, and a new answer is
-- written over the one before. The accounting of a taxpayer includes its
-- working papers and records (CFF art. 28 fr. I inciso A), kept in electronic
-- means (fr. III), and the answer that decided an entry is part of what
-- supports it: this table keeps each one, with who gave it, when, why and
-- since when it is in force.
--
--   event      answered   the firm answered; value is the answer
--              dismissed  the question does not apply here: the default governs
--              reopened   the answer was taken back: the default governs again
--   value      what governs from effective_from on: the answer, or the default
--              of that day. NULL only on a carried-over dismissal.
--   scope      entity_id and jurisdiction, exactly as in policy_decisions.
--
-- WHAT IT DOES TO EXISTING DATA: every answer and dismissal of today enters as
-- its first row, with carried_over = true and what its own row still says of
-- who, when and why. What was answered before it was written over and is not
-- known: nothing is invented for it. A pending question has no row.
-- policy_decisions is read and not written.
--
-- Append-only, enforced by the trigger and by the privileges of
-- rls-policies.sql: an answer is changed by answering again, which is a new row.
--
-- UNDER RLS. policy_decisions has row security forced and migrations run as its
-- owner, which does not bypass it: the reading opts in with SET LOCAL and goes
-- one tenant at a time, naming it in the WHERE so that a superuser reads each
-- row once. The new table gets tenant_isolation from rls-policies.sql, by its
-- tenant_id column.
--
-- CONTRACT: schema, additive. No reader of the panel changes.
-- ROLLBACK: DROP the table and its function.
-- ============================================================

CREATE TABLE policy_decision_history (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    -- The order of the answers: two of one transaction share their instant.
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    tenant_id UUID NOT NULL,
    entity_id UUID REFERENCES legal_entities(id),
    jurisdiction CHAR(2),
    key VARCHAR(80) NOT NULL,
    event VARCHAR(10) NOT NULL CHECK (event IN ('answered', 'dismissed', 'reopened')),
    value TEXT,
    decided_by VARCHAR(255),
    reason TEXT,
    effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    carried_over BOOLEAN NOT NULL DEFAULT false,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT ck_policy_history_answer_has_a_value CHECK (event <> 'answered' OR value IS NOT NULL),
    -- Only what was there before this table may lack an author or, dismissed, its default.
    CONSTRAINT ck_policy_history_new_rows_are_whole
        CHECK (carried_over OR (decided_by IS NOT NULL AND btrim(decided_by) <> '' AND value IS NOT NULL)),
    CONSTRAINT ck_policy_history_carried_over_is_no_reopening CHECK (NOT carried_over OR event <> 'reopened')
);

CREATE INDEX idx_policy_decision_history_by_key
    ON policy_decision_history (tenant_id, key, seq);

SET LOCAL row_security = on;

DO $first_rows$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT id FROM tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);
    INSERT INTO policy_decision_history
           (tenant_id, entity_id, jurisdiction, key, event, value, decided_by, reason, effective_from, carried_over)
    SELECT p.tenant_id, p.entity_id, p.jurisdiction, p.key,
           CASE p.status WHEN 'resolved' THEN 'answered' ELSE 'dismissed' END,
           CASE p.status WHEN 'resolved' THEN p.resolved_value END,
           p.resolved_by, p.resolution_notes, COALESCE(p.resolved_at, p.updated_at), true
      FROM policy_decisions p
     WHERE p.tenant_id = t.id AND p.status IN ('resolved', 'dismissed')
     ORDER BY COALESCE(p.resolved_at, p.updated_at), p.id;
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);
END
$first_rows$;

CREATE FUNCTION public.policy_decision_history_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'policy_decision_history is append-only: % refused. An answer is changed by answering again, which adds a row.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER policy_decision_history_append_only
  BEFORE UPDATE OR DELETE ON public.policy_decision_history
  FOR EACH ROW
  EXECUTE FUNCTION public.policy_decision_history_append_only();
-- A TRUNCATE fires no row trigger, so it gets its own statement-level one.
CREATE TRIGGER policy_decision_history_no_truncate
  BEFORE TRUNCATE ON public.policy_decision_history
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.policy_decision_history_append_only();

-- Sealed as 058 seals the others: session_replication_role does not turn them
-- off, and `doctor` fails if one stops being on.
ALTER TABLE policy_decision_history ENABLE ALWAYS TRIGGER policy_decision_history_append_only;
ALTER TABLE policy_decision_history ENABLE ALWAYS TRIGGER policy_decision_history_no_truncate;
COMMENT ON TRIGGER policy_decision_history_append_only ON policy_decision_history IS
  'garantia-sellada: an answer of the panel is never rewritten or deleted from its history.';
COMMENT ON TRIGGER policy_decision_history_no_truncate ON policy_decision_history IS
  'garantia-sellada: TRUNCATE does not empty the history of the panel.';

COMMENT ON TABLE policy_decision_history IS
  'Every answer, dismissal and reopening of the policy panel: who, when, why and since when it governs, one row each, written in the transaction that changes policy_decisions. `pending show <key> --history` prints it; no engine reads it. Append-only (trigger).';
COMMENT ON COLUMN policy_decision_history.value IS
  'What governs from effective_from on: the answer, or for a dismissal or a reopening the default of that day. NULL only on a dismissal carried over from before this table, whose default of the time is not known.';
COMMENT ON COLUMN policy_decision_history.carried_over IS
  'true: the answer in force when this table was created, as policy_decisions held it. The ones before it were written over and are not known.';
