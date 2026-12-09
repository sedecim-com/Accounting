-- ============================================================
-- 352 · A WORK-RISK PREMIUM IS THE EMPLOYER REGISTRATION'S, WITH ITS VIGENCY
--       (#1076, MNE-001-927)
--
-- Until this migration the employer quota of «riesgos de trabajo» took the
-- MEAN premium of the class of each EMPLOYEE (`employees.riesgo_puesto`) and,
-- with no class, class I in silence. The law charges the premium of the
-- EMPLOYER: a firm starts on the mean of its class (LSS art. 73; RACERF art.
-- 24) and from then on revises it each year (LSS art. 74), and the premium so
-- found «tendrá vigencia desde el primero de marzo del año siguiente a aquel en
-- que concluyó el periodo computado y hasta el día último de febrero del año
-- subsecuente» (RACERF art. 32 fr. III); an IMSS rectification takes effect
-- on the same 1 March (fr. VI). Nothing held that premium. This table does,
-- one row per premium of the entity's registration with its window and the
-- document it comes from, and the pay run reads, for each contribution day,
-- the row in force that day (MNE-001-927).
--
--   · ONE REGISTRATION PER ENTITY (legal_entities.imss_registro_patronal,
--     written by `entity edit --imss-registration`, MNE-001-278). The row
--     carries the registration it was loaded for, so a new number does not
--     inherit the old number's premium: its run is refused until its own
--     premium is loaded. Several registrations per entity are out of scope.
--   · THE WINDOW IS STORED, not inferred: a determination and a rectification
--     run 1 March to the last day of the next February (RACERF art. 32 fr.
--     III and VI), checked below; the mean premium of a new registration runs
--     from its date until the February after its first full calendar year
--     (fr. IV), and a firm of fewer than ten workers that stays on the mean
--     (LSS art. 72, last paragraph) loads it again each March. Every window
--     ends on a last day of February. Nothing extends a window by itself: a
--     day outside every row refuses the run (no default premium).
--   · A CORRECTION IS A NEW ROW. Where two rows cover a day, the one recorded
--     last (highest seq) is in force; the earlier one stays and keeps
--     explaining the paychecks calculated with it. The service writes INSERT
--     only. No append-only trigger: the e0-3 criterion would then require the
--     table in the append_only arrays of rls-policies.sql and
--     provision-roles.sql, a critical path this migration does not touch.
--   · THE PREMIUM IS IN PER CENT WITH FIVE DECIMALS, as the law and the
--     IMSS's determination state it (1.50000), within the minimum and maximum
--     of LSS art. 74 (0.5 % and 15 %), which the five class means also meet.
--     A class-mean row names its class; its premium is the law's table
--     (`tax_parameters` imss_employer.riesgo_trabajo_clase_N, corrected by
--     349), written by the service, never typed.
--
-- New table, no data: nothing is backfilled. An entity with Mexican payroll
-- has no row until a person loads one, so its next `pay-run calculate` is
-- refused by key, naming the registration, the first day without a premium
-- and the command that loads it. Paychecks already calculated are not touched.
--
-- CONTRACT: schema, additive (one new table). RLS: it carries entity_id and no
-- tenant_id, so rls-policies.sql's loop gives it the tenant_isolation policy
-- through legal_entities and its grants block grants it to the app role, with
-- no edit of that file (as 337).
-- ============================================================

CREATE TABLE imss_risk_premiums (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    employer_registration VARCHAR(20) NOT NULL,
    kind VARCHAR(30) NOT NULL
        CHECK (kind IN ('class_mean', 'annual_determination', 'imss_rectification')),
    risk_class SMALLINT CHECK (risk_class BETWEEN 1 AND 5),
    premium_percent DECIMAL(7,5) NOT NULL,
    effective_from DATE NOT NULL,
    effective_to DATE NOT NULL,
    source TEXT NOT NULL,
    recorded_by UUID REFERENCES users(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT imss_risk_premium_registration_shape
        CHECK (employer_registration ~ '^[A-Z0-9]{11}$'),
    CONSTRAINT imss_risk_premium_within_the_law
        CHECK (premium_percent BETWEEN 0.50000 AND 15.00000),
    CONSTRAINT imss_risk_premium_class_mean_names_its_class
        CHECK ((kind = 'class_mean') = (risk_class IS NOT NULL)),
    CONSTRAINT imss_risk_premium_window_in_order
        CHECK (effective_to >= effective_from),
    CONSTRAINT imss_risk_premium_window_ends_in_february
        CHECK (extract(month FROM effective_to + 1) = 3 AND extract(day FROM effective_to + 1) = 1),
    CONSTRAINT imss_risk_premium_yearly_window_is_march_to_february
        CHECK (kind = 'class_mean'
               OR (extract(month FROM effective_from) = 3 AND extract(day FROM effective_from) = 1
                   AND effective_to = (effective_from + interval '1 year' - interval '1 day')::date)),
    CONSTRAINT imss_risk_premium_source_not_blank
        CHECK (btrim(source) <> '')
);

CREATE INDEX idx_imss_risk_premiums_window
    ON imss_risk_premiums (entity_id, employer_registration, effective_from, effective_to);

COMMENT ON TABLE imss_risk_premiums IS
  'The work-risk premium («prima de riesgos de trabajo») of the entity''s IMSS employer registration, one row per premium with its window (LSS arts. 72-74; RACERF arts. 24 and 32). The pay run takes, for each contribution day, the row covering it with the highest seq; a day no row covers refuses the run (MNE-001-927). Rows are inserted, never updated: a correction is a new row.';
COMMENT ON COLUMN imss_risk_premiums.employer_registration IS
  'The legal_entities.imss_registro_patronal the premium was loaded for; a row of another number is not read.';
COMMENT ON COLUMN imss_risk_premiums.kind IS
  'class_mean: the mean of the class on registering or changing activity (LSS art. 73; RACERF art. 24), or kept by a firm of fewer than ten workers (LSS art. 72). annual_determination: the employer''s yearly determination (LSS art. 74; RACERF art. 32 fr. V). imss_rectification: the IMSS''s rectification or determination by resolution (RACERF arts. 32 fr. VI and 33).';
COMMENT ON COLUMN imss_risk_premiums.premium_percent IS
  'The premium in per cent of the SBC, five decimals (1.50000 = 1.5 %), between 0.5 and 15 (LSS art. 74).';
COMMENT ON COLUMN imss_risk_premiums.effective_to IS
  'The last day the premium is in force: always a last day of February (RACERF art. 32 fr. III).';
COMMENT ON COLUMN imss_risk_premiums.source IS
  'The document the premium comes from, as the accountant identifies it: the annual determination filed, or the IMSS resolution and its folio.';
