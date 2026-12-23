-- ============================================================
-- 377 · AN INVENTORY MOVEMENT KEEPS THE COST IT USED (#1464, part 1 of the plan)
--
-- The owner put the inventory cost engine into 1.0 (12 Dec 2026, Q5 = B on
-- #1289) and approved its plan on #1464 (comment 7654188496). This is the
-- foundation the later parts write to. Nothing reads or writes these rows yet:
-- the plan criterion `dead-tables-dropped-or-claimed` claims them until the
-- movement writer lands.
--
-- THE LEDGER OF MOVEMENTS. `inventory_movements` is the item subledger: one
-- row per movement of one item, append-only. `value` is the cost THAT
-- MOVEMENT POSTED when it was written, signed, never finer than a cent, and it
-- never changes. The owner allowed negative stock and back-dated documents
-- (Q3, Q4), so a later movement can change what an earlier sale should have
-- cost. That is never written by editing the sale: a `recost` row with
-- quantity 0 carries the difference and names the movement it corrects, and
-- the entry that posted it. Effective cost = value + its recost rows. A
-- posted journal entry is never rewritten either; the difference posts as its
-- own entry, or waits as a draft when the period is closed (plan v2, §3).
--
-- THE 003 TABLES (inventory_items, inventory_layers,
-- inventory_layer_consumption) are reused, additively: new nullable columns
-- and new CHECKs. No column is dropped, renamed or relaxed. The CHECK of 003
-- still lists 'lifo'; a second CHECK refuses it (NIF C-4 as the corpus
-- summarises it, src/ai/docs/nif-registro.md:61, and IAS 2,
-- src/ai/docs/niif-activos.md:12). No writer has ever existed, so no row can
-- hold it; if one was inserted by hand, the migration stops naming the
-- constraint, which is louder than any guard: a SELECT here would itself be
-- refused, because the runner sets row_security = off (docs/migraciones.md).
--
-- ISOLATION. tenant_id and entity_id NOT NULL: the direct loop of
-- rls-policies.sql gives the table its tenant_isolation policy. Composite keys
-- keep a row's tenant its entity's (371's pattern), its item its entity's, and
-- a recost or reversal on the same item as the movement it names. The table is
-- in the append_only arrays of rls-policies.sql and scripts/provision-roles.sql
-- under the owner's delegation of 10 Dec 2026 for new tables (#1464, Q2), so
-- mnemosine_app keeps SELECT and INSERT only. `created_by` has no foreign key,
-- as audit_log.user_id: an append-only row cannot be set to NULL.
--
-- CONTRACT: schema, compatible. One new table; new nullable columns and new
-- CHECKs on three tables nothing writes; no existing row moves.
-- ============================================================

-- ── 1. The 003 tables, additively ────────────────────────────────────────
ALTER TABLE inventory_items
    ADD CONSTRAINT ck_inventory_items_no_lifo CHECK (costing_method <> 'lifo'),
    ADD CONSTRAINT ck_inventory_items_value_at_cent CHECK (current_value = round(current_value, 2)),
    ADD CONSTRAINT uq_inventory_items_id_entity UNIQUE (id, entity_id);

ALTER TABLE inventory_layers
    ADD COLUMN remaining_value DECIMAL(19,4),
    ADD COLUMN receipt_movement_id UUID,
    ADD CONSTRAINT ck_inventory_layers_total_at_cent CHECK (total_cost = round(total_cost, 2)),
    ADD CONSTRAINT ck_inventory_layers_remaining_value CHECK (
        remaining_value IS NULL OR (remaining_value >= 0 AND remaining_value = round(remaining_value, 2))
    );

ALTER TABLE inventory_layer_consumption
    ADD COLUMN movement_id UUID,
    ADD CONSTRAINT ck_inventory_layer_consumption_total_at_cent CHECK (total_cost = round(total_cost, 2));

-- ── 2. The movement ledger ───────────────────────────────────────────────
CREATE TABLE inventory_movements (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    entity_id UUID NOT NULL,
    item_id UUID NOT NULL,
    -- Order of entry per item; ties within one movement_date are replayed by it.
    seq BIGINT NOT NULL CHECK (seq > 0),
    movement_date DATE NOT NULL,
    kind VARCHAR(20) NOT NULL CHECK (kind IN (
        'opening', 'receipt', 'sale', 'sale_return', 'count_adjustment',
        'cost_adjustment', 'recost', 'reversal'
    )),
    quantity DECIMAL(19,4) NOT NULL,
    value DECIMAL(19,4) NOT NULL,
    unit_cost DECIMAL(19,4) CHECK (unit_cost IS NULL OR unit_cost >= 0),
    corrects_movement_id UUID,
    reverses_movement_id UUID,
    source_type VARCHAR(30),
    source_id UUID,
    journal_entry_id UUID,
    created_by UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ck_inventory_movements_value_at_cent CHECK (value = round(value, 2)),
    CONSTRAINT ck_inventory_movements_source_pair CHECK ((source_type IS NULL) = (source_id IS NULL)),
    -- A recost names the movement it corrects; nothing else does.
    CONSTRAINT ck_inventory_movements_recost_names CHECK ((kind = 'recost') = (corrects_movement_id IS NOT NULL)),
    CONSTRAINT ck_inventory_movements_reversal_names CHECK ((kind = 'reversal') = (reverses_movement_id IS NOT NULL)),
    -- The sign of each kind. A sale may post 0.00: an item never bought has no cost yet (Q3).
    CONSTRAINT ck_inventory_movements_sign CHECK (
        CASE kind
            WHEN 'opening' THEN quantity > 0 AND value >= 0
            WHEN 'receipt' THEN quantity > 0 AND value >= 0
            WHEN 'sale_return' THEN quantity > 0 AND value >= 0
            WHEN 'sale' THEN quantity < 0 AND value <= 0
            WHEN 'count_adjustment' THEN quantity <> 0 AND value * quantity >= 0
            WHEN 'cost_adjustment' THEN quantity = 0 AND value <> 0
            WHEN 'recost' THEN quantity = 0 AND value <> 0
            ELSE true
        END
    ),
    CONSTRAINT uq_inventory_movements_item_seq UNIQUE (item_id, seq),
    CONSTRAINT uq_inventory_movements_id_item UNIQUE (id, item_id),
    CONSTRAINT fk_inventory_movements_entity FOREIGN KEY (entity_id, tenant_id)
        REFERENCES legal_entities (id, tenant_id),
    CONSTRAINT fk_inventory_movements_item FOREIGN KEY (item_id, entity_id)
        REFERENCES inventory_items (id, entity_id),
    CONSTRAINT fk_inventory_movements_entry FOREIGN KEY (journal_entry_id, entity_id)
        REFERENCES journal_entries (id, entity_id)
);

ALTER TABLE inventory_movements
    ADD CONSTRAINT fk_inventory_movements_corrects FOREIGN KEY (corrects_movement_id, item_id)
        REFERENCES inventory_movements (id, item_id),
    ADD CONSTRAINT fk_inventory_movements_reverses FOREIGN KEY (reverses_movement_id, item_id)
        REFERENCES inventory_movements (id, item_id);

-- One document posts one movement of each kind (re-issuing is idempotent),
-- an item opens once, and a movement is reversed at most once.
CREATE UNIQUE INDEX uq_inventory_movements_document
    ON inventory_movements (entity_id, source_type, source_id, kind)
    WHERE kind IN ('opening', 'receipt', 'sale', 'sale_return') AND source_id IS NOT NULL;
CREATE UNIQUE INDEX uq_inventory_movements_opening ON inventory_movements (item_id) WHERE kind = 'opening';
CREATE UNIQUE INDEX uq_inventory_movements_reversed_once
    ON inventory_movements (reverses_movement_id) WHERE reverses_movement_id IS NOT NULL;

CREATE INDEX idx_inventory_movements_replay ON inventory_movements (item_id, movement_date, seq);
CREATE INDEX idx_inventory_movements_entity_date ON inventory_movements (entity_id, movement_date);
CREATE INDEX idx_inventory_movements_corrects
    ON inventory_movements (corrects_movement_id) WHERE corrects_movement_id IS NOT NULL;

-- The layer cache and its consumption point at the movement that made them, on the same item.
-- NOT VALID: as mnemosine_owner, checking the rows already there needs a tenant and
-- fails (MNE-001-972). Both tables are empty here, and every new row is checked.
ALTER TABLE inventory_layers
    ADD CONSTRAINT fk_inventory_layers_receipt FOREIGN KEY (receipt_movement_id, item_id)
        REFERENCES inventory_movements (id, item_id) NOT VALID;
ALTER TABLE inventory_layer_consumption
    ADD CONSTRAINT fk_inventory_layer_consumption_movement FOREIGN KEY (movement_id, item_id)
        REFERENCES inventory_movements (id, item_id) NOT VALID;

COMMENT ON TABLE inventory_movements IS
  'The item subledger (#1464): one row per movement of one item, append-only. value is the cost the movement posted, signed, at the cent; a later difference is a recost row naming it, never an edit.';
COMMENT ON COLUMN inventory_movements.value IS
  'The cost this movement posted when it was written. Effective cost = value + the value of its recost rows.';
COMMENT ON COLUMN inventory_movements.corrects_movement_id IS
  'For kind recost: the movement whose cost this row corrects (negative stock covered, or a back-dated document replayed).';
COMMENT ON COLUMN inventory_layers.remaining_value IS
  'What is left of the layer at the cent, rebuilt by the replay; the last unit out takes it whole.';

-- ── 3. Append-only, enforced and sealed ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.inventory_movements_keep_history() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'inventory_movements is append-only: % refused. A movement is corrected by a recost or a reversal row, never rewritten.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER inventory_movements_append_only
  BEFORE UPDATE OR DELETE ON public.inventory_movements
  FOR EACH ROW
  EXECUTE FUNCTION public.inventory_movements_keep_history();

-- A TRUNCATE does not fire a FOR EACH ROW trigger.
CREATE TRIGGER inventory_movements_no_truncate
  BEFORE TRUNCATE ON public.inventory_movements
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.inventory_movements_keep_history();

-- ALWAYS, so session_replication_role cannot silence them (058); doctor checks the mark.
ALTER TABLE inventory_movements ENABLE ALWAYS TRIGGER inventory_movements_append_only;
ALTER TABLE inventory_movements ENABLE ALWAYS TRIGGER inventory_movements_no_truncate;
COMMENT ON TRIGGER inventory_movements_append_only ON inventory_movements IS
  'garantia-sellada: the item subledger only grows; a cost is corrected by a recost row, never rewritten.';
COMMENT ON TRIGGER inventory_movements_no_truncate ON inventory_movements IS
  'garantia-sellada: TRUNCATE does not empty the item subledger.';
