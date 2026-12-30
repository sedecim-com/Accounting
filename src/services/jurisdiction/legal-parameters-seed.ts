import type pg from 'pg';
import { query } from '../../database/connection.js';
import type { JurisdictionCode } from './jurisdiction.js';

// ============================================================
// LA SEMILLA DE LA LEY: POCAS FILAS, TODAS CON FUENTE (J0.2)
//
// `legal_parameters` necesita escritor —una tabla sin escritor es una promesa,
// y `doctor` la acusa (src/ai/orphan-scan.ts)— y el escritor necesita datos
// ciertos. `source_url` es NOT NULL en la 080 por una razón que se cumple
// aquí y no en el esquema: un parámetro legal sin fuente oficial es una cifra
// inventada con mejor presentación, y la presentación es justo lo que hace que
// nadie la revise.
//
// ── POR QUÉ POCAS FILAS Y NO VEINTE ────────────────────────────────────
//
// It was born with six rows; the LFT minimums (T6 · #93) and the five rows of
// the 2026 employment subsidy (#298) and the two of its excess over the ISR
// (#600) have joined since, each with its source, and the PTU's 10 %
// (MNE-001-854), which migration 353 also loads, and the rates of LISR arts. 34 and 35.
// The rule below still holds: a row enters when its figure is verified.
//
// El grueso de la ley lo carga J0.4 —UMA de cada año, tarifas del art. 96,
// subsidio, wage base, FUTA, FMW, CCPA— con su puerta (`parametros import`,
// §3.4) y su comprobación en `doctor`. Lo que este tramo tiene que demostrar
// es que la tabla TIENE ESCRITOR, y eso se demuestra igual con seis filas
// ciertas que con veinte a medio verificar. Una tabla de referencia con una
// cifra inventada es peor que una tabla vacía: la vacía falla cerrado y se ve;
// la inventada cuadra.
//
// DE DÓNDE SALE CADA MITAD, porque no son la misma y conviene no mezclarlas:
//
//   · EL VALOR lo trae el informe normativo YA AUDITADO del repositorio
//     —docs/investigacion/2026-09-06-normas-y-motores/normas/fiscal-mx.md
//     (en el commit que nombra docs/historical-documents.md), con
//     su tabla de fuentes verificadas una por una: la UMA de 117.31 es su
//     fuente 19, los salarios mínimos su fuente 21, y el 2,000 y el 8.5 % sus
//     renglones de LISR 27-III y 28-XX—.
//   · LA FECHA DE ENTRADA sólo la trae para dos: la UMA («vigente 01-02-2026»)
//     y los salarios mínimos («vigente 01-01-2026»). Para el IVA su columna de
//     vigencia dice «16 % estable» y para los dos umbrales de la LISR repite
//     el artículo — es decir, no fecha nada. Esas tres se comprobaron contra
//     la ficha de reformas de la Cámara de Diputados (la del IVA nombra el
//     decreto del DOF 07-12-2009) y contra el índice de leyes federales (la
//     LISR vigente es la publicada el 11-12-2013). Cada `sourceNote` dice
//     cuál es y por qué.
//
// Ninguna de las dos mitades se escribió de memoria. Y que un informe de
// cifras deje la fecha sin decir en tres de seis renglones es, precisamente,
// el hueco que esta tabla existe para cerrar.
//
// ── LAS CLAVES NACEN EN INGLÉS, Y EL DOCUMENTO RECTOR NO ───────────────
//
// docs/jurisdicciones.md §3.4 nombra las claves en español (`iva.tasa_general`,
// `lisr.efectivo_max`). Se escribió antes de que el épico #141 fusionara I0 e
// I5: desde entonces la identidad de máquina —y una clave de tabla lo es—
// nace en inglés. Se cambia AQUÍ y no después porque lo persistido no se
// renombra: una clave que ya tiene filas sembradas y lectores encima deja de
// poder cambiar de nombre sin migración. Los nombres propios no se traducen:
// la UMA se llama UMA.
// ============================================================

/** Las unidades que hoy hacen falta. El valor es cadena; la unidad es lo que
 *  lo hace significar algo. */
// `days` entra con T6 (#93): el mínimo de aguinaldo del art. 87 LFT se cuenta
// en días, y sin unidad `value` es un número sin significado — que es
// exactamente el defecto que ese tramo cerró en el panel.
// `UMA` enters with MNE-001-375 (#194): the separation cap of LISR art. 93
// fr. XIII is counted in UMA per year of service, as migrations 094, 106 and
// 164 already store the other art. 93 caps.
type LegalParameterUnit = 'rate' | 'MXN' | 'days' | 'UMA';

/** Una fila de la semilla: lo que la 080 exige, con la fuente obligatoria. */
export interface LegalParameterSeedRow {
  jurisdiction: JurisdictionCode;
  key: string;
  /** 'YYYY-MM-DD'. La fecha REAL de entrada en vigor, no la de captura. */
  effectiveFrom: string;
  /** Cadena a 4 decimales, como todo el dinero y todas las tasas de la casa. */
  value: string;
  unit: LegalParameterUnit;
  sourceUrl: string;
  /** Qué artículo y qué decreto. Es lo que se lee cuando alguien pregunta
   *  «¿de dónde sacaste esto?» tres años después. */
  sourceNote: string;
}

