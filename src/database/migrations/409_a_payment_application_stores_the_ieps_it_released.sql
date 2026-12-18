-- ============================================================
-- 409 · A PAYMENT APPLICATION STORES THE IEPS IT RELEASED (#694 part 2, MNE-001-495)
--
-- A received IEPS is creditable only once it is paid to whoever transferred it
-- (LIEPS art. 4o., fr. V). Under the panel key `tratamiento_ieps = acreditable`
-- the bill's IEPS waits in its own pending role, as a PPD's VAT waits in 1135,
-- and each payment of the bill moves its share to `ieps_acreditable` (1165):
-- the bill's whole IEPS (its CFDI's 003 transfers) pro rata to what is paid,
-- capped by what is still parked.
--
-- ieps_reclass_amount is that share for one application, stored when it is
-- posted, as iva_reclass_amount stores the VAT (050, 105): `payment unapply`
-- gives back exactly that, and the cap nets the live applications' amounts. It
-- is in the functional currency, as the pending account holds it.
--
-- From 409 every application a payment or an apply posts stores it, 0
-- included. NULL means a row written before this migration, which released no
-- IEPS (nothing did), so the readers take it as 0 and there is no backfill.
-- It stays inert until the pending role exists (#694 part 3): with nothing
-- parked, every application stores 0.
--
-- CONTRACT: schema, compatible. Additive: one nullable column and one CHECK
-- every existing row satisfies with its NULL. No data moves, so there is no
-- row-level-security opt-in, and the table's policy is untouched.
-- ============================================================

ALTER TABLE payment_applications
    ADD COLUMN IF NOT EXISTS ieps_reclass_amount DECIMAL(19,4);

-- What a payment released is never negative: giving IEPS back is the unapply's entry.
ALTER TABLE payment_applications
    DROP CONSTRAINT IF EXISTS payment_applications_ieps_reclass_not_negative,
    ADD CONSTRAINT payment_applications_ieps_reclass_not_negative
        CHECK (ieps_reclass_amount IS NULL OR ieps_reclass_amount >= 0);

COMMENT ON COLUMN payment_applications.ieps_reclass_amount IS
    'The received IEPS this application moved from its pending role to ieps_acreditable (LIEPS art. 4o. fr. V; MNE-001-495), in the functional currency, stored so an unapply gives back exactly that. 0 when it moved none; NULL on a row written before 409, which moved none either.';
