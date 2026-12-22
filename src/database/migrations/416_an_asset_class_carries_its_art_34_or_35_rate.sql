-- ============================================================
-- 416 · AN ASSET CLASS CARRIES ITS RATE OF LISR ART. 34 OR 35 (MNE-001-1231, #1069)
--
-- Migration 088 loaded six maximum rates, the ones of the six classes the seed
-- creates, and of art. 35 only fr. XIV, the residual one. A power company or a
-- mine therefore deducted its machinery at 10 %, whatever its own fraction
-- says. `asset category create --lisr-rate` (MNE-001-887) can now give a class
-- any fraction of both articles, read from here and never typed as a figure.
--
-- THE SOURCE. Each source_note quotes its fraction from the LISR of the Cámara
-- de Diputados (https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, «Última
-- Reforma DOF 13-11-2026», read 2026-12-22). THE DATES come from the texts of
-- its reform record (https://www.diputados.gob.mx/LeyesBiblio/ref/lisr.htm):
-- the law of DOF 11-12-2013, in force on 2014-01-01, already gives every rate
-- below but two. Art. 34 fr. XIV was added by the decree of DOF 30-11-2016 (in
-- force on 2017-01-01) and fr. XV by the one of DOF 12-11-2021 (in force on
-- 2022-01-01). The 2016 decree also reworded art. 35 fr. III and VI, with the
-- same rates.
--
-- CONTRACT: schema, compatible. Thirty-four rows of a global reference table,
-- idempotent through the unique key of 080. No class, asset or posted row
-- changes. legal-parameters-seed.ts loads the same rows, and a unit test holds
-- the two together.
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'income_tax.depreciation_max_rate.historic_buildings', '2014-01-01', '0.1000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. I, a): «10% para inmuebles declarados como monumentos arqueológicos, artísticos, históricos o patrimoniales, conforme a la Ley Federal sobre Monumentos y Zonas Arqueológicos, Artísticos e Históricos, que cuenten con el certificado de restauración expedido por el Instituto Nacional de Antropología e Historia o el Instituto Nacional de Bellas Artes.»'),
  ('MX', 'income_tax.depreciation_max_rate.train_fuel_pumps', '2014-01-01', '0.0300', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. II, a): «3% para bombas de suministro de combustible a trenes.»'),
  ('MX', 'income_tax.depreciation_max_rate.railway_tracks', '2014-01-01', '0.0500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. II, b): «5% para vías férreas.»'),
  ('MX', 'income_tax.depreciation_max_rate.rolling_stock', '2014-01-01', '0.0600', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. II, c): «6% para carros de ferrocarril, locomotoras, armones y autoarmones.»'),
  ('MX', 'income_tax.depreciation_max_rate.track_machinery', '2014-01-01', '0.0700', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. II, d): «7% para maquinaria niveladora de vías, desclavadoras, esmeriles para vías, gatos de motor para levantar la vía, removedora, insertadora y taladradora de durmientes.»'),
  ('MX', 'income_tax.depreciation_max_rate.railway_signalling', '2014-01-01', '0.1000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. II, e): «10% para el equipo de comunicación, señalización y telemando.»'),
  ('MX', 'income_tax.depreciation_max_rate.vessels', '2014-01-01', '0.0600', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. IV: «6% para embarcaciones.»'),
  ('MX', 'income_tax.depreciation_max_rate.crop_dusting_aircraft', '2014-01-01', '0.2500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. V, a): «25% para los dedicados a la aerofumigación agrícola.» (fr. V, aircraft.)'),
  ('MX', 'income_tax.depreciation_max_rate.aircraft', '2014-01-01', '0.1000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. V, b): «10% para los demás.» (fr. V, aircraft.)'),
  ('MX', 'income_tax.depreciation_max_rate.livestock_and_plants', '2014-01-01', '1.0000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. IX: «100% para semovientes y vegetales.»'),
  ('MX', 'income_tax.depreciation_max_rate.telephone_towers_and_cables', '2014-01-01', '0.0500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. X, a): «5% para torres de transmisión y cables, excepto los de fibra óptica.»'),
  ('MX', 'income_tax.depreciation_max_rate.telephone_radio_systems', '2014-01-01', '0.0800', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. X, b): «8% para sistemas de radio, incluyendo equipo de transmisión y manejo que utiliza el espectro radioeléctrico, tales como el de radiotransmisión de microonda digital o analógica, torres de microondas y guías de onda.»'),
  ('MX', 'income_tax.depreciation_max_rate.telephone_transmission', '2014-01-01', '0.1000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. X, c): «10% para equipo utilizado en la transmisión, tales como circuitos de la planta interna que no forman parte de la conmutación y cuyas funciones se enfocan hacia las troncales que llegan a la central telefónica, incluye multiplexores, equipos concentradores y ruteadores.»'),
  ('MX', 'income_tax.depreciation_max_rate.telephone_switching', '2014-01-01', '0.2500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. X, d): «25% para equipo de la central telefónica destinado a la conmutación de llamadas de tecnología distinta a la electromecánica.»'),
  ('MX', 'income_tax.depreciation_max_rate.telephone_other', '2014-01-01', '0.1000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. X, e): «10% para los demás.» (fr. X, telephone communications.)'),
  ('MX', 'income_tax.depreciation_max_rate.satellite_space_segment', '2014-01-01', '0.0800', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. XI, a): «8% para el segmento satelital en el espacio, incluyendo el cuerpo principal del satélite, los transpondedores, las antenas para la transmisión y recepción de comunicaciones digitales y análogas, y el equipo de monitoreo en el satélite.»'),
  ('MX', 'income_tax.depreciation_max_rate.satellite_ground_equipment', '2014-01-01', '0.1000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. XI, b): «10% para el equipo satelital en tierra, incluyendo las antenas para la transmisión y recepción de comunicaciones digitales y análogas y el equipo para el monitoreo del satélite.»'),
  ('MX', 'income_tax.depreciation_max_rate.accessibility_adaptations', '2014-01-01', '1.0000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. XII: «100% para adaptaciones que se realicen a instalaciones que impliquen adiciones o mejoras al activo fijo, siempre que dichas adaptaciones tengan como finalidad facilitar a las personas con discapacidad a que se refiere el artículo 186 de esta Ley, el acceso y uso de las instalaciones del contribuyente.»'),
  ('MX', 'income_tax.depreciation_max_rate.renewable_energy', '2014-01-01', '1.0000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. XIII: «100% para maquinaria y equipo para la generación de energía proveniente de fuentes renovables o de sistemas de cogeneración de electricidad eficiente.» Only while the equipment stays in operation at least 5 years after the year of the deduction (third paragraph).'),
  ('MX', 'income_tax.depreciation_max_rate.bicycles_and_electric_motorcycles', '2017-01-01', '0.2500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. XIV: «25% para bicicletas convencionales, bicicletas y motocicletas cuya propulsión sea a través de baterías eléctricas recargables.» Added by the decree of DOF 30-11-2016, in force on 1 January 2017.'),
  ('MX', 'income_tax.depreciation_max_rate.real_estate_usufruct', '2022-01-01', '0.0500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 34, fr. XV: «5% para el derecho de usufructo constituido sobre un bien inmueble.» Added by the decree of DOF 12-11-2021, in force on 1 January 2022.'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_electricity_and_milling', '2014-01-01', '0.0500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. I: «5% en la generación, conducción, transformación y distribución de electricidad; en la molienda de granos; en la producción de azúcar y sus derivados; en la fabricación de aceites comestibles; en el transporte marítimo, fluvial y lacustre.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_primary_metal_and_tobacco', '2014-01-01', '0.0600', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. II: «6% en la producción de metal obtenido en primer proceso; en la fabricación de productos de tabaco y derivados del carbón natural.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_paper', '2014-01-01', '0.0700', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. III: «7% en la fabricación de pulpa, papel y productos similares.» Reworded by the decree of DOF 30-11-2016 (it dropped oil and gas); the rate is the one of 2014.'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_metal_products_and_food', '2014-01-01', '0.0800', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. IV: «8% en la fabricación de vehículos de motor y sus partes; en la construcción de ferrocarriles y navíos; en la fabricación de productos de metal, de maquinaria y de instrumentos profesionales y científicos; en la elaboración de productos alimenticios y de bebidas, excepto granos, azúcar, aceites comestibles y derivados.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_leather_and_chemicals', '2014-01-01', '0.0900', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. V: «9% en el curtido de piel y la fabricación de artículos de piel; en la elaboración de productos químicos, petroquímicos y farmacobiológicos; en la fabricación de productos de caucho y de plástico; en la impresión y publicación gráfica.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_electric_transport_and_oil', '2014-01-01', '0.1000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. VI: «10% en el transporte eléctrico; en infraestructura fija para el transporte, almacenamiento y procesamiento de hidrocarburos, en plataformas y embarcaciones de perforación de pozos, y embarcaciones de procesamiento y almacenamiento de hidrocarburos.» The hydrocarbon part was added by the decree of DOF 30-11-2016, in force on 1 January 2017; the rate is the one of 2014.'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_textiles', '2014-01-01', '0.1100', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. VII: «11% en la fabricación, acabado, teñido y estampado de productos textiles, así como de prendas para el vestido.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_mining_and_road_transport', '2014-01-01', '0.1200', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. VIII: «12% en la industria minera; en la construcción de aeronaves y en el transporte terrestre de carga y pasajeros. Lo dispuesto en esta fracción no será aplicable a la maquinaria y equipo señalada en la fracción II de este artículo.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_air_transport_and_broadcasting', '2014-01-01', '0.1600', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. IX: «16% en el transporte aéreo; en la transmisión de los servicios de comunicación proporcionados por telégrafos y por las estaciones de radio y televisión.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_restaurants', '2014-01-01', '0.2000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. X: «20% en restaurantes.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_construction_and_farming', '2014-01-01', '0.2500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. XI: «25% en la industria de la construcción; en actividades de agricultura, ganadería, silvicultura y pesca.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_research', '2014-01-01', '0.3500', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. XII: «35% para los destinados directamente a la investigación de nuevos productos o desarrollo de tecnología en el país.»'),
  ('MX', 'income_tax.depreciation_max_rate.machinery_computer_components', '2014-01-01', '0.5000', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 35, fr. XIII: «50% en la manufactura, ensamble y transformación de componentes magnéticos para discos duros y tarjetas electrónicas para la industria de la computación.»')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
