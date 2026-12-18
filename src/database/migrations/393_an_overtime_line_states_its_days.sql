-- ============================================================
-- 393 · AN OVERTIME LINE STATES THE DAYS ITS HOURS WERE WORKED (#1340, MNE-001-931)
--
-- The payroll CFDI declares overtime (TipoPercepcion 019) with a HorasExtra
-- node, which the complement's standard (rev. C, 29 Dec 2021) requires with
-- that key, and the node's Dias is required by nomina12.xsd (an int of 1 or
-- more). The filling guide of the SAT (CFDI 4.0, complement 1.2, read
-- 2026-12-17) asks for «el número de días en que el trabajador laboró horas
-- extra adicionales a su jornada normal de trabajo». An earning line kept its
-- hours (008) and not its days, and they cannot be derived from the hours: the
-- LFT art. 66 limit of hours a day bounds them from one side only. So the
-- line states them, and the stamp refuses an overtime line without them.
--
-- NOTE: its number leaves room for the migrations of open pull requests;
-- it takes max + 1 of develop when it merges (#158).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. A nullable column, empty on every
-- row already written; a paycheck written before it states no days.
-- ============================================================

ALTER TABLE paycheck_earnings
    ADD COLUMN IF NOT EXISTS days SMALLINT;

ALTER TABLE paycheck_earnings DROP CONSTRAINT IF EXISTS paycheck_earnings_days_positive;
ALTER TABLE paycheck_earnings
    ADD CONSTRAINT paycheck_earnings_days_positive CHECK (days IS NULL OR days >= 1);

COMMENT ON COLUMN paycheck_earnings.days IS
    'Days on which the hours of an overtime line were worked: the Dias of the payroll CFDI''s HorasExtra node (MNE-001-931).';
