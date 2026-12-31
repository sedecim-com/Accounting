-- ============================================================
-- 440 · A COMPANY STATES THE DAY IT WAS INCORPORATED (MNE-001-348, #1444)
--
-- A Mexican company incorporated after 1 January opens its first fiscal year
-- on the day it was incorporated and closes it on 31 December of the same
-- year (LGSM art. 8o.-A; CFF art. 11). A United States entity has the same
-- first year with its own months: a short tax year (IRS Pub. 538). The
-- calendar had no place to read that day, so it gave every company twelve
-- months, the ones before it existed included.
--
-- The column is nullable and has no default:
--
--   · NULL is «nobody stated it»: every row written before, and an entity
--     whose first year is not kept here. Its years are whole, as they were.
--     Nothing is deduced for them, least of all from the RFC.
--
-- CONTRACT: schema, compatible. Additive: one nullable column. No data moves,
-- so there is no row-level-security opt-in, and the table's policy is
-- untouched. A program that does not know the column never reads it.
-- ============================================================

ALTER TABLE legal_entities
    ADD COLUMN IF NOT EXISTS incorporated_on DATE;

COMMENT ON COLUMN legal_entities.incorporated_on IS
  'The day the company was legally incorporated: its first fiscal year starts on it (LGSM art. 8o.-A, CFF art. 11). NULL: not stated, and every year is whole; never deduced.';
