-- ============================================================
-- 373 · AN ACCOUNT STATES ITS CASH-FLOW ACTIVITY (#1067, MNE-001-873)
--
-- The statement of cash flows places each account that moved by its
-- fs_category (cash-flow-service.ts, clasificarCuenta): every
-- current_liabilities account lands in working capital, so a 90-day bank
-- loan reads as an operating inflow. Whether a current liability is bank debt
-- or a supplier is a fact about the account, not about its category, and the
-- firm is the one who knows it.
--
-- accounts.cash_flow_activity says it:
--   'operating' | 'investing' | 'financing'  the section the account's
--         movement goes to, whatever its fs_category;
--   NULL  nobody said: the rule by type and category of today.
-- `account set <code> cash-flow-activity=financing` writes it; the service
-- takes it on assets and liabilities only (income, expense and equity keep
-- their place in the statement), and the CHECK below holds the three words
-- in the database.
--
-- Why a column and not accounts.tags: tags is free JSON that createAccount
-- writes as a list and the REST PATCH replaces whole, so an unrelated edit
-- would erase the mark without a word, and nothing would close its domain.
--
-- ADDITIVE. One nullable column with no default, so no existing row is
-- rewritten and every one reads NULL, which keeps today's classification; one
-- new CHECK that every existing row satisfies, since NULL passes it. No
-- existing column, type, constraint, index or trigger changes, no row is
-- updated or deleted, and accounts keeps its row-level-security policy:
-- rls-policies.sql does not change. Rollback: drop the constraint, then the
-- column.
--
-- CONTRACT: schema, compatible. One nullable column; `account set` gains
-- `cash-flow-activity=operating|investing|financing|`.
-- ============================================================

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS cash_flow_activity VARCHAR(20);

ALTER TABLE accounts
    DROP CONSTRAINT IF EXISTS accounts_cash_flow_activity_domain,
    ADD CONSTRAINT accounts_cash_flow_activity_domain
        CHECK (cash_flow_activity IS NULL OR cash_flow_activity IN ('operating', 'investing', 'financing'));

COMMENT ON COLUMN accounts.cash_flow_activity IS
    'NIF B-2 (MNE-001-873): the cash-flow section of the account''s movement, operating, investing or financing; NULL keeps the rule by type and fs_category.';
