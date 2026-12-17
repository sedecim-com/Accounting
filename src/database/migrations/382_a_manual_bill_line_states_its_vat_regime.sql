-- ============================================================
-- 382 · A MANUAL BILL LINE STATES ITS VAT REGIME (decision review #1511)
--
-- LIVA art. 32 fr. VIII: the DIOT breaks down the value of the acts "por
-- tasa ... incluyendo actividades por las que el contribuyente no está
-- obligado al pago". The SAT batch layout (Instructivo DIOT, Enero 2025,
-- §3.5) gives each its own field: exempt acts, acts at 0 %, and acts not
-- subject to the tax ("no objeto ... realizados en territorio nacional", and
-- "por no contar con establecimiento en territorio nacional").
--
-- `bill create` stamped every line 'tasa' and a 0 % rate whenever its tax was
-- zero, so an exempt or not-subject purchase captured by hand was declared in
-- the 0 % box. The line now carries the regime its author states, and two
-- values join the closed list of `tipo_factor` (066):
--
--   · 'no_objeto' — an act outside the object of the tax, as
--     customer_payments.advance_factor_type already says it (326);
--   · 'unstated'  — a line captured by hand with no tax and no regime
--     stated. The DIOT does not guess its box: the policy
--     diot_untaxed_line_without_regime decides.
--
-- Neither carries tax or a rate, which the second CHECK says.
--
-- CONTRACT: schema, compatible. Additive: two more values in a closed list
-- and one CHECK that every existing row meets (no row holds either value).
-- No data moves, so there is no row-level-security opt-in, and the table's
-- policy is untouched.
-- ============================================================

ALTER TABLE bill_lines
    DROP CONSTRAINT IF EXISTS bill_lines_tipo_factor_check,
    ADD CONSTRAINT bill_lines_tipo_factor_check
        CHECK (tipo_factor IN ('tasa', 'cuota', 'exento', 'no_objeto', 'unstated'));

ALTER TABLE bill_lines
    DROP CONSTRAINT IF EXISTS bill_lines_untaxed_regime_has_no_tax,
    ADD CONSTRAINT bill_lines_untaxed_regime_has_no_tax
        CHECK (tipo_factor NOT IN ('no_objeto', 'unstated') OR (tax_amount = 0 AND tax_rate IS NULL));

COMMENT ON COLUMN bill_lines.tipo_factor IS
  'tasa | cuota | exento, as CFDI 4.0 names them; no_objeto: an act outside the object of VAT; unstated: a line captured by hand with no tax and no regime stated (#1511). A 0 % act, an exempt one and a not-subject one all carry zero tax, and the DIOT declares each in its own field.';
