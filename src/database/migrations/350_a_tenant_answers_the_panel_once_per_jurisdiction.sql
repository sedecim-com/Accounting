-- ============================================================
-- 350 · A TENANT ANSWERS THE PANEL ONCE PER JURISDICTION (#123, MNE-001-324)
--
-- The panel resolves in five links: entity > tenant x jurisdiction > tenant
-- > jurisdiction default > universal default (MNE-001-324 part 1). The
-- second link is a tenant row with a jurisdiction (080), and a seeded tenant
-- could not hold one: 017's uq_policy_tenant_scope is (tenant_id, key) WHERE
-- entity_id IS NULL, so the universal row of a key left no room for a 'MX'
-- or a 'US' answer beside it. uq_policy_entity_scope did the same to an
-- entity's rows.
--
-- Each is replaced by its equivalent with the jurisdiction, written as 080
-- wrote idx_policy_decisions_una_respuesta: COALESCE(jurisdiction, '--'),
-- because NULL is never equal to NULL and two universal rows of one key
-- would otherwise both get in. One answer per key and scope stays the rule;
-- the scope now includes the jurisdiction, NULL meaning universal.
--
-- WHY TWO INDEXES AND NOT ONLY 080's. 080's index already states the same
-- uniqueness over both scopes, but its second column is an expression of
-- entity_id, so a read of one key probes it by tenant_id alone. getPolicy
-- and the writers ask by (tenant_id, key) and by (tenant_id, entity_id,
-- key): EXPLAIN ANALYZE of the getPolicy statement on 45,000 synthetic rows
-- (300 tenants) shows a BitmapOr over 017's two indexes today, and the same
-- plan over these two after this file. The table keeps the number of
-- indexes it had.
--
-- NO ROW IS READ OR WRITTEN. Every row 017 accepted is unique under the new
-- keys, which only add a column, so neither CREATE can fail on existing data,
-- and no answer changes meaning: a row keeps its jurisdiction, which is NULL
-- (universal) for every row nothing has written with one. No backfill.
--
-- LOCKS. migrate.ts runs the file inside BEGIN/COMMIT, so CONCURRENTLY is not
-- available: each CREATE holds a SHARE lock on policy_decisions, and each
-- DROP an ACCESS EXCLUSIVE one, until the file commits. The table holds one
-- row per key and scope (about 110 per tenant); reads of the panel wait for
-- a moment, as they did for 017 and 080.
--
-- CONTRACT: schema, compatible. Two unique indexes are replaced by two with
-- one more column: what was refused before and is accepted now is a second
-- jurisdiction for one key and scope. No column, no constraint, no data.
-- An index changes no policy: rls-policies.sql is untouched, and there is
-- no row-level-security opt-in because nothing is read or written.
--
-- IDEMPOTENT. IF NOT EXISTS and IF EXISTS: a second run changes nothing.
-- ============================================================

CREATE UNIQUE INDEX IF NOT EXISTS uq_policy_tenant_jurisdiction_scope
    ON policy_decisions (tenant_id, key, COALESCE(jurisdiction, '--'))
    WHERE entity_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_policy_entity_jurisdiction_scope
    ON policy_decisions (tenant_id, entity_id, key, COALESCE(jurisdiction, '--'))
    WHERE entity_id IS NOT NULL;

DROP INDEX IF EXISTS uq_policy_tenant_scope;
DROP INDEX IF EXISTS uq_policy_entity_scope;
