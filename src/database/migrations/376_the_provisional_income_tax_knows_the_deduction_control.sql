-- ============================================================
-- 376 · THE PROVISIONAL INCOME TAX KNOWS THE DEDUCTION CONTROL (#1486)
--
-- The LISR reform of DOF 13-11-2026, in force on 1 January 2027 (Transitorio
-- Único), changes the monthly provisional ISR of a legal entity whose
-- accumulable income passes 50 million pesos:
--
--   · Artículo Segundo, fracción I of the decree, for the payments of fiscal
--     year 2027 only: the art. 14 fr. I profit coefficient is multiplied by
--     1.0658 when the authorized deductions of the last annual return FILED
--     are at most 0.9667 × its accumulable income, and by 2.6162 otherwise;
--     pending losses reduce at most 0.5000 × the provisional profit after
--     that coefficient.
--   · Art. 78-D, permanent: pending losses reduce at most 0.5000 × the
--     provisional profit when the previous year's accumulable income passed
--     50 million pesos.
--   · Art. 78-E lists who is out of both (the panel key
--     isr_deduction_control_exclusion, not a row here).
--
-- THE TWO FIGURES OF THE RETURN the test needs, its accumulable income and
-- its authorized deductions, are captured as the coefficient is: one row per
-- capture, keyed by the return's fiscal year, with the return as its source,
-- append-only. They go to a table of their own because the CHECK on `kind`
-- of income_tax_annual_inputs (166) names two kinds, and widening it means
-- dropping and re-adding a constraint, which is not an additive change. The
-- columns are 166's, without updated_through: a total of the return is not
-- updated by INPC.
--
-- THE LAW goes to legal_parameters as dated rows, each with the article it
-- reads. A factor or a share of 1.0000 is the law before the reform (art. 14
-- alone), so the readers never meet a gap on an earlier payment; the two
-- coefficient factors go back to 1.0000 on 2028-01-01, because the decree
-- speaks only of fiscal year 2027. The threshold and the 0.9667 test have no
-- earlier value: their reader is registered with readFrom 2027-01-01, the
-- first day anything reads them, so doctor does not ask for them before.
-- No row is NULL.
-- ============================================================

CREATE TABLE income_tax_annual_return_totals (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    kind VARCHAR(30) NOT NULL CHECK (kind IN ('accumulable_income', 'authorized_deductions')),
    value DECIMAL(19,4) NOT NULL CHECK (value >= 0),
    source_fiscal_year INTEGER NOT NULL CHECK (source_fiscal_year BETWEEN 2000 AND 2200),
    source_filed_on DATE NOT NULL,
    source_document TEXT NOT NULL CHECK (btrim(source_document) <> ''),
    recorded_by UUID REFERENCES users(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT income_tax_return_total_filed_after_its_year
        CHECK (source_filed_on > make_date(source_fiscal_year, 12, 31))
);

CREATE INDEX idx_income_tax_annual_return_totals_in_force
    ON income_tax_annual_return_totals (entity_id, kind, source_fiscal_year DESC, seq DESC);

CREATE OR REPLACE FUNCTION public.income_tax_annual_return_totals_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'income_tax_annual_return_totals is append-only: % refused. A correction is a new row; a provisional payment already filed has to keep explaining itself.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER income_tax_annual_return_totals_append_only
  BEFORE UPDATE OR DELETE ON public.income_tax_annual_return_totals
  FOR EACH ROW
  EXECUTE FUNCTION public.income_tax_annual_return_totals_append_only();

-- A TRUNCATE fires no row trigger, so it gets its own statement-level one, as 166 does.
CREATE TRIGGER income_tax_annual_return_totals_no_truncate
  BEFORE TRUNCATE ON public.income_tax_annual_return_totals
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.income_tax_annual_return_totals_append_only();

COMMENT ON TABLE income_tax_annual_return_totals IS
  'Totals of a legal entity''s annual return (accumulable income, authorized deductions) that the provisional ISR reads for the deduction control of the LISR reform of DOF 13-11-2026 (Artículo Segundo fr. I, art. 78-D). One row per capture, keyed by the return; append-only (trigger): the figure in force for (entity_id, kind, source_fiscal_year) is the highest seq.';
COMMENT ON COLUMN income_tax_annual_return_totals.source_filed_on IS
  'When that return was filed. The 2027 test reads the last return filed by the payment''s due date, never one only due.';

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'income_tax.provisional_2027.coefficient_factor.within_share', '2014-01-01', '1.0000', 'factor',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 14 fr. I alone: the profit coefficient is applied as the annual return gives it. Current LISR, DOF 11-12-2013, in force since 2014-01-01.'),
  ('MX', 'income_tax.provisional_2027.coefficient_factor.within_share', '2027-01-01', '1.0658', 'factor',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'Decree of DOF 13-11-2026, Artículo Segundo fr. I a) i.: payments of fiscal year 2027 of a legal entity above 50 million pesos whose authorized deductions are at most 0.9667 × its accumulable income multiply the art. 14 fr. I coefficient by 1.0658.'),
  ('MX', 'income_tax.provisional_2027.coefficient_factor.within_share', '2028-01-01', '1.0000', 'factor',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'The decree of DOF 13-11-2026, Artículo Segundo fr. I, speaks only of the payments of fiscal year 2027: from 2028 art. 14 fr. I applies alone.'),
  ('MX', 'income_tax.provisional_2027.coefficient_factor.above_share', '2014-01-01', '1.0000', 'factor',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 14 fr. I alone: the profit coefficient is applied as the annual return gives it. Current LISR, DOF 11-12-2013, in force since 2014-01-01.'),
  ('MX', 'income_tax.provisional_2027.coefficient_factor.above_share', '2027-01-01', '2.6162', 'factor',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'Decree of DOF 13-11-2026, Artículo Segundo fr. I a) ii.: payments of fiscal year 2027 of a legal entity above 50 million pesos whose authorized deductions exceed 0.9667 × its accumulable income multiply the art. 14 fr. I coefficient by 2.6162.'),
  ('MX', 'income_tax.provisional_2027.coefficient_factor.above_share', '2028-01-01', '1.0000', 'factor',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'The decree of DOF 13-11-2026, Artículo Segundo fr. I, speaks only of the payments of fiscal year 2027: from 2028 art. 14 fr. I applies alone.'),
  ('MX', 'income_tax.provisional_2027.deduction_test_share', '2027-01-01', '0.9667', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'Decree of DOF 13-11-2026, Artículo Segundo fr. I a): the authorized deductions of the last annual return filed are compared with its accumulable income times 0.9667. Read only while the coefficient factors differ from 1.0000.'),
  ('MX', 'income_tax.deduction_control.loss_share_of_profit', '2014-01-01', '1.0000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 14 fr. II c) alone: pending losses reduce the provisional profit up to all of it. Current LISR, DOF 11-12-2013, in force since 2014-01-01.'),
  ('MX', 'income_tax.deduction_control.loss_share_of_profit', '2027-01-01', '0.5000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 78-D (DOF 13-11-2026) and the decree''s Artículo Segundo fr. I b): pending losses reduce at most the provisional profit of art. 14 fr. II a) and b) times 0.5000.'),
  ('MX', 'income_tax.deduction_control.income_threshold', '2027-01-01', '50000000.00', 'MXN',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR arts. 78-A and 78-D (DOF 13-11-2026) and the decree''s Artículo Segundo fr. I: accumulable income of Title II above 50 million pesos.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