const LISR_PDF = 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf';
const LIVA_PDF = 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf';
const LFT_PDF = 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LFT.pdf';
const SUBSIDY_DECREE_2024 = 'https://dof.gob.mx/nota_detalle.php?codigo=5725287&fecha=01/05/2024';
const SUBSIDY_DECREE_2026 = 'https://dof.gob.mx/nota_detalle.php?codigo=5777649&fecha=31/12/2025';
const SUBSIDY_DECREE_2027 = 'https://dof.gob.mx/nota_detalle.php?codigo=5809124&fecha=28/12/2026';

/**
 * LISR arts. 34 and 35: the maximum rates the six seeded classes do not use
 * (MNE-001-1231). Last segment of the key, first day the rate was in force,
 * rate, and the fraction as the law in force words it. Migration 412 says where
 * each was read and loads these same rows; a unit test holds the two together.
 */
const LISR_INVESTMENT_RATES: ReadonlyArray<readonly [name: string, effectiveFrom: string, value: string, sourceNote: string]> = [
  ['historic_buildings', '2014-01-01', '0.1000',
    'LISR art. 34, fr. I, a): «10% para inmuebles declarados como monumentos arqueológicos, artísticos, históricos o patrimoniales, conforme a la Ley Federal sobre Monumentos y Zonas Arqueológicos, Artísticos e Históricos, que cuenten con el certificado de restauración expedido por el Instituto Nacional de Antropología e Historia o el Instituto Nacional de Bellas Artes.»'],
  ['train_fuel_pumps', '2014-01-01', '0.0300',
    'LISR art. 34, fr. II, a): «3% para bombas de suministro de combustible a trenes.»'],
  ['railway_tracks', '2014-01-01', '0.0500',
    'LISR art. 34, fr. II, b): «5% para vías férreas.»'],
  ['rolling_stock', '2014-01-01', '0.0600',
    'LISR art. 34, fr. II, c): «6% para carros de ferrocarril, locomotoras, armones y autoarmones.»'],
  ['track_machinery', '2014-01-01', '0.0700',
    'LISR art. 34, fr. II, d): «7% para maquinaria niveladora de vías, desclavadoras, esmeriles para vías, gatos de motor para levantar la vía, removedora, insertadora y taladradora de durmientes.»'],
  ['railway_signalling', '2014-01-01', '0.1000',
    'LISR art. 34, fr. II, e): «10% para el equipo de comunicación, señalización y telemando.»'],
  ['vessels', '2014-01-01', '0.0600',
    'LISR art. 34, fr. IV: «6% para embarcaciones.»'],
  ['crop_dusting_aircraft', '2014-01-01', '0.2500',
    'LISR art. 34, fr. V, a): «25% para los dedicados a la aerofumigación agrícola.» (fr. V, aircraft.)'],
  ['aircraft', '2014-01-01', '0.1000',
    'LISR art. 34, fr. V, b): «10% para los demás.» (fr. V, aircraft.)'],
  ['livestock_and_plants', '2014-01-01', '1.0000',
    'LISR art. 34, fr. IX: «100% para semovientes y vegetales.»'],
  ['telephone_towers_and_cables', '2014-01-01', '0.0500',
    'LISR art. 34, fr. X, a): «5% para torres de transmisión y cables, excepto los de fibra óptica.»'],
  ['telephone_radio_systems', '2014-01-01', '0.0800',
    'LISR art. 34, fr. X, b): «8% para sistemas de radio, incluyendo equipo de transmisión y manejo que utiliza el espectro radioeléctrico, tales como el de radiotransmisión de microonda digital o analógica, torres de microondas y guías de onda.»'],
  ['telephone_transmission', '2014-01-01', '0.1000',
    'LISR art. 34, fr. X, c): «10% para equipo utilizado en la transmisión, tales como circuitos de la planta interna que no forman parte de la conmutación y cuyas funciones se enfocan hacia las troncales que llegan a la central telefónica, incluye multiplexores, equipos concentradores y ruteadores.»'],
  ['telephone_switching', '2014-01-01', '0.2500',
    'LISR art. 34, fr. X, d): «25% para equipo de la central telefónica destinado a la conmutación de llamadas de tecnología distinta a la electromecánica.»'],
  ['telephone_other', '2014-01-01', '0.1000',
    'LISR art. 34, fr. X, e): «10% para los demás.» (fr. X, telephone communications.)'],
  ['satellite_space_segment', '2014-01-01', '0.0800',
    'LISR art. 34, fr. XI, a): «8% para el segmento satelital en el espacio, incluyendo el cuerpo principal del satélite, los transpondedores, las antenas para la transmisión y recepción de comunicaciones digitales y análogas, y el equipo de monitoreo en el satélite.»'],
  ['satellite_ground_equipment', '2014-01-01', '0.1000',
    'LISR art. 34, fr. XI, b): «10% para el equipo satelital en tierra, incluyendo las antenas para la transmisión y recepción de comunicaciones digitales y análogas y el equipo para el monitoreo del satélite.»'],
  ['accessibility_adaptations', '2014-01-01', '1.0000',
    'LISR art. 34, fr. XII: «100% para adaptaciones que se realicen a instalaciones que impliquen adiciones o mejoras al activo fijo, siempre que dichas adaptaciones tengan como finalidad facilitar a las personas con discapacidad a que se refiere el artículo 186 de esta Ley, el acceso y uso de las instalaciones del contribuyente.»'],
  ['renewable_energy', '2014-01-01', '1.0000',
    'LISR art. 34, fr. XIII: «100% para maquinaria y equipo para la generación de energía proveniente de fuentes renovables o de sistemas de cogeneración de electricidad eficiente.» Only while the equipment stays in operation at least 5 years after the year of the deduction (third paragraph).'],
  ['bicycles_and_electric_motorcycles', '2017-01-01', '0.2500',
    'LISR art. 34, fr. XIV: «25% para bicicletas convencionales, bicicletas y motocicletas cuya propulsión sea a través de baterías eléctricas recargables.» Added by the decree of DOF 30-11-2016, in force on 1 January 2017.'],
  ['real_estate_usufruct', '2022-01-01', '0.0500',
    'LISR art. 34, fr. XV: «5% para el derecho de usufructo constituido sobre un bien inmueble.» Added by the decree of DOF 12-11-2021, in force on 1 January 2022.'],
  ['machinery_electricity_and_milling', '2014-01-01', '0.0500',
    'LISR art. 35, fr. I: «5% en la generación, conducción, transformación y distribución de electricidad; en la molienda de granos; en la producción de azúcar y sus derivados; en la fabricación de aceites comestibles; en el transporte marítimo, fluvial y lacustre.»'],
  ['machinery_primary_metal_and_tobacco', '2014-01-01', '0.0600',
    'LISR art. 35, fr. II: «6% en la producción de metal obtenido en primer proceso; en la fabricación de productos de tabaco y derivados del carbón natural.»'],
  ['machinery_paper', '2014-01-01', '0.0700',
    'LISR art. 35, fr. III: «7% en la fabricación de pulpa, papel y productos similares.» Reworded by the decree of DOF 30-11-2016 (it dropped oil and gas); the rate is the one of 2014.'],
  ['machinery_metal_products_and_food', '2014-01-01', '0.0800',
    'LISR art. 35, fr. IV: «8% en la fabricación de vehículos de motor y sus partes; en la construcción de ferrocarriles y navíos; en la fabricación de productos de metal, de maquinaria y de instrumentos profesionales y científicos; en la elaboración de productos alimenticios y de bebidas, excepto granos, azúcar, aceites comestibles y derivados.»'],
  ['machinery_leather_and_chemicals', '2014-01-01', '0.0900',
    'LISR art. 35, fr. V: «9% en el curtido de piel y la fabricación de artículos de piel; en la elaboración de productos químicos, petroquímicos y farmacobiológicos; en la fabricación de productos de caucho y de plástico; en la impresión y publicación gráfica.»'],
  ['machinery_electric_transport_and_oil', '2014-01-01', '0.1000',
    'LISR art. 35, fr. VI: «10% en el transporte eléctrico; en infraestructura fija para el transporte, almacenamiento y procesamiento de hidrocarburos, en plataformas y embarcaciones de perforación de pozos, y embarcaciones de procesamiento y almacenamiento de hidrocarburos.» The hydrocarbon part was added by the decree of DOF 30-11-2016, in force on 1 January 2017; the rate is the one of 2014.'],
  ['machinery_textiles', '2014-01-01', '0.1100',
    'LISR art. 35, fr. VII: «11% en la fabricación, acabado, teñido y estampado de productos textiles, así como de prendas para el vestido.»'],
  ['machinery_mining_and_road_transport', '2014-01-01', '0.1200',
    'LISR art. 35, fr. VIII: «12% en la industria minera; en la construcción de aeronaves y en el transporte terrestre de carga y pasajeros. Lo dispuesto en esta fracción no será aplicable a la maquinaria y equipo señalada en la fracción II de este artículo.»'],
  ['machinery_air_transport_and_broadcasting', '2014-01-01', '0.1600',
    'LISR art. 35, fr. IX: «16% en el transporte aéreo; en la transmisión de los servicios de comunicación proporcionados por telégrafos y por las estaciones de radio y televisión.»'],
  ['machinery_restaurants', '2014-01-01', '0.2000',
    'LISR art. 35, fr. X: «20% en restaurantes.»'],
  ['machinery_construction_and_farming', '2014-01-01', '0.2500',
    'LISR art. 35, fr. XI: «25% en la industria de la construcción; en actividades de agricultura, ganadería, silvicultura y pesca.»'],
  ['machinery_research', '2014-01-01', '0.3500',
    'LISR art. 35, fr. XII: «35% para los destinados directamente a la investigación de nuevos productos o desarrollo de tecnología en el país.»'],
  ['machinery_computer_components', '2014-01-01', '0.5000',
    'LISR art. 35, fr. XIII: «50% en la manufactura, ensamble y transformación de componentes magnéticos para discos duros y tarjetas electrónicas para la industria de la computación.»'],
];

