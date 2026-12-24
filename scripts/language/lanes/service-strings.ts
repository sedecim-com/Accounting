/**
 * SPANISH PROSE STILL WRITTEN IN THE SERVICES, THE API, THE AGENT, AUTH AND
 * THE DATABASE LAYER (MNE-001-153, #151)
 *
 *   npx tsx scripts/language/lanes/service-strings.ts           one line per string: file:line, text
 *   npx tsx scripts/language/lanes/service-strings.ts | wc -l   the lane's number
 *   npx tsx scripts/language/lanes/service-strings.ts <path>    the same for one file or folder
 *
 * `extract.ts` left `src/services/` out of `spanish-user-strings-cli` until I9
 * gave `AppError` a key, and said the services lane would then be born next to
 * it with its own number. I9·1 (#248) did: an error can carry `{ key, params }`
 * (`src/utils/errors.ts`) and each surface renders it in the reader's language.
 * This is that lane. It counts per file, so I9 by folder (MNE-001-154 for
 * `src/services/accounting`, MNE-001-480 for the rest) can pay it one folder at
 * a time, and no new message can be born in Spanish without the ratchet seeing
 * it. It is step S11 of the D14 plan on #141, widened there to `src/ai`,
 * `src/auth` and `src/database`.
 *
 * THE SAME RECOGNIZER AS THE CLI LANE, NOT A NARROWER ONE. A literal counts when
 * `userStrings` in `../extract.ts` counts it: Spanish prose of two words or
 * more, outside a data position (an import specifier, a property key, a literal
 * type, a `case` label, a side of `===`, a member of a compared list, the first
 * argument of `t()`) and not SQL. It is not narrowed to the arguments of `new
 * …Error(…)`: a message reaches the error, the response or the screen through
 * variables and local helpers, and a list of sinks that falls short makes a file
 * publish zero with Spanish in it (`extract.ts` explains it for the CLI, and it
 * holds here). Measured on 16 Nov 2026, only 695 of the 1,654 service hits were
 * direct arguments of an error constructor. Keeping the population exactly the
 * extractor's also keeps «this file is at zero» meaning «the extractor has
 * nothing left to do here».
 *
 * LOG LINES ARE COUNTED. There were six when the lane was written, three of
 * them `logger.warn` in `src/services/accounting/period-close.ts` that tell
 * the user which panel command to run. Leaving logs out would need a list of sinks, the thing this
 * lane does not keep; turning one into English needs no key.
 *
 * THREE FILES ARE LEFT OUT, by name and with the reason in `SERVICE_EXCLUDED`.
 * The test pins that what the recognizer still finds in the law seed is only
 * its «…» quotes, and in the CFDI catalogues only the values of SAT_CATALOGS,
 * so new Spanish prose in either still shows up red.
 *
 * SOME STRINGS ARE LEFT OUT ONE BY ONE, by file and exact text, each with its
 * reason in `SERVICE_DATA_STRINGS`: they are data inside a file that also holds
 * messages, so leaving the file out would hide the next message. The test pins
 * that every entry still names a string of its file: a text that changes is
 * counted again, and an entry whose text left the code is removed.
 *
 * The lanes are disjoint: `spanish-user-strings-cli` walks `src/cli/`, this
 * one the five folders of `SERVICE_SURFACES`, and the two English CLI lanes
 * only `src/cli/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Lane, LaneMeter } from '../lane.js';
import { tsFilesUnder, userStrings, type UserString } from '../extract.js';
import { exitWhenDrained } from '../../lib/exit-when-drained.js';

/** The repository root: this file lives in `scripts/language/lanes/`. */
const ROOT = path.resolve(__dirname, '..', '..', '..');

const LANE_ID = 'spanish-user-strings-services';
const EXAMPLE_COUNT = 8;

/** The folders the lane walks, in the order they are listed. */
export const SERVICE_SURFACES = ['src/services', 'src/api', 'src/ai', 'src/auth', 'src/database'] as const;

/**
 * The files the lane does not count, each with the reason. Adding one changes
 * the population of a published lane, so it is done in view, with its reason.
 */
