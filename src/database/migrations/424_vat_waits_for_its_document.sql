-- ============================================================
-- 424 · THE VAT OF A BILL WAITS FOR ITS DOCUMENT (#1776, MNE-001-1325)
--
-- LIVA art. 5o. fr. II credits the VAT a CFDI states apart, or the VAT paid
-- at customs with its customs document (pedimento). RMF 2026 rule 2.7.1.14
-- lets the receipt of a resident abroad with no permanent establishment in
-- Mexico serve instead of the CFDI it never issues (rule 12.1.4: digital
-- services). A bill captured by hand has none of the three, and its payment
-- moved its VAT from 1135 to 1130 all the same. From this migration the
-- payment leaves it in 1135 and says so on its row.
--
--   · bills.vat_document_type, vat_document_number, vat_document_date and
--     vat_document_vat: the document that is not a CFDI, 'customs' or
--     'foreign_receipt', the four or none. The VAT is in the functional
--     currency. The CFDI already has its column (cfdi_uuid). Writer: `bill
--     support add`.
--   · payment_applications.vat_unsupported_amount: the VAT of this
--     application that its payment did not credit because the bill had no
--     document for that month, in the functional currency. `bill support add`
--     moves it to iva_reclass_amount when the document arrives. The DIOT, the
--     VAT paper and `doctor` name the bill while it is above 0.
--     NULL: a row written before this migration; whatever it credited stays
--     credited, and `doctor` names it.
--
-- ADDITIVE. Five nullable columns with no default: no row is rewritten and
-- every existing one satisfies the CHECKs with its NULLs. No UPDATE, no
-- INSERT. Both tables keep their policies, and rls-policies.sql is untouched.
-- Rollback, while no row holds an amount and no bill has such a document:
-- drop the constraints, then the columns. After that they hold what 1135 is
-- waiting for, and they stay.
--
-- CONTRACT: schema, compatible.
-- ============================================================

ALTER TABLE bills
    ADD COLUMN vat_document_type VARCHAR(20),
    ADD COLUMN vat_document_number VARCHAR(100),
    ADD COLUMN vat_document_date DATE,
    ADD COLUMN vat_document_vat DECIMAL(19,4),
    ADD CONSTRAINT bills_vat_document_type_check CHECK (vat_document_type IN ('customs', 'foreign_receipt')),
    ADD CONSTRAINT bills_vat_document_whole_check
        CHECK (num_nonnulls(vat_document_type, vat_document_number, vat_document_date, vat_document_vat) IN (0, 4)),
    ADD CONSTRAINT bills_vat_document_vat_check CHECK (vat_document_vat > 0);

COMMENT ON COLUMN bills.vat_document_type IS
    'MNE-001-1325: what supports the VAT of a bill with no CFDI. customs: the customs document (pedimento) of an import (LIVA art. 5o. fr. II). foreign_receipt: the receipt of a resident abroad with no permanent establishment in Mexico (RMF 2026 rules 2.7.1.14 and 12.1.4). With its number, date and VAT, or none of the four.';
COMMENT ON COLUMN bills.vat_document_number IS
    'MNE-001-1325: the number of the document; a customs one is kept as 2, 2, 4 and 7 digits.';

ALTER TABLE payment_applications
    ADD COLUMN vat_unsupported_amount DECIMAL(19,4),
    ADD CONSTRAINT payment_application_vat_unsupported_check CHECK (vat_unsupported_amount >= 0);

COMMENT ON COLUMN payment_applications.vat_unsupported_amount IS
    'MNE-001-1325: the VAT this application did not credit because the bill had no CFDI, customs document or foreign receipt for that month (LIVA art. 5o. fr. II), functional currency; it is still in iva_pendiente_acreditar. NULL: written before migration 424.';
