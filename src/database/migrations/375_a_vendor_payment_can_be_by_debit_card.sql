-- ============================================================
-- 375 · A VENDOR PAYMENT CAN BE BY DEBIT CARD (#1394, MNE-001-959)
--
-- The closed list of vendor_payments.payment_method (002:122-123) had no
-- 'debit_card', while customer_payments has always admitted it (002:283-285,
-- 339). So a 1,160.00 expense paid with the company's debit card could only
-- be recorded as 'other', and a received payment receipt (REP) of
-- FormaDePagoP 28 (tarjeta de débito) was stored as 'other' too
-- (rep-linkage.ts). The instrument matters downstream: LISR art. 27 fr. III
-- names «tarjeta de crédito, de débito» among the ways a payment above
-- 2,000.00 stays deductible, and the Anexo 24 journal file declares the
-- payment's c_MetPagos code, which for a debit card the panel key
-- anexo24_debit_card_method chooses.
--
-- ONLY WIDENS. The new list is the old one plus 'debit_card': every existing
-- row satisfies it, no row is read or rewritten, and no other value changes
-- meaning. The constraint keeps its name, the one Postgres gave the inline
-- CHECK of 002, so whatever names it keeps working.
--
-- CONTRACT: schema, compatible. One more value in a closed list. No data
-- moves, so there is no row-level-security opt-in, and the table's policy
-- and rls-policies.sql are untouched. Rollback: put the old list back, which
-- refuses only rows written as 'debit_card' after this migration.
--
-- IDEMPOTENT. DROP IF EXISTS then ADD: a second run leaves the same list.
-- ============================================================

ALTER TABLE vendor_payments
    DROP CONSTRAINT IF EXISTS vendor_payments_payment_method_check,
    ADD CONSTRAINT vendor_payments_payment_method_check
        CHECK (payment_method IN (
            'cash', 'check', 'ach', 'wire', 'spei', 'credit_card', 'debit_card', 'other'
        ));
