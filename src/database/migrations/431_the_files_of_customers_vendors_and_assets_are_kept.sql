-- ============================================================
-- 431 · THE FILES OF CUSTOMERS, VENDORS AND ASSETS ARE KEPT (#1327 · MNE-001-1270)
--
-- `customer import`, `vendor import` and `asset import` create an entity's
-- records from a CSV file, and each record's audit row carries the SHA-256 of
-- that file. The file itself was not kept, so the fingerprint had nothing to be
-- compared with. migration_source_files (371) already keeps the chart and the
-- trial balance of a migration by their bytes, and its CHECK admits only those
-- two kinds. It now admits three more.
--
--   customers      the file of customer import
--   vendors        the file of vendor import (one with a bank, account or
--                  CLABE column is refused whole, so it never gets here)
--   fixed_assets   the file of asset import
--
-- THE EMPLOYEES' FILE HAS NO KIND, ON PURPOSE. It carries RFC, CURP and NSS,
-- and this table keeps the bytes readable and never deletes them.
--
-- THE LOADS MADE BEFORE THIS FILE HAVE ONLY THEIR HASH. Their bytes were not
-- stored anywhere, so nothing is filled in here.
--
-- THIS CHANGES A CLOSED LIST, AUTHORIZED BY THE OWNER ON 23 DEC 2026 on the
-- condition that a migration which finds rows that do not comply stops, names
-- them and changes nothing. Every row the CHECK of 371 let in complies; one
-- that does not got in with that CHECK replaced by hand. ADD CONSTRAINT alone
-- would stop too, but without saying which rows.
--
-- UNDER RLS. The table has row security forced and migrations run as its owner,
-- which does not bypass it: the count opts in with SET LOCAL and reads one
-- tenant at a time, naming it in the WHERE so that a superuser reads each row
-- once. ADD CONSTRAINT reads every row, whatever the policies say.
--
-- CONTRACT: schema, compatible. No row changes. The append-only triggers, the
-- privileges and the tenant_isolation policy do not depend on the kind and stay
-- as they are, and rls-policies.sql does not change.
-- ROLLBACK: put the CHECK of 371 back, while no row has one of the new kinds.
-- After that the table keeps them: it is append-only.
-- ============================================================

SET LOCAL row_security = on;

DO $unknown$
DECLARE
  t record;
  found text[];
  named text[] := '{}';
BEGIN
  FOR t IN SELECT id FROM tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);
    SELECT array_agg(format('%s (entity %s, kind %s)', id, entity_id, kind) ORDER BY id)
      INTO found
      FROM migration_source_files
     WHERE tenant_id = t.id
       AND kind NOT IN ('chart_of_accounts', 'trial_balance', 'customers', 'vendors', 'fixed_assets');
    named := named || COALESCE(found, '{}');
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);

  IF cardinality(named) > 0 THEN
    RAISE EXCEPTION 'migration_source_files holds % row(s) of a kind it does not admit: %. Nothing was changed. The CHECK of migration 371 was replaced by hand in this installation: a person decides what those rows are, and then the migrations run again.',
      cardinality(named),
      array_to_string(named[1:10], '; ') || CASE WHEN cardinality(named) > 10 THEN '; …' ELSE '' END
      USING ERRCODE = 'check_violation';
  END IF;
END
$unknown$;

-- Without IF EXISTS on purpose: where that CHECK has another name, this must
-- fail here and not leave the narrow list in place beside the new one.
ALTER TABLE migration_source_files
    DROP CONSTRAINT migration_source_files_kind_check,
    ADD CONSTRAINT migration_source_files_kind_check
        CHECK (kind IN ('chart_of_accounts', 'trial_balance', 'customers', 'vendors', 'fixed_assets'));

COMMENT ON TABLE migration_source_files IS
  'The files an entity was migrated from, exactly as read (bytes + SHA-256): CatalogoCuentas and BalanzaComprobacion (371), and the CSV of customer import, vendor import and asset import (MNE-001-1270). A load of those three made before that left only its hash, in audit_log. Append-only.';
COMMENT ON COLUMN migration_source_files.kind IS
  'chart_of_accounts, trial_balance, customers, vendors or fixed_assets. The file of the employees has none on purpose: it carries RFC, CURP and NSS.';
