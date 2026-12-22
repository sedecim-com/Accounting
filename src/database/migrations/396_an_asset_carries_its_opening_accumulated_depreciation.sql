-- ============================================================
-- 396 · AN ASSET CARRIES ITS OPENING ACCUMULATED DEPRECIATION (MNE-001-886, #1069)
--
-- An asset bought before the entity used this system enters the register
-- with months already depreciated: its opening trial balance carries that
-- figure in the accumulated depreciation account. Until now registration
-- could not say it, so the card summed only what this system posted: a
-- machine of 240,000.00 that entered with 72,000.00 already depreciated read
-- 2,000.00 accumulated and 238,000.00 in books after its first close, against
-- 74,000.00 and 166,000.00 in the ledger.
--
-- The column holds that opening figure. `asset create --opening-accumulated`
-- writes it and posts nothing (the figure is already in the ledger, in the
-- opening balance). The card (accumulated_depreciation, current_book_value)
-- and every row the run writes count it with the posted months, and the run
-- reads it as depreciation the ledger held before its first month, so the
-- last month of the life closes against cost less salvage.
--
-- CONTRACT: schema, compatible. One column, NOT NULL with DEFAULT 0, so every
-- existing asset keeps exactly the figures it has; one CHECK that no existing
-- row can break (opening 0, cost > 0 by 003). No policy, trigger or index is
-- touched; fixed_assets keeps the policies it has.
-- ============================================================

ALTER TABLE fixed_assets
    ADD COLUMN IF NOT EXISTS opening_accumulated_depreciation DECIMAL(19,4) NOT NULL DEFAULT 0;

ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_opening_accumulated_in_range;
ALTER TABLE fixed_assets
    ADD CONSTRAINT fixed_assets_opening_accumulated_in_range
    CHECK (opening_accumulated_depreciation >= 0 AND opening_accumulated_depreciation <= acquisition_cost);

COMMENT ON COLUMN fixed_assets.opening_accumulated_depreciation IS
  'Accumulated depreciation the asset carried when it entered this system (its opening balance), never posted here. The card and the run count it with the posted rows (MNE-001-886).';
