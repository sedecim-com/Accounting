-- ============================================================
-- 395 · A FISCAL YEAR KEEPS ITS SIGNED CLOSE ATTESTATIONS (MNE-001-869, #1068)
--
-- The seal of a fiscal year swept its result and nobody had stated the three
-- judgements the annual statements rest on: that the entity goes on as a
-- going concern uncertainties (NIF A-2), which events after the close adjust or are only
-- disclosed (NIF B-13), and whether the economic environment is inflationary
-- (NIF B-10, «en cada cierre anual se documenta la verificación del entorno»).
-- The system evaluates none of them; a person does, and signs.
--
-- One row per signature: who signed, when, the text signed and the norm it
-- answers. Append-only, enforced by a trigger, as 389: a signature is not
-- corrected, a newer one is signed beside it and the seal reads that each
-- kind has one. `closing attestation record` writes it; no agent tool can reach it (the
-- module is on the fence of criterion E5.1).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. A new table, empty.
-- ============================================================

CREATE TABLE year_close_attestations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    fiscal_year_id UUID NOT NULL REFERENCES fiscal_years(id),
    kind TEXT NOT NULL CHECK (kind IN ('going_concern', 'subsequent_events', 'inflationary_environment')),
    statement TEXT NOT NULL CHECK (btrim(statement) <> ''),
    source TEXT NOT NULL CHECK (btrim(source) <> ''),
    signed_by UUID NOT NULL REFERENCES users(id),
    signed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_year_close_attestations_by_year
    ON year_close_attestations (entity_id, fiscal_year_id, kind, seq DESC);

CREATE OR REPLACE FUNCTION public.year_close_attestations_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    'year_close_attestations is append-only: % refused. A signature is not corrected: sign a new one beside it.',
    TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER year_close_attestations_append_only
  BEFORE UPDATE OR DELETE ON public.year_close_attestations
  FOR EACH ROW
  EXECUTE FUNCTION public.year_close_attestations_append_only();

-- A TRUNCATE fires no row trigger, so it gets its own statement-level one, as 166 does.
CREATE TRIGGER year_close_attestations_no_truncate
  BEFORE TRUNCATE ON public.year_close_attestations
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.year_close_attestations_append_only();

COMMENT ON TABLE year_close_attestations IS
  'The attestations a person signs before a fiscal year is sealed: going concern uncertainties (NIF A-2), subsequent events (NIF B-13) and the inflationary environment (NIF B-10), one row per signature. The seal of the year (box year-attestations-signed of the close checklist) asks for one of each kind, as year_seal_attestations says. Append-only (trigger).';
COMMENT ON COLUMN year_close_attestations.source IS
  'The norm the attestation answers, set by the system from the kind.';
