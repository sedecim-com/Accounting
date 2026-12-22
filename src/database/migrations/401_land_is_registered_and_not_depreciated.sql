-- ============================================================
-- 401 · LAND IS REGISTERED AND NOT DEPRECIATED (MNE-001-887 part 2, #1069)
--
-- `asset category create --non-depreciable` gives an entity a class whose
-- assets have no useful life: land. IAS 16, as the IFRS manual of the corpus
-- carries it (src/ai/docs/niif-activos.md): «el terreno no se deprecia». The
-- LISR (text of the Cámara de Diputados, «Última Reforma DOF 13-11-2026»,
-- read 2026-12-21) deducts investments on a rate (art. 31) and computes the
-- gain on the sale of land apart, on its updated original investment
-- (art. 19), never on a deduction.
--
-- 003 required every asset to have a useful life above zero (NOT NULL and
-- CHECK > 0 on both columns), so land could not be registered at all.
--
-- THIS CHANGES AN EXISTING CONSTRAINT, AUTHORIZED BY THE OWNER ON
-- 21 DEC 2026. The relaxation is the smallest that admits land and keeps the
-- guard for everything else: a flag on the asset and on its class, and the two
-- life columns NULL exactly when the flag is set. A depreciable asset still
-- needs both lives above zero, now in one CHECK instead of two.
--
-- NOTE: its number leaves room for the migrations of open pull requests;
-- it takes max + 1 of develop when it merges (#158).
--
-- WHAT IT DOES TO EXISTING DATA: nothing. Every row takes the flag false, and
-- every existing row already has both lives above zero, which the new CHECK
-- requires of it. No policy or trigger is touched; no table is added.
--
-- CONTRACT: schema, compatible for readers of depreciable assets; a reader of
-- fixed_assets.useful_life_* must expect NULL on a row with non_depreciable.
-- ============================================================

ALTER TABLE asset_categories
    ADD COLUMN IF NOT EXISTS non_depreciable BOOLEAN NOT NULL DEFAULT false;

-- A class of land carries no life, no tax rate and no MACRS class.
ALTER TABLE asset_categories
    ADD CONSTRAINT asset_categories_non_depreciable_check CHECK (
        NOT non_depreciable
        OR (default_useful_life_years IS NULL AND default_useful_life_months IS NULL
            AND max_tax_rate IS NULL AND default_macrs_class IS NULL)
    );

COMMENT ON COLUMN asset_categories.non_depreciable IS
  'True for a class whose assets are not depreciated (land, IAS 16): it carries no life, no tax rate and no MACRS class (MNE-001-887).';

ALTER TABLE fixed_assets
    ADD COLUMN IF NOT EXISTS non_depreciable BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE fixed_assets
    ALTER COLUMN useful_life_years DROP NOT NULL,
    ALTER COLUMN useful_life_months DROP NOT NULL;

-- The names Postgres gave the two column checks of 003. Without IF EXISTS on
-- purpose: a database where they carry another name must fail here, not keep
-- the old guard in silence.
ALTER TABLE fixed_assets
    DROP CONSTRAINT fixed_assets_useful_life_years_check,
    DROP CONSTRAINT fixed_assets_useful_life_months_check;

-- COALESCE: a CHECK passes on NULL, so without it a depreciable asset with no
-- life would slip through the second branch.
ALTER TABLE fixed_assets
    ADD CONSTRAINT fixed_assets_useful_life_check CHECK (
        CASE WHEN non_depreciable
             THEN useful_life_years IS NULL AND useful_life_months IS NULL
                  AND tax_rate IS NULL AND macrs_class IS NULL
             ELSE COALESCE(useful_life_years > 0 AND useful_life_months > 0, false)
        END
    );

COMMENT ON COLUMN fixed_assets.non_depreciable IS
  'True for an asset that is not depreciated (land): no life, no tax rate, no MACRS class; the monthly run, the plan and the close box leave it out (MNE-001-887).';
