-- ============================================================
-- 396 · AN ASSET CLASS OUTSIDE LISR ART. 34 CARRIES ITS LAW (MNE-001-887, #1069)
--
-- `asset category create` gives an entity a class the seed does not have: a
-- software licence, a leasehold improvement, any intangible (NIF C-8) or
-- tangible class with its life and its three accounts. The engine already
-- runs a class without a tax rate on its useful life under either base (088),
-- so the class itself needs no new column to be amortised. Two things of the
-- law do need a place:
--
-- 1. THE MACRS CLASS OF A UNITED STATES CLASS. `asset_categories` had no
--    column for it, so the Table B-1 seed (MNE-001-990) wrote it in the legal
--    basis only, and every asset had to type it again. A class created for a
--    United States entity stores it here; `asset create` takes it when either
--    method of the asset is macrs and none is typed. NULL on every existing
--    row: nothing an asset already holds changes.
--
-- 2. THE MAXIMUM RATES OF LISR ART. 33 fr. I-III, for gastos y cargos
--    diferidos and erogaciones en periodos preoperativos. Read from the law,
--    not from memory: LISR (text of the Cámara de Diputados,
--    https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, «Última Reforma
--    DOF 13-11-2026», read 2026-12-17), art. 33, which carries no reform note
--    since the law came into force on 2014-01-01 (DOF 11-12-2013, the date 088
--    uses for its rows). Fr. IV (a concession: one over its years) is a
--    computation per concession, not a dated figure, and is not loaded.
--
-- CONTRACT: schema, compatible. One nullable column and three rows of a
-- global reference table, idempotent through the unique key of 080. No
-- constraint, policy or trigger is touched; legal_parameters has no tenant by
-- design (080), and asset_categories keeps the policies it has.
-- ============================================================

ALTER TABLE asset_categories
    ADD COLUMN IF NOT EXISTS default_macrs_class VARCHAR(20);

COMMENT ON COLUMN asset_categories.default_macrs_class IS
  'MACRS recovery class (IRS Pub. 946, Table A-1) of a class of a United States entity, taken by an asset on MACRS that types none. NULL for a Mexican class and for every class seeded before 396.';

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'income_tax.amortization_max_rate.deferred_charges', '2014-01-01', '0.0500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 33, fr. I: «5% para cargos diferidos.»'),
  ('MX', 'income_tax.amortization_max_rate.preoperative_expenses', '2014-01-01', '0.1000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 33, fr. II: «10% para erogaciones realizadas en periodos preoperativos.»'),
  ('MX', 'income_tax.amortization_max_rate.deferred_expenses', '2014-01-01', '0.1500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 33, fr. III: «15% para regalías, para asistencia técnica, así como para otros gastos diferidos, a excepción de los señalados en la fracción IV del presente artículo.»')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
