import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import Decimal from 'decimal.js';
import { bootstrapTenant } from '../ai/context.js';
import {
  baseDelDesglose,
  construirDiot,
  contarHallazgos,
  esEntregable,
  DiotFormatoNoFundamentado,
  PAPEL_DE_TRABAJO,
  SERIALIZADOR_SAT,
  type DiotConstruida,
  type Hallazgo,
  type RenglonDiot,
  type SerializadorDiot,
  BORDER_FIELDS,
  borderRegionOfMonth,
  notCreditableByGroup,
} from '../services/sat/diot/index.js';
import { renderHallazgos } from './e-accounting-command.js';
import { getLanguage, t, type TranslationKey } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  checkExitCode,
  declareRisk,
  exitCodeFor,
  formatMoneyMx,
  needsHuman,
  render,
  resolveActiveEntity,
  usageError,
  withContext,
  withOutput,
  withStrict,
  describeCommand,
  describeOption,
  optionByKey,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine diot — LA DECLARACIÓN QUE SE CAPTURA, NO LA QUE SE ENVÍA
//
// TRES HOJAS DE LAS CUATRO FILAS DE FASE 1 DEL CATÁLOGO
// (docs/cli-command-catalog.md 2040-2043):
//
//   diot generate · diot generar   — arma la DIOT del mes y la enseña
//   diot check    · diot verificar — las invariantes, con nombre y con código 4
//   diot export   · diot exportar  — el papel de trabajo, byte-estable
//
// LA CUARTA, `diot record` · `diot registrar`, NO ESTÁ AQUÍ, y no por falta de
// tiempo: su fila dice que registra el acuse «en el mismo almacén que
// `filing record`», y ese almacén —`tax_form_filings`, 008_payroll.sql:482—
// no tiene columna para el importe pagado ni para la línea de captura, no
// tiene ningún escritor que no sea de nómina, y `filing record` tampoco
// existe todavía. Un `record` que aceptara `--acuse` y lo tirara sería peor
// que su ausencia: el contador se quedaría creyendo que el acuse está
// guardado. Ver el informe de este frente.
//
// ── LO PRIMERO QUE HAY QUE SABER DE ESTE ARCHIVO ──
//
// NOTHING THAT LEAVES THIS FILE IS FILED. A person captures or uploads the
// DIOT in the SAT portal, with their e.firma or password; this binary never
// reaches the portal. `diot export --layout sat` writes the batch file the
// portal accepts (layout grounded in sat-batch.ts) and stops there: the upload
// is a person's act. So the three sheets say the same as the Anexo 24 ones,
// in the words that fit them.
//
// ── CUATRO DECISIONES QUE NO SON DE ESTILO ──
//
// LA PRIMERA · `generate` DECLARA `lectura`, Y SU FILA DICE `escritura`.
// La fila supone que generar ARCHIVA algo, como archivan las dos `generate`
// del Anexo 24 en `sat_anexo24_artefactos`. Esa tabla no admite la DIOT: su
// CHECK enumera 'catalogo','balanza','poliza','auxiliar_folios',
// 'auxiliar_cuentas' (062_el_xml_que_se_entrega.sql:39) y no hay tipo para
// esto. Con lo que hay hoy, `diot generate` no escribe una sola fila en
// ninguna tabla. Declararla `escritura` con un `--dry-run` que no evita nada
// sería publicar una compuerta de mentira —el defecto que este repositorio
// lleva un mes cazando—, así que declara lo que hace. El día que una
// migración añada el tipo, esta hoja sube a `escritura` + `draftOnly` y su
// `--dry-run` empieza a significar algo. Está en el informe como
// incumplimiento del catálogo, con su razón.
//
// LA SEGUNDA · `--format` Y `--layout` SON COSAS DISTINTAS Y LA FILA PIDE
// LAS DOS. `--format` es del núcleo y da forma al RECIBO (table|json|csv…).
// `--layout` da forma al ARCHIVO que se exporta, y sólo tiene dos valores:
// `working-paper`, la conciliación por tercero que se coteja contra el mayor
// antes de capturar, y `sat`, el archivo de lote que se sube al portal. Un solo
// flag para las dos cosas obligaría a que `--format json` significara una
// cosa en `check` y otra en `export`.
//
// LA TERCERA · `export` SIN `-o` ESCRIBE EL ARCHIVO EN stdout, no un recibo.
// Su fila exige que sea BYTE-ESTABLE «para poder diffear contra el envío
// anterior», y eso es exactamente `diot export --period 2026-02 | diff - …`.
// El recibo y los hallazgos salen por stderr, que es donde no ensucian una
// tubería. Con `-o` el archivo va al disco y el recibo pasa a stdout en el
// `--format` que se pida — que es la misma regla que las dos `generate` del
// Anexo 24 adoptaron para su `-o`, y por la misma razón.
//
// LA CUARTA · LOS NOMBRES DE VERIFICACIÓN SON DE ESTA CAPA, A PROPÓSITO Y A
// REGAÑADIENTES. El motor de la DIOT publica CÓDIGOS de hallazgo, no una
// lista de verificaciones como `BALANZA_CHECK_NAMES`. `--check <nombre,…>`
// necesita una lista corta y aprendible, así que aquí se agrupan los
// dieciocho códigos en seis nombres. Que el agrupamiento siga cubriendo TODOS
// los códigos que el motor emite lo vigila una prueba que lee el propio
// código fuente del motor (tests/cli/diot-command.spec.ts): si mañana nace un
// código nuevo y nadie lo clasifica, un `--check` selectivo lo dejaría fuera
// en silencio, que es la forma exacta en que un verde miente.
// ============================================================

export interface DiotCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
}

const MARK = { bloquea: '✘', avisa: '⚠', limpio: '✔' } as const;

// ------------------------------------------------------------
// LO QUE FALTA PARA PRESENTAR, DICHO SIEMPRE Y CON TODAS SUS LETRAS
// ------------------------------------------------------------

