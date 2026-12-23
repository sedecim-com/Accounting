-- ============================================================
-- 406 · A COUNT'S SHORTAGE NAMES THE LOT IT TAKES (MNE-001-1214, #1464,
--       part 13 of 14)
--
-- An item that is not interchangeable is costed by its lots, and 404 gave a
-- sale the column that names the lot it takes from. Its CHECK admits a sale
-- alone. A physical count that finds units missing takes them from a lot too:
-- without the name, the replay cannot cost the shortage, and the count of such
-- an item had no way into the books.
--
-- The CHECK is replaced by one that also admits a `count_adjustment` below
-- zero. A surplus names no lot: the service refuses it, because no other unit
-- gives a lot its cost. The key to the lot is 404's and does not change.
--
-- ISOLATION. No table, no column, no key and no policy: nothing changes.
--
-- WHAT IT DOES TO EXISTING DATA: nothing. The new CHECK is wider than the one
-- it replaces, so every row already written passes it.
--
-- CONTRACT: schema, compatible. One CHECK of inventory_movements widened.
-- ============================================================

ALTER TABLE inventory_movements
    DROP CONSTRAINT IF EXISTS ck_inventory_movements_lot_of_sale,
    ADD CONSTRAINT ck_inventory_movements_lot_of_outflow
        CHECK (lot_movement_id IS NULL OR kind = 'sale' OR (kind = 'count_adjustment' AND quantity < 0));

COMMENT ON COLUMN inventory_movements.lot_movement_id IS
  'For a sale, or the shortage of a count, of a specific-identification item: the opening or receipt that opened the lot it took from, whose cost it leaves at.';
