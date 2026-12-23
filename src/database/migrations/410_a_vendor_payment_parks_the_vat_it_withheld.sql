-- ============================================================
-- 410 · A VENDOR PAYMENT PARKS THE VAT IT WITHHELD (#1075 · MNE-001-909, part 2)
--
-- A bill of fees, rent or freight carries VAT the entity withholds and remits
-- (LIVA art. 1o.-A). That VAT may be credited only in the monthly return after
-- the one that remitted it (art. 5o. fr. IV), yet the payment moved the whole
-- VAT of the bill to the creditable account. Since MNE-001-909, part 2, the
-- payment's own entry takes the withheld share on to an account of its own,
-- the role iva_retenido_por_acreditar (1137).
--
--   · withheld_vat_parked: how much of this application's release the entry
--     took to that role, in the functional currency, so that `payment unapply`
--     gives back exactly that and the papers know what the ledger parked
--     without guessing it from a role that may have moved since.
--     0: nothing to park (no VAT withheld, or the panel key
--     withheld_vat_credit_month answered payment_month).
--     NULL: the ledger left the whole VAT in the creditable account, because
--     the row was written before this migration or the entity had no account
--     for the role.
--
-- ADDITIVE. One nullable column with no default: no row is rewritten and every
-- existing one reads NULL, which is what happened to it. The CHECK holds for
-- them all. No UPDATE, no INSERT: a month already paid keeps the entries it
-- has. payment_applications has no entity_id and its row-level-security policy
-- reads its payment; neither changes, and rls-policies.sql is untouched. The
-- role and its account come from the seed on a new entity and from
-- `npm run backfill:account-roles` on an existing one, as MNE-001-1003's do.
-- Rollback, while no payment has parked anything: drop the column. After that
-- it holds what an unapply needs, and it stays.
--
-- CONTRACT: schema, compatible.
-- ============================================================

ALTER TABLE payment_applications
    ADD COLUMN withheld_vat_parked DECIMAL(19,4),
    ADD CONSTRAINT payment_application_withheld_vat_parked_check CHECK (withheld_vat_parked >= 0);

COMMENT ON COLUMN payment_applications.withheld_vat_parked IS
  'MNE-001-909: of iva_reclass_amount, the VAT withheld to the vendor that the entry took to iva_retenido_por_acreditar until its remittance (LIVA art. 5-IV). 0: nothing to park. NULL: the ledger left it all in iva_acreditable (written before migration 410, or no account for the role).';