// The headline and the steps speak by key (MNE-001-226, I8.7). The headline
// is the most important warning of this family: the DIOT has a deadline, and
// an accountant who closes the terminal believing it was filed finds out when
// the SAT's request arrives. es-MX, the default, reads it word for word as
// before. The receipt's copy of the steps stays English, for scripts.

/**
 * The steps still to do, in the order they happen. A list that shrinks by
 * accident leaves the reader believing they are done, so a test pins it.
 *
 * They send to no command of this binary, because none files:
 * `diot export --layout sat` only writes the batch file, and `diot record`
 * does not exist.
 */
const STEP_KEYS: readonly TranslationKey[] = [
  'fiscal_mx.diot.unfiled.step_tie_out',
  'fiscal_mx.diot.unfiled.step_capture',
  'fiscal_mx.diot.unfiled.step_acknowledgement',
  'fiscal_mx.diot.unfiled.step_record',
];

/**
 * The steps as the receipt carries them (`falta_para_presentar`): English
 * under every locale, because --json and csv are read by scripts. A table
 * renders them in the user's language through `stepsLabel`.
 */
export const PASOS_PARA_PRESENTAR_DIOT: readonly string[] = Object.freeze(STEP_KEYS.map((k) => t(k, {}, 'en')));

/** The table's label of the stored step list: the same steps in the user's language. */
function stepsLabel(value: string): string {
  return value === JSON.stringify(PASOS_PARA_PRESENTAR_DIOT) ? JSON.stringify(STEP_KEYS.map((k) => t(k))) : value;
}

/** El bloque completo, para la salida legible. */
function bloqueNoPresentada(c: Palette): string {
  return [
    '',
    c.yellow(`  ⚠ ${t('fiscal_mx.diot.unfiled.headline')}`),
    c.dim(`    ${t('fiscal_mx.diot.unfiled.two_hands')}`),
    '',
    ...STEP_KEYS.map((k, i) => c.dim(`    ${i + 1}. ${t(k)}`)),
    '',
  ].join('\n');
}

// ------------------------------------------------------------
// EL MES QUE SE DECLARA
// ------------------------------------------------------------

const MES_RE = /^(\d{4})-(\d{2})$/;

/**
 * `--period` de la DIOT, reducido al año y al mes.
 *
 * Se exige y no se supone, por la misma razón que en el Anexo 24: adivinar
 * «el mes en curso» el día 3 declara el mes equivocado, y el error sólo se ve
 * cuando el SAT cruza la DIOT contra el pago de IVA.
 *
 * NO acepta trimestre ni ejercicio: la DIOT es mensual desde 2016 (LIVA art.
 * 32 fr. VIII) y un rango no tiene dónde ponerse. Y NO acepta el mes 13: ése
 * es de la balanza de cierre del Anexo 24, no de una declaración informativa.
 */
export function mesDeLaDiot(expr: string | undefined): { anio: number; mes: number } {
  if (expr === undefined || expr.trim() === '') {
    throw usageError({ key: 'fiscal_mx.diot.period.missing' });
  }
  const m = MES_RE.exec(expr.trim());
  if (!m) {
    throw usageError({ key: 'fiscal_mx.diot.period.not_month', params: { value: expr } });
  }
  const anio = Number(m[1]);
  const mes = Number(m[2]);
  if (mes < 1 || mes > 12) {
    throw usageError({ key: 'fiscal_mx.diot.period.month_out_of_range', params: { value: expr } });
  }
  return { anio, mes };
}

// ------------------------------------------------------------
// LAS VERIFICACIONES, POR NOMBRE
// ------------------------------------------------------------

/**
 * Los seis nombres de `--check`, y qué código de hallazgo cae en cada uno.
 *
 * El orden es el del recorrido de la declaración: primero si el hecho existe,
 * luego cómo se desglosa, luego a quién se le declara. Un nombre por CAUSA y
 * no por gravedad: la severidad la decide la política del panel y puede
 * cambiar sin que cambie de qué habla el hallazgo.
 */