export const SERVICE_EXCLUDED: Readonly<Record<string, string>> = {
  'src/services/accounting/sat-agrupadores-catalogo.ts':
    'generated data: the official names of the SAT grouping code (c_CodAgrup, Anexo 24 of the RMF 2026, ' +
    'DOF 13 Jan 2026), which go to the authority as published and are never translated',
  'src/services/jurisdiction/legal-parameters-seed.ts':
    'each source note is English; the Spanish left is the law quoted verbatim in «…» in its official ' +
    'language, as the evidence for the figure, and a translated quote would no longer be the law',
  // MNE-001-728 (#151): the ruling of I9 by folder, part 5, on the data of src/services/xml-ingestion.
  'src/services/xml-ingestion/sat-catalogs.ts':
    'data: the SAT\'s own descriptions of c_RegimenFiscal, c_UsoCFDI, c_MetodoPago, c_FormaPago and the ' +
    'cancellation reasons, the authority\'s names as published (rule 5 of docs/language.md), never translated',
  'src/services/xml-ingestion/withholding-families.ts':
    'data: the SAT\'s own description of each c_ClaveProdServ family the VAT withholding reads, as the catalogue ' +
    'publishes it (rule 5 of docs/language.md, MNE-001-1313), never translated',
};

/** The reasons of `SERVICE_DATA_STRINGS` that more than one entry gives. */
const BANK_HEADER_ALIAS =
  'data: the heading a bank prints in its CSV, compared with the file; translated, the file is not read (MNE-001-829)';
const AUDIT_REASON =
  'stored: the reason of an audit row, which keeps its language (rule 3 of docs/language.md, MNE-001-826 and 845)';
const MATCH_NOTE =
  'stored: the note of a bank match row, which keeps its language (rule 3 of docs/language.md, MNE-001-826)';
const LAW_QUOTE = 'the article of the LISR that sets the rate, in the words of the law (MNE-001-845)';
const CHART_NAME =
  'the name or description of an account of the seeded Mexican chart, which the books of an entity keep (MNE-001-1226)';
const STORED_ENTRY = 'stored: the text of a posted entry or of its lines, which keeps its language (MNE-001-1226)';
const SAT_PAYROLL_CONCEPT =
  'the concept a payroll receipt states, in the words of the SAT\'s guide and catalogues for its key (MNE-001-1315)';
const BACKUP_MANIFEST =
  'stored: the manifest written beside the backup or the export, which no command prints and keeps its language ' +
  '(rule 3 of docs/language.md, MNE-001-733)';
const DEAD_DELIVERY =
  'stored: webhook_deliveries.error_message, which keeps its language (rule 3 of docs/language.md, MNE-001-733)';
const PAC_DOCUMENT = 'the XML a certification provider exchanges, with the element names of its contract (MNE-001-733)';

/**
 * The single strings the lane does not count: file, exact text as the lane
 * lists it, and the reason. Only for data in a file that also holds messages;
 * a sentence a person reads takes a key instead.
 */
