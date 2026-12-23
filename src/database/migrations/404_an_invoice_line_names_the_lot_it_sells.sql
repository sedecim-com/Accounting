-- ============================================================
-- 404 · AN INVOICE LINE NAMES THE LOT IT SELLS (MNE-001-1210,
--       #1464, part 9 of 14; «M3» of the approved plan)
--
-- An item that is not interchangeable is costed by specific identification
-- (IAS 2, as the corpus carries it): each receipt opens a lot, and a sale costs
-- what the lot it names cost. The engine had no place for that name.
--
-- `invoice_line_lots` keeps it on the document: one row per line, written with
-- the draft invoice (`lot=`) or with `inventory sale assign --lot`. The lot is a
-- row of `inventory_layers`, as the plan says. Those rows are a cache the replay
-- rebuilds, so a lot keeps its row and is updated in place, where a FIFO layer is
-- replaced (movement-ledger.ts, `refreshItemCaches`).
--
-- THE SALE NAMES ITS LOT IN THE LEDGER TOO. The replay costs a sale from its
-- lot, and the movement table alone is the truth it reads (the rule 403 followed
-- for a return and its sale), so the link is also a column of the append-only
-- row: the opening or the receipt that opened the lot, under the same composite
-- key as the other links, a movement of the same item. A lot is sold in parts, so
-- it is not unique.
--
-- ISOLATION. tenant_id and entity_id NOT NULL: the direct loop of
-- rls-policies.sql gives the table its tenant_isolation policy with no edit
-- there. Composite keys keep a row's tenant its entity's (371's pattern), its
-- item its entity's and its lot its item's; the service writes the row beside its
-- line. A draft's lines are replaced whole when it is edited, and each takes its
-- lot with it (ON DELETE CASCADE). The table is not append-only, as
-- `credit_note_returns` is not: what a sale used is the movement's.
-- `inventory_movements` stays append-only: a column adds no grant.
--
-- THE KEY OF THE LOT IS NOT VALID. The column is born NULL in every row, so there is nothing
-- to check, and new rows are always checked. Validating it would read a table
-- under FORCE ROW LEVEL SECURITY, which stops mnemosine_owner with 42501 on a
-- database already migrated once (docs/migraciones.md, «El piso»).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. No item could be created under
-- specific identification, so no line and no sale has a lot to name.
--
-- CONTRACT: schema, compatible. One new table; one nullable column, its key,
-- its CHECK and its index on inventory_movements; one unique key on
-- inventory_layers.
-- ============================================================

ALTER TABLE inventory_layers
    ADD CONSTRAINT uq_inventory_layers_id_item UNIQUE (id, item_id);

CREATE TABLE invoice_line_lots (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    entity_id UUID NOT NULL,
    invoice_line_id UUID NOT NULL REFERENCES invoice_lines(id) ON DELETE CASCADE,
    item_id UUID NOT NULL,
    layer_id UUID NOT NULL,
    quantity DECIMAL(19,4) NOT NULL CHECK (quantity > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_invoice_line_lots_line UNIQUE (invoice_line_id),
    CONSTRAINT fk_invoice_line_lots_entity FOREIGN KEY (entity_id, tenant_id)
        REFERENCES legal_entities (id, tenant_id),
    CONSTRAINT fk_invoice_line_lots_item FOREIGN KEY (item_id, entity_id)
        REFERENCES inventory_items (id, entity_id),
    CONSTRAINT fk_invoice_line_lots_layer FOREIGN KEY (layer_id, item_id)
        REFERENCES inventory_layers (id, item_id)
);

CREATE INDEX idx_invoice_line_lots_layer ON invoice_line_lots (layer_id);

COMMENT ON TABLE invoice_line_lots IS
  'The lot an invoice line of a specific-identification item sells, one per line (#1464). Written with the draft invoice or by inventory sale assign; the sale movement keeps the same lot in lot_movement_id.';

ALTER TABLE inventory_movements
    ADD COLUMN lot_movement_id UUID,
    ADD CONSTRAINT ck_inventory_movements_lot_of_sale CHECK (lot_movement_id IS NULL OR kind = 'sale'),
    ADD CONSTRAINT fk_inventory_movements_lot FOREIGN KEY (lot_movement_id, item_id)
        REFERENCES inventory_movements (id, item_id) NOT VALID;

CREATE INDEX idx_inventory_movements_lot
    ON inventory_movements (lot_movement_id) WHERE lot_movement_id IS NOT NULL;

COMMENT ON COLUMN inventory_movements.lot_movement_id IS
  'For a sale of a specific-identification item: the opening or receipt that opened the lot it sold, whose cost it leaves at.';
