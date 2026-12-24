-- ============================================================
-- 436 · AN INVOICE STATES ITS PAYMENT METHOD (MNE-001-500, #1391)
--
-- The MetodoPago of an issued invoice decides when its VAT is owed: a sale
-- paid in one exhibition (PUE) causes it in the month it is issued, and one
-- paid later or in parts (PPD) when each payment is collected (LIVA arts.
-- 1o.-B and 11; RMF 2026 rules 2.7.1.32 and 2.7.1.39). The invoice had no
-- place to say it: the ledger read it off the ingested XML, or off a word in
-- the terms, and otherwise took PUE.
--
-- The values are the two of the SAT's catalogue c_MetodoPago. The column is
-- nullable and has no default:
--
--   · NULL is «the invoice did not say»: every row written before, the ones of
--     an opening balance, whose `opening_iva_pending` says it, and those of an
--     entity with no Mexican books. Nothing is deduced here for them, and they
--     are read as they were.
--
-- CONTRACT: schema, compatible. Additive: one nullable column and its CHECK.
-- No data moves, so there is no row-level-security opt-in, and the table's
-- policy is untouched.
-- ============================================================

ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS cfdi_metodo_pago VARCHAR(3);

ALTER TABLE invoices
    DROP CONSTRAINT IF EXISTS invoices_cfdi_metodo_pago_check,
    ADD CONSTRAINT invoices_cfdi_metodo_pago_check
        CHECK (cfdi_metodo_pago IN ('PUE', 'PPD'));

COMMENT ON COLUMN invoices.cfdi_metodo_pago IS
  'The MetodoPago of the CFDI (c_MetodoPago): PUE, collected in one exhibition, or PPD, collected later or in parts. It decides when the VAT is owed. NULL: the invoice did not say (written before migration 436, an opening balance, or no Mexican books); never deduced.';
