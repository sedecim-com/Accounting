-- ============================================================
-- 403 · A CREDIT NOTE STATES THE UNITS IT RETURNS (MNE-001-1208,
--       #1464, part 7 of 14; «M2» of the approved plan)
--
-- A note of type `devolucion` had an amount and no units, so nothing recorded
-- which merchandise came back (plan of #1464, comment 7653987993, §1,
-- «Returns»). One row per invoice line the note returns, written with the draft
-- note; issuing the note turns each row into a `sale_return` movement.
--
-- THE RETURN NAMES ITS SALE, IN THE LEDGER. 377 gave `inventory_movements` a
-- column for what a recost corrects and one for what a reversal takes back, and
-- none for the sale a return belongs to. The replay costs a return from that
-- sale, and the movement table alone is the truth it reads, so the link is a
-- column of the append-only row, under the same composite key as the other two:
-- the sale is a movement of the same item. A sale is returned in parts, so it
-- is not unique.
--
-- ISOLATION. tenant_id and entity_id NOT NULL: the direct loop of
-- rls-policies.sql gives the table its tenant_isolation policy with no edit
-- there. Composite keys keep a row's tenant its entity's (371's pattern) and
-- its note its entity's; the service checks that the line is of the note's
-- invoice. `inventory_movements` stays append-only: a column adds no
-- grant.
--
-- THE KEY OF THE NEW LINK IS NOT VALID. The column is born NULL in every row, so there is nothing
-- to check, and new rows are always checked. Validating it would read a table
-- under FORCE ROW LEVEL SECURITY, which stops mnemosine_owner with 42501 on a
-- database already migrated once (docs/migraciones.md, «El piso»).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. No writer ever wrote a `sale_return`
-- row, and no note has units.
--
-- CONTRACT: schema, compatible. One new table; one nullable column, its key,
-- its CHECK and its index on inventory_movements; one unique key on credit_notes.
-- ============================================================

ALTER TABLE credit_notes
    ADD CONSTRAINT uq_credit_notes_id_entity UNIQUE (id, entity_id);

CREATE TABLE credit_note_returns (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    entity_id UUID NOT NULL,
    credit_note_id UUID NOT NULL,
    invoice_line_id UUID NOT NULL REFERENCES invoice_lines(id),
    quantity DECIMAL(19,4) NOT NULL CHECK (quantity > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_credit_note_returns_line UNIQUE (credit_note_id, invoice_line_id),
    CONSTRAINT fk_credit_note_returns_entity FOREIGN KEY (entity_id, tenant_id)
        REFERENCES legal_entities (id, tenant_id),
    CONSTRAINT fk_credit_note_returns_note FOREIGN KEY (credit_note_id, entity_id)
        REFERENCES credit_notes (id, entity_id)
);

CREATE INDEX idx_credit_note_returns_invoice_line ON credit_note_returns (invoice_line_id);

COMMENT ON TABLE credit_note_returns IS
  'The units a credit note of type devolucion brings back, per invoice line (#1464). Written with the draft; issuing the note writes one sale_return movement per row, whose source is this row.';

ALTER TABLE inventory_movements
    ADD COLUMN returns_movement_id UUID,
    ADD CONSTRAINT ck_inventory_movements_return_names CHECK ((kind = 'sale_return') = (returns_movement_id IS NOT NULL)),
    ADD CONSTRAINT fk_inventory_movements_returns FOREIGN KEY (returns_movement_id, item_id)
        REFERENCES inventory_movements (id, item_id) NOT VALID;

CREATE INDEX idx_inventory_movements_returns
    ON inventory_movements (returns_movement_id) WHERE returns_movement_id IS NOT NULL;

COMMENT ON COLUMN inventory_movements.returns_movement_id IS
  'For kind sale_return: the sale the units left with, whose should cost they come back at.';
