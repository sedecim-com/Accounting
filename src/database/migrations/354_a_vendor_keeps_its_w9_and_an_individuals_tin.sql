-- ============================================================
-- 354 · A VENDOR KEEPS ITS W-9 AND AN INDIVIDUAL'S TIN (#124, MNE-001-991 part 1)
--
-- `vendors.tax_id_type` admitted 'rfc', 'ein' and 'vat' (002:16). A contractor
-- whose Form W-9 gives a social security number (SSN) or an IRS individual
-- taxpayer identification number (ITIN) had nowhere to be stored, so the 1099-NEC
-- engine (form-1099-nec.ts) read her as `tin_missing`, with 24 % of backup
-- withholding exposure, and her row never reached `ready`.
--
-- Form W-9 (Rev. March 2024), https://www.irs.gov/pub/irs-pdf/fw9.pdf, read on
-- 2026-12-01: line 3a, «Check the appropriate box for federal tax classification
-- … Check only one of the following seven boxes» (an LLC with C, S or P); line 4,
-- «Exempt payee code (if any)», codes 1 to 13; Part I, «For individuals, this is
-- generally your social security number (SSN)… For other entities, it is your
-- employer identification number (EIN)», and a resident alien with no SSN gives
-- the «IRS ITIN. Enter it in the entry space for the Social security number».
--
--   · THE SSN AND THE ITIN ARE STORED ENCRYPTED, as `employees.ssn_encrypted`
--     (008) and the bank columns of this same table (002): AES-256-GCM by
--     src/utils/encryption.ts, never in clear, with the last four digits beside
--     it, as `bank_accounts.clabe_encrypted` / `clabe_last4`. `tax_id` stays NULL
--     for them: that column is read in clear by the vendor list, its search and
--     the DIOT. An EIN keeps its home in `tax_id` (a business number, as today).
--   · THE W-9 FACTS: the date it was received, the line 3a classification and
--     the line 4 exempt payee code. All NULL until a W-9 is recorded.
--   · THE CHECKS hold the pairing in the database, whoever writes: an 'ssn' or
--     'itin' row has its encrypted number and its four digits and no `tax_id`;
--     any other row has no encrypted number.
--
-- No backfill: no existing row is 'ssn' or 'itin', and every new column is NULL,
-- which every CHECK below admits. The widened tax_id_type CHECK admits every
-- value the old one did.
--
-- CONTRACT: schema, compatible. Additive: six nullable columns and a widened
-- CHECK on `vendors`; three new CHECKs that every existing row meets. No
-- row-level-security change: `vendors` keeps its policy by `entity_id`.
-- ============================================================

ALTER TABLE vendors DROP CONSTRAINT vendors_tax_id_type_check;
ALTER TABLE vendors ADD CONSTRAINT vendors_tax_id_type_check
  CHECK (tax_id_type IN ('rfc', 'ein', 'vat', 'ssn', 'itin'));

ALTER TABLE vendors
  ADD COLUMN tin_encrypted TEXT,
  ADD COLUMN tin_last4 CHAR(4),
  ADD COLUMN w9_received_on DATE,
  ADD COLUMN w9_tax_classification VARCHAR(30),
  ADD COLUMN w9_exempt_payee_code SMALLINT;

ALTER TABLE vendors
  ADD CONSTRAINT vendors_individual_tin_encrypted CHECK (
    COALESCE(tax_id_type IN ('ssn', 'itin'), false) = (tin_encrypted IS NOT NULL)
    AND (tin_encrypted IS NULL OR (tax_id IS NULL AND tin_last4 ~ '^[0-9]{4}$'))
    AND (tin_encrypted IS NOT NULL OR tin_last4 IS NULL)
  ),
  ADD CONSTRAINT vendors_w9_tax_classification_check CHECK (
    w9_tax_classification IN ('individual_sole_proprietor', 'c_corporation', 's_corporation',
                              'partnership', 'trust_estate', 'llc_c', 'llc_s', 'llc_p', 'other')
  ),
  ADD CONSTRAINT vendors_w9_exempt_payee_code_check CHECK (w9_exempt_payee_code BETWEEN 1 AND 13);

COMMENT ON COLUMN vendors.tin_encrypted IS
  'SSN or ITIN of an individual payee, AES-256-GCM (src/utils/encryption.ts), set only when tax_id_type is ssn or itin; never returned by a reader.';
COMMENT ON COLUMN vendors.tin_last4 IS
  'Last four digits of tin_encrypted, the only part shown (Regulations section 301.6109-4 truncation).';
COMMENT ON COLUMN vendors.w9_received_on IS 'Date the Form W-9 was received from the payee.';
COMMENT ON COLUMN vendors.w9_tax_classification IS 'Form W-9 line 3a federal tax classification (llc_c, llc_s, llc_p: an LLC and its code).';
COMMENT ON COLUMN vendors.w9_exempt_payee_code IS 'Form W-9 line 4 exempt payee code, 1 to 13; NULL when none was entered.';
