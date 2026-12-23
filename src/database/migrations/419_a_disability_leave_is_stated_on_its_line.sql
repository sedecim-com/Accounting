-- ============================================================
-- 419 · A DISABILITY LEAVE IS STATED ON ITS LINE (#1340, MNE-001-1258)
--
-- The payroll CFDI needs the Incapacidades node with perception 014 and with
-- deduction 006 (standard of the complement, rev. C, 29 Dec 2021; error matrix
-- NOM86 and NOM94, read 2026-12-23). nomina12.xsd requires its days and its
-- type, and no line kept them. LSS art. 31 fr. IV excuses the IMSS quotas,
-- except retirement, on the days of a leave the Institute issued, so the line
-- keeps the first day and whether the Institute certified it too.
--
-- `paycheck_earnings.days` exists since 393 for overtime; a leave paid by the
-- employer uses the same column. `paycheck_deductions` had none.
--
-- WHAT IT DOES TO EXISTING DATA: nothing. Nullable columns, empty on every row
-- already written; a paycheck written before it states no leave.
-- ============================================================

ALTER TABLE paycheck_earnings
    ADD COLUMN IF NOT EXISTS disability_type VARCHAR(2),
    ADD COLUMN IF NOT EXISTS disability_from DATE,
    ADD COLUMN IF NOT EXISTS disability_imss_certified BOOLEAN;

ALTER TABLE paycheck_deductions
    ADD COLUMN IF NOT EXISTS days SMALLINT,
    ADD COLUMN IF NOT EXISTS disability_type VARCHAR(2),
    ADD COLUMN IF NOT EXISTS disability_from DATE,
    ADD COLUMN IF NOT EXISTS disability_imss_certified BOOLEAN;

-- The type is a key of c_TipoIncapacidad, and a leave is stated whole or not at all.
ALTER TABLE paycheck_earnings DROP CONSTRAINT IF EXISTS paycheck_earnings_disability_whole;
ALTER TABLE paycheck_earnings
    ADD CONSTRAINT paycheck_earnings_disability_whole CHECK (
        (disability_type IS NULL AND disability_from IS NULL AND disability_imss_certified IS NULL)
        OR (disability_type IS NOT NULL AND disability_type IN ('01', '02', '03', '04')
            AND disability_from IS NOT NULL AND disability_imss_certified IS NOT NULL AND days IS NOT NULL)
    );

ALTER TABLE paycheck_deductions DROP CONSTRAINT IF EXISTS paycheck_deductions_disability_whole;
ALTER TABLE paycheck_deductions
    ADD CONSTRAINT paycheck_deductions_disability_whole CHECK (
        (disability_type IS NULL AND disability_from IS NULL AND disability_imss_certified IS NULL AND days IS NULL)
        OR (disability_type IS NOT NULL AND disability_type IN ('01', '02', '03', '04')
            AND disability_from IS NOT NULL AND disability_imss_certified IS NOT NULL
            AND days IS NOT NULL AND days >= 1)
    );

COMMENT ON COLUMN paycheck_earnings.days IS
    'Days on which the hours of an overtime line were worked (the Dias of HorasExtra, MNE-001-931), or the days of the leave a 014 line pays (the DiasIncapacidad of Incapacidad, MNE-001-1258).';
COMMENT ON COLUMN paycheck_earnings.disability_type IS
    'c_TipoIncapacidad of the leave a 014 line pays: 01 work risk, 02 illness, 03 maternity, 04 the licence of LSS art. 140 Bis.';
COMMENT ON COLUMN paycheck_earnings.disability_from IS
    'First day of that leave inside the pay period.';
COMMENT ON COLUMN paycheck_earnings.disability_imss_certified IS
    'Whether the IMSS issued the certificate: its days then owe only the retirement quota (LSS art. 31 fr. IV).';
COMMENT ON COLUMN paycheck_deductions.days IS
    'Days of the leave a 006 line discounts: the DiasIncapacidad of Incapacidad (MNE-001-1258).';
COMMENT ON COLUMN paycheck_deductions.disability_type IS
    'c_TipoIncapacidad of the leave a 006 line discounts; see paycheck_earnings.disability_type.';
COMMENT ON COLUMN paycheck_deductions.disability_from IS
    'First day of that leave inside the pay period.';
COMMENT ON COLUMN paycheck_deductions.disability_imss_certified IS
    'Whether the IMSS issued the certificate; see paycheck_earnings.disability_imss_certified.';