export const SERVICE_DATA_STRINGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // MNE-001-826 to 829 (#1368): what is left of src/services/banking once its messages have a key.
  'src/services/banking/parsers/perfiles-csv.ts': {
    'fecha de operacion': BANK_HEADER_ALIAS,
    'fecha operacion': BANK_HEADER_ALIAS,
    'fecha de liquidacion': BANK_HEADER_ALIAS,
    'fecha liquidacion': BANK_HEADER_ALIAS,
    'descripcion movimiento': BANK_HEADER_ALIAS,
    'fecha valor': BANK_HEADER_ALIAS,
  },
  'src/services/banking/reconciliation-adjustments.ts': {
    'Conciliación bancaria {end_date} · {nombre_de_cuenta} · {tipo}':
      'stored: the description of the entry, which the SAT journal XML carries as its concept (MNE-001-173)',
    'Ajuste de conciliación bancaria ({tipo}) detectado en la sesión {sessionId}. El importe sale del extracto; la cuenta {cuenta} es una propuesta y por eso esto es un borrador: la conciliación no contabiliza por su cuenta.':
      'stored: ai_drafts.ai_reasoning, which keeps its language (rule 3 of docs/language.md)',
  },
  'src/services/banking/reconciliation-service.ts': {
    'clasificación de partidas conciliatorias': AUDIT_REASON,
    'Contabilizado por `bank reconciliation post` sobre la sesión {sesionId}, cuya aprobación firmó este ajuste.':
      'stored: ai_drafts.review_notes, which keeps its language (rule 3 of docs/language.md, MNE-001-826)',
    'Ajuste {ajusteId} contabilizado por bank reconciliation post': MATCH_NOTE,
  },
  'src/services/banking/reconciling-items.ts': {
    'fecha_esperada = ${length}::date': 'SQL, not prose: one assignment of an UPDATE built by parts',
  },
  'src/services/banking/treasury-posting.ts': {
    'Cotejo automático del cargo que este asiento explica': MATCH_NOTE,
    'Cotejo automático del abono que este asiento explica': MATCH_NOTE,
    'Cobro del cheque {value}': AUDIT_REASON,
  },
  // MNE-001-845 to 847 (#1370): the same of src/services/assets.
  'src/services/assets/asset-service.ts': {
    'LISR art. 34, fr. I, inciso b) — construcciones, los demás casos': LAW_QUOTE,
    'LISR art. 34, fr. VII — computadoras de escritorio y portátiles, servidores, impresoras, lectores ópticos, digitalizadores y concentradores de red':
      LAW_QUOTE,
    'LISR art. 34, fr. VI — automóviles, autobuses, camiones de carga, tractocamiones, montacargas y remolques': LAW_QUOTE,
    'Alta de activo fijo ({name})': AUDIT_REASON,
  },
  // MNE-001-733 (#1369): what is left of the small folders once their messages have a key.
  'src/services/accruals/provisions-run.ts': {
    'LFT 120: 10 % de la renta gravable de la entidad, no del salario de la persona.':
      'stored: benefit_provision_schedules.calculation_metadata, the reason an auditor reads with the row, which keeps its language (MNE-001-733)',
    'LFT 162: beneficio por terminación de largo plazo, exige valuación actuarial (NIF D-3).':
      'stored: benefit_provision_schedules.calculation_metadata, the reason an auditor reads with the row, which keeps its language (MNE-001-733)',
  },
  'src/services/backup/backup-service.ts': {
    'ESTE VOLCADO NO ESTÁ ACOTADO A NINGÚN INQUILINO: lleva los datos SIN REDACTAR de todos los que haya en la instalación (ver `alcance.inquilinos`). Para el archivo de UN despacho, `mnemosine backup export --tenant <id>`.':
      BACKUP_MANIFEST,
    'La bóveda: su carpeta cifrada (VAULT_DIR) y su archivo de llave (VAULT_KEY_FILE), o el gestor de secretos. Sin ella, las credenciales guardadas no se pueden usar tras restaurar; `vault` nombra el backend y la llave que hacen falta. Copia la carpeta con cada respaldo y guarda la llave aparte.':
      BACKUP_MANIFEST,
    'ENCRYPTION_KEY del entorno: sin ella, los datos bancarios cifrados quedan ilegibles.': BACKUP_MANIFEST,
    'Los archivos XML/PDF que vivan fuera de la base (rutas en cfdi_xml_url / pdf_url).': BACKUP_MANIFEST,
    'El archivado continuo (WAL/PITR) del motor: esto es un volcado lógico puntual, no un punto de recuperación arbitrario.':
      BACKUP_MANIFEST,
  },
  'src/services/backup/exportacion-inquilino.ts': {
    'La llave del vault (.mnemosine-vault/vault.key o el gestor de secretos) y ENCRYPTION_KEY: viven fuera de la base, así que las credenciales fiscales y los datos bancarios cifrados de este archivo son texto ilegible sin ellas.':
      BACKUP_MANIFEST,
    '`users.password_hash`: es un verificador de credencial, no un dato contable. Las demás columnas de los usuarios del despacho SÍ viajan, porque las filas exportadas los citan por `created_by` y sin ellos no se pueden leer — también en un alcance de entidad, de modo que `accessible_entities` puede nombrar los ids de las OTRAS sociedades del despacho. Sus IDS, nunca sus datos: ninguna fila de esas sociedades entra en un archivo de entidad.':
      BACKUP_MANIFEST,
    '`sessions`: sus `refresh_token_hash` son credenciales VIVAS. Una sesión no es un hecho contable y reponerla es entrar de nuevo, así que no sale de la base.':
      BACKUP_MANIFEST,
    '`identities`: el enlace de identidad federada (proveedor, subject, emisor) es del camino de autenticación, corre antes del contexto de inquilino y no atribuye ningún asiento.':
      BACKUP_MANIFEST,
    '`migrations`: describe el ESQUEMA, no al inquilino. Su estado viaja resumido en `esquema.ultimaMigracion`, que es lo que hace falta para saber contra qué código leer esto.':
      BACKUP_MANIFEST,
    'Los datos de referencia globales (`tax_parameters`, `tax_tables`): no son de nadie en particular y los repone el esquema, no este archivo. Los tipos de cambio (`exchange_rates`) SÍ viajan en el alcance «inquilino»: los que registró el despacho y los compartidos de la instalación, que llevan `tenant_id` vacío.':
      BACKUP_MANIFEST,
    'Los archivos XML/PDF que vivan fuera de la base (rutas en cfdi_xml_url / pdf_url).': BACKUP_MANIFEST,
    'su `entity_id` no es una entidad legal: es la mitad del par polimórfico (entity_type, entity_id) que apunta al objeto auditado, sin clave foránea a legal_entities. Acotar por esa columna daría cero filas y las perdería en silencio. Va completa en el alcance «inquilino».':
      BACKUP_MANIFEST,
    'sólo lleva tenant_id: es un hecho del despacho y no hay columna por la que acotarlo a una entidad. Va completa en el alcance «inquilino».':
      BACKUP_MANIFEST,
    'cuelga de "{padre}", que queda fuera de un alcance de entidad': BACKUP_MANIFEST,
  },
  'src/services/integrations/mexico/pac/finkok-adapter.ts': {
    '<?xml version="1.0"?><Acuse Fecha="{value}" RfcEmisor="{rfcEmisor}">\n  <Folios><UUID>{uuid}</UUID><EstatusUUID>201</EstatusUUID></Folios>\n</Acuse>':
      PAC_DOCUMENT,
  },
  'src/services/integrations/mexico/pac/simulacion.ts': {
    'SIMULADO: folio fabricado por un adaptador de pruebas, no emitido por el SAT.':
      'stored: the line added to invoices.memo, which keeps its language (rule 3 of docs/language.md, MNE-001-733)',
  },
  'src/services/integrations/mexico/pac/sovos-reachcore-adapter.ts': {
    'Advantage Security, S. de R.L. de C.V. (Reachcore)':
      'the registered name of the certification provider, as the SAT authorizes it (MNE-001-733)',
    'RC Timbre v6.0 — TimbrarComprobante (el XML se sella de nuestro lado)':
      'the service contracted from the provider, in a description no surface prints (MNE-001-733)',
    '<?xml version="1.0" encoding="utf-8"?>\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cus="{NS_CONTRATO}">\n  <s:Body>\n    <cus:TimbrarComprobante>\n      <cus:ApiKey>{escapar}</cus:ApiKey>\n      <cus:Comprobante><![CDATA[{seguro}]]></cus:Comprobante>\n    </cus:TimbrarComprobante>\n  </s:Body>\n</s:Envelope>':
      PAC_DOCUMENT,
    '<?xml version="1.0" encoding="utf-8"?>\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cus="{NS_CONTRATO}">\n  <s:Body>\n    <cus:CancelarSolicitudFirmada>\n      <cus:ApiKey>{escapar}</cus:ApiKey>\n      <cus:RfcEmisor>{escapar2}</cus:RfcEmisor>\n      <cus:Uuid>{escapar3}</cus:Uuid>\n      <cus:Motivo>{reason}</cus:Motivo>\n      {value}\n    </cus:CancelarSolicitudFirmada>\n  </s:Body>\n</s:Envelope>':
      PAC_DOCUMENT,
  },
  'src/services/payroll/mx/cfdi-nomina-generator.ts': {
    'Ajuste en Subsidio para el empleo (efectivamente entregado al trabajador)': SAT_PAYROLL_CONCEPT,
    'Subsidio efectivamente entregado que no correspondía': SAT_PAYROLL_CONCEPT,
    'ISR ajustado por subsidio': SAT_PAYROLL_CONCEPT,
    'Ajuste al Subsidio Causado': SAT_PAYROLL_CONCEPT,
  },
  'src/services/reporting/report-service.ts': {
    '{length} account(s) fail SaldoIni + Debe − Haber = SaldoFin; see descuadres.':
      'an English sentence: Debe, Haber, SaldoIni and SaldoFin are the attributes of the Anexo 24 trial balance (MNE-001-733)',
  },
  'src/services/webhooks/politica-reintento.ts': {
    'ENTREGA MUERTA': DEAD_DELIVERY,
    'sin error registrado': DEAD_DELIVERY,
    '{MUERTA_PREFIJO} tras {intentos} intento(s): no se reintentará automáticamente. Último fallo: {causa}':
      DEAD_DELIVERY,
  },
  // MNE-001-1226 (#1373): what is left of src/services/accounting once its messages have a key.
  'src/services/accounting/account-roles-backfill.ts': {
    '{origin}: el rol {role} se añadió a la semilla después del alta': AUDIT_REASON,
    '{origin}: la semilla crea {code} para el rol {role}, y el catálogo no la tenía': AUDIT_REASON,
    'BAN-1 (#324): {fromCode} tiene subcuentas; el rol pasa a la hoja {toCode}': AUDIT_REASON,
  },
  'src/services/accounting/chart-seed.ts': {
    'Caja y Bancos': CHART_NAME,
    'Cuentas por Cobrar': CHART_NAME,
    'Activo Fijo': CHART_NAME,
    'Equipo de Cómputo': CHART_NAME,
    'Equipo de Transporte': CHART_NAME,
    'Herramientas, Dados, Troqueles y Moldes': CHART_NAME,
    'Depreciación Acumulada': CHART_NAME,
    'Estimación para Cuentas de Cobro Dudoso': CHART_NAME,
    'Estimación de Inventarios Obsoletos': CHART_NAME,
    'Cuentas por Pagar': CHART_NAME,
    'Provisiones de Beneficios a Empleados': CHART_NAME,
    'Impuestos Diferidos por Pagar': CHART_NAME,
    'Resultado de Ejercicios Anteriores': CHART_NAME,
    'Resultado del Ejercicio': CHART_NAME,
    'Otros Resultados Integrales': CHART_NAME,
    'Resumen de Ingresos y Gastos': CHART_NAME,
    'Ingresos por Servicios': CHART_NAME,
    'Otros Ingresos': CHART_NAME,
    'Costos y Gastos': CHART_NAME,
    'Costo de Ventas': CHART_NAME,
    'Gastos de Operación': CHART_NAME,
    'Gastos de Administración': CHART_NAME,
    'Sueldos y Salarios': CHART_NAME,
    'Gastos de Venta': CHART_NAME,
    'Provisión de Aguinaldo': CHART_NAME,
    'Provisión de Vacaciones': CHART_NAME,
    'Provisión de Prima Vacacional': CHART_NAME,
    'Provisión de PTU': CHART_NAME,
    'Provisión de Prestaciones al Personal': CHART_NAME,
    'Participación de los Trabajadores en las Utilidades': CHART_NAME,
    'ISR Causado del Ejercicio': CHART_NAME,
    'Banco Nacional - MXN': CHART_NAME,
    'Banco Nacional - USD': CHART_NAME,
    'ISR por Pagar': CHART_NAME,
    'Retenciones por Pagar': CHART_NAME,
    'Cuenta Bancaria Operativa': CHART_NAME,
    'Impuesto Acreditable sobre Compras': CHART_NAME,
    'Impuesto sobre Ventas por Pagar': CHART_NAME,
  },
  'src/services/accounting/iva-ppd-reclass.ts': {
    'Reclasificación de IVA: el CFDI {cfdi_uuid} es PPD y su IVA no era acreditable al recibir la factura (se acredita con el REP).{value}':
      AUDIT_REASON,
    ' Sólo la parte no pagada: {aReclasificar} de {value}.': AUDIT_REASON,
    'Reclasificación IVA PPD — {entry_number}': STORED_ENTRY,
    'IVA pendiente de acreditar — CFDI {cfdi_uuid}': STORED_ENTRY,
    'Sale de IVA acreditable — {value}': STORED_ENTRY,
    'Cierre restaurado tras la reclasificación de IVA PPD.': AUDIT_REASON,
  },
  'src/services/accounting/opening-balance.ts': {
    'Saldos de apertura del ejercicio {yearNumber} · BalanzaComprobacion {anio}-{mes} del sistema anterior':
      STORED_ENTRY,
  },
  'src/services/accounting/period-close.ts': {
    'Recierre de periodo reabierto: se reversa el cierre anterior antes de volver a emitirlo{value}': AUDIT_REASON,
    'El cierre dejó {length} cuenta(s) de resultados con saldo ({detalle}): revisa el barrido antes de firmar los estados del ejercicio.':
      'stored: audit_log.new_values.resultados_sin_barrer of the close and its log line, which keep their language (MNE-001-1226)',
  },
  'src/services/accounting/posting.ts': {
    'SoD: quien aplica es quien lo preparó (política en alertar)':
      'stored: the note of the segregation rule in audit_log.reason and in the log, which keeps its language (MNE-001-1226)',
    'SoD: quien postea es quien creó el borrador (política en alertar)':
      'stored: the note of the segregation rule in audit_log.reason and in the log, which keeps its language (MNE-001-1226)',
    'Reversión de {value}': AUDIT_REASON,
    'un asiento': AUDIT_REASON,
  },
  'src/services/accounting/withholding-accounts.ts': {
    'ISR e IVA Retenidos por Enterar': CHART_NAME,
    'ISR e IVA retenidos a proveedores, pendientes de enterar el día 17, en una sola cuenta.': CHART_NAME,
    'ISR Retenido por Arrendamiento': CHART_NAME,
    'ISR retenido a personas físicas por el uso de inmuebles (LISR 116), pendiente de enterar el día 17.': CHART_NAME,
    'ISR Retenido por Servicios Profesionales': CHART_NAME,
    'ISR retenido a personas físicas por servicios profesionales (LISR 106), pendiente de enterar el día 17.':
      CHART_NAME,
  },
};

