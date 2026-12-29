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
-- `vat.border_rate.southern`, and only those (same key, same date, no value, and the
-- source 376 wrote). It then inserts each region's new end, a repeal from 2028-01-01.
--
-- A ROW SOMEBODY ELSE PUT ON 2027-01-01 STAYS and keeps deciding from its day: with a
-- rate, 2027 is accepted at that rate; with no value, a CFDI at 8 % of 2027 is still
-- refused by key, naming that row's source. A row already on 2028-01-01 stays too.
--
-- CONTRACT: schema data, compatible. No DDL, no row-level-security change:
-- legal_parameters is a global reference table (080). A CFDI or a sale line at 8 %
-- dated in 2027 is accepted where it was refused; 2026 does not change.
-- ROLLBACK: a new migration that deletes the two rows of 2028-01-01 and inserts again
-- the two repeals of 376.
-- ============================================================

DELETE FROM legal_parameters
 WHERE jurisdiction = 'MX'
   AND key IN ('vat.border_rate.northern', 'vat.border_rate.southern')
   AND effective_from = '2027-01-01'
   AND value IS NULL
   AND source_url = 'https://dof.gob.mx/nota_detalle.php?codigo=5777697&fecha=31/12/2025';

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'vat.border_rate.northern', '2028-01-01', NULL, 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5809123&fecha=28/12/2026',
   'Decree of DOF 28-12-2026, ARTÍCULO PRIMERO: the first transitory article of the northern decree now reads «estará vigente hasta el 31 de diciembre de 2027», so the credit ends on 2027-12-31. Read on dof.gob.mx on 2026-12-29.'),
  ('MX', 'vat.border_rate.southern', '2028-01-01', NULL, 'rate',
   'https://dof.gob.mx/nota_detalle.php?codigo=5809123&fecha=28/12/2026',
   'Decree of DOF 28-12-2026, ARTÍCULO SEGUNDO: the first transitory article of the southern decree now reads «estará vigente hasta el 31 de diciembre de 2027», so the credit ends on 2027-12-31. Read on dof.gob.mx on 2026-12-29.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
