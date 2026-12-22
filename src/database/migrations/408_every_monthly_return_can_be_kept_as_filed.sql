-- ============================================================
-- 408 · EVERY MONTHLY RETURN TO THE SAT CAN BE KEPT AS FILED (#1321 · MNE-001-912, part 2)
--
-- The record of filed returns (337) admits two obligations: the monthly IVA
-- and the provisional ISR. An entity that pays fees, rent, freight or wages
-- also withholds tax and remits it each month, and nothing held that fact.
-- The IVA it withheld to a vendor may be credited only «en la declaración de
-- pago mensual siguiente a la declaración en la que se haya efectuado el
-- entero de la retención» (LIVA art. 5o. fr. IV), so the paper needs the
-- remittance and not a person's word for it (MNE-001-909, part 2).
--
--   · obligation gains 'withholdings': the month's remittance of what the
--     entity withheld, ISR and IVA together, one chain per month like the
--     other two.
--   · withheld_vat_payable: how much of that return's amount_payable is the
--     IVA withheld (LIVA art. 1o.-A); the rest is ISR. Only a withholdings
--     return states it, and it always does, 0 when it remitted no IVA: the
--     total alone would not say what may be credited.
--   · obligation also gains 'ieps_monthly' (LIEPS art. 5), 'diot' (LIVA
--     art. 32 fr. VIII) and 'e_accounting', the month's trial balance (CFF
--     art. 28 fr. IV), so that each monthly duty has its acknowledgement
--     here. The last two inform and pay nothing: no amount, no capture line.
--   · A remittance of withholdings leaves no balance in favour: LIVA art. 1o.-A remits it
--     «sin que contra el entero de la retención pueda realizarse
--     acreditamiento, compensación o disminución alguna».
--   · One operation number serves several obligations. The SAT's monthly
--     return may declare IVA, ISR and withholdings in one submission, with
--     one operation number and one capture line, and each of them is a row
--     here. 337 took the number once per entity and refused the second row;
--     it is now taken once per entity and obligation. Whoever names a return
--     by its number (a credit, an amendment) already names its obligation.
--     The old UNIQUE also stopped the number of one tax typed on another. The
--     writer keeps that (filed-returns.ts): a number another obligation holds
--     is taken only when the person says it is the same submission, and only
--     with its month, its filing date and its capture line.
--
-- COMPATIBLE. The CHECK and the UNIQUE of 337 are each replaced by a wider
-- one, which every row that passed the old one passes: two rows that differ in
-- (entity, number) also differ in (entity, obligation, number). No foreign key
-- and no ON CONFLICT uses that UNIQUE. The rest adds: one nullable column with
-- no default, so no row is rewritten and every existing one reads NULL, and
-- two new CHECKs those rows satisfy, since each is an IVA or an ISR return. No row is updated,
-- inserted or deleted, the append-only triggers and the row-level-security
-- policy stay as they are, and rls-policies.sql does not change. The two
-- CHECKs of an obligation are validated by reading the table, which RLS does not filter.
-- Rollback, while only IVA and ISR returns are recorded and no number serves
-- two obligations: drop the two new CHECKs and the column, and put 337's CHECK
-- and UNIQUE back. After that the table keeps what 408 admits: it is
-- append-only.
--
-- CONTRACT: schema, compatible. `filing record` and `filing correct` gain
-- `--form withholdings | ieps | diot | e-accounting`, `--withheld-vat` and
-- `--same-submission`.
-- ============================================================

ALTER TABLE filed_tax_returns
    DROP CONSTRAINT filed_tax_returns_obligation_check,
    ADD CONSTRAINT filed_tax_returns_obligation_check
        CHECK (obligation IN ('iva_monthly', 'isr_provisional', 'withholdings', 'ieps_monthly', 'diot', 'e_accounting'));

ALTER TABLE filed_tax_returns
    DROP CONSTRAINT filed_tax_return_acknowledgement_once,
    ADD CONSTRAINT filed_tax_return_acknowledgement_once UNIQUE (entity_id, obligation, acknowledgement_number);

ALTER TABLE filed_tax_returns
    ADD COLUMN withheld_vat_payable DECIMAL(19,2);

ALTER TABLE filed_tax_returns
    ADD CONSTRAINT filed_tax_return_withheld_vat_is_stated
        CHECK (CASE WHEN obligation = 'withholdings'
                    THEN withheld_vat_payable IS NOT NULL AND withheld_vat_payable BETWEEN 0 AND amount_payable
                         AND balance_in_favor = 0
                    ELSE withheld_vat_payable IS NULL END);

ALTER TABLE filed_tax_returns
    ADD CONSTRAINT filed_tax_return_informative_pays_nothing
        CHECK (obligation NOT IN ('diot', 'e_accounting')
               OR (amount_payable = 0 AND balance_in_favor = 0 AND amount_paid IS NULL AND capture_line IS NULL));

COMMENT ON COLUMN filed_tax_returns.obligation IS
  'iva_monthly: the monthly IVA (LIVA art. 5-D). isr_provisional: the provisional ISR payment (LISR art. 14). withholdings: the month''s remittance of the ISR and IVA withheld (LIVA art. 1-A). ieps_monthly: the monthly IEPS (LIEPS art. 5). diot: the monthly information on suppliers (LIVA art. 32 fr. VIII). e_accounting: the month''s trial balance (CFF art. 28 fr. IV).';
COMMENT ON COLUMN filed_tax_returns.acknowledgement_number IS
  'The operation number on the SAT''s acknowledgement («número de operación del acuse»). Once per entity and obligation: one submission may declare several.';
COMMENT ON COLUMN filed_tax_returns.withheld_vat_payable IS
  'withholdings only: the part of amount_payable that is IVA withheld (LIVA art. 1-A), 0 when none; the rest is ISR. NULL on any other return.';