/**
 * What the ratchet tells the author of a PR that trips this lane, appended to
 * the finding (the surrounding message is `language-status.ts`'s, in Spanish).
 */
export const SERVICE_STRINGS_PER_ENTRY_RULE =
  'la prosa nueva de un servicio nace en inglés, y la que llega a quien hace la petición, con clave: ' +
  'AppError({ key, params }) de src/i18n/en.ts (docs/language.md)';

/** The Spanish user strings of ONE file, in reading order, without its data strings; none for an excluded file. */
export function serviceUserStrings(code: string, file: string): UserString[] {
  if (file in SERVICE_EXCLUDED) return [];
  const data = SERVICE_DATA_STRINGS[file] ?? {};
  return userStrings(code, file).filter((hit) => !Object.hasOwn(data, hit.text));
}

/** The same for a path, file or folder, in walk order. */
export function serviceUserStringsUnder(target: string): UserString[] {
  const out: UserString[] = [];
  for (const file of tsFilesUnder(target)) {
    if (file in SERVICE_EXCLUDED) continue;
    out.push(...serviceUserStrings(fs.readFileSync(path.join(ROOT, file), 'utf8'), file));
  }
  return out;
}

/** One line per string, as the command prints it and `wc -l` counts it. */
function row(hit: UserString): string {
  return `${hit.file}:${hit.line}\t${JSON.stringify(hit.text)}`;
}

