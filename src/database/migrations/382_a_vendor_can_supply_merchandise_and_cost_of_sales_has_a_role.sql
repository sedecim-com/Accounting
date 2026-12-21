-- ============================================================
-- 382 · A VENDOR CAN SUPPLY MERCHANDISE, AND COST OF SALES HAS A ROLE (#1508)
--
-- Decision review of 15 Dec 2026, chapter «Inventory and cost of sales». A
-- received CFDI posted its line to role `gasto` (6100 «Gastos de
-- Administración») unless it reached the capitalization threshold or carried a
-- fixed-asset key, so a purchase of merchandise for resale below 20,000.00 was
-- an administrative expense under `lleva_inventarios = perpetuos` (LISR art. 76
-- fr. XIV: perpetual inventory control) and under `directo` alike, and no role
-- named cost of sales (LISR art. 39; Anexo 24, código agrupador 501).
--
--   vendors.supplies_merchandise  the vendor supplies merchandise for resale.
--                                 Default false: nothing changes until a person
--                                 marks a vendor (`vendor create|edit
--                                 --supplies-merchandise`). The CFDI door reads
--                                 it (pre-registration-service.ts).
--   account_roles `costo_ventas`  where a marked vendor's purchase posts under
--                                 `directo`. New entities get it from ROLE_MAP
--                                 (account-roles-seed.ts: 5100); this file gives
--                                 it to every entity that exists, on its 5100
--                                 when that is an expense account that takes
--                                 entries. Without one, no row: the classifier
--                                 then names the role as missing and the CFDI
--                                 waits, and `account role set costo_ventas`
--                                 points it at the client's own account.
--
-- WHAT IT DOES TO EXISTING DATA: one column added with a default (no row's
-- value is a decision anybody made: false is what every vendor behaved as), and
-- rows inserted into account_roles for a role name no row could carry before
-- (`account role set` refused an unknown role). No row is updated or deleted;
-- no posted entry, balance or fs_category is touched. ADD COLUMN IF NOT EXISTS
-- and ON CONFLICT DO NOTHING (no target: uniqueness lives in the two partial
-- indexes of 018) make a second run change nothing. Undoing it is deleting the
-- account_roles rows of `costo_ventas` and dropping the column.
--
-- UNDER RLS. account_roles is under FORCE ROW LEVEL SECURITY and migrate.ts sets
-- the row_security = off floor, so the sanctioned pattern of docs/migraciones.md.
--
-- CONTRACT: one new vendor column and one new account role, compatible. No
-- row-level-security change.
-- ============================================================

ALTER TABLE vendors ADD COLUMN IF NOT EXISTS supplies_merchandise BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN vendors.supplies_merchandise IS
  'The vendor supplies merchandise for resale (#1508). Under lleva_inventarios = perpetuos its received CFDI is asked gasto_vs_activo, inventario on offer, whatever the amount; under directo its line posts to role costo_ventas. Default false: the line posts to role gasto as for any vendor.';

SET LOCAL row_security = on;
DO $cost_of_sales$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    INSERT INTO account_roles (tenant_id, entity_id, role, account_id, notes)
    SELECT le.tenant_id, le.id, 'costo_ventas', a.id,
           'Migration 382 (#1508): cost of sales, where a merchandise purchase posts under lleva_inventarios = directo.'
      FROM legal_entities le
      JOIN accounts a ON a.entity_id = le.id
     WHERE le.tenant_id = t.id
       AND a.code = '5100'
       AND a.account_type = 'expense'
       AND NOT a.is_header
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);
END
$cost_of_sales$;
