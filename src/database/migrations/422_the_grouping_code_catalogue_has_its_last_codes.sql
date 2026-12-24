-- ============================================================
-- 422 · THE GROUPING CODE CATALOGUE HAS ITS LAST CODES (#1782 · MNE-001-1280)
--
-- The c_CodAgrup loaded for 2026 stopped at 811.01. The Anexo 24 of the RMF
-- 2026 (DOF 13 Jan 2026, section A, item a) goes on to 899.02 and closes with
-- 000, the code of the financial sector: 20 codes that a memorandum account
-- was refused.
--
-- ONLY WHERE THE LIST IS LOADED. A database with no c_CodAgrup takes nothing:
-- there the check says it has no catalogue and accepts the code with that
-- warning, and these 20 rows alone would make it refuse the other 1,060.
--
-- Rows already there stay as they are, and so do the accounts.
--
-- CONTRACT: data, insert-only. The key (codigo, vigente_desde) makes a second
-- run add nothing. The table has no tenant.
-- ROLLBACK: DELETE the 20 codes below with vigente_desde = '2026-01-01'.
-- ============================================================

INSERT INTO sat_codigos_agrupadores
  (codigo, nombre, nivel, codigo_padre, naturaleza, vigente_desde, vigente_hasta)
SELECT v.codigo, v.nombre, v.nivel, v.codigo_padre, NULL, loaded.vigente_desde, loaded.vigente_hasta
  FROM (VALUES
  ('811.02', 'Contra cuenta utilidad o pérdida fiscal en venta y/o baja de activo fijo', 2, '811'),
  ('812', 'Utilidad o pérdida fiscal en venta acciones o partes sociales', 1, NULL),
  ('812.01', 'Utilidad o pérdida fiscal en venta acciones o partes sociales', 2, '812'),
  ('812.02', 'Contra cuenta utilidad o pérdida fiscal en venta acciones o partes sociales', 2, '812'),
  ('813', 'Pérdidas fiscales pendientes de amortizar actualizadas de ejercicios anteriores', 1, NULL),
  ('813.01', 'Pérdidas fiscales pendientes de amortizar actualizadas de ejercicios anteriores', 2, '813'),
  ('813.02', 'Actualización de pérdidas fiscales pendientes de amortizar de ejercicios anteriores', 2, '813'),
  ('814', 'Mercancías recibidas en consignación', 1, NULL),
  ('814.01', 'Mercancías recibidas en consignación', 2, '814'),
  ('814.02', 'Consignación de mercancías recibidas', 2, '814'),
  ('815', 'Crédito fiscal de IVA e IEPS por la importación de mercancías para empresas certificadas', 1, NULL),
  ('815.01', 'Crédito fiscal de IVA e IEPS por la importación de mercancías', 2, '815'),
  ('815.02', 'Importación de mercancías con aplicación de crédito fiscal de IVA e IEPS', 2, '815'),
  ('816', 'Crédito fiscal de IVA e IEPS por la importación de activos fijos para empresas certificadas', 1, NULL),
  ('816.01', 'Crédito fiscal de IVA e IEPS por la importación de activo fijo', 2, '816'),
  ('816.02', 'Importación de activo fijo con aplicación de crédito fiscal de IVA e IEPS', 2, '816'),
  ('899', 'Otras cuentas de orden', 1, NULL),
  ('899.01', 'Otras cuentas de orden', 2, '899'),
  ('899.02', 'Contra cuenta otras cuentas de orden', 2, '899'),
  ('000', 'Código para uso exclusivo de contribuyentes del sector financiero', 1, NULL)
  ) AS v(codigo, nombre, nivel, codigo_padre)
  JOIN sat_codigos_agrupadores loaded
    ON loaded.codigo = '811.01' AND loaded.vigente_desde = DATE '2026-01-01'
ON CONFLICT (codigo, vigente_desde) DO NOTHING;
