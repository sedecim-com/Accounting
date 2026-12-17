-- ============================================================
-- 381 · THE GENERAL VAT RATE COMES WITH THE SCHEMA (decision review #1505)
--
-- The IVA workpaper now reads LIVA art. 1o. (vat.standard_rate) from
-- legal_parameters on the day of a fixed-asset sale recorded with --proceeds and
-- declared cfdi_to_follow, to name the VAT that sale still owes until its CFDI is
-- linked (src/services/fiscal/asset-sales.ts). Until this migration the row lived
-- only in the demo seed (legal-parameters-seed.ts), so a real install would refuse
-- that paper with LEGAL_PARAMETER_NOT_IN_FORCE, and `doctor` asks for a key that
-- has a reader.
--
-- Value, date and source are the seed's: LIVA art. 1o., «la tasa del 16%», the
-- paragraph reformed by the decree of DOF 07-12-2009, in force on 2010-01-01. The
-- article was read again on 2026-12-15 at
-- https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf (last reform published in
-- the DOF on 12-11-2021).
--
-- No backfill: one whole row. A base that already ran the seed keeps its row
-- untouched (the unique key of 080 and DO NOTHING); nothing else is read or written.
--
-- CONTRACT: schema data, compatible. Additive: one row of a global reference table.
-- No row-level-security change: legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'vat.standard_rate', '2010-01-01', '0.1600', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf',
   'LIVA art. 1. The general rate went from 15 % to 16 % by the decree published in the DOF on 07-12-2009, in force on 1 January 2010 (reform record: https://www.diputados.gob.mx/LeyesBiblio/ref/liva.htm). The 8 % rate of the border strip is NOT seeded here: it is not a LIVA rate —art. 2 is repealed— but a 50 % credit by an incentives decree, with a list of municipalities, and it comes with J0.4.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
