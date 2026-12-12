-- ============================================================
-- 371 · THE MIGRATION FILES ARE KEPT BY THEIR BYTES (#1078 · MNE-001-954)
--
-- `chart import` and `opening-balance import` build an entity's books from
-- the previous system's CatalogoCuentas and BalanzaComprobacion. Until now
-- the trail of a load said where it came from only as a label
-- (`xml-sat:BalanzaComprobacion:<year>-<month>`), the RFC and the totals: no
-- fingerprint and no bytes, so when an auditor asks for the file an opening
-- was built from, the system cannot say which one it was. The SAT packages
-- already work the way this table does (310): the file exactly as it was
-- read, with its SHA-256.
--
-- One row per (entity, kind, SHA-256), written in the SAME transaction as the
-- load it belongs to, so a dry run, a refused load or a rolled-back one keeps
-- nothing. The writer inserts with ON CONFLICT DO NOTHING: loading the same
-- file again (a chart completed in two runs, an opening voided and loaded
-- again under 087) keeps it once, and each audit row of a load names the
-- fingerprint, which is the key back to these bytes.
--
-- APPEND-ONLY, ENFORCED, as 310 does: the triggers below refuse UPDATE,
-- DELETE and TRUNCATE for everyone, the schema owner included, and
-- rls-policies.sql and provision-roles.sql keep the table in their
-- append_only arrays (added with the owner's authorisation of 10 Dec 2026).
-- How long the bytes are kept is MNE-001-322's horizon, not this table's;
-- nothing here is purged. No norm is cited here: the retention rules are not
-- in the corpus yet (MNE-001-961).
--
-- Scoped by tenant and entity (invariant 4): rls-policies.sql gives the table
-- its tenant_isolation policy on tenant_id, and the composite key below keeps
-- a row's tenant the tenant of its entity. `archived_by` is the user who
-- loaded, with no foreign key, as audit_log.user_id: an append-only row
-- cannot be set to NULL, so a key to users would stop a user from ever being
-- removed.
-- ============================================================

-- The entity a row hangs from must be the same tenant's.
ALTER TABLE legal_entities
    ADD CONSTRAINT uq_legal_entities_tenant UNIQUE (id, tenant_id);

CREATE TABLE migration_source_files (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    entity_id UUID NOT NULL,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('chart_of_accounts', 'trial_balance')),
    content BYTEA NOT NULL,
    content_sha256 CHAR(64) NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    archived_by UUID NOT NULL,
    archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ck_migration_source_files_size CHECK (size_bytes = octet_length(content)),
    CONSTRAINT uq_migration_source_files UNIQUE (entity_id, kind, content_sha256),
    CONSTRAINT fk_migration_source_files_entity FOREIGN KEY (entity_id, tenant_id)
        REFERENCES legal_entities (id, tenant_id)
);

COMMENT ON TABLE migration_source_files IS
  'The CatalogoCuentas and BalanzaComprobacion files of chart import and opening-balance import, exactly as read (bytes + SHA-256). Append-only.';

CREATE OR REPLACE FUNCTION public.migration_source_files_keep_bytes() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'migration_source_files is append-only: % refused. The archived bytes are the evidence of the file a load was built from.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

DROP TRIGGER IF EXISTS migration_source_files_append_only ON public.migration_source_files;
CREATE TRIGGER migration_source_files_append_only
  BEFORE UPDATE OR DELETE ON public.migration_source_files
  FOR EACH ROW
  EXECUTE FUNCTION public.migration_source_files_keep_bytes();

-- A TRUNCATE does not fire a FOR EACH ROW trigger.
DROP TRIGGER IF EXISTS migration_source_files_no_truncate ON public.migration_source_files;
CREATE TRIGGER migration_source_files_no_truncate
  BEFORE TRUNCATE ON public.migration_source_files
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.migration_source_files_keep_bytes();
