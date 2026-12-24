-- ============================================================
-- 421 · A LEAVE LINE MAY STATE THAT IT IS AN INDEMNITY (#1769, MNE-001-1273)
--
-- LISR art. 93 fr. VIII exempts a subsidy for a leave as social welfare, which
-- has a yearly limit. Fr. III exempts the indemnities for work risks or
-- illness granted under the laws, collective contracts or law-contracts, and
-- the paragraph after the limit lifts it for them (text with its last reform
-- DOF 13-11-2026, read 2026-12-23). The two are paid with the same key 014, so
-- only the line can say which one it is, and what makes it due.
--
-- The CHECK holds it to what fr. III names: a 014 line of type 01 (work risk)
-- or 02 (illness).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. A nullable column, empty on every
-- row already written; without it the limit applies as before.
-- ============================================================

ALTER TABLE paycheck_earnings
    ADD COLUMN IF NOT EXISTS disability_indemnity_due_by VARCHAR(20);

ALTER TABLE paycheck_earnings DROP CONSTRAINT IF EXISTS paycheck_earnings_indemnity_of_a_leave;
ALTER TABLE paycheck_earnings
    ADD CONSTRAINT paycheck_earnings_indemnity_of_a_leave CHECK (
        disability_indemnity_due_by IS NULL
        OR (disability_indemnity_due_by IN ('law', 'collective_contract', 'law_contract')
            AND disability_type IS NOT NULL AND disability_type IN ('01', '02')
            AND cfdi_clave_sat IS NOT NULL AND cfdi_clave_sat = '014')
    );

COMMENT ON COLUMN paycheck_earnings.disability_indemnity_due_by IS
    'On a 014 line of type 01 or 02 that is an indemnity (LISR art. 93 fr. III): what makes it due, law, collective_contract or law_contract. It is exempt whole and takes nothing from the yearly limit of social welfare. NULL: a subsidy, under the limit.';
