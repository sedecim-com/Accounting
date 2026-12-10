-- ============================================================
-- 368 · THE ANNUAL CLOSE FINDS ITS EQUITY ACCOUNTS BY ROLE (#1068, MNE-001-867)
--
-- generateClosingEntries (period-close.ts) looked for its three accounts by
-- literal code: 3900 «Resumen de Ingresos y Gastos» and 3200 «Resultado de
-- Ejercicios Anteriores», both with is_system_account, and 3300 «Resultado del
-- Ejercicio» as it is (the seed gives it no system flag). A migrated client that
-- keeps its result of the year in 304.01 saw the sweep land on the seeded 3300,
-- outside its Anexo 24 catalogue. From this change the close reads three roles
-- of account_roles, which `account role set` points at the client's accounts:
--
--   resumen_de_resultados   the income summary the year is closed through
--   resultado_del_ejercicio the destination of the two-step close (the default)
--   resultados_acumulados   the destination of `directo_a_acumulados`
--
-- New entities get them from ROLE_MAP (account-roles-seed.ts). This file gives
-- them to every entity that exists, on the very accounts the close read until
-- now, with the same predicate: 3900 and 3200 only where is_system_account is
-- true, 3300 whatever its flag. So no close changes account, hence figures. An
-- entity without one of those accounts gets no row for that role, as the close
-- found none before; it is then refused naming the role (NIF B-6 and C-11 for
-- the earned capital the three accounts belong to).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. It only inserts rows into
-- account_roles, for three role names no row could carry before (`account role
-- set` refused an unknown role). No row is updated or deleted; no table, column,
-- type, index or constraint is created, altered or dropped; no posted entry,
-- balance or fs_category is touched. ON CONFLICT DO NOTHING (no target: the
-- uniqueness lives in the two partial indexes of 018) makes a second run insert
-- nothing. Undoing it is deleting the account_roles rows of those three roles.
--
-- UNDER RLS. account_roles is under FORCE ROW LEVEL SECURITY and migrate.ts sets
-- the row_security = off floor, so the sanctioned pattern of docs/migraciones.md:
-- the opt-in and a loop that sets the tenant. legal_entities carries the tenant;
-- accounts is reached through it.
--
-- CONTRACT: three new account roles, compatible. No row-level-security change.
-- ============================================================

SET LOCAL row_security = on;
DO $close_roles$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    INSERT INTO account_roles (tenant_id, entity_id, role, account_id, notes)
    SELECT le.tenant_id, le.id, r.role, a.id,
           'Migration 368 (MNE-001-867): the account the annual close read by code until then.'
      FROM legal_entities le
      JOIN accounts a ON a.entity_id = le.id
      JOIN (VALUES ('resumen_de_resultados', '3900', true),
                   ('resultado_del_ejercicio', '3300', false),
                   ('resultados_acumulados', '3200', true))
           AS r (role, code, needs_system_flag)
        ON a.code = r.code
       AND (a.is_system_account OR NOT r.needs_system_flag)
     WHERE le.tenant_id = t.id
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);
END
$close_roles$;
