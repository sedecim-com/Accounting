-- ============================================================
-- 423 · A SALE LINE STATES ITS VAT REGIME (MNE-001-1305, #1531)
--
-- LIVA art. 5o. fr. V inc. c credits the common VAT in the proportion of the
-- acts taxed, 0 % included, over all of them, so an exempt sale (arts. 9o. and
-- 15) or one not subject to the tax (art. 4o.-A) read as 0 % credits too much;
-- and the CFDI writes each its own way (c_ObjetoImp, TipoFactor). An invoice
-- line had no place to say it: `tax_code = 'exento'` was a convention, and a
-- line with no rate was stamped as not subject.
--
-- The column has the name and the values of `bill_lines.tipo_factor` (066,
-- 388) that a sale takes. It is nullable and has no default:
--
--   · NULL is "the line did not say": every row written before, the lines of a
--     sale born from its CFDI, whose regime the CFDI keeps, and those of an
--     entity with no Mexican books. Nothing is deduced here for them, because a
--     zero in tax_amount is any of the three.
--
-- The CHECKs hold what a stated regime means: a rate is there for 'tasa', and
-- neither tax nor a rate for the other two. A row that says nothing meets them.
--
-- CONTRACT: schema, compatible. Additive: one nullable column and its CHECKs.
-- No data moves, so there is no row-level-security opt-in, and the table's
-- policy is untouched.
-- ============================================================

ALTER TABLE invoice_lines
    ADD COLUMN IF NOT EXISTS tipo_factor VARCHAR(10);

ALTER TABLE invoice_lines
    DROP CONSTRAINT IF EXISTS invoice_lines_tipo_factor_check,
    ADD CONSTRAINT invoice_lines_tipo_factor_check
        CHECK (tipo_factor IN ('tasa', 'exento', 'no_objeto'));

ALTER TABLE invoice_lines
    DROP CONSTRAINT IF EXISTS invoice_lines_regime_meets_its_tax,
    ADD CONSTRAINT invoice_lines_regime_meets_its_tax CHECK (
        CASE WHEN tipo_factor = 'tasa' THEN tax_rate IS NOT NULL
             WHEN tipo_factor IS NOT NULL THEN tax_rate IS NULL AND COALESCE(tax_amount, 0) = 0
             ELSE TRUE END
    );

COMMENT ON COLUMN invoice_lines.tipo_factor IS
  'The VAT regime the line states: tasa (its tax_rate, 0 included), exento, or no_objeto, as bill_lines.tipo_factor. NULL: it did not say (written before migration 423, born from a CFDI, or no Mexican books); never deduced from a zero.';
