-- ============================================================
-- 369 · AN ACCOUNT CAN BE MARKED MONETARY IN ITS CURRENCY (#1066, MNE-001-866)
--
-- NIF B-15 takes every monetary item in a foreign currency to the closing rate
-- and leaves the non-monetary ones at their historical rate. The closing
-- revaluation (fx-revaluation.ts) read only the cxc, cxp and banco role
-- accounts and the GL account of every bank account, so a dollar loan typed by
-- hand (MNE-001-864) stayed at the rate it was born with. Which other account
-- is a monetary item is the firm's to say: a dollar advance carries the same
-- FX columns and is not one.
--
-- accounts.fx_monetary says it, in three states:
--   TRUE  a monetary item in the account's currency_code (the column `account
--         set currency=` writes since 001): revalued at the close, and the
--         posting engine refuses a line on it without its amount in that
--         currency (posting.ts);
--   FALSE declared non-monetary: kept at its historical rate, and not listed;
--   NULL  nobody said: a balance-sheet account with a foreign balance is
--         listed apart by the close, which warns or stops as the panel key
--         fx_revaluation_unmarked_account says.
-- The CHECK keeps TRUE from standing without the currency it is measured in.
--
-- ADDITIVE. One nullable column with no default, so no existing row is
-- rewritten and every one reads NULL; one new CHECK that every existing row
-- satisfies, since it constrains only rows whose new column is TRUE. No
-- existing column, type, constraint, index or trigger changes, no row is
-- updated or deleted, and accounts keeps its row-level-security policy:
-- rls-policies.sql does not change. Rollback: drop the constraint, then the
-- column.
--
-- CONTRACT: schema, compatible. One nullable column; `account set` gains
-- `monetary=true|false|`.
-- ============================================================

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS fx_monetary BOOLEAN;

ALTER TABLE accounts
    DROP CONSTRAINT IF EXISTS accounts_fx_monetary_needs_currency,
    ADD CONSTRAINT accounts_fx_monetary_needs_currency
        CHECK (fx_monetary IS NOT TRUE OR currency_code IS NOT NULL);

COMMENT ON COLUMN accounts.fx_monetary IS
    'NIF B-15 (MNE-001-866): TRUE a monetary item in currency_code, revalued at the close; FALSE declared non-monetary, kept at its historical rate; NULL nobody said, listed by the close when it holds a foreign balance.';
