-- ============================================================
-- 367 · ONE W-2 PER EMPLOYEE AND YEAR (#591, MNE-001-641)
--
-- generateW2 (w2-generator.ts) inserted a 'ready' row on every call, «ON CONFLICT
-- DO NOTHING» with no unique key behind it, so each generation added a W-2 and the
-- W-3 (w3-generator.ts), which sums every w2 row of the entity and year, counted it
-- again. From this change the W-2 goes through saveOneFiling (one-filing.ts, the
-- saver of the 941 and 940): generating it again refreshes the open row, and a
-- filed, accepted or amended one is refused by key. This file:
--
-- 1. Adds tax_form_filings.superseded_by: the row that replaced this one. NULL on
--    every row this file does not mark.
-- 2. Marks the duplicates already stored, per tenant. A group is the w2 rows of one
--    tenant, entity, employee and tax year (rows with no employee_id form no group).
--    The row KEPT is, in this order: a filed, accepted or amended row (it is what the
--    SSA has); else a draft or ready one; else a rejected one; within each, the
--    newest created_at, then the lowest id, the order saveOneFiling reads. Every
--    other row of the group gets superseded_by = the kept row's id.
-- 3. Adds the unique index: one live w2 row per tenant, entity, employee and year.
--
-- Source for refusing a filed W-2: General Instructions for Forms W-2 and W-3
-- (2026), https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read on irs.gov on 2026-12-02:
-- «Use Form W-2c to correct errors on Forms W-2, W-2AS, W-2CM, W-2GU, W-2VI, or W-2c
-- filed with the SSA.» The same text allows a second W-2 for one employee («Multiple
-- forms», for example more than four box 12 codes); this engine writes at most three
-- box 12 codes (D, W, DD), so one row per employee and year is the whole W-2.
--
-- WHAT IT DOES TO EXISTING DATA: no row is deleted and no data, status or other
-- column is rewritten. In each group with more than one w2 row, every row but the
-- kept one gets superseded_by set; the W-3 and GET /payroll/me/w2 stop reading those
-- rows, GET /payroll/tax-filings still lists them. A W-3 row stored before keeps the
-- totals it was written with. Other form types are not read. A second run marks
-- nothing: it reads only rows whose superseded_by is NULL, and each group has one.
--
-- UNDER RLS. tax_form_filings is under FORCE ROW LEVEL SECURITY and migrate.ts sets
-- the row_security = off floor, so the sanctioned pattern of docs/migraciones.md: the
-- opt-in and a loop that sets the tenant, with the explicit tenant_id as 365 does.
-- The index is built after the loop and DDL is not subject to RLS: a duplicate the
-- loop did not see (a tenant_id missing from tenants) fails the migration instead of
-- passing in silence, the self-check of 017.
--
-- CONTRACT: one nullable column, compatible; one partial unique index, which a
-- second live W-2 of the same employee and year now violates. No row-level-security
-- change.
-- ============================================================

ALTER TABLE tax_form_filings
  ADD COLUMN IF NOT EXISTS superseded_by UUID REFERENCES tax_form_filings(id);

COMMENT ON COLUMN tax_form_filings.superseded_by IS
  'The row that replaced this one (367: a duplicate W-2 of the same employee and year). NULL for a live row; readers of the W-2 read only those.';

SET LOCAL row_security = on;
DO $one_w2$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    WITH ranked AS (
      SELECT id,
             first_value(id) OVER w AS kept,
             row_number() OVER w AS n
        FROM tax_form_filings
       WHERE tenant_id = t.id
         AND form_type = 'w2'
         AND employee_id IS NOT NULL
         AND superseded_by IS NULL
      WINDOW w AS (
        PARTITION BY entity_id, employee_id, tax_year
        ORDER BY CASE
                   WHEN status IN ('filed', 'accepted', 'amended') THEN 0
                   WHEN status IN ('draft', 'ready') THEN 1
                   ELSE 2
                 END,
                 created_at DESC, id
      )
    )
    UPDATE tax_form_filings f
       SET superseded_by = r.kept
      FROM ranked r
     WHERE f.id = r.id
       AND f.tenant_id = t.id
       AND r.n > 1;
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);
END
$one_w2$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_filings_w2_employee_year
  ON tax_form_filings (tenant_id, entity_id, employee_id, tax_year)
  WHERE form_type = 'w2' AND superseded_by IS NULL;
