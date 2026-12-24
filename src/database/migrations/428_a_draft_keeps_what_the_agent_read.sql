-- ============================================================
-- 428 · A DRAFT KEEPS WHAT THE AGENT READ (#1366 · MNE-001-1263)
--
-- ai_drafts holds what the model wrote about its reasons, and nothing said
-- what it had read. This column does: which precedents and which keys of the
-- policy panel its tools had returned, in the turn that proposed the draft,
-- when it proposed it.
--
--   { "precedents":          ids of ai_questions,
--     "policy_keys":         keys returned in full (question, options, note),
--     "policy_keys_listed":  keys returned in the compact list only }
--
-- Written by the program from what the tools returned, never from the prose of
-- the model. Ids and key names only: no question, answer, value or note.
--
-- NULL and three empty lists are two answers:
--   NULL            nobody kept it: a draft older than this column, or one an
--                   engine of the system computed.
--   three empties   the agent read none of the two in that turn.
--
-- The ids have no foreign key: this says what was returned that day, also of a
-- precedent that is no longer there.
--
-- WRITTEN ONCE, with the draft: the trigger refuses any later change, and so
-- also filling in an older draft. Every other column is updated as before
-- (review, the CFDI link), so ai_drafts is not an append-only table.
--
-- Additive DDL: no stored row changes. tenant_isolation and the grants of
-- ai_drafts cover the column.
--
-- CONTRACT: schema, one nullable column. The hash that an approval compares
-- (canonicalDraftHash) does not include it.
-- ROLLBACK: DROP the trigger, its function and the column.
-- ============================================================

ALTER TABLE ai_drafts
    ADD COLUMN consulted JSONB NULL
        CONSTRAINT ck_ai_drafts_consulted_shape CHECK (
            consulted IS NULL
            OR (consulted ?& ARRAY['precedents', 'policy_keys', 'policy_keys_listed']
                AND jsonb_typeof(consulted -> 'precedents') = 'array'
                AND jsonb_typeof(consulted -> 'policy_keys') = 'array'
                AND jsonb_typeof(consulted -> 'policy_keys_listed') = 'array')
        );

COMMENT ON COLUMN ai_drafts.consulted IS
  'The precedents (ids) and panel keys the agent''s tools had returned in the turn that proposed this draft. Written once by the program, never from the model''s prose. NULL: it was not kept, or an engine computed the draft.';

CREATE FUNCTION public.ai_drafts_consulted_is_written_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  -- Conditional, as the guards of the ledger (041): the other columns do change.
  IF NEW.consulted IS NOT DISTINCT FROM OLD.consulted THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'ai_drafts.consulted is written once, with the draft: % of draft % refused.', TG_OP, OLD.id
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER ai_drafts_consulted_is_written_once
  BEFORE UPDATE ON public.ai_drafts
  FOR EACH ROW
  EXECUTE FUNCTION public.ai_drafts_consulted_is_written_once();

-- Sealed as 058 seals the others, so `doctor` fails if it stops being on.
ALTER TABLE ai_drafts ENABLE ALWAYS TRIGGER ai_drafts_consulted_is_written_once;
COMMENT ON TRIGGER ai_drafts_consulted_is_written_once ON ai_drafts IS
  'garantia-sellada: what the agent read before it proposed a draft is never rewritten.';
