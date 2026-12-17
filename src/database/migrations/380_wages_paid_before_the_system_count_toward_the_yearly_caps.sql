-- ============================================================
-- 380 · WAGES PAID BEFORE THE SYSTEM COUNT TOWARD THE YEARLY CAPS
--       (decision review #1515)
--
-- The yearly caps of US payroll are per worker and calendar year of the
-- wages PAID by the employer. IRS Pub 15 (2026), §9: «The wage base limit is
-- the maximum wage subject to the tax for the year»; Additional Medicare is
-- withheld «from wages you pay to an employee in excess of $200,000 in a
-- calendar year»; FUTA «applies to the first $7,000 you pay to each employee
-- as wages during the year». The year-to-date readers
-- (src/services/payroll/tax-engine/ytd-service.ts) summed only the paychecks
-- of runs calculated here, so an employer that adopts the system in the
-- middle of a year taxed again, from zero, wages it had already paid and
-- taxed: 7,000.00 of FUTA wages paid before adoption and 2,000.00 in the
-- first run here gave 12.00 of FUTA instead of 0.00.
--
-- THIS TABLE HOLDS THOSE WAGES, one row per capture: the worker, the year,
-- the base and the wages of the year paid before the system that were
-- subject to it (uncapped, as paychecks.taxable_wages_* hold them), with the
-- document it comes from and the reason. The bases are the ones the readers
-- cap: social_security (the wage base), medicare (the Additional Medicare
-- threshold), futa (the FUTA wage base) and suta, which names its state
-- because each state has its own base. Both readers add the row in force.
--
--   · A CORRECTION IS A NEW ROW. The figure in force for (employee, year,
--     base, state) is the highest seq; the earlier row stays and keeps
--     explaining the paychecks calculated with it. The service writes INSERT
--     only, and a trigger refuses UPDATE, DELETE and TRUNCATE (as 379): the
--     table is in the append_only arrays of rls-policies.sql and
--     provision-roles.sql, so the application role is granted INSERT only.
--   · NOT A PREDECESSOR'S WAGES. A successor employer's count of what the
--     predecessor paid is MNE-001-1119 (Form 940 line 4 and its base); these
--     are wages this same employer paid before it used the system.
--   · NO FORM CARRIES THEM YET. The W-2 and Form 940 of a year with a row
--     here are refused by key, naming the worker: the row holds the capped
--     bases, not box 1, the tax withheld or the quarter each wage was paid.
--
-- New table, no data: nothing is backfilled and no paycheck is touched.
--
-- CONTRACT: schema, additive (one new table). RLS: it carries entity_id and
-- no tenant_id, so rls-policies.sql's loop gives it the tenant_isolation
-- policy through legal_entities (as 352 and 379).
-- ============================================================

CREATE TABLE payroll_opening_ytd (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    employee_id UUID NOT NULL REFERENCES employees(id),
    calendar_year INTEGER NOT NULL CHECK (calendar_year BETWEEN 2000 AND 2200),
    base VARCHAR(20) NOT NULL CHECK (base IN ('social_security', 'medicare', 'futa', 'suta')),
    state VARCHAR(2),
    wages DECIMAL(14,2) NOT NULL CHECK (wages >= 0),
    source TEXT NOT NULL CHECK (btrim(source) <> ''),
    reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
    recorded_by UUID REFERENCES users(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT payroll_opening_ytd_suta_names_its_state
        CHECK ((base = 'suta') = (state IS NOT NULL)),
    CONSTRAINT payroll_opening_ytd_state_shape
        CHECK (state IS NULL OR state ~ '^[A-Z]{2}$')
);

CREATE INDEX idx_payroll_opening_ytd_in_force
    ON payroll_opening_ytd (employee_id, calendar_year, base, state, seq DESC);

CREATE OR REPLACE FUNCTION public.payroll_opening_ytd_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'payroll_opening_ytd is append-only: % refused. A correction is a new row; the paychecks calculated with the earlier figure have to keep explaining themselves.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER payroll_opening_ytd_append_only
  BEFORE UPDATE OR DELETE ON public.payroll_opening_ytd
  FOR EACH ROW
  EXECUTE FUNCTION public.payroll_opening_ytd_append_only();

-- A TRUNCATE fires no row trigger, so it gets its own statement-level one, as 166 does.
CREATE TRIGGER payroll_opening_ytd_no_truncate
  BEFORE TRUNCATE ON public.payroll_opening_ytd
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.payroll_opening_ytd_append_only();

COMMENT ON TABLE payroll_opening_ytd IS
  'Wages a US employer paid a worker in a calendar year before it ran payroll in this system, per base (social_security, medicare, futa, suta by state), uncapped. The year-to-date readers add the row in force (highest seq per employee, year, base and state) to the paychecks, so the yearly caps count them (IRS Pub 15 §9; decision review #1515). Append-only (trigger): a correction is a new row. The W-2 and Form 940 of a year with a row are refused until they carry them.';
COMMENT ON COLUMN payroll_opening_ytd.wages IS
  'The wages of the year paid before the system that were subject to the base, uncapped, as paychecks.taxable_wages_fica or taxable_wages_futa hold them.';
COMMENT ON COLUMN payroll_opening_ytd.state IS
  'The state whose unemployment base the suta wages count toward; NULL for every other base.';
COMMENT ON COLUMN payroll_opening_ytd.source IS
  'The document the figure comes from, as the accountant identifies it: the previous payroll provider''s year-to-date register, the Forms 941 filed.';
