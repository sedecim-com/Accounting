-- ============================================================
-- 430 · THE BORDER-REGION RATE RUNS TO THE END OF 2027 (MNE-001-1388, #1820)
--
-- Migration 376 loaded the 8 % of both border regions with a repeal (value NULL)
-- from 2027-01-01, the end the decree of DOF 31-12-2025 gave them, and left written
-- that an extension enters by a migration that replaces those two rows.
--
-- Source: DOF 28-12-2026, note 5809123, read on 2026-12-29,
-- https://dof.gob.mx/nota_detalle.php?codigo=5809123&fecha=28/12/2026
-- in force the day it was published. Its ARTÍCULO PRIMERO (northern region) and
-- ARTÍCULO SEGUNDO (southern region) reform the first transitory article of each
-- decree to «estará vigente hasta el 31 de diciembre de 2027». Neither region has a
-- day without a decree, and nothing else of the two decrees changes.
--
-- IT DELETES ROWS OF A REFERENCE TABLE, and the owner approves that with the merge:
-- the two repeals of 2027-01-01 that 376 loaded, `vat.border_rate.northern` and
-- `vat.border_rate.southern`, and only those: same key, date and unit, no value, no
-- author, and the URL and the note 376 wrote, word for word. The URL alone names the
-- decree, not who loaded the row. It then inserts each region's new end, a repeal from
-- 2028-01-01, whose note says when it replaced the one of 376.
--
-- A ROW SOMEBODY ELSE PUT ON 2027-01-01 STAYS and keeps deciding from its day: with a
-- rate, 2027 is accepted at that rate; with no value, a CFDI at 8 % of 2027 is still
-- refused by key, naming that row's source. A repeal a person imported citing the same
-- decree of 2025 is one of these. A row already on 2028-01-01 stays too.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change:
-- legal_parameters is a global reference table (080). A CFDI or a sale line at 8 %
-- dated in 2027 is accepted where it was refused; 2026 does not change.
-- ROLLBACK: a new migration that, region by region, deletes the row of 2028-01-01 only if
-- this file inserted it (`created_by` empty, and the URL and the note written below), and
-- inserts again the repeal of 376 only where that note ends «It replaces the repeal of
-- 2027-01-01 that migration 376 loaded.». Where somebody else's row of 2028 was there
-- before, it stays, and the backup made before the upgrade says whether 376's was.
-- ============================================================

WITH replaced AS (
  DELETE FROM legal_parameters p
   USING (VALUES
     ('vat.border_rate.northern',
      'Decree of DOF 31-12-2025, ARTÍCULO PRIMERO: the first transitory article of the northern decree now reads «estará vigente hasta el 31 de diciembre de 2026». No extension for 2027 in the DOF up to the issue of 11-12-2026, read on dof.gob.mx on 2026-12-12: the credit ends on 2026-12-31.'),
     ('vat.border_rate.southern',
      'Decree of DOF 31-12-2025, ARTÍCULO SEGUNDO: the first transitory article of the southern decree now reads «estará vigente hasta el 31 de diciembre de 2026». No extension for 2027 in the DOF up to the issue of 11-12-2026, read on dof.gob.mx on 2026-12-12: the credit ends on 2026-12-31.')
   ) AS loaded_by_376 (key, source_note)
   WHERE p.jurisdiction = 'MX'
     AND p.key = loaded_by_376.key
     AND p.effective_from = '2027-01-01'
     AND p.value IS NULL
     AND p.unit = 'rate'
     AND p.created_by IS NULL
     AND p.source_url = 'https://dof.gob.mx/nota_detalle.php?codigo=5777697&fecha=31/12/2025'
     AND p.source_note = loaded_by_376.source_note
  RETURNING p.key
)
INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
SELECT 'MX', ends.key, '2028-01-01', NULL, 'rate',
       'https://dof.gob.mx/nota_detalle.php?codigo=5809123&fecha=28/12/2026',
       ends.source_note || CASE WHEN replaced.key IS NULL THEN ''
                                ELSE ' It replaces the repeal of 2027-01-01 that migration 376 loaded.' END
  FROM (VALUES
    ('vat.border_rate.northern',
     'Decree of DOF 28-12-2026, ARTÍCULO PRIMERO: the first transitory article of the northern decree now reads «estará vigente hasta el 31 de diciembre de 2027», so the credit ends on 2027-12-31. Read on dof.gob.mx on 2026-12-29.'),
    ('vat.border_rate.southern',
     'Decree of DOF 28-12-2026, ARTÍCULO SEGUNDO: the first transitory article of the southern decree now reads «estará vigente hasta el 31 de diciembre de 2027», so the credit ends on 2027-12-31. Read on dof.gob.mx on 2026-12-29.')
  ) AS ends (key, source_note)
  LEFT JOIN replaced ON replaced.key = ends.key
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
