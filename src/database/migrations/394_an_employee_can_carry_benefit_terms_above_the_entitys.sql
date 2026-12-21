-- ============================================================
-- 394 · AN EMPLOYEE CAN CARRY BENEFIT TERMS ABOVE THE ENTITY'S
--       (decision review #1502, setting employee_benefit_terms)
--
-- LFT art. 87: an annual aguinaldo «equivalente a quince días de salario, por
-- lo menos»; art. 80: a premium «no menor de veinticinco por ciento» over the
-- vacation wage; art. 25 fr. IX: the written contract carries «otras
-- condiciones de trabajo, tales como días de descanso, vacaciones y demás que
-- convengan el trabajador y el patrón». The panel answered the aguinaldo days
-- and the premium per entity only (dias_aguinaldo, prima_vacacional_pct), so
-- a contract that grants one worker more had nowhere to live: the settlement
-- and the monthly accrual computed that worker at the entity's figure.
--
-- THIS TABLE HOLDS EACH WORKER'S TERMS, DATED. One row per declaration:
--   · `inherit_entity` (the default, and what a worker with no row has): the
--     entity's panel answers rule. A row with it ends an earlier override
--     from its date.
--   · `employee_override`: the worker's own aguinaldo days, vacation premium
--     (a fraction, 0.30 = 30 %, as the panel's prima_vacacional_pct) and
--     vacation days over the entity's schedule. A figure left NULL is the
--     entity's; at least one is given.
-- Each row says the document it comes from (`source`: the contract, its
-- addendum) and the day it rules from (`effective_from`). The row in force
-- on a date is the one with the latest effective_from on or before it, the
-- highest seq among equal dates.
--
--   · THE LEGAL FLOOR IS NOT A CHECK HERE. It is dated law (legal_parameters,
--     aguinaldo.minimum_days and vacation_premium.minimum_rate) and the
--     service checks every figure against it with exigirPisoLegal, on the
--     row's date when it is written and on the date of the fact when the
--     settlement or the accrual reads it.
--   · A CORRECTION IS A NEW ROW. The accruals already posted were computed
--     with the row in force then, and that row has to keep explaining them.
--     The service writes INSERT only, and a trigger refuses UPDATE, DELETE
--     and TRUNCATE (as 385): the table is in the append_only arrays of
--     rls-policies.sql and provision-roles.sql, so the application role is
--     granted SELECT and INSERT only.
--   · THE WORKER BELONGS TO THE ROW'S ENTITY in the schema: a composite
--     foreign key over employees (id, entity_id), as 079's schedule.
--
-- New table, no data: nothing is backfilled, and every worker inherits the
-- entity's answers as before.
--
-- CONTRACT: schema, additive (one new table). RLS: it carries entity_id and
-- no tenant_id, so rls-policies.sql's loop gives it the tenant_isolation
-- policy through legal_entities (as 385).
-- ============================================================

CREATE TABLE employee_benefit_terms (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    employee_id UUID NOT NULL,
    effective_from DATE NOT NULL,
    terms VARCHAR(20) NOT NULL CHECK (terms IN ('inherit_entity', 'employee_override')),
    aguinaldo_days INTEGER CHECK (aguinaldo_days IS NULL OR aguinaldo_days >= 0),
    vacation_premium_rate DECIMAL(6,4)
        CHECK (vacation_premium_rate IS NULL OR (vacation_premium_rate >= 0 AND vacation_premium_rate <= 1)),
    extra_vacation_days INTEGER CHECK (extra_vacation_days IS NULL OR extra_vacation_days >= 0),
    source TEXT NOT NULL CHECK (btrim(source) <> ''),
    recorded_by UUID REFERENCES users(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT employee_benefit_terms_override_names_a_figure CHECK (
        (terms = 'employee_override')
        = (aguinaldo_days IS NOT NULL OR vacation_premium_rate IS NOT NULL OR extra_vacation_days IS NOT NULL)
    ),
    CONSTRAINT fk_employee_benefit_terms_employee_entity
        FOREIGN KEY (employee_id, entity_id)
        REFERENCES employees (id, entity_id)
);

CREATE INDEX idx_employee_benefit_terms_in_force
    ON employee_benefit_terms (employee_id, effective_from DESC, seq DESC);

CREATE OR REPLACE FUNCTION public.employee_benefit_terms_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'employee_benefit_terms is append-only: % refused. A change is a new row with its date; the accruals computed with the earlier terms have to keep explaining themselves.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER employee_benefit_terms_append_only
  BEFORE UPDATE OR DELETE ON public.employee_benefit_terms
  FOR EACH ROW
  EXECUTE FUNCTION public.employee_benefit_terms_append_only();

-- A TRUNCATE fires no row trigger, so it gets its own statement-level one, as 166 does.
CREATE TRIGGER employee_benefit_terms_no_truncate
  BEFORE TRUNCATE ON public.employee_benefit_terms
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.employee_benefit_terms_append_only();

COMMENT ON TABLE employee_benefit_terms IS
  'A worker''s own benefit terms, dated (setting employee_benefit_terms, decision review #1502): inherit_entity (the default) or employee_override with aguinaldo days, vacation premium and extra vacation days, each NULL figure being the entity''s. The row in force on a date is the latest effective_from on or before it, the highest seq among equal dates. The settlement and the monthly accrual read it, and the LFT floor (arts. 87 and 80) is checked on the figure they use. Append-only (trigger): a change is a new row.';
COMMENT ON COLUMN employee_benefit_terms.vacation_premium_rate IS
  'A fraction, as the panel''s prima_vacacional_pct: 0.30 is 30 %. NULL is the entity''s.';
COMMENT ON COLUMN employee_benefit_terms.extra_vacation_days IS
  'Vacation days a year over the entity''s vacation_days_schedule (LFT art. 76 by default). NULL is none.';
COMMENT ON COLUMN employee_benefit_terms.source IS
  'The document the terms come from, as the accountant identifies it: the individual contract, its addendum, the collective agreement clause.';
