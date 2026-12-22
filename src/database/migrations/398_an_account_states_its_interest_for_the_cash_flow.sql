-- ============================================================
-- 398 · AN INCOME OR EXPENSE ACCOUNT STATES IT HOLDS INTEREST (#1067, MNE-001-1172)
--
-- The statement of cash flows starts from net income (indirect method), so
-- the interest an entity collects or pays stays in operating with the rest of
-- the result (cash-flow-service.ts, clasificarCuenta). NIF B-2 classifies it
-- with no choice: interest received in investing, interest paid in financing,
-- except entities whose business is to finance or invest, as the corpus says
-- (src/ai/docs/niif-marco-presentacion.md, «vs NIF mexicanas»). Which income
-- or expense account holds interest is a fact about the account, and the
-- firm is the one who knows it.
--
-- accounts.cash_flow_interest says it:
--   'received'  an income account that holds interest collected;
--   'paid'      an expense account that holds interest paid;
--   NULL        nobody said: the account stays in net income, as today.
-- `account set <code> cash-flow-interest=received|paid|` writes it; the
-- service takes `received` on a revenue account and `paid` on an expense
-- account only, and the CHECK below holds the two words in the database.
--
-- Why a column of its own and not accounts.cash_flow_activity (373): that
-- mark names a SECTION and an asset or a liability goes there under every
-- framework. This one names WHAT the account holds, and the framework decides
-- the section: an entity on NIF presents it as B-2 says, any other keeps it in
-- operating until the corpus carries the norm that gives it a choice (ASC 230,
-- the keys cash_flow_interest_paid and cash_flow_interest_received, decision
-- of the owner of 10 Dec 2026 in #1067).
--
-- ADDITIVE. One nullable column with no default, so no existing row is
-- rewritten and every one reads NULL, which keeps today's statement; one new
-- CHECK that every existing row satisfies, since NULL passes it. No existing
-- column, type, constraint, index or trigger changes, no row is updated or
-- deleted, and accounts keeps its row-level-security policy: rls-policies.sql
-- does not change. Rollback: drop the constraint, then the column.
--
-- CONTRACT: schema, compatible. One nullable column; `account set` gains
-- `cash-flow-interest=received|paid|`.
-- ============================================================

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS cash_flow_interest VARCHAR(8);

ALTER TABLE accounts
    DROP CONSTRAINT IF EXISTS accounts_cash_flow_interest_domain,
    ADD CONSTRAINT accounts_cash_flow_interest_domain
        CHECK (cash_flow_interest IS NULL OR cash_flow_interest IN ('received', 'paid'));

COMMENT ON COLUMN accounts.cash_flow_interest IS
    'NIF B-2 (MNE-001-1172): received, an income account of interest collected; paid, an expense account of interest paid; NULL keeps it in net income.';
