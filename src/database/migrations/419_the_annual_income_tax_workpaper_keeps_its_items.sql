-- ============================================================
-- 419 · THE ANNUAL INCOME TAX WORKPAPER KEEPS ITS ITEMS (#1422 · MNE-001-850)
--
-- LISR art. 9: a legal entity takes its accumulable income less its
-- authorized deductions less the PTU paid in the year (the utilidad fiscal),
-- less the pending tax losses (the resultado fiscal), and pays 30 % on it.
-- The ledger gives the accounting result; what separates the two are items
-- the ledger does not hold as such: the non-deductibles of art. 28 (and the
-- exempt pay of its fr. XXX, which the PTU base takes off again), tax versus
-- book depreciation (arts. 31 to 35), the annual inflation adjustment (arts.
-- 44 to 46), the cost of goods sold of art. 39, advances accumulated when
-- collected (art. 17 fr. I), and the PTU paid. The accountant captures each
-- one with its source until the paper reads the engine that computes it (the
-- schedules of MNE-001-917 and MNE-001-920, the inventory of MNE-001-884).
--
-- ONE ROW PER CAPTURE, KEYED BY THE ENTITY'S FISCAL YEAR AND THE ITEM'S KIND,
-- as 166 keeps the figures of a return: the item in force for (entity_id,
-- fiscal_year, kind) is the highest seq. A correction is a new row; the
-- triggers refuse UPDATE, DELETE and TRUNCATE for everyone, because the paper
-- a return was filed from has to keep explaining itself.
--
-- THE AMOUNT IS NEVER NEGATIVE. Each kind says in the code which side it
-- moves and in which direction (src/services/fiscal/annual-income-tax.ts),
-- so book and tax depreciation are two kinds, not one signed difference: a
-- signed figure typed with the wrong sign moves the tax the other way.
--
-- Its own table: the CHECK on `kind` of income_tax_annual_inputs (166) names
-- the two figures of a filed return, and widening it is not additive. The
-- pending losses are not here: the paper reads the capture 166 already keeps
-- (`annual figure record --kind pending_tax_losses`).
--
-- Only entity_id, like 166: rls-policies.sql derives the tenant through
-- legal_entities, and scope.ts bounds it by entity.
--
-- WHAT IT DOES TO EXISTING DATA: nothing. A new table, empty.
-- ============================================================

CREATE TABLE income_tax_annual_workpaper_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    fiscal_year INTEGER NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2200),
    kind VARCHAR(40) NOT NULL CHECK (kind IN (
        'inflation_adjustment_accumulable', 'advances_collected', 'advances_accumulated_before',
        'non_accumulable_income', 'non_deductible_expenses', 'non_deductible_exempt_pay',
        'book_depreciation', 'tax_depreciation', 'inflation_adjustment_deductible',
        'book_cost_of_sales', 'tax_cost_of_sales', 'credit_loss_allowance', 'bad_debt_deduction',
        'ptu_paid')),
    amount DECIMAL(19,4) NOT NULL CHECK (amount >= 0),
    source_document TEXT NOT NULL CHECK (btrim(source_document) <> ''),
    recorded_by UUID REFERENCES users(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_income_tax_annual_workpaper_items_in_force
    ON income_tax_annual_workpaper_items (entity_id, fiscal_year, kind, seq DESC);

CREATE OR REPLACE FUNCTION public.income_tax_annual_workpaper_items_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'income_tax_annual_workpaper_items is append-only: % refused. A correction is a new capture; the annual return filed from the paper has to keep explaining itself.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER income_tax_annual_workpaper_items_append_only
  BEFORE UPDATE OR DELETE ON public.income_tax_annual_workpaper_items
  FOR EACH ROW
  EXECUTE FUNCTION public.income_tax_annual_workpaper_items_append_only();

-- A TRUNCATE fires no row trigger, so it gets its own statement-level one, as 166 does.
CREATE TRIGGER income_tax_annual_workpaper_items_no_truncate
  BEFORE TRUNCATE ON public.income_tax_annual_workpaper_items
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.income_tax_annual_workpaper_items_append_only();

COMMENT ON TABLE income_tax_annual_workpaper_items IS
  'Items of the annual ISR workpaper of a legal entity (LISR art. 9) that reconcile the accounting result with the taxable income, and the PTU paid, each captured with its source. Append-only (trigger): the item in force for (entity_id, fiscal_year, kind) is the highest seq.';
COMMENT ON COLUMN income_tax_annual_workpaper_items.fiscal_year IS
  'The fiscal year whose workpaper the item belongs to.';
COMMENT ON COLUMN income_tax_annual_workpaper_items.source_document IS
  'Where the accountant read the item (a schedule, a ledger listing, a payroll report). Required: an item without its source cannot be audited.';
