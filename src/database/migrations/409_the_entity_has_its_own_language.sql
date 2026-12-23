-- ============================================================
-- 409 · THE ENTITY HAS ITS OWN LANGUAGE (#651 · MNE-001-467)
--
-- The owner's rule (16 Nov 2026, #141): each person chooses a language, and
-- the entity sets the default its users read; an entity nobody configured
-- has its jurisdiction's. This column holds what somebody configured. The
-- writers of stored text (#158, #159) read the same setting: one per entity,
-- not one per reader.
--
-- Nullable, with no default and no backfill: every existing row keeps NULL,
-- «nobody configured one», which `entityLocaleOf` (jurisdiction.ts) reads as
-- the fiscal authority's language, es-MX or en-US. A backfill would write a
-- choice nobody made, and it would stop following the country if that is
-- corrected.
--
-- No CHECK: `normalizeLocale` (src/i18n/locale.ts) judges the tag, and a
-- third language is a row in LOCALES, not a migration.
--
-- Pure DDL: no rows are read or written, so RLS has nothing to hide here.
-- ============================================================

ALTER TABLE legal_entities
    ADD COLUMN language TEXT;

COMMENT ON COLUMN legal_entities.language IS
  'Canonical locale tag (es-MX, en-US) somebody configured for the entity: the default its users read and the language its stored text is written in. Validated by the service against LOCALES, not by a CHECK. NULL = nobody configured one: its fiscal authority''s language applies (entityLocaleOf).';
