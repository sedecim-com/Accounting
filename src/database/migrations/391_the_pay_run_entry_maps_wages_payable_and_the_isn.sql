-- ============================================================
-- 391 · THE PAY RUN ENTRY MAPS WAGES PAYABLE AND THE ISN (MNE-001-941, #1330)
--
-- The run's entry now carries the ISN by state (isn_expense, isn_payable) and,
-- under the panel key payroll_wages_recognition = accrue_at_period_end (the
-- default), credits the net pay to wages_payable on the period end; the
-- payment on the pay date debits it against the bank. The seed
-- (payroll-account-mapping-seed.ts) maps the three buckets for an entity
-- created from now on. This maps them for the entities already seeded, so
-- their next `pay-run post` does not stop on a bucket nobody could map.
--
--   · wages_payable → 2160 «Sueldos por Pagar», which account-roles-seed
--     creates in every chart (role sueldos_por_pagar). Mexican and US alike.
--   · Mexico only: 6119 «Impuesto estatal sobre nóminas» (Anexo 24: 601.29) and 2137
--     «Impuesto estatal sobre nómina por pagar» (213.04), the SAT's names, created when missing, and
--     isn_expense / isn_payable mapped to them.
--
-- A bucket is mapped only to an account whose code AND name are the seed's:
-- a firm that keeps something else under that number is not mapped to it, and
-- `pay-run post` names the bucket it lacks. A bucket already mapped is never
-- touched (ON CONFLICT DO NOTHING), the promise every payroll seed keeps.
--
-- ADDITIVE: inserts into accounts and payroll_account_mapping only. No column,
-- constraint, index, policy or trigger changes, and no posted entry moves.
-- Rollback: delete the mapping rows of the three buckets; the two accounts
-- are deleted only while no entry line hangs from them.
--
-- THE LOOP OVER TENANTS sets the tenant context, as 053 does and for its
-- reason: accounts and payroll_account_mapping are under FORCE ROW LEVEL
-- SECURITY, and without the context this would map zero entities in silence.
-- ============================================================

SET LOCAL row_security = on;

DO $mapping$
DECLARE
  t     record;
  e     record;
  b     record;
  autor uuid;
  cuenta uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    FOR e IN
      SELECT le.id, le.tenant_id,
             CASE WHEN UPPER(TRIM(COALESCE(le.incorporation_country, ''))) IN ('US', 'USA') THEN 'USA' ELSE 'MX' END AS pais
        FROM legal_entities le
       WHERE EXISTS (SELECT 1 FROM payroll_account_mapping m WHERE m.entity_id = le.id)
    LOOP
      -- accounts.created_by is NOT NULL: the author of an account the entity
      -- already has, who seeded its chart (as in 053).
      SELECT created_by INTO autor FROM accounts WHERE entity_id = e.id LIMIT 1;
      CONTINUE WHEN autor IS NULL;

      IF e.pais = 'MX' THEN
        INSERT INTO accounts (code, name, account_type, normal_balance, fs_category, description, entity_id, created_by)
        VALUES
          ('6119', 'Impuesto estatal sobre nóminas', 'expense', 'debit', 'operating_expenses',
           'State payroll tax the employer owes, by state.', e.id, autor),
          ('2137', 'Impuesto estatal sobre nómina por pagar', 'liability', 'credit', 'current_liabilities',
           'State payroll tax accrued by the pay runs and not yet paid to the state.', e.id, autor)
        ON CONFLICT (code, entity_id) DO NOTHING;
      END IF;

      FOR b IN
        SELECT * FROM (VALUES
          ('MX',  'wages_payable', '2160', 'Sueldos por Pagar'),
          ('USA', 'wages_payable', '2160', 'Sueldos por Pagar'),
          ('MX',  'isn_expense',   '6119', 'Impuesto estatal sobre nóminas'),
          ('MX',  'isn_payable',   '2137', 'Impuesto estatal sobre nómina por pagar')
        ) AS v(pais, bucket, code, name)
        WHERE v.pais = e.pais
      LOOP
        SELECT id INTO cuenta FROM accounts WHERE entity_id = e.id AND code = b.code AND name = b.name;
        CONTINUE WHEN cuenta IS NULL;
        INSERT INTO payroll_account_mapping (tenant_id, entity_id, bucket, account_id)
        VALUES (e.tenant_id, e.id, b.bucket, cuenta)
        ON CONFLICT (tenant_id, entity_id, bucket) DO NOTHING;
      END LOOP;
    END LOOP;
  END LOOP;

  PERFORM set_config('app.current_tenant', '', true);
END
$mapping$;