/**
 * Lo que se siembra, y sólo lo que se pudo fundamentar.
 *
 * TODO MÉXICO Y NADA DE ESTADOS UNIDOS, a propósito: el informe normativo de
 * EE. UU. está hecho pero sus cifras —wage base, FUTA, FMW, CCPA— entran con
 * J0.4 junto a las mexicanas del mismo lote. Sembrar hoy dos jurisdicciones a
 * medias haría creer que la tabla ya contesta por las dos.
 */
export const LEGAL_PARAMETERS_SEED: readonly LegalParameterSeedRow[] = [
  // ── MÍNIMOS DE LA LFT (T6 · #93) ───────────────────────────────────────
  //
  // Viven AQUÍ y no en el catálogo del panel, y la razón la escribe el propio
  // catálogo en su cabecera: lo que allí se declara es criterio del despacho,
  // y «la ley fija los mínimos —y ésos viven en la tabla de parámetros
  // legales, no aquí—». Un `min` en una PolicySpec sería una constante de
  // TypeScript sin fecha de entrada y sin fuente; estas dos tienen las dos.
  //
  // La fecha es la de la LEY, no la de captura. Las dos fracciones vienen del
  // texto original de la LFT de 1970, en vigor el 1 de mayo de 1970: fechar
  // esto en 2026 haría que todo finiquito con baja anterior se topara con
  // `not_yet_in_force` y dejara de calcularse.
  {
    jurisdiction: 'MX',
    key: 'aguinaldo.minimum_days',
    effectiveFrom: '1970-05-01',
    // Cuatro decimales aunque sean días: la casa guarda TODO valor legal así,
    // y hay una prueba que lo exige. Un formato uniforme es lo que permite
    // compararlos con decimal.js sin preguntarse de qué clase es cada uno.
    value: '15.0000',
    unit: 'days',
    sourceUrl: LFT_PDF,
    sourceNote:
      'LFT art. 87: «Los trabajadores tendrán derecho a un aguinaldo anual que deberá pagarse antes ' +
      'del día veinte de diciembre, equivalente a quince días de salario, por lo menos». The minimum ' +
      'is the law\'s; how many days the firm pays above it is the firm\'s own criterion and lives in ' +
      'the panel (`dias_aguinaldo`).',
  },
  {
    jurisdiction: 'MX',
    key: 'vacation_premium.minimum_rate',
    effectiveFrom: '1970-05-01',
    value: '0.2500',
    unit: 'rate',
    sourceUrl: LFT_PDF,
    sourceNote:
      'LFT art. 80: «Los trabajadores tendrán derecho a una prima no menor de veinticinco por ciento ' +
      'sobre los salarios que les correspondan durante el período de vacaciones». It is a minimum, and ' +
      'the article sets NO ceiling: paying more is a benefit, and it goes in the panel ' +
      '(`prima_vacacional_pct`).',
  },
  // ── IVA ────────────────────────────────────────────────────────────────
  {
    jurisdiction: 'MX',
    key: 'vat.standard_rate',
    // El 16 % no nació con la ley: la LIVA de 1978 llegó a 2009 con el 15 %.
    // Ésta es exactamente la clase de fecha que la tabla existe para guardar,
    // y la que una constante `IVA = 0.16` no puede contestar.
    effectiveFrom: '2010-01-01',
    value: '0.1600',
    unit: 'rate',
    sourceUrl: LIVA_PDF,
    sourceNote:
      'LIVA art. 1. The general rate went from 15 % to 16 % by the decree published in the DOF on ' +
      '07-12-2009, in force on 1 January 2010 (reform record: ' +
      'https://www.diputados.gob.mx/LeyesBiblio/ref/liva.htm). The 8 % rate of the border strip is ' +
      'NOT seeded here: it is not a LIVA rate —art. 2 is repealed— but a 50 % credit by an incentives ' +
      'decree, with a list of municipalities, and it comes with J0.4.',
  },

  // ── ISR: the two figures the CFDI ingestion reads on the CFDI date (MNE-001-326) ──
  {
    jurisdiction: 'MX',
    key: 'income_tax.cash_payment_deduction_limit',
    // La LISR vigente se publicó en el DOF el 11-12-2013 y entró en vigor el
    // 1 de enero de 2014 (art. Primero Transitorio). El límite venía del art.
    // 31-III de la ley anterior con el mismo importe; se fecha en la ley que
    // hoy rige y que es la que la fuente cita, no en la derogada.
    effectiveFrom: '2014-01-01',
    value: '2000.0000',
    unit: 'MXN',
    sourceUrl: LISR_PDF,
    sourceNote:
      'LISR art. 27 fr. III: payments over $2,000.00 are deductible only by transfer, nominative ' +
      'cheque, card or e-wallet. Law published in the DOF on 11-12-2013, in force since 1 January ' +
      '2014. The fuel exception —which applies even below that amount— is a RULE, not a parameter, ' +
      'and does not fit in this table.',
  },
  {
    jurisdiction: 'MX',
    key: 'income_tax.restaurant_deductible_rate',
    effectiveFrom: '2014-01-01',
    value: '0.0850',
    unit: 'rate',
    sourceUrl: LISR_PDF,
    sourceNote:
      'LISR art. 28 fr. XX: 91.5 % of restaurant consumption is not deductible, so the deductible ' +
      'share is 8.5 %, and only when paid by card, nominative cheque or e-wallet. Law in force since ' +
      '1 January 2014.',
  },

  // ── LISR art. 36 fr. II: the caps on the investment in automobiles (MNE-001-916) ──
  // Each dated by the decree that set it, read on 2026-12-18 in the Chamber of
  // Deputies' texts; migration 396 loads these same rows, and a unit test holds
  // the two together. Before 2017 an electric car had the general cap.
  {
    jurisdiction: 'MX',
    key: 'income_tax.investment_cap.automobile',
    effectiveFrom: '2014-01-01',
    value: '130000.0000',
    unit: 'MXN',
    sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/ref/lisr/LISR_orig_11dic13.pdf',
    sourceNote:
      'LISR art. 36 fr. II as published in the DOF on 11-12-2013: «Las inversiones en automóviles sólo serán ' +
      'deducibles hasta por un monto de $130,000.00.» In force on 1 January 2014. Not for a taxpayer whose ' +
      'business is renting cars and who uses them only for it (second paragraph).',
  },
  {
    jurisdiction: 'MX',
    key: 'income_tax.investment_cap.automobile',
    effectiveFrom: '2016-01-01',
    value: '175000.0000',
    unit: 'MXN',
    sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/ref/lisr/LISR_ref01_18nov15.pdf',
    sourceNote:
      'LISR art. 36 fr. II, first paragraph, reformed by the decree of DOF 18-11-2015: «hasta por un monto de ' +
      '$175,000.00». «El presente Decreto entrará en vigor el 1 de enero de 2016.» Unchanged in the text in ' +
      'force (https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, last reform DOF 13-11-2026).',
  },
  {
    jurisdiction: 'MX',
    key: 'income_tax.investment_cap.electric_automobile',
    effectiveFrom: '2017-01-01',
    value: '250000.0000',
    unit: 'MXN',
    sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/ref/lisr/LISR_ref02_30nov16.pdf',
    sourceNote:
      'LISR art. 36 fr. II, first paragraph, reformed by the decree of DOF 30-11-2016: cars propelled by ' +
      'rechargeable electric batteries, and electric cars that also have an internal-combustion or hydrogen ' +
      'engine, «sólo serán deducibles hasta por un monto de $250,000.00». In force on 1 January 2017. ' +
      'Unchanged in the text in force (last reform DOF 13-11-2026).',
  },

  // ── LISR arts. 34 and 35: the maximum rates `asset category create` gives a class (MNE-001-1231, 412) ──
  ...LISR_INVESTMENT_RATES.map(([name, effectiveFrom, value, sourceNote]): LegalParameterSeedRow => ({
    jurisdiction: 'MX',
    key: `income_tax.depreciation_max_rate.${name}`,
    effectiveFrom,
    value,
    unit: 'rate',
    sourceUrl: LISR_PDF,
    sourceNote,
  })),

  // ── UMA: la fila que justifica el tramo entero ─────────────────────────
  {
    jurisdiction: 'MX',
    key: 'uma.daily',
    // AQUÍ SE VE POR QUÉ `tax_parameters` NO BASTABA. Su llave es
    // UNIQUE(jurisdiction, tax_year): un valor por ejercicio. Pero la UMA no
    // entra en vigor el 1 de enero sino el 1 de FEBRERO, así que en 2026 hay
    // un mes entero —del 1 al 31 de enero— que se rige por la UMA del año
    // anterior. Con una fila por año esa pregunta no tiene respuesta; con
    // fecha de entrada, la tiene sola.
    effectiveFrom: '2026-02-01',
    value: '117.3100',
    unit: 'MXN',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5778072&fecha=09/01/2026',
    sourceNote:
      'Daily UMA 2026: $117.31 (monthly 3,566.22; annual 42,794.64), published by INEGI in the DOF ' +
      'on 09-01-2026. It governs from 1 FEBRUARY 2026, not from January: so says art. 5 of the Ley ' +
      'para Determinar el Valor de la UMA ' +
      '(https://www.diputados.gob.mx/LeyesBiblio/pdf/LDVUMA_301216.pdf), which gives INEGI the first ' +
      'ten days of January to publish it and sets its entry into force on 1 February. January 2026 ' +
      'is governed by the 2025 UMA, which this tranche does NOT seed: asking for a January date ' +
      'fails closed, which is the right answer while that row does not exist.',
  },

  // ── Subsidio al empleo 2026 (#298) ─────────────────────────────────────
  //
  // The same five rows migration 095 loads — the payroll engine reads them on
  // every Mexican paycheck, so an install that only migrates must have them
  // too (the 082 reason). The MONTHLY UMA is the published figure, not
  // `uma.daily × 30.4`: the decree names the monthly value, and rounding it
  // here would be a second rounding under the one the policy
  // `subsidio_al_empleo_redondeo` declares.
  {
    jurisdiction: 'MX',
    key: 'uma.monthly',
    effectiveFrom: '2025-02-01',
    value: '3439.4600',
    unit: 'MXN',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5746930&fecha=10/01/2025',
    sourceNote:
      'UMA 2025 published by INEGI in the DOF on 10-01-2025: daily 113.14, monthly 3,439.46, annual ' +
      '41,273.52, in force from 1 February 2025 (LDVUMA art. 5). It governs January 2026, which is why ' +
      'the January 2026 subsidy rate is applied to it.',
  },
  {
    jurisdiction: 'MX',
    key: 'uma.monthly',
    effectiveFrom: '2026-02-01',
    value: '3566.2200',
    unit: 'MXN',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5778072&fecha=09/01/2026',
    sourceNote:
      'UMA 2026 published by INEGI in the DOF on 09-01-2026: daily 117.31, monthly 3,566.22, annual ' +
      '42,794.64, in force from 1 February 2026 (LDVUMA art. 5).',
  },
  {
    jurisdiction: 'MX',
    key: 'employment_subsidy.uma_monthly_rate',
    effectiveFrom: '2026-01-01',
    value: '0.1559',
    unit: 'rate',
    sourceUrl: SUBSIDY_DECREE_2026,
    sourceNote:
      'Decreto que modifica el subsidio para el empleo, DOF 31-12-2025, Segundo transitorio: in January ' +
      '2026 the monthly subsidy is 15.59 % of the monthly UMA in force, which is still the 2025 UMA ' +
      '(= 536.21 rounded once to the cent).',
  },
  {
    jurisdiction: 'MX',
    key: 'employment_subsidy.uma_monthly_rate',
    effectiveFrom: '2026-02-01',
    value: '0.1502',
    unit: 'rate',
    sourceUrl: SUBSIDY_DECREE_2026,
    sourceNote:
      'Decreto que modifica el subsidio para el empleo, DOF 31-12-2025: the monthly subsidy is 15.02 % ' +
      'of the monthly UMA (= 535.65 with the 2026 UMA); for periods shorter than a month it is divided ' +
      'by 30.4 and multiplied by the days. How to round is the policy subsidio_al_empleo_redondeo.',
  },
  {
    jurisdiction: 'MX',
    key: 'employment_subsidy.monthly_income_cap',
    effectiveFrom: '2026-01-01',
    value: '11492.6600',
    unit: 'MXN',
    sourceUrl: SUBSIDY_DECREE_2026,
    sourceNote:
      'Decreto que modifica el subsidio para el empleo, DOF 31-12-2025: only workers whose monthly ' +
      'income does not exceed 11,492.66 receive the subsidy. Replaces the 10,171.00 of the DOF ' +
      '31-12-2024 decree.',
  },
  // 2027 (#953, MNE-001-638): the same three rows migration 429 loads. The 2027 UMA is not here yet.
  {
    jurisdiction: 'MX',
    key: 'employment_subsidy.uma_monthly_rate',
    effectiveFrom: '2027-01-01',
    value: '0.1782',
    unit: 'rate',
    sourceUrl: SUBSIDY_DECREE_2027,
    sourceNote:
      '«Decreto por el que se modifica el diverso que otorga el subsidio para el empleo», DOF ' +
      '28-12-2026, Segundo transitorio: in January 2027 the monthly UMA is multiplied «por 17.82%, en ' +
      'sustitución del porcentaje de 17.13%». The UMA in force that month is still the 2026 one, ' +
      '3,566.22 (= 635.50 rounded once to the cent). Read on 2026-12-29.',
  },
  {
    jurisdiction: 'MX',
    key: 'employment_subsidy.uma_monthly_rate',
    effectiveFrom: '2027-02-01',
    value: '0.1713',
    unit: 'rate',
    sourceUrl: SUBSIDY_DECREE_2027,
    sourceNote:
      '«Decreto por el que se modifica el diverso que otorga el subsidio para el empleo», DOF ' +
      '28-12-2026, Artículo Único: the monthly subsidy is 17.13 % of the monthly UMA; for periods ' +
      'shorter than a month it is divided by 30.4 and multiplied by the days. In force from 1 January ' +
      '2027, and from 1 February for this rate (its Segundo transitorio gives January another one). ' +
      'Its recitals give 635.38 a month for it. How to round is the policy ' +
      'subsidio_al_empleo_redondeo. Read on 2026-12-29.',
  },
  {
    jurisdiction: 'MX',
    key: 'employment_subsidy.monthly_income_cap',
    effectiveFrom: '2027-01-01',
    value: '12699.3900',
    unit: 'MXN',
    sourceUrl: SUBSIDY_DECREE_2027,
    sourceNote:
      '«Decreto por el que se modifica el diverso que otorga el subsidio para el empleo», DOF ' +
      '28-12-2026, Artículo Único: only workers whose monthly income does not exceed 12,699.39 receive ' +
      'the subsidy. Replaces the 11,492.66 of the DOF 31-12-2025 decree from 1 January 2027 (its ' +
      'Primero transitorio). Read on 2026-12-29.',
  },

  // ── The subsidy in excess of the ISR (#600, MNE-001-440) ───────────────
  //
  // The same two rows migration 329 loads. The share of the subsidy in excess
  // of the ISR that the employer pays to the worker in cash: all of it until
  // 30 April 2024, none of it since. Law with a date, not a policy of the firm.
  {
    jurisdiction: 'MX',
    key: 'employment_subsidy.excess_over_isr_paid_share',
    effectiveFrom: '2014-01-01',
    value: '1.0000',
    unit: 'rate',
    sourceUrl: LISR_PDF,
    sourceNote:
      'Decreto DOF 11-12-2013 (the one that issues the LISR), Artículo Décimo, fracción I, in force 1 ' +
      'January 2014 (its Transitorio Primero): when the ISR of art. 96 is smaller than the employment ' +
      'subsidy, «el retenedor deberá entregar al contribuyente la diferencia que se obtenga», and may ' +
      'credit what it hands over against its own ISR or the ISR withheld from others. 1 = the whole ' +
      'excess over the ISR is paid to the worker in cash.',
  },
  {
    jurisdiction: 'MX',
    key: 'employment_subsidy.excess_over_isr_paid_share',
    effectiveFrom: '2024-05-01',
    value: '0.0000',
    unit: 'rate',
    sourceUrl: SUBSIDY_DECREE_2024,
    sourceNote:
      'Decreto que otorga el subsidio para el empleo, DOF 01-05-2024, Artículo Segundo, in force 1 May ' +
      '2024 (its Transitorio Primero): when the ISR is smaller than the subsidy, «la diferencia no ' +
      'podrá aplicarse contra el impuesto que resulte a su cargo posteriormente, ni se entregará ' +
      'cantidad alguna por concepto del subsidio para el empleo». 0 = nothing of the excess over the ' +
      'ISR is paid; it replaces the Artículo Décimo of the DOF 11-12-2013 decree.',
  },

  // ── The separation exemption (MNE-001-375 · #194) ──────────────────────
  //
  // Seeded here first, by the coordinator's decision on #194; migration 357
  // (MNE-001-328) loads the same row, so that a base that ran only the
  // migrations passes doctor's legal-parameters-in-force-today. The value is
  // in UMA, not pesos: the peso figure moves every February with the UMA, and
  // is computed at the termination date.
  {
    jurisdiction: 'MX',
    key: 'income_tax.exempt_cap.separation_uma_per_year_of_service',
    effectiveFrom: '2016-01-28',
    value: '90.0000',
    unit: 'UMA',
    sourceUrl: LISR_PDF,
    sourceNote:
      'LISR art. 93 fr. XIII: seniority premiums, retirement, indemnities and other separation payments ' +
      'are exempt «hasta por el equivalente a noventa veces el salario mínimo general del área geográfica ' +
      'del contribuyente por cada año de servicio»; «Toda fracción de más de seis meses se considerará un ' +
      'año completo»; the excess is taxed. Text of the LISR in force since 2014-01-01 (DOF 11-12-2013). ' +
      'In UMA since the desindexation decree (DOF 27-01-2016, third transitory article), in force the ' +
      'next day, as the other art. 93 caps (migrations 094, 106, 164).',
  },

  // ── The PTU (MNE-001-854 · #111) ───────────────────────────────────────
  //
  // Both resolutions of the National Commission were read on dof.gob.mx on 2026-12-01.
  // The Sixth (DOF 18-09-2020) revised nothing: it kept the 10 % and has no
  // transitory article, so it dates nothing. The date is the Fifth's (DOF
  // 03-02-2009), in force the day after its publication. A row dated 2020
  // would say a new figure began then, and the Sixth says the opposite.
  // Migration 353 loads this same row; a unit test holds the two together.
  // The Fourth's (DOF 26-12-1996, MNE-001-1050) is the same 10 % from 1997 to the
  // Fifth, which abrogates it: migration 413 loads that row, held by the same test.
  {
    jurisdiction: 'MX',
    key: 'ptu.rate',
    effectiveFrom: '1997-01-01',
    value: '0.1000',
    unit: 'rate',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=4907063&fecha=26/12/1996',
    sourceNote:
      'LFT art. 117: the workers share in the profits by the percentage the Comisión Nacional ' +
      'sets. Resolution of the Fourth Comisión Nacional para la Participación de los Trabajadores ' +
      'en las Utilidades de las Empresas, signed 10-12-1996, DOF 26-12-1996 (second publication), ' +
      'first resolution: «Los trabajadores participarán en un diez por ciento de las utilidades de ' +
      'las empresas en las que presten sus servicios», and the second takes as profit «la renta ' +
      'gravable, determinada según lo dispuesto en la Ley del Impuesto sobre la Renta». In force ' +
      '«el día 1 de enero de 1997» (its first transitory article), until the Fifth (DOF ' +
      '03-02-2009, https://dof.gob.mx/nota_detalle.php?codigo=5079190&fecha=03/02/2009), whose ' +
      'second transitory article abrogates it and which has its own row from 04-02-2009. Both ' +
      'texts read on dof.gob.mx on 2026-12-22.',
  },
  {
    jurisdiction: 'MX',
    key: 'ptu.rate',
    effectiveFrom: '2009-02-04',
    value: '0.1000',
    unit: 'rate',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5600763&fecha=18/09/2020',
    sourceNote:
      'LFT art. 117: the workers share in the profits by the percentage the Comisión Nacional sets. ' +
      'Resolution of the Sixth Comisión Nacional para la Participación de los Trabajadores en las ' +
      'Utilidades de las Empresas, signed 09-09-2020, DOF 18-09-2020: the share «deberá mantenerse en el ' +
      '10% aplicable sobre la renta gravable», and the determinations in force subsist; it sets no date. ' +
      'The 10 % in force is the Fifth Comisión Nacional resolution (DOF 03-02-2009, ' +
      'https://dof.gob.mx/nota_detalle.php?codigo=5079190&fecha=03/02/2009): «será del diez por ciento ' +
      'aplicable sobre la renta gravable», in force the day after its publication (its first transitory ' +
      'article), 04-02-2009. Both texts read on dof.gob.mx on 2026-12-01.',
  },

  // ── Salarios mínimos ───────────────────────────────────────────────────
  {
    jurisdiction: 'MX',
    key: 'minimum_wage.daily_general',
    effectiveFrom: '2026-01-01',
    value: '315.0400',
    unit: 'MXN',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5775534&fecha=09/12/2025',
    sourceNote:
      'General minimum wage 2026: $315.04 a day, set by CONASAMI and published in the DOF on ' +
      '09-12-2025, in force since 1 January 2026 (a 13 % increase: 6.5 % plus the Monto ' +
      'Independiente de Recuperación of 17.01).',
  },
  {
    jurisdiction: 'MX',
    key: 'minimum_wage.daily_border_zone',
    effectiveFrom: '2026-01-01',
    value: '440.8700',
    unit: 'MXN',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5775534&fecha=09/12/2025',
    sourceNote:
      'Minimum wage of the Zona Libre de la Frontera Norte 2026: $440.87 a day (a 5 % increase), ' +
      'same CONASAMI resolution published in the DOF on 09-12-2025, in force since 1 January 2026.',
  },
  // 2027: migration 407 loads these two rows word for word (MNE-001-637).
  {
    jurisdiction: 'MX',
    key: 'minimum_wage.daily_general',
    effectiveFrom: '2027-01-01',
    value: '348.1200',
    unit: 'MXN',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5808309&fecha=21/12/2026',
    sourceNote:
      'General minimum wage 2027: $348.12 a day in the Zona del Salario Mínimo General, set by the ' +
      'resolution of the Consejo de Representantes of CONASAMI dated 07-12-2026, DOF 21-12-2026, in ' +
      'force from 1 January 2027. Third resolutive: «En 10.5% en la Zona del Salario Mínimo General ' +
      '(ZSMG), con lo que será de 348.12 pesos por jornada diaria de trabajo; que se compone de ' +
      '11.83 pesos de MIR más un aumento por fijación de 6.5%.» Read on 2026-12-22.',
  },
  {
    jurisdiction: 'MX',
    key: 'minimum_wage.daily_border_zone',
    effectiveFrom: '2027-01-01',
    value: '462.9100',
    unit: 'MXN',
    sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5808309&fecha=21/12/2026',
    sourceNote:
      'Minimum wage of the Zona Libre de la Frontera Norte 2027: $462.91 a day, same CONASAMI ' +
      'resolution, DOF 21-12-2026, in force from 1 January 2027. Third resolutive: «En 5.0% en la ' +
      'Zona Libre de la Frontera Norte (ZLFN), con lo que será de 462.91 pesos por jornada diaria ' +
      'de trabajo. En este caso el MIR es de cero pesos.» Its municipalities are those of the 2026 ' +
      'resolution. Read on 2026-12-22.',
  },
];

