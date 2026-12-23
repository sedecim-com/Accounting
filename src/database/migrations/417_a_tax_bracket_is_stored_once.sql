-- ============================================================
-- 417 · A TAX BRACKET IS STORED ONCE (#599 · MNE-001-655)
--
-- The natural key of tax_tables is the table a bracket belongs to (jurisdiction,
-- tax, year, filing status, pay frequency, date it takes effect) and its place
-- in it. NULLS NOT DISTINCT, because Mexico has no
-- filing status and an annual table may carry no frequency: two rows that both
-- leave a column empty are the same bracket.
--
-- An installation that already holds a bracket twice stops here, with its
-- brackets named and nothing changed: which of the two is the law is for a
-- person to say, not for this file. The steps are in docs/RUNBOOK.md, «Corregir
-- una cifra de ley».
--
-- The other half of MNE-001-655 is not here: what the application may write in
-- the law tables is granted by rls-policies.sql, which runs after every
-- migration.
--
-- CONTRACT: schema, compatible. One index; no row is read for change. tax_tables
-- has no tenant, so RLS has nothing to hide here.
-- ROLLBACK: DROP INDEX tax_tables_bracket_key.
-- ============================================================

DO $duplicates$
DECLARE
  named text;
  total int;
BEGIN
  SELECT count(*),
         string_agg(label, '; ' ORDER BY label COLLATE "C") FILTER (WHERE n <= 10)
    INTO total, named
    FROM (SELECT concat_ws(' ', jurisdiction, tax_type, tax_year::text, filing_status, pay_frequency,
                           'from', effective_from::text, 'bracket', bracket_order::text,
                           '(' || count(*) || ' rows)') AS label,
                 row_number() OVER (ORDER BY jurisdiction, tax_type, tax_year, filing_status, pay_frequency,
                                             effective_from, bracket_order) AS n
            FROM tax_tables
           GROUP BY jurisdiction, tax_type, tax_year, filing_status, pay_frequency, effective_from, bracket_order
          HAVING count(*) > 1) twice;
  IF total > 0 THEN
    RAISE EXCEPTION '417: tax_tables holds % bracket(s) more than once: %. Nothing was changed. Keep one row of each and run the migrations again: docs/RUNBOOK.md, «Corregir una cifra de ley».',
      total, named || CASE WHEN total > 10 THEN '; …' ELSE '' END
      USING ERRCODE = 'unique_violation';
  END IF;
END
$duplicates$;

CREATE UNIQUE INDEX tax_tables_bracket_key ON tax_tables
  (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, effective_from, bracket_order)
  NULLS NOT DISTINCT;

COMMENT ON INDEX tax_tables_bracket_key IS
  'MNE-001-655: one row per bracket of one dated table; an empty filing status or frequency counts as a value.';
