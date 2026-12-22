-- ============================================================
-- 390 · AN INVENTORY ADJUSTMENT AND ITS ALLOWANCE HAVE ROLES (#1464, part 3)
--
-- The inventory cost engine (#1464, plan v2 §6, PR 3; MNE-001-1204) names
-- three accounts by role, as every posting path of this system does:
--
--   costo_ventas           cost of sales, where a sale's cost goes. It exists:
--                          migration 382 gave it to every entity on its 5100,
--                          and this file does not touch it.
--   ajuste_inventario      where a count difference or a write-down to net
--                          realisable value is charged: 5100, so it stays in
--                          cost of sales, where IAS 2 lets the write-down go
--                          («costo de ventas o línea de deterioro»,
--                          niif-activos.md). A firm that wants it on
--                          a line of its own points the role elsewhere with
--                          `account role set ajuste_inventario <account>`.
--   estimacion_inventario  the allowance that carries a write-down: 1149
--                          «Estimación de Inventarios Obsoletos», the
--                          contra-asset of the universal stratum.
--
-- New entities get both from ROLE_MAP (account-roles-seed.ts); this file gives
-- them to every entity that exists, on its 5100 when that is an expense account
-- that takes entries and on its 1149 when that is a contra-asset that takes
-- entries. Without one, no row: the draft that needs the role names it as
-- missing, and `account role seed` or `account role set` maps it. Their
-- readers are the count and NRV drafts of parts 10 and 11 of the plan.
--
-- WHAT IT DOES TO EXISTING DATA: rows inserted into account_roles for two role
-- names no row could carry before (`account role set` refused an unknown
-- role). No row is updated or deleted; no posted entry, balance or
-- fs_category is touched. ON CONFLICT DO NOTHING (no target: uniqueness lives
-- in the two partial indexes of 018) makes a second run change nothing.
-- Undoing it is deleting the account_roles rows of the two roles.
--
-- UNDER RLS. account_roles is under FORCE ROW LEVEL SECURITY and migrate.ts sets
-- the row_security = off floor, so the sanctioned pattern of docs/migraciones.md,
-- as in 382.
--
-- CONTRACT: two new account roles, compatible. No row-level-security change.
-- ============================================================

SET LOCAL row_security = on;
DO $inventory_roles$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    INSERT INTO account_roles (tenant_id, entity_id, role, account_id, notes)
    SELECT le.tenant_id, le.id, 'ajuste_inventario', a.id,
           'Migration 390 (#1464): a count difference or an NRV write-down, charged to cost of sales.'
      FROM legal_entities le
      JOIN accounts a ON a.entity_id = le.id
     WHERE le.tenant_id = t.id
       AND a.code = '5100'
       AND a.account_type = 'expense'
       AND NOT a.is_header
    ON CONFLICT DO NOTHING;

    INSERT INTO account_roles (tenant_id, entity_id, role, account_id, notes)
    SELECT le.tenant_id, le.id, 'estimacion_inventario', a.id,
           'Migration 390 (#1464): the allowance that carries a write-down of inventory to net realisable value.'
      FROM legal_entities le
      JOIN accounts a ON a.entity_id = le.id
     WHERE le.tenant_id = t.id
       AND a.code = '1149'
       AND a.account_type = 'contra_asset'
       AND NOT a.is_header
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);
END
$inventory_roles$;