export interface LegalParametersSeedResult {
  /** Cuántas filas trae la semilla. */
  offered: number;
  /** Cuántas se insertaron de verdad en esta corrida. */
  inserted: number;
  /** Las que ya estaban con esa misma fecha de entrada: la semilla es
   *  idempotente y correrla dos veces no duplica ni pisa. */
  alreadyPresent: number;
}

/**
 * Siembra los parámetros legales de arriba. Idempotente por
 * (jurisdiction, key, effective_from), que es la unicidad que la 080 declara.
 *
 * NO PISA LO QUE YA ESTÉ, y es deliberado: `DO NOTHING` en vez de `DO UPDATE`.
 * Si alguien cargó otro valor para esa misma fecha de entrada, esta semilla no
 * lo corrige en silencio — corregir un parámetro legal es un acto con fuente y
 * con razón, no un efecto colateral de volver a sembrar. Y una ley que CAMBIA
 * no se corrige: entra como fila nueva con su propia fecha, y la vieja deja de
 * regir sola. Ése es todo el modelo.
 *
 * @param client para sembrar DENTRO de la transacción del llamador.
 */
export async function seedLegalParameters(
  opts: { client?: pg.PoolClient } = {}
): Promise<LegalParametersSeedResult> {
  const run = opts.client
    ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => opts.client!.query<T>(sql, params)
    : query;

  // Un solo INSERT con UNNEST y no seis viajes: la semilla corre en cada
  // `npm run seed` y en las pruebas de integración que necesiten la tabla.
  // El mismo patrón que la siembra del c_CodAgrup (F07a).
  const r = await run(
    `INSERT INTO legal_parameters
       (jurisdiction, key, effective_from, value, unit, source_url, source_note)
     SELECT * FROM UNNEST(
       $1::char(2)[], $2::varchar[], $3::date[], $4::text[],
       $5::varchar[], $6::text[], $7::text[]
     ) AS t(jurisdiction, key, effective_from, value, unit, source_url, source_note)
     ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING`,
    [
      LEGAL_PARAMETERS_SEED.map((p) => p.jurisdiction),
      LEGAL_PARAMETERS_SEED.map((p) => p.key),
      LEGAL_PARAMETERS_SEED.map((p) => p.effectiveFrom),
      LEGAL_PARAMETERS_SEED.map((p) => p.value),
      LEGAL_PARAMETERS_SEED.map((p) => p.unit),
      LEGAL_PARAMETERS_SEED.map((p) => p.sourceUrl),
      LEGAL_PARAMETERS_SEED.map((p) => p.sourceNote),
    ]
  );

  const inserted = r.rowCount ?? 0;
  return {
    offered: LEGAL_PARAMETERS_SEED.length,
    inserted,
    alreadyPresent: LEGAL_PARAMETERS_SEED.length - inserted,
  };
}
