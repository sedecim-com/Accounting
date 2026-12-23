-- ============================================================
-- 415 · A VENDOR'S CREDIT NOTE ON A PAID BILL LEAVES A BALANCE (#1074 · MNE-001-898, part 2)
--
-- A received credit note on a bill the entity still owes lowers that bill. On
-- one it already paid there is nothing to lower: what the vendor gives back is
-- a balance in the entity's favour, which later settles another bill of the
-- same vendor (CCF arts. 2185 and 2186: two reciprocal debts extinguish each
-- other up to the smaller one).
--
-- A ROW OF ITS OWN IN vendor_payments, the payables twin of what 339 did for
-- a customer's transferred credit. `payment apply`, `payment unapply`, the
-- DIOT, the IVA paper and the dated aging already read a vendor payment's
-- balance on account by its own vendor, amount and applications, so they read
-- this one without a second source table. Its method is 'vendor_credit', and
-- the method says it: a note, the paid bill it names, and no bank.
--
--   · credit_note_uuid and credit_note_bill_id: the note's CFDI and the paid
--     bill it was posted on, the two things its entry carries too
--     (`reference` and `source_id`). Both are there or neither is.
--   · A credit moves no money, so it has no bank account.
--   · One live credit per note and bill.
--
-- CONTRACT: schema, compatible. Additive: two nullable columns, one more
-- value in the closed list of methods (the list of 400 plus one), CHECKs every
-- existing row satisfies with its NULLs, and one partial unique index. No row
-- is read or written, so there is no row-level-security opt-in, and the
-- table's policy and rls-policies.sql are untouched. The foreign key is NOT
-- VALID because its owner, under forced row-level security, cannot scan the
-- bills of every tenant; no existing row has a value, and each new one is
-- checked. Rollback, while no row uses the method: drop what is added here.
-- ============================================================

ALTER TABLE vendor_payments
    ADD COLUMN IF NOT EXISTS credit_note_uuid VARCHAR(36),
    ADD COLUMN IF NOT EXISTS credit_note_bill_id UUID;

ALTER TABLE vendor_payments
    DROP CONSTRAINT IF EXISTS vendor_payments_credit_note_bill_fk,
    ADD CONSTRAINT vendor_payments_credit_note_bill_fk
        FOREIGN KEY (credit_note_bill_id) REFERENCES bills(id) NOT VALID,
    DROP CONSTRAINT IF EXISTS vendor_payments_payment_method_check,
    ADD CONSTRAINT vendor_payments_payment_method_check
        CHECK (payment_method IN (
            'cash', 'check', 'ach', 'wire', 'spei', 'credit_card', 'debit_card', 'other',
            'vendor_credit'
        )),
    DROP CONSTRAINT IF EXISTS vendor_payments_credit_has_its_note,
    ADD CONSTRAINT vendor_payments_credit_has_its_note
        CHECK ((payment_method = 'vendor_credit') = (credit_note_uuid IS NOT NULL)
           AND (payment_method = 'vendor_credit') = (credit_note_bill_id IS NOT NULL)),
    DROP CONSTRAINT IF EXISTS vendor_payments_credit_has_no_bank,
    ADD CONSTRAINT vendor_payments_credit_has_no_bank
        CHECK (payment_method <> 'vendor_credit' OR bank_account_id IS NULL);

CREATE UNIQUE INDEX IF NOT EXISTS uq_vendor_payments_live_credit
    ON vendor_payments(entity_id, credit_note_bill_id, upper(credit_note_uuid))
    WHERE payment_method = 'vendor_credit' AND status <> 'reversed';

COMMENT ON COLUMN vendor_payments.credit_note_uuid IS
  'UUID of the received credit note that left this balance in the entity''s favour (MNE-001-898). Set exactly when payment_method is vendor_credit.';
COMMENT ON COLUMN vendor_payments.credit_note_bill_id IS
  'The paid bill that note was posted on. Set exactly when payment_method is vendor_credit. `vendor-credit unapply` undoes the note and marks the row reversed.';
