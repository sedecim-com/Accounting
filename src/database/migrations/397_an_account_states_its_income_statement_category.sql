-- ============================================================
-- 398 · AN ACCOUNT STATES ITS INCOME-STATEMENT CATEGORY (#1067, MNE-001-870)
--
-- The income statement now prints the NIF B-3 levels (income-statement-
-- levels.ts): gross profit, operating profit, the financing result, the
-- profit before income taxes and the net. fs_category places an account in
-- revenue, cost of sales, operating expenses, other income or expenses, or
-- income tax, and none of its values is the financing result: 6300 «Gastos
-- Financieros» shares `other_expenses` with a loss on a disposal (6330). Whether
-- an account is the cost of borrowing is a fact about the account, and the
-- firm is the one who knows it (src/ai/docs/nif-registro.md, «B-3»: the RIF of
-- the B-3 in force; the financing category of the new one, par. 52.4.4 and
-- 52.4.6 of its project).
--
-- accounts.income_statement_category says it:
--   'financing'  the account is presented in the financing result, outside
--         the operating profit, whatever its fs_category;
--   'operating'  it stays in operations, as with NULL: for the entity whose
--         principal activity is to finance its customers (project, 52.1.2);
--   NULL  nobody said: the place its fs_category gives it.
-- `account set <code> income-statement-category=financing` writes it; the
-- service takes it on revenue and expense accounts only, and the CHECK below
-- holds the two words in the database. The seeded chart marks 6300 for a new
-- entity (chart-seed.ts); an existing one is left as it is, and its firm
-- marks it.
--
-- Why a column and not a value of fs_category: fs_category's CHECK would be
-- dropped and re-added, and every reader that keys on it (the cash flow's
-- classifier among them) would meet a value it does not know. 373 gave the
-- cash-flow activity a column of its own for the same kind of fact.
--
-- ADDITIVE. One nullable column with no default, so no existing row is
-- rewritten and every one reads NULL, which keeps the account where its
-- fs_category puts it; one new CHECK that every existing row satisfies, since
-- NULL passes it. No existing column, type, constraint, index or trigger
-- changes, no row is updated or deleted, and accounts keeps its row-level-
-- security policy: rls-policies.sql does not change. Rollback: drop the
-- constraint, then the column.
--
-- CONTRACT: schema, compatible. One nullable column; `account set` gains
-- `income-statement-category=financing|operating|`.
-- ============================================================

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS income_statement_category VARCHAR(20);

ALTER TABLE accounts
    DROP CONSTRAINT IF EXISTS accounts_income_statement_category_domain,
    ADD CONSTRAINT accounts_income_statement_category_domain
        CHECK (income_statement_category IS NULL OR income_statement_category IN ('operating', 'financing'));

COMMENT ON COLUMN accounts.income_statement_category IS
    'NIF B-3 (MNE-001-870): financing presents the account in the financing result of the income statement, operating keeps it in operations; NULL places it by fs_category.';
