-- ============================================================
-- 422 · AN OVERTIME LINE STATES ITS WEEK (#1782, MNE-001-1318)
--
-- LFT art. 66 limits the overtime per week, and LISR art. 93 fr. I exempts
-- only the overtime within that limit. No column said in which week the hours
-- of a line were worked, so the limit was multiplied by the weeks of the pay
-- period and a fortnight with 14 hours in one week passed as 14 of 18.
--
-- The week is stated by its first day. The law does not say on which weekday
-- a week starts, so the column takes any date and the reader refuses two
-- weeks of a worker that share days (payroll/mx/overtime-week.ts).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. A nullable column, empty on every
-- row already written: those hours count as hours of an unknown week.
-- ============================================================

ALTER TABLE paycheck_earnings
    ADD COLUMN IF NOT EXISTS overtime_week DATE;

COMMENT ON COLUMN paycheck_earnings.overtime_week IS
    'On an overtime line: the first day of the week in which its hours were worked. The weekly limit of LFT art. 66 is measured on it, across every run. NULL: the line does not say, and its hours could be of any week of the pay period.';
