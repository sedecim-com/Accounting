-- ============================================================
-- 440 · THE PENDING TAX LOSSES ARE KEPT BY YEAR OF ORIGIN (#1388 · MNE-001-921)
--
-- LISR art. 57: «La pérdida fiscal ocurrida en un ejercicio podrá disminuirse
-- de la utilidad fiscal de los diez ejercicios siguientes hasta agotarla.»
-- (Cámara de Diputados, «Última Reforma DOF 13-11-2026»,
-- https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, read 2026-12-29.)
-- Each loss lapses on its own date and is updated by the INPC on its own, so
-- one figure for all of them, which is what 166 keeps, cannot say which part
-- of it is still alive. This table keeps each year's.
--
-- ONE ROW PER CAPTURE, KEYED BY THE RETURN AND THE YEAR OF THE LOSS: the
-- amount in force for (entity_id, source_fiscal_year, loss_year) is the
-- highest seq. A correction, or an amended return, is a new row; a loss used
-- up is a row of 0. The triggers refuse UPDATE, DELETE and TRUNCATE for
-- everyone, because a payment filed with a figure has to keep explaining itself.
--
-- WHAT IS NOT REFUSED HERE. A loss past its ten years can be captured: the
-- return may still list it, and the papers leave it out by name.
--
-- Its own table: the CHECKs of income_tax_annual_inputs (166) name one figure
-- per return, and adding a year to its key is not additive. The single figure
-- stays, and rules when its return has no row here.
--
-- Only entity_id, like 166: rls-policies.sql derives the tenant through
-- legal_entities, and scope.ts bounds it by entity.
--
-- WHAT IT DOES TO EXISTING DATA: nothing. A new table, empty; no figure of 166
-- is converted, because it does not say the year of each peso.
-- ============================================================

CREATE TABLE income_tax_pending_losses (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    source_fiscal_year INTEGER NOT NULL CHECK (source_fiscal_year BETWEEN 2000 AND 2200),
    loss_year INTEGER NOT NULL CHECK (loss_year BETWEEN 2000 AND 2200),
    amount DECIMAL(19,4) NOT NULL CHECK (amount >= 0),
    updated_through DATE NOT NULL,
    source_filed_on DATE NOT NULL,
    source_document TEXT NOT NULL CHECK (btrim(source_document) <> ''),
    recorded_by UUID REFERENCES users(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT income_tax_pending_loss_not_after_its_return CHECK (loss_year <= source_fiscal_year),
    CONSTRAINT income_tax_pending_loss_return_filed_after_its_year
        CHECK (source_filed_on > make_date(source_fiscal_year, 12, 31)),
    CONSTRAINT income_tax_pending_loss_update_month
        CHECK (extract(day FROM updated_through) = 1 AND updated_through >= make_date(loss_year, 1, 1))
);

CREATE INDEX idx_income_tax_pending_losses_in_force
    ON income_tax_pending_losses (entity_id, source_fiscal_year DESC, loss_year, seq DESC);

CREATE OR REPLACE FUNCTION public.income_tax_pending_losses_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'income_tax_pending_losses is append-only: % refused. A correction is a new capture; the payment and the return filed with a figure have to keep explaining themselves.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER income_tax_pending_losses_append_only
  BEFORE UPDATE OR DELETE ON public.income_tax_pending_losses
  FOR EACH ROW
  EXECUTE FUNCTION public.income_tax_pending_losses_append_only();

-- A TRUNCATE fires no row trigger, so it gets its own statement-level one, as 166 does.
CREATE TRIGGER income_tax_pending_losses_no_truncate
  BEFORE TRUNCATE ON public.income_tax_pending_losses
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.income_tax_pending_losses_append_only();

COMMENT ON TABLE income_tax_pending_losses IS
  'Tax losses pending amortization of a legal entity by year of origin (LISR art. 57), read off an annual return, one row per capture. Append-only (trigger): the amount in force for (entity_id, source_fiscal_year, loss_year) is the highest seq, and a loss used up is a row of 0.';
COMMENT ON COLUMN income_tax_pending_losses.source_fiscal_year IS
  'The fiscal year of the annual return the amount was read from.';
COMMENT ON COLUMN income_tax_pending_losses.loss_year IS
  'The fiscal year the loss occurred in. It can be applied through loss_year + 10.';
COMMENT ON COLUMN income_tax_pending_losses.updated_through IS
  'The first day of the INPC month the amount is already updated through (LISR art. 57).';
COMMENT ON COLUMN income_tax_pending_losses.source_document IS
  'The annual return as the accountant identifies it (operation number). Required: an amount without its return cannot be audited.';
