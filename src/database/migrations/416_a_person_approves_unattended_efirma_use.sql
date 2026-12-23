-- ============================================================
-- 416 · A PERSON APPROVES THE UNATTENDED USE OF THE E.FIRMA (#441 · MNE-001-429)
--
-- The owner's decision of 15 Nov and 12 Dec 2026: the scheduled metadata sync
-- signs with an entity's e.firma, with nobody present, only after a person of
-- the firm approved that use, once or always. One row is one approval: one
-- entity, one stored e.firma, one operation. `sat_metadata_sync` is the only
-- operation there is.
--
--   once     one cycle: one run asks the SAT (ask_claimed_at), later runs only
--            collect it; it lapses 72 hours after it is given.
--   always   until it is withdrawn; it lapses after 12 months.
--
-- An approval is evidence: it is never deleted, and an UPDATE may only set
-- ask_claimed_at or the withdrawal, each one time. So this table is not in the
-- append_only array of rls-policies.sql, which would take from the application
-- the UPDATE those two need; the trigger below reaches the schema owner too.
--
-- The access log gains the approval each unattended use ran under.
--
-- Additive DDL: no row is read or written, so RLS has nothing to hide here.
-- tenant_isolation comes from rls-policies.sql, by the tenant_id column.
-- ============================================================

CREATE TABLE fiscal_credential_unattended_grants (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    credential_id UUID NOT NULL REFERENCES fiscal_credentials(id),

    operation VARCHAR(40) NOT NULL CHECK (operation IN ('sat_metadata_sync')),
    mode VARCHAR(10) NOT NULL CHECK (mode IN ('once', 'always')),
    -- The version of the text the person read (UNATTENDED_CONSENT_VERSION).
    consent_version VARCHAR(20) NOT NULL,

    approved_by UUID NOT NULL REFERENCES users(id),
    approved_by_email VARCHAR(255) NOT NULL,
    -- false: no identity provider checked who typed it; the email is a claim.
    approver_verified BOOLEAN NOT NULL,
    approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,

    -- Set when the one run of a `once` that may ask the SAT takes it.
    ask_claimed_at TIMESTAMPTZ,

    revoked_at TIMESTAMPTZ,
    revoked_by VARCHAR(255),
    revoke_reason TEXT,

    CONSTRAINT ck_unattended_grants_ask_is_of_once
        CHECK (ask_claimed_at IS NULL OR mode = 'once'),
    -- In hours, not months: a CHECK must not depend on the session's zone.
    CONSTRAINT ck_unattended_grants_lapse
        CHECK (expires_at > approved_at
           AND expires_at <= approved_at + CASE mode WHEN 'once' THEN INTERVAL '72 hours'
                                                     ELSE INTERVAL '8784 hours' END),
    CONSTRAINT ck_unattended_grants_withdrawal_complete
        CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)
           AND (revoked_at IS NULL) = (revoke_reason IS NULL))
);

CREATE UNIQUE INDEX uq_unattended_grants_not_withdrawn
    ON fiscal_credential_unattended_grants (credential_id, operation)
    WHERE revoked_at IS NULL;
CREATE INDEX idx_unattended_grants_entity
    ON fiscal_credential_unattended_grants (tenant_id, entity_id, approved_at DESC);

COMMENT ON TABLE fiscal_credential_unattended_grants IS
  'Who approved that a scheduled run may use an entity''s e.firma with nobody present, for what, until when, and who withdrew it. Never deleted; an UPDATE only claims the ask of a once or records the withdrawal, each one time (trigger unattended_grants_keep_the_approval).';

CREATE OR REPLACE FUNCTION public.unattended_grants_keep_the_approval() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  settable CONSTANT text[] := ARRAY['ask_claimed_at', 'revoked_at', 'revoked_by', 'revoke_reason'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - settable = to_jsonb(OLD) - settable
       AND OLD.revoked_at IS NULL
       AND (OLD.ask_claimed_at IS NULL OR NEW.ask_claimed_at = OLD.ask_claimed_at) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION
    'fiscal_credential_unattended_grants keeps every approval as it was given: % refused. Only the claim of a once and the withdrawal are written, one time each.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER unattended_grants_keep_the_approval
  BEFORE UPDATE OR DELETE ON public.fiscal_credential_unattended_grants
  FOR EACH ROW
  EXECUTE FUNCTION public.unattended_grants_keep_the_approval();
-- A TRUNCATE does not fire a FOR EACH ROW trigger.
CREATE TRIGGER unattended_grants_no_truncate
  BEFORE TRUNCATE ON public.fiscal_credential_unattended_grants
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.unattended_grants_keep_the_approval();

-- Sealed as 058 seals the others: session_replication_role does not turn them
-- off, and `doctor` fails if one stops being on.
ALTER TABLE fiscal_credential_unattended_grants
  ENABLE ALWAYS TRIGGER unattended_grants_keep_the_approval;
ALTER TABLE fiscal_credential_unattended_grants
  ENABLE ALWAYS TRIGGER unattended_grants_no_truncate;
COMMENT ON TRIGGER unattended_grants_keep_the_approval ON fiscal_credential_unattended_grants IS
  'garantia-sellada: an approval of unattended e.firma use is never rewritten or deleted.';
COMMENT ON TRIGGER unattended_grants_no_truncate ON fiscal_credential_unattended_grants IS
  'garantia-sellada: TRUNCATE does not empty the approvals.';

-- Nullable: an attended use, a denial without an approval, and every row
-- written before this migration carry none.
ALTER TABLE fiscal_credential_access_log
    ADD COLUMN unattended_grant_id UUID REFERENCES fiscal_credential_unattended_grants(id);

COMMENT ON COLUMN fiscal_credential_access_log.unattended_grant_id IS
  'The approval an unattended use ran under. NULL for an attended use and for a denial that had none.';