export const CODIGOS_POR_CHECK = Object.freeze({
  /** El suceso del mayor: ¿hay pago, y no se libera más de lo aparcado? A cheque counts when cashed, and an undo in its month. */
  'hecho-pagado': Object.freeze([
    'DIOT-PUE-SIN-PAGO',
    'DIOT-PUE-ESPERA-PAGO',
    'DIOT-TOPE-APARCADO',
    'DIOT-CHEQUE-NOT-CASHED',
    'DIOT-CHEQUE-CREDITED-BEFORE-CASHING',
    'DIOT-PAYMENT-UNDONE',
    // MNE-001-906: IVA the month paid that the ledger did not credit (a non-deductible expense).
    'DIOT-IVA-NOT-CREDITABLE',
    // MNE-001-1325: VAT the month paid on a bill that has no CFDI, customs document or foreign receipt.
    'DIOT-VAT-WITHOUT-DOCUMENT',
    // MNE-001-1003: a bill paid on behalf of a third party, left out by diot_third_party_vat.
    'DIOT-THIRD-PARTY-LEFT-OUT',
    // MNE-001-791: a received credit note above the month's acts, or undone.
    'DIOT-RETURNS-ABOVE-ACTS',
    'DIOT-CREDIT-NOTE-REVERSED',
    'DIOT-CREDIT-NOTE-WITHOUT-VAT',
    // MNE-001-898: what it gave back of a bill already paid, whose VAT was not credited.
    'DIOT-CREDIT-NOTE-ON-PAID-BILL',
  ]),
  /** El reparto por tasa: la DIOT declara por casilla, no un total. */
  'desglose-por-tasa': Object.freeze([
    'DIOT-SIN-RENGLONES',
    'DIOT-TASA-MEDIDA',
    'DIOT-TASA-FUERA-DE-CATALOGO',
    'DIOT-IVA-CABECERA',
    // #1511: a line with no tax and no regime has no box to go to.
    'DIOT-VAT-REGIME-UNSTATED',
    'DIOT-VAT-REGIME-UNSTATED-LEFT-OUT',
    // MNE-001-1200: a third party at 8 % with no border region declared for the month.
    'DIOT-BORDER-REGION-NOT-DECLARED',
  ]),
  /** El valor de los actos exentos, que no lleva impuesto y sí lleva base. */
  'base-de-lo-exento': Object.freeze([
    'DIOT-BASE-EXENTA-DESCONOCIDA',
    'DIOT-BASE-EXENTA-OMITIDA',
    'DIOT-BASE-EXENTA-DERIVADA',
    'DIOT-EXENTO-CON-IVA',
  ]),
  /** A quién se le declara: RFC usable, o identificación fiscal del extranjero. */
  'tercero-identificado': Object.freeze([
    'DIOT-SIN-RFC',
    'DIOT-SIN-RFC-DECLARADO-GLOBAL',
    'DIOT-GLOBAL-CON-RFC',
    'DIOT-EXTRANJERO-INCOMPLETO',
    'DIOT-TERCERO-AJENO',
  ]),
  /** The 2025 catalogue (02, 03, 06, 07, 08, 85): the column nobody captures. */
  'tipo-de-operacion': Object.freeze([
    'DIOT-TIPO-OPERACION-SIN-DECLARAR',
    'DIOT-TIPO-OPERACION-POR-OMISION',
    'DIOT-OPERATION-TYPE-NOT-ALLOWED',
  ]),
  /** Which creditable-IVA box the IVA paid goes to (LIVA art. 5 frac. V). */
  'creditable-iva-proportion': Object.freeze([
    'DIOT-EXEMPT-REVENUE-WITHOUT-PROPORTION',
    'DIOT-PROPORTION-BY-DEFAULT',
    // MNE-001-1167 · the IVA workpaper's proportion against the answer.
    'DIOT-WORKPAPER-PRORATION-UNDER-TAXED-ONLY',
    'DIOT-IVA-AT-WORKPAPER-PROPORTION',
    'DIOT-EXEMPT-REVENUE-NOT-PRORATED',
  ]),
  /** Una política del panel con un valor que su propio catálogo no admite. */
  /** MNE-001-909 · The IVA withheld to a supplier: declared as creditable after its remittance (LIVA art. 5o. fr. IV). */
  'withheld-iva': Object.freeze([
    'DIOT-WITHHELD-VAT-WAITS',
    // MNE-001-1370: a supplier whose record carries only the IVA withheld on an advance.
    'DIOT-WITHHELD-ON-ADVANCE',
    'DIOT-WITHHELD-VAT-CREDITED',
    'DIOT-WITHHELD-VAT-NOT-DECLARED',
    'DIOT-WITHHELD-VAT-CREDITED-EARLY',
  ]),
  'politica-en-catalogo': Object.freeze(['DIOT-POLITICA-FUERA-DE-CATALOGO']),
} as const);

export type DiotCheckName = keyof typeof CODIGOS_POR_CHECK;

export const DIOT_CHECK_NAMES = Object.freeze(
  Object.keys(CODIGOS_POR_CHECK) as DiotCheckName[]
);

/** The key of each check's one-line description, for `--check` with no value. */
const CHECK_DESCRIPTION_KEYS: Readonly<Record<DiotCheckName, TranslationKey>> = Object.freeze({
  'hecho-pagado': 'fiscal_mx.diot.check.paid_event',
  'desglose-por-tasa': 'fiscal_mx.diot.check.rate_breakdown',
  'base-de-lo-exento': 'fiscal_mx.diot.check.exempt_base',
  'tercero-identificado': 'fiscal_mx.diot.check.third_party_identified',
  'tipo-de-operacion': 'fiscal_mx.diot.check.operation_type',
  'creditable-iva-proportion': 'fiscal_mx.diot.check.creditable_iva_proportion',
  'withheld-iva': 'fiscal_mx.diot.check.withheld_iva',
  'politica-en-catalogo': 'fiscal_mx.diot.check.catalog_policy',
});

/**
 * One line per check, as the `detalle` column carries it: English under every
 * locale, because --json and csv are read by scripts. A table renders it in
 * the user's language through `checkDescriptionLabel`.
 */
export const DESCRIPCION_DEL_CHECK: Readonly<Record<DiotCheckName, string>> = Object.freeze(
  Object.fromEntries(
    DIOT_CHECK_NAMES.map((n) => [n, t(CHECK_DESCRIPTION_KEYS[n], {}, 'en')])
  ) as Record<DiotCheckName, string>
);

/** The table's label of a stored check description: the same line in the user's language. */
function checkDescriptionLabel(value: string): string {
  const name = DIOT_CHECK_NAMES.find((n) => DESCRIPCION_DEL_CHECK[n] === value);
  return name === undefined ? value : t(CHECK_DESCRIPTION_KEYS[name]);
}

/** El check al que pertenece un código, o undefined si nadie lo clasificó. */
export function checkDelCodigo(codigo: string): DiotCheckName | undefined {
  for (const nombre of DIOT_CHECK_NAMES) {
    if (CODIGOS_POR_CHECK[nombre].includes(codigo)) return nombre;
  }
  return undefined;
}

/**
 * `--check a,b` contra la lista publicada.
 *
 * Un nombre desconocido es error de USO (2), nunca un filtro vacío que sale 0:
 * un `check` que no verificó nada y contesta «limpio» es la manera exacta en
 * que una tubería verde miente. Es la misma puerta que `balance check`.
 */
