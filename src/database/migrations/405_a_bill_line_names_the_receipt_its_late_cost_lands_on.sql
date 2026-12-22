-- ============================================================
-- 405 · A BILL LINE NAMES THE RECEIPT ITS LATE COST LANDS ON (MNE-001-1213,
--       #1464, part 12 of 14)
--
-- Freight, duties or another cost of a purchase can be billed after the goods
-- were received (plan of #1464, comment 7653987993, §4, «Late cost»). NIF C-4
-- and IAS 2, as the corpus carries them, put it in the cost of those goods. A
-- bill line had no place to say which goods: `item_id` names an item and makes
-- the line a receipt of its own.
--
-- ON THE DOCUMENT. `bill_lines.landed_bill_line_id` is the line of another bill
-- whose receipt the cost belongs to (`landed=<bill>:<line>`), written with the
-- draft and read at `bill approve`. A line is a receipt or a late cost, never
-- both, and never lands on itself.
--
-- IN THE LEDGER TOO. The replay adds the cost to its receipt, and the movement
-- table alone is the truth it reads (the rule 403 followed for a return and its
-- sale), so the link is also a column of the append-only row, under the same
-- composite key as the other links: a movement of the same item. A receipt can
-- take several late costs, so it is not unique; one bill line posts one, which
-- is. The CHECK ties the column to the source: a `cost_adjustment` from a bill
-- line names its receipt, and no other movement does. A write-down to net
-- realizable value is the other `cost_adjustment`, and its source is its draft.
--
-- ISOLATION. No table is added and no policy changes. `bill_lines` carries no
-- entity, so its key names the line alone, and the service reads that line
-- inside the entity, at `bill create`, `bill line set` and `bill approve`.
-- `inventory_movements` stays append-only: a column adds no grant.
--
-- THE KEYS OF THE TWO NEW LINKS ARE NOT VALID. The column is born NULL in every row, so there is nothing
-- to check, and new rows are always checked. Validating it would read a table
-- under FORCE ROW LEVEL SECURITY, which stops mnemosine_owner with 42501 on a
-- database already migrated once (docs/migraciones.md, «El piso»).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. Both columns are born NULL, and no
-- `cost_adjustment` has a bill line as its source.
--
-- CONTRACT: schema, compatible. One nullable column with its key, its CHECK and
-- its index on bill_lines; one nullable column with its key, its CHECK and two
-- indexes on inventory_movements.
-- ============================================================

ALTER TABLE bill_lines
    ADD COLUMN landed_bill_line_id UUID,
    ADD CONSTRAINT fk_bill_lines_landed FOREIGN KEY (landed_bill_line_id) REFERENCES bill_lines (id) NOT VALID,
    ADD CONSTRAINT ck_bill_lines_landed_is_no_receipt
        CHECK (landed_bill_line_id IS NULL OR (item_id IS NULL AND landed_bill_line_id <> id));

CREATE INDEX idx_bill_lines_landed ON bill_lines (landed_bill_line_id) WHERE landed_bill_line_id IS NOT NULL;

COMMENT ON COLUMN bill_lines.landed_bill_line_id IS
  'The line of another bill whose goods this cost belongs to (#1464): approving this bill adds it to the receipt of that line. NULL for any other line.';

ALTER TABLE inventory_movements
    ADD COLUMN lands_on_movement_id UUID,
    ADD CONSTRAINT ck_inventory_movements_late_cost_names CHECK (
        (kind = 'cost_adjustment' AND source_type IS NOT DISTINCT FROM 'bill_line') = (lands_on_movement_id IS NOT NULL)
    ),
    ADD CONSTRAINT ck_inventory_movements_late_cost_adds CHECK (lands_on_movement_id IS NULL OR value > 0),
    ADD CONSTRAINT fk_inventory_movements_lands_on FOREIGN KEY (lands_on_movement_id, item_id)
        REFERENCES inventory_movements (id, item_id) NOT VALID;

CREATE INDEX idx_inventory_movements_lands_on
    ON inventory_movements (lands_on_movement_id) WHERE lands_on_movement_id IS NOT NULL;
CREATE UNIQUE INDEX uq_inventory_movements_late_cost
    ON inventory_movements (entity_id, source_id) WHERE lands_on_movement_id IS NOT NULL;

COMMENT ON COLUMN inventory_movements.lands_on_movement_id IS
  'For a late cost (kind cost_adjustment whose source is a bill line): the receipt it belongs to, whose units cost it, held or already sold.';
