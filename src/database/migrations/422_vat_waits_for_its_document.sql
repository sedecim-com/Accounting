-- ============================================================
-- 422 · THE VAT OF A BILL WAITS FOR ITS DOCUMENT (#1776, MNE-001-1325)
--
-- LIVA art. 5o. fr. II credits the VAT a CFDI states apart, or the VAT paid
-- at customs with its customs document (pedimento). A bill captured by hand
-- has neither, and its payment moved its VAT from 1135 to 1130 all the same.
-- From this migration the payment leaves it in 1135 and says so on its row.
--
--   · bills.customs_document_number, customs_document_date and
--     customs_vat_paid: the customs document of an import, the three or none.
--     The CFDI already has its column (cfdi_uuid). Writer: `bill support add`.
--   · payment_applications.vat_unsupported_amount: the VAT of this
--     application that its payment did not credit because the bill had no
--     document for that month, in the functional currency. `bill support add`
--     moves it to iva_reclass_amount when the document arrives. The DIOT, the
--     VAT paper and `doctor` name the bill while it is above 0.
--     NULL: a row written before this migration; whatever it credited stays
--     credited, and `doctor` names it.
--
-- ADDITIVE. Four nullable columns with no default: no row is rewritten and
-- every existing one satisfies the CHECKs with its NULLs. No UPDATE, no
-- INSERT. Both tables keep their policies, and rls-policies.sql is untouched.
-- Rollback, while no row holds an amount and no bill has a customs document:
-- drop the constraints, then the columns. After that they hold what 1135 is
-- waiting for, and they stay.
--
-- CONTRACT: schema, compatible.
-- ============================================================

ALTER TABLE bills
    ADD COLUMN customs_document_number VARCHAR(21),
    ADD COLUMN customs_document_date DATE,
    ADD COLUMN customs_vat_paid DECIMAL(19,4),
    ADD CONSTRAINT bills_customs_document_whole_check
        CHECK (num_nonnulls(customs_document_number, customs_document_date, customs_vat_paid) IN (0, 3)),
    ADD CONSTRAINT bills_customs_vat_paid_check CHECK (customs_vat_paid > 0);

COMMENT ON COLUMN bills.customs_document_number IS
    'MNE-001-1325: the customs document (pedimento) that supports the VAT of an import (LIVA art. 5o. fr. II), as 2, 2, 4 and 7 digits. With its date and its VAT, or none of the three.';

ALTER TABLE payment_applications
    ADD COLUMN vat_unsupported_amount DECIMAL(19,4),
    ADD CONSTRAINT payment_application_vat_unsupported_check CHECK (vat_unsupported_amount >= 0);

COMMENT ON COLUMN payment_applications.vat_unsupported_amount IS
    'MNE-001-1325: the VAT this application did not credit because the bill had no CFDI or customs document for that month (LIVA art. 5o. fr. II), functional currency; it is still in iva_pendiente_acreditar. NULL: written before migration 422.';