export function exigirChecksDeDiot(valor: string): DiotCheckName[] {
  const pedidos = valor
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const desconocidos = pedidos.filter(
    (p) => !(DIOT_CHECK_NAMES as readonly string[]).includes(p)
  );
  if (desconocidos.length > 0) {
    // The same words as the balance's `--check`, so the key is shared.
    throw usageError({
      key: 'fiscal_mx.e_accounting.balance.check_unknown',
      params: { count: desconocidos.length, unknown: desconocidos.join(', '), available: DIOT_CHECK_NAMES.join(', ') },
    });
  }
  if (pedidos.length === 0) {
    throw usageError({
      key: 'fiscal_mx.e_accounting.balance.check_empty',
      params: { available: DIOT_CHECK_NAMES.join(', ') },
    });
  }
  return pedidos as DiotCheckName[];
}

/**
 * Los hallazgos que caen bajo las verificaciones pedidas.
 *
 * UN CÓDIGO SIN CLASIFICAR NUNCA SE FILTRA. Si el motor emite mañana un
 * código que este archivo no conoce, dejarlo fuera de un `--check` selectivo
 * lo escondería; se conserva siempre, y la prueba de cobertura acusa la
 * omisión en el diff en vez de en la declaración de alguien.
 */
export function filtrarPorChecks(
  hallazgos: readonly Hallazgo[],
  pedidos: readonly DiotCheckName[] | undefined
): Hallazgo[] {
  if (pedidos === undefined) return [...hallazgos];
  const permitidos = new Set<string>(pedidos);
  return hallazgos.filter((h) => {
    const nombre = checkDelCodigo(h.codigo);
    return nombre === undefined || permitidos.has(nombre);
  });
}

// ------------------------------------------------------------
// EL LAYOUT DEL ARCHIVO — no confundir con `--format`
// ------------------------------------------------------------

export const LAYOUTS = Object.freeze({
  'working-paper': PAPEL_DE_TRABAJO,
  sat: SERIALIZADOR_SAT,
} as Record<string, SerializadorDiot>);

export const LAYOUT_POR_OMISION = 'working-paper';

/**
 * `--layout`, con el vocabulario que el serializador ya publica.
 *
 * El valor por omisión es el papel de trabajo Y NO EL ARCHIVO DE LA
 * AUTORIDAD, que es lo contrario de lo que un exportador suele hacer. La
 * razón: el único de los dos que existe es el papel de trabajo, y un valor
 * por omisión que siempre falla convierte el comando en una trampa.
 */
export function exigirLayout(valor: string | undefined): SerializadorDiot {
  const clave = (valor ?? LAYOUT_POR_OMISION).trim();
  const elegido = LAYOUTS[clave];
  if (!elegido) {
    throw usageError({
      key: 'fiscal_mx.diot.export.layout_unknown',
      params: { value: clave, layouts: Object.keys(LAYOUTS).join(', ') },
    });
  }
  return elegido;
}

// ------------------------------------------------------------
// LAS FILAS QUE SALEN
// ------------------------------------------------------------

/** Un hallazgo, como fila. `check` es el nombre agrupador; `codigo`, el del motor. */
export function filaDeHallazgo(h: Hallazgo): Row {
  return {
    check: checkDelCodigo(h.codigo) ?? 'sin-clasificar',
    codigo: h.codigo,
    severity: h.severidad === 'bloqueante' ? 'blocking' : 'warning',
    politica: h.politica ?? '',
    referencia: h.documentNumber ?? h.documentId ?? h.vendorId ?? '',
    detalle: textIn(h.mensaje, getLanguage()),
  };
}

/** Un tercero de la declaración, con sus casillas. El dinero, como cadena. */
export function filaDeTercero(r: RenglonDiot): Row {
  return {
    rfc: r.tercero.rfc ?? '',
    tercero: r.tercero.nombre,
    tipo_tercero: r.tercero.tipoTercero,
    tipo_operacion: r.tercero.tipoOperacion,
    origen_tipo_operacion: r.tercero.procedencia.tipoOperacion,
    id_fiscal_extranjero: r.tercero.idFiscalExtranjero ?? '',
    pais_residencia: r.tercero.paisResidencia ?? '',
    foreign_tax_jurisdiction: r.tercero.foreignJurisdiction ?? '',
    nacionalidad: r.tercero.nacionalidad ?? '',
    base_16: r.desglose.tasa16.base,
    iva_16: r.desglose.tasa16.iva,
    base_8: r.desglose.tasa8.base,
    iva_8: r.desglose.tasa8.iva,
    base_0: r.desglose.tasa0.base,
    base_exento: r.desglose.exento.base,
    base_no_objeto: r.desglose.notSubject.base,
    otras_tasas: r.desglose.otras.map((o) => `${o.etiqueta}=${o.base}/${o.iva}`).join(';'),
    iva_retenido: r.ivaRetenido,
    documentos: r.documentos.length,
  };
}

/** The suffix of a criterion's origin field in the receipt: a --json field name, not prose. */
const ORIGIN_FIELD_SUFFIX = '_origen';

/**
 * El recibo de la declaración: UNA fila con todo lo que hace falta para saber
 * qué se armó y si se puede capturar. Los terceros y los hallazgos viajan
 * anidados —como hace el recibo del Anexo 24— para que `--json` no pierda el
 * detalle que la tabla no cabe.
 */
export function reciboDeDiot(d: DiotConstruida, extra: Record<string, unknown> = {}): Row {
  const conteo = contarHallazgos(d.hallazgos);
  return {
    rfc: d.rfc,
    razon_social: d.razonSocial,
    anio: d.periodo.anio,
    mes: String(d.periodo.mes).padStart(2, '0'),
    desde: d.periodo.desde,
    hasta: d.periodo.hasta,
    base: 'operaciones pagadas (LIVA art. 5 frac. III)',
    terceros: d.totales.terceros,
    documentos: d.totales.documentos,
    base_16: d.totales.desglose.tasa16.base,
    iva_16: d.totales.desglose.tasa16.iva,
    base_8: d.totales.desglose.tasa8.base,
    iva_8: d.totales.desglose.tasa8.iva,
    base_0: d.totales.desglose.tasa0.base,
    base_exento: d.totales.desglose.exento.base,
    base_no_objeto: d.totales.desglose.notSubject.base,
    iva_acreditable_pagado: d.totales.ivaAcreditablePagado,
    iva_retenido: d.totales.ivaRetenido,
    bloqueantes: conteo.bloqueante,
    avisos: conteo.aviso,
    entregable: esEntregable(d),
    presentada: false,
    ...Object.fromEntries(d.politicas.map((p) => [`criterio_${p.clave}`, p.valor])),
    ...Object.fromEntries(
      d.politicas.map((p) => [`criterio_${p.clave}${ORIGIN_FIELD_SUFFIX}`, p.definida ? 'contestada' : 'omision'])
    ),
    falta_para_presentar: [...PASOS_PARA_PRESENTAR_DIOT],
    ...extra,
    terceros_detalle: d.renglones.map(filaDeTercero),
    hallazgos: d.hallazgos.map(filaDeHallazgo),
  };
}

