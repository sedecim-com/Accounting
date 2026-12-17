-- ============================================================
-- 384 · A RETURN CAN SAY IT GIVES NO PROFIT COEFFICIENT (decision review #1507)
--
-- LISR art. 14 fr. I takes the profit coefficient of the «último ejercicio de
-- doce meses por el que se hubiera o debió haberse presentado declaración»,
-- and an older one only «Cuando en el último ejercicio de doce meses no
-- resulte coeficiente de utilidad» (a year with a tax loss), never more than
-- five years older. The provisional ISR paper took the latest coefficient
-- captured, so a 2025 coefficient served the April 2027 payment although the
-- 2026 return was due on 31 March 2027. It now blocks on that
-- (ISR-WP-COEFFICIENT-STALE), unless each return in between is captured as
-- giving none: that capture is this table.
--
-- One row per capture, keyed by the return's fiscal year, with the return as
-- its source, as 166 keeps the coefficient: append-only, enforced by a
-- trigger. A return whose capture here is recorded after its latest
-- coefficient capture gives none; a coefficient recorded after it (an
-- amendment) is in force again. Its own table, as 379's, because the CHECK on
-- `kind` of income_tax_annual_inputs names two kinds and widening it is not an
-- additive change; and a coefficient of 0.0000 is a coefficient, not none.
--
-- WHAT IT DOES TO EXISTING DATA: nothing. A new table, empty.
-- ============================================================

CREATE TABLE income_tax_returns_without_coefficient (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    source_fiscal_year INTEGER NOT NULL CHECK (source_fiscal_year BETWEEN 2000 AND 2200),
    source_filed_on DATE NOT NULL,
    source_document TEXT NOT NULL CHECK (btrim(source_document) <> ''),
    recorded_by UUID REFERENCES users(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT income_tax_return_without_coefficient_filed_after_its_year
        CHECK (source_filed_on > make_date(source_fiscal_year, 12, 31))
);

CREATE INDEX idx_income_tax_returns_without_coefficient_by_year
    ON income_tax_returns_without_coefficient (entity_id, source_fiscal_year DESC, seq DESC);

CREATE OR REPLACE FUNCTION public.income_tax_returns_without_coefficient_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'income_tax_returns_without_coefficient is append-only: % refused. A correction is a new capture; a provisional payment already filed has to keep explaining itself.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER income_tax_returns_without_coefficient_append_only
  BEFORE UPDATE OR DELETE ON public.income_tax_returns_without_coefficient
  FOR EACH ROW
  EXECUTE FUNCTION public.income_tax_returns_without_coefficient_append_only();

-- A TRUNCATE fires no row trigger, so it gets its own statement-level one, as 166 does.
CREATE TRIGGER income_tax_returns_without_coefficient_no_truncate
  BEFORE TRUNCATE ON public.income_tax_returns_without_coefficient
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.income_tax_returns_without_coefficient_append_only();

COMMENT ON TABLE income_tax_returns_without_coefficient IS
  'Annual returns of a legal entity that gave no profit coefficient (LISR art. 14 fr. I, fourth paragraph: a year with a tax loss), one row per capture. The provisional ISR passes over such a return to the last one with a coefficient; any other return older than the last filed or due blocks the paper (ISR-WP-COEFFICIENT-STALE). Append-only (trigger).';
COMMENT ON COLUMN income_tax_returns_without_coefficient.source_filed_on IS
  'When that return was filed. Like any capture of a return, it witnesses that the return was filed.';