/** An example fits in one line: collapsed whitespace, cut at 64 characters (as in `code.ts`). */
function example(hit: UserString): string {
  const flat = hit.text.replace(/\s+/g, ' ').trim();
  return `${hit.file}:${hit.line} ${flat.length > 64 ? `${flat.slice(0, 63)}…` : flat}`;
}

export const serviceStringsLanes: LaneMeter = () => {
  const hits = SERVICE_SURFACES.flatMap((surface) => serviceUserStringsUnder(surface));
  const tally: Record<string, number> = {};
  for (const hit of hits) tally[hit.file] = (tally[hit.file] ?? 0) + 1;
  const perFile: Record<string, number> = {};
  for (const file of Object.keys(tally).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) perFile[file] = tally[file];
  return [
    {
      id: LANE_ID,
      title: `Spanish user-facing strings still written in ${SERVICE_SURFACES.join('/, ')}/, per file`,
      value: hits.length,
      target: 0,
      command: 'npx tsx scripts/language/lanes/service-strings.ts | wc -l',
      examples: hits.slice(0, EXAMPLE_COUNT).map(example),
      perFile,
      perEntryRule: SERVICE_STRINGS_PER_ENTRY_RULE,
    } satisfies Lane,
  ];
};

function main(args: string[]): number {
  const targets = args.length > 0 ? args : [...SERVICE_SURFACES];
  // One write for the whole list, not one per line (#659): the listing is
  // larger than a pipe buffer.
  const hits = targets.flatMap((target) => serviceUserStringsUnder(target));
  process.stdout.write(hits.map((hit) => `${row(hit)}\n`).join(''));
  return 0;
}

if (require.main === module) {
  exitWhenDrained(main(process.argv.slice(2)));
}