/** Las líneas de hallazgo, con la forma que `renderHallazgos` del Anexo 24 espera. */
export function lineasDeHallazgos(
  hallazgos: readonly Hallazgo[],
  c: Pick<Palette, 'dim' | 'red' | 'yellow'>
): string[] {
  return renderHallazgos(
    hallazgos.map((h) => ({
      severity: h.severidad === 'bloqueante' ? 'blocking' : 'warning',
      nombre: h.codigo,
      referencia: h.documentNumber ?? h.vendorId ?? '',
      detalle: textIn(h.mensaje, getLanguage()),
    })),
    c
  );
}

// ------------------------------------------------------------
// EL REGISTRO
// ------------------------------------------------------------

export function registerDiotCommand(program: Command, deps: DiotCommandDeps): void {
  // Sin `.alias()`: `diot` es la misma palabra en los dos idiomas y el
  // registro la conserva sin traducir, como `cfdi`, `rep` y `sat`. Los
  // VERBOS sí llevan su alias español.
  // Help by key (#314): help.diot.<leaf>.{description,option.<flag>}.
  const familia = describeCommand(program.command('diot'), 'help.diot.description');

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  // Tenant PRIMERO, como en toda la familia: bajo RLS una conexión sin
  // app.current_tenant ve cero filas en legal_entities.
  const entidad = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity({ entity: opts.entity }, { home: deps.home });
    return ctx;
  };

  /**
   * ¿Toca la ficha escrita a mano, o cede a `render`? La misma regla que
   * `e-accounting` y `closing`: `--format` nace con valor 'table', así que se
   * compara contra él, y un `--fields` declarado que sólo se leyera en json
   * sería una promesa incumplida.
   *
   * `-o` NO cuenta en `export`: allí nombra el ARCHIVO y no la salida, así que
   * pedir el archivo no debe apagar la ficha legible de la terminal.
   */
  const legible = (opts: CommonOpts, outputEsElArchivo = false): boolean =>
    !opts.json &&
    (opts.format ?? 'table') === 'table' &&
    !opts.quiet &&
    (outputEsElArchivo || opts.output === undefined) &&
    opts.fields === undefined;

  /** Lo que la ayuda tiene que decir ANTES de que alguien ejecute el comando. */
  const avisoDeAyuda = (cmd: Command): void => {
    cmd.addHelpText(
      'after',
      '\nThis builds and checks the DIOT. It does NOT file it.\n' +
        'The DIOT is captured or uploaded by a person in the SAT portal; this binary never\n' +
        'reaches the portal and never loads an e.firma. `diot export --layout sat` writes\n' +
        'the batch file (SAT layout for fiscal years 2025 onward) for a person to upload.\n'
    );
  };

  /** La cabecera legible, compartida por las tres hojas. */
  const cabecera = (d: DiotConstruida): string => {
    const c = deps.palette;
    const mes = String(d.periodo.mes).padStart(2, '0');
    return (
      `\n${c.bold(`DIOT ${mes}/${d.periodo.anio}`)}  ` +
      c.dim(
        t('fiscal_mx.diot.header.summary', {
          rfc: d.rfc,
          name: d.razonSocial,
          from: d.periodo.desde,
          to: d.periodo.hasta,
          parties: d.totales.terceros,
          documents: d.totales.documentos,
        })
      ) +
      '\n' +
      c.dim(`  ${t('fiscal_mx.diot.header.basis')}\n`) +
      c.dim(
        `  ${d.politicas
          .map((p) => `${p.clave}=${p.valor}${p.definida ? '' : ` ${t('fiscal_mx.diot.header.by_default')}`}`)
          .join(' · ')}\n`
      )
    );
  };

  /** MNE-001-918 · The IVA the month paid and may not credit (§3.4 of the SAT file). */
  const notCreditable = (d: DiotConstruida): Decimal => new Decimal(d.totales.nonCreditableVat ?? '0');
  /** MNE-001-918 · The IVA paid, split in what ties to 1130 and what the file's §3.4 boxes declare; '' when nothing is split. */
  const vatPaidTie = (d: DiotConstruida): string => prorationTie(d) + requisitesTie(d) + borderTie(d) + creditNotesTie(d);
  /** MNE-001-791 · The received credit notes the totals are net of, and where the file declares them. */
  const creditNotesTie = (d: DiotConstruida): string => {
    const notes = d.renglones.flatMap((r) => r.documentos).filter((x) => x.creditNote !== undefined);
    if (notes.length === 0) return '';
    const back = (of: (x: (typeof notes)[number]) => string): string =>
      formatMoneyMx(notes.reduce((sum, x) => sum.minus(of(x)), new Decimal(0)).toFixed(4));
    return `  ${t('fiscal_mx.diot.check.credit_notes', { base: back((x) => baseDelDesglose(x.desglose)), iva: back((x) => x.ivaPagado) })}\n`;
  };
  const requisitesTie = (d: DiotConstruida): string => {
    if (notCreditable(d).isZero()) return '';
    const creditable = new Decimal(d.totales.ivaAcreditablePagado);
    // MNE-001-1200: the share of a document at 8 % goes to its region's box of §3.4, not to field 37.
    const region = borderRegionOfMonth(d);
    const atBorder = region === null ? new Decimal(0) : notCreditableByGroup(d.renglones.flatMap((r) => r.documentos)).border;
    return `  ${t('fiscal_mx.diot.check.vat_paid_tie', {
      paid: formatMoneyMx(creditable.plus(notCreditable(d)).toFixed(4)),
      creditable: formatMoneyMx(creditable.toFixed(4)),
      notCreditable: formatMoneyMx(notCreditable(d).toFixed(4)),
      atBorder: atBorder.isZero() ? 'none' : formatMoneyMx(atBorder.toFixed(4)),
      borderField: region === null ? '' : BORDER_FIELDS[region].notMeetingRequisites,
    })}\n`;
  };
  /** MNE-001-1200 · The IVA paid at 8 % and the boxes of the entity's border region that declare it. */
  const borderTie = (d: DiotConstruida): string => {
    const region = borderRegionOfMonth(d);
    const at8 = d.totales.desglose.tasa8;
    if (region === null || (new Decimal(at8.base).isZero() && new Decimal(at8.iva).isZero())) return '';
    const boxes = BORDER_FIELDS[region];
    const prorated = d.proration && d.politicas.find((x) => x.clave === 'diot_creditable_iva_proportion')?.valor === 'workpaper_proration';
    return `  ${t('fiscal_mx.diot.check.border_tie', {
      iva: formatMoneyMx(at8.iva),
      base: formatMoneyMx(at8.base),
      region,
      value: boxes.value,
      creditable: prorated ? boxes.prorated : boxes.creditable,
      prorated: prorated ? 'yes' : 'no',
      notCreditable: boxes.notCreditableProrated,
    })}\n`;
  };
  /** MNE-001-1167 · The IVA paid, split at the workpaper's proportion into the file's two proportion boxes. */
  const prorationTie = (d: DiotConstruida): string => {
    const p = d.proration;
    const answer = d.politicas.find((x) => x.clave === 'diot_creditable_iva_proportion')?.valor;
    if (!p || answer !== 'workpaper_proration') return '';
    return `  ${t('fiscal_mx.diot.check.proration_tie', {
      paid: formatMoneyMx(p.paid),
      factor: p.factor,
      taxedActs: formatMoneyMx(p.taxedActs),
      totalActs: formatMoneyMx(p.totalActs),
      from: p.reference.desde,
      to: p.reference.hasta,
      creditable: formatMoneyMx(p.creditable),
      notCreditable: formatMoneyMx(new Decimal(p.paid).minus(p.creditable).toFixed(4)),
    })}\n`;
  };

  /** Los totales por casilla, que es como la declaración se captura. */
  const totales = (d: DiotConstruida): string => {
    const c = deps.palette;
    const rates = d.totales.desglose;
    const linea = (etiqueta: string, base: string, iva: string | null): string =>
      `  ${etiqueta.padEnd(22)} base ${formatMoneyMx(base).padStart(16)}` +
      (iva === null ? '' : `   IVA ${formatMoneyMx(iva).padStart(16)}`);
    const filas = [
      linea('16 %', rates.tasa16.base, rates.tasa16.iva),
      linea(t('fiscal_mx.diot.totals.rate_8'), rates.tasa8.base, rates.tasa8.iva),
      linea('0 %', rates.tasa0.base, null),
      linea(t('fiscal_mx.diot.totals.exempt'), rates.exento.base, null),
      linea(t('fiscal_mx.diot.totals.not_subject'), rates.notSubject.base, null),
      ...rates.otras.map((o) => linea(t('fiscal_mx.diot.totals.other', { label: o.etiqueta }), o.base, o.iva)),
    ];
    // The two amounts line up after their labels, in any language.
    const total = (key: TranslationKey, amount: string): string =>
      `  ${t(key).padEnd(34)}${formatMoneyMx(amount)}\n`;
    return (
      `\n${filas.join('\n')}\n\n` +
      c.bold(total('fiscal_mx.diot.totals.creditable_paid', d.totales.ivaAcreditablePagado)) +
      (notCreditable(d).isZero() ? '' : c.dim(total('fiscal_mx.diot.totals.not_creditable_paid', notCreditable(d).toFixed(4)))) +
      c.dim(total('fiscal_mx.diot.totals.withheld', d.totales.ivaRetenido)) +
      c.dim(creditNotesTie(d)) +
      c.dim(`  ${t('fiscal_mx.diot.totals.tie_out')}\n`)
    );
  };

  /**
   * EJEMPLOS DE AYUDA. Invocaciones copiables, no plantillas: el censo de
   * superficie exige que cada hoja tenga la suya, y la razón es la de la
   * auditoría de usabilidad — un `--help` que enumera banderas sin enseñar
   * una sola invocación deja al usuario adivinando el orden y el formato.
   */
  const EJEMPLOS = {
    generate: `
Examples:
  # The month, with its breakdown by third party and by rate. Writes nothing.
  mnemosine diot generate --period 2026-07
  # Only the findings that would stop the filing, as JSON for a script.
  mnemosine diot generate --period 2026-07 --json
`,
    check: `
Examples:
  # The invariant the SAT cross-checks by itself: the creditable VAT declared
  # here against what the ledger says was actually paid that month.
  mnemosine diot check --period 2026-07
  # Exit 4 if anything blocks, so a pipeline can stop on it.
  mnemosine diot check --period 2026-07 --strict
`,
    export: `
Examples:
  # The working paper, to review before anything is filed.
  mnemosine diot export --period 2026-07 -o diot-2026-07.txt
  # The batch file to upload in the SAT portal (it is not filed by this command).
  mnemosine diot export --period 2026-07 --layout sat -o diot-sat-2026-07.txt
`,
  };

  // ==========================================================
  // diot generate · diot generar
  // ==========================================================
  const generar = describeCommand(familia.command('generate').alias('generar'), 'help.diot.generate.description');
  withContext(generar);
  withOutput(generar);
  optionByKey(generar, '--period <YYYY-MM>', 'help.diot.generate.option.period');
  avisoDeAyuda(generar);
  // LECTURA, y la fila del catálogo dice `escritura`: ver la primera decisión
  // de la cabecera. Con lo que hay hoy esta hoja no escribe una sola fila.
  declareRisk(generar, { risk: 'lectura', agent: true });
  generar.addHelpText('after', EJEMPLOS.generate);
  generar.action((opts: CommonOpts & { period?: string }) =>
    run(async () => {
      // El mes se valida ANTES de tocar la base: un typo en --period no
      // debería costar una conexión ni una resolución de entidad.
      const { anio, mes } = mesDeLaDiot(opts.period);
      const ctx = await entidad(opts);
      const d = await construirDiot({ tenantId: ctx.tenantId, entityId: ctx.entityId, anio, mes });

      const c = deps.palette;
      const out = process.stdout;
      const err = process.stderr;

      if (!legible(opts)) {
        render([reciboDeDiot(d)], { ...opts, idField: 'rfc', labelled: { falta_para_presentar: stepsLabel } });
      } else {
        out.write(cabecera(d));
        out.write(totales(d));
      }

      // Los hallazgos SIEMPRE se dicen, en los dos modos: anidados en el
      // recibo para la máquina, y por stderr para el humano, que es donde
      // viven las notas y donde no ensucian una tubería.
      const lineas = lineasDeHallazgos(d.hallazgos, c);
      if (lineas.length > 0) {
        err.write('\n');
        for (const l of lineas) err.write(`${l}\n`);
      }

      err.write(bloqueNoPresentada(c));

      if (!esEntregable(d)) {
        const conteo = contarHallazgos(d.hallazgos);
        err.write(c.red(`  ${t('fiscal_mx.diot.generate.not_capturable', { count: conteo.bloqueante })}\n\n`));
        return ExitCode.VALIDATION;
      }
      return ExitCode.OK;
    })
  );

  // ==========================================================
  // diot check · diot verificar
  // ==========================================================
  const verificar = describeCommand(familia.command('check').alias('verificar'), 'help.diot.check.description');
  withContext(verificar);
  withOutput(verificar);
  withStrict(verificar);
  optionByKey(verificar, '--period <YYYY-MM>', 'help.diot.check.option.period');
  optionByKey(verificar, '--check [names]', 'help.diot.check.option.check');
  // MNE-001-668 (#618): by key, and naming the command that computes the month's IVA.
  verificar.addHelpText('after', () => `\n${t('help.diot.check.footer')}\n`);
  // LECTURA: no escribe, no archiva y no sale del sistema. IA ✓ sin más.
  declareRisk(verificar, { risk: 'lectura', agent: true });
  verificar.addHelpText('after', EJEMPLOS.check);
  verificar.action(
    (opts: CommonOpts & { period?: string; check?: string | boolean; strict?: boolean }) =>
      run(async () => {
        // `--check` a secas: el registro, SIN tocar la base. Preguntar «¿qué
        // se puede verificar?» no debería costar una conexión (el criterio de
        // `balance check` y de `closing check`).
        if (opts.check === true) {
          render(
            DIOT_CHECK_NAMES.map((n) => ({
              check: n,
              codigos: CODIGOS_POR_CHECK[n].join(','),
              detalle: DESCRIPCION_DEL_CHECK[n],
            })),
            { ...opts, idField: 'check', labelled: { detalle: checkDescriptionLabel } }
          );
          return ExitCode.OK;
        }
        const pedidos =
          typeof opts.check === 'string' ? exigirChecksDeDiot(opts.check) : undefined;

        const { anio, mes } = mesDeLaDiot(opts.period);
        const ctx = await entidad(opts);
        const d = await construirDiot({ tenantId: ctx.tenantId, entityId: ctx.entityId, anio, mes });

        const hallazgos = filtrarPorChecks(d.hallazgos, pedidos);
        const conteo = contarHallazgos(hallazgos);
        const corridas = pedidos ?? DIOT_CHECK_NAMES;

        const c = deps.palette;
        const out = process.stdout;

        if (!legible(opts)) {
          // Los hallazgos SON las filas: un csv de hallazgos con su tercero y
          // su código es el anexo que un preparador se lleva al cierre. El
          // sobre —periodo, criterios, totales— va por stderr.
          render(hallazgos.map(filaDeHallazgo), { ...opts, idField: 'codigo' });
          process.stderr.write(
            c.dim(
              `${t('fiscal_mx.diot.check.envelope', {
                rfc: d.rfc,
                month: String(mes).padStart(2, '0'),
                year: anio,
                parties: d.totales.terceros,
                amount: d.totales.ivaAcreditablePagado,
                checks: corridas.join(','),
              })}\n`
            )
          );
          process.stderr.write(c.dim(vatPaidTie(d)));
        } else {
          out.write(cabecera(d));
          out.write(c.dim(`  ${t('fiscal_mx.e_accounting.balance.checks_run', { checks: corridas.join(', ') })}\n\n`));
          if (vatPaidTie(d) !== '') out.write(`${c.dim(vatPaidTie(d))}\n`);
          const lineas = lineasDeHallazgos(hallazgos, c);
          if (lineas.length === 0) {
            out.write(`  ${MARK.limpio} ${t('fiscal_mx.diot.check.clean', { count: corridas.length })}\n\n`);
          } else {
            for (const l of lineas) out.write(`${l}\n`);
            out.write(
              '\n' +
                c.dim(
                  `  ${t('fiscal_mx.diot.check.summary', { blocking: conteo.bloqueante, warning: conteo.aviso })}\n\n`
                )
            );
          }
        }

        // El contrato §4, y el 4 NO se inventa aquí: sale del núcleo.
        return checkExitCode(
          { blocking: conteo.bloqueante, warning: conteo.aviso },
          { strict: opts.strict }
        );
      })
  );

  // ==========================================================
  // diot export · diot exportar
  // ==========================================================
  const exportar = describeCommand(familia.command('export').alias('exportar'), 'help.diot.export.description');
  withContext(exportar);
  withOutput(exportar);
  optionByKey(exportar, '--period <YYYY-MM>', 'help.diot.export.option.period');
  optionByKey(exportar, `--layout <${Object.keys(LAYOUTS).join('|')}>`, 'help.diot.export.option.layout', {
    defaultValue: LAYOUT_POR_OMISION,
  });
  optionByKey(exportar, '-y, --yes', 'help.diot.export.option.yes');
  // `-o` aquí nombra el ARCHIVO EXPORTADO, no la salida renderizada. La
  // descripción que inyecta `withOutput` dice lo contrario, y una ayuda que
  // promete algo distinto de lo que el código hace es la clase de mentira que
  // este repositorio ya cazó en `ap reconcile`. Se corrige la DESCRIPCIÓN; la
  // grafía y la forma corta las sigue gobernando el diccionario.
  {
    const opcion = exportar.options.find((o) => o.long === '--output');
    if (opcion) describeOption(opcion, 'help.diot.export.option.output');
  }
  avisoDeAyuda(exportar);
  // LECTURA: arma la declaración y la escribe DONDE EL USUARIO PIDIÓ. No
  // archiva, no postea y no llega a ninguna autoridad.
  declareRisk(exportar, { risk: 'lectura', agent: true });
  exportar.addHelpText('after', EJEMPLOS.export);
  exportar.action(
    (opts: CommonOpts & { period?: string; layout?: string; yes?: boolean }) =>
      run(async () => {
        const layout = exigirLayout(opts.layout);
        const { anio, mes } = mesDeLaDiot(opts.period);
        const ctx = await entidad(opts);
        const d = await construirDiot({ tenantId: ctx.tenantId, entityId: ctx.entityId, anio, mes });

        const c = deps.palette;
        const err = process.stderr;

        let contenido: string;
        try {
          contenido = layout.serializar(d);
        } catch (e) {
          // A period before the first grounded layout (fiscal year 2024 and
          // earlier). Not a failure of the data: a person captures it in the
          // portal. Hence 11 (needs human) and not 1.
          if (e instanceof DiotFormatoNoFundamentado) {
            throw needsHuman(
              {
                key: 'fiscal_mx.diot.export.meanwhile',
                params: {
                  // The 501 is a key (MNE-001-726): its `message` is English, so read it in the session's language.
                  message: e.localized(),
                  command: `mnemosine diot export --period ${String(anio)}-${String(mes).padStart(2, '0')} --layout working-paper`,
                },
              },
              e.details
            );
          }
          throw e;
        }

        const destino = opts.output ?? '(stdout)';
        if (opts.output !== undefined) {
          escribirArchivo(opts.output, contenido, opts);
        } else {
          // Sin `-o` el ARCHIVO es la salida: se escribe crudo y sin adornos
          // para que `diff` compare bytes contra el envío anterior.
          process.stdout.write(contenido);
        }

        const recibo = reciboDeDiot(d, {
          layout: opts.layout ?? LAYOUT_POR_OMISION,
          archivo_declarable: layout.esArchivoDeclarable,
          destino,
          bytes: Buffer.byteLength(contenido, 'utf8'),
        });
        if (opts.output !== undefined) {
          if (!legible(opts, true)) {
            const { output: _output, ...sinDestino } = opts;
            render([recibo], { ...sinDestino, idField: 'rfc', labelled: { falta_para_presentar: stepsLabel } });
          } else {
            process.stdout.write(cabecera(d));
            process.stdout.write(
              c.dim(
                `  ${t('fiscal_mx.diot.export.written', {
                  layout: opts.layout ?? LAYOUT_POR_OMISION,
                  bytes: recibo.bytes as number,
                  target: destino,
                })}\n`
              )
            );
            process.stdout.write(totales(d));
          }
        }

        const lineas = lineasDeHallazgos(d.hallazgos, c);
        if (lineas.length > 0) {
          err.write('\n');
          for (const l of lineas) err.write(`${l}\n`);
        }
        if (!layout.esArchivoDeclarable) {
          err.write(
            '\n' +
              c.yellow(
                `  ⚠ ${t('fiscal_mx.diot.export.working_paper', { layout: opts.layout ?? LAYOUT_POR_OMISION })}\n`
              )
          );
        }
        err.write(bloqueNoPresentada(c));

        // Se exportó igualmente —el papel de trabajo existe justo para
        // arreglar esto— pero el código lo dice: 4 es «encontré algo».
        if (!esEntregable(d)) {
          const conteo = contarHallazgos(d.hallazgos);
          err.write(
            c.red(`  ${t('fiscal_mx.diot.export.written_not_capturable', { count: conteo.bloqueante })}\n\n`)
          );
          return ExitCode.VALIDATION;
        }
        return ExitCode.OK;
      })
  );
}

/**
 * Escribe el archivo exportado donde se pidió.
 *
 * Crea el directorio si falta —pedir un destino y que falle por una carpeta
 * inexistente es fricción sin ganancia— y se niega a PISAR algo sin `--yes`.
 * No pregunta por TTY: a diferencia del XML del Anexo 24, aquí no hay nada
 * firmado que proteger, así que la negativa con instrucciones es mejor que
 * una pregunta que un guion no puede contestar.
 */
function escribirArchivo(destino: string, contenido: string, opts: { yes?: boolean }): void {
  if (existsSync(destino) && opts.yes !== true) {
    throw usageError({ key: 'fiscal_mx.diot.export.exists', params: { target: destino } });
  }
  mkdirSync(path.dirname(path.resolve(destino)), { recursive: true });
  writeFileSync(destino, Buffer.from(contenido, 'utf8'));
}
