-- ============================================================
-- 386 · AN EXPENSE ACCOUNT STATES WHERE ITS VAT IS CREDITED (decision review #1516)
--
-- LIVA art. 5o. fr. V: the VAT paid on what is used only for taxed or 0 %
-- acts «será acreditable en su totalidad» (inc. a), on what is used only for
-- acts that pay no VAT «no será acreditable» (inc. b), and only what is used
-- for both goes by the proportion of the taxed acts (inc. c). The monthly
-- VAT workpaper applied the proportion to all the VAT paid because nothing
-- said which expense served which acts.
--
-- accounts.iva_credit_destination says it, per account a bill line posts to:
--   'taxed_only'   inc. a: credited whole;
--   'exempt_only'  inc. b: not credited;
--   'mixed'        inc. c: credited in the proportion;
--   NULL           nobody said: read as 'mixed', which keeps the figure the
--                  workpaper gave before this migration.
-- `account set <code> iva-credit=taxed_only|exempt_only|mixed|` writes it,
-- audited, and only a user whose permissions carry settings:manage (the
-- entity's administrator, ADR-0006 amendment of 15 Dec 2026) may.
--
-- ADDITIVE. One nullable column with no default, so no existing row is
-- rewritten and every one reads NULL; one new CHECK that every existing row
-- satisfies. No existing column, constraint, index or trigger changes, and
-- accounts keeps its row-level-security policy: rls-policies.sql does not
-- change. Rollback: drop the constraint, then the column.
--
-- CONTRACT: schema, compatible. One nullable column; `account set` gains
-- `iva-credit=taxed_only|exempt_only|mixed|`.
-- ============================================================

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS iva_credit_destination VARCHAR(20);

ALTER TABLE accounts
    DROP CONSTRAINT IF EXISTS accounts_iva_credit_destination_domain,
    ADD CONSTRAINT accounts_iva_credit_destination_domain
        CHECK (iva_credit_destination IS NULL OR iva_credit_destination IN ('taxed_only', 'exempt_only', 'mixed'));

COMMENT ON COLUMN accounts.iva_credit_destination IS
    'LIVA art. 5o. fr. V (decision review #1516): taxed_only (inc. a, credited whole), exempt_only (inc. b, not credited) or mixed (inc. c, prorated); NULL reads as mixed.';
