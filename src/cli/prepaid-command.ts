import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import Decimal from 'decimal.js';
import { InvalidArgumentError, type Command } from 'commander';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { resolveAccount } from '../services/accounting/account-service.js';
import { resolvePeriod } from '../services/accounting/fiscal-calendar-service.js';
import { getClient, query } from '../database/connection.js';
import { getLanguage, t, type Language, type TranslationKey } from '../i18n/index.js';
import {
  conLlave,
  mirarLlave,
  hashDeCarga,
  type ActoIdempotente,
} from '../services/idempotency/idempotency-store.js';
import { indiceDeCalendario, primerDiaDelMes } from '../services/assets/depreciation-math.js';
import {
  CONVENCIONES_AMORTIZACION,
  amountToPost,
  calcularAmortizacion,
  esConvencionDeAmortizacion,
  esImporteCero,
  type AmortizationResult,
  type ConvencionAmortizacion,
} from '../services/accruals/amortization-math.js';
import {
  anticiposActivos,
  criteriosDeAnticipo,
  huecoDeAnticipados,
  medianocheLocal,
  registrarPagoAnticipado,
  revisionDeAmortizacionAlCierre,
  RENGLON_VIGENTE,
  entryStands,
  type CriteriosDeAnticipo,
  type PrepaidExpenseRow,
} from '../services/accruals/prepaid-service.js';
import {
  accrualMonthRefusal,
  fechaDelAsiento,
  periodoDeLaCorrida,
  runMonthlyAmortization,
} from '../services/accruals/amortization-run.js';
import {
  releaseLockConnection,
  startLockKeepalive,
  watchLockConnection,
} from '../services/accounting/closing-conductor.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  abortedByUser,
  blockedByState,
  dateOnly,
  declareRisk,
  exitCodeFor,
  gateMutation,
  notFound,
  render,
  requireExplicitEntity,
  resolveActiveEntity,
  usageError,
  validationFailed,
  withContext,
  withForce,
  withNote,
  withOutput,
  argumentByKey,
  describeCommand,
  optionByKey,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';
import { textIn, type KeyedText } from '../utils/errors.js';
import { changePolicyHint } from '../services/policy/policy-hint.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';
import { registerCancelLeaf } from './schedule-cancel-leaf.js';
import { sayNotPosted } from './not-posted-lines.js';

// ============================================================
// mnemosine prepaid · pago-anticipado
//
// LA FAMILIA QUE FALTABA DEL OTRO LADO DE UNA PROMESA. La cuenta «1160 Pagos
// Anticipados» se siembra desde hace años con la descripción «…se devengan mes
// a mes» (account-roles-seed.ts:72-75) y el camino de ESCRITURA está vivo: el
// clasificador de CFDI ofrece «Prepaid expenses» y manda el importe a la 1160.
// El de LECTURA no existía —ni tabla, ni motor, ni comando—, así que el gasto
// no llegaba nunca al resultado y el balance cuadraba todos los meses. La 059 y
// `services/accruals` pusieron el motor; estas cuatro hojas son la puerta.
//
// SIETE DECISIONES QUE NO SON DE ESTILO.
//
// LA PRIMERA · `create` NO POSTEA NADA, Y POR ESO ES `escritura` Y NO
// `irreversible`. El módulo nunca carga la 1160: ADOPTA un saldo que ya está en
// el mayor —lo puso el CFDI capitalizado como anticipado, o un asiento manual—.
// Si el alta posteara el cargo, un anticipo dado de alta sobre una factura ya
// contabilizada cargaría la 1160 dos veces. Lo que escribe es la cabecera del
// calendario; el mayor no se toca hasta `run`.
//
// LA SEGUNDA · `create --dry-run` NO ENSAYA-Y-DESHACE COMO `asset create`, Y
// HAY QUE DECIRLO. Allí el ensayo llama al servicio real dentro de una
// transacción y la aborta; aquí no se puede: `registrarPagoAnticipado` no
// admite un `client` y `query` abre su propia conexión (connection.ts:224-253),
// de modo que un `withTransaction` alrededor no envolvería nada y el ensayo
// escribiría de verdad. Así que el ensayo hace las MISMAS preguntas a las
// MISMAS funciones que el alta —`criteriosDeAnticipo` (panel), `resolveAccount`
// (cuentas), `calcularAmortizacion` (calendario)— y sólo se salta el INSERT. Lo
// único que no reproduce es la guarda del RESPALDO, que vive dentro del
// servicio y necesita el saldo posteado: el ensayo lo dice en voz alta en vez
// de fingir que la comprobó. El arreglo verdadero es un `planDeAnticipo` en el
// servicio, como `planDeDepreciacion` en F06a; es del frente del motor.
//
// LA TERCERA · `--convention` DECLARA, NO ELIGE — y por eso NO se llama
// `--method`. El catálogo escribe `--method straight-line-day|month|usage` en
// la fila de `prepaid create`. Tres cosas van mal con esa fila y ninguna es de
// nombre: (a) `usage` no existe —no hay captura de producción para un seguro—;
// (b) el vocabulario del motor es `proporcional_dias|meses_completos`, que la
// 059 puso en un CHECK; y (c) `--method` está congelada desde F06a como el
// método CONTABLE de depreciación, con otro juego de valores, y una grafía con
// dos vocabularios es exactamente lo que el diccionario existe para impedir.
// Además la convención NO la elige una orden: es criterio del despacho y vive
// en `amortizacion_anticipados_convencion`. La bandera declara sobre cuál se
// cree estar operando y se contrasta con el panel, igual que `--book`.
//
// LA CUARTA · EL UMBRAL SE RESPETA Y SE PUEDE FORZAR, PERO FORZAR DEJA RASTRO.
// `umbral_anticipado_mxn` es materialidad (NIF A-4): una suscripción de 900
// pesos partida en doce asientos de 75 cuesta más en teneduría que la precisión
// que compra. Por debajo del umbral el servicio DETIENE el alta; `--force`
// —que el núcleo obliga a acompañar de `--reason`— la deja pasar y el motivo
// queda escrito en las notas de la fila.
//
// LA QUINTA · `run` ES IRREVERSIBLE Y POR TANTO IA ✗. Postea al mayor de la
// 041, donde un asiento no se edita ni se borra: se corrige por reversa. El
// núcleo le inyecta `--dry-run`, `--yes` y `--idempotency-key`.
//
// LA SEXTA · SON N ASIENTOS, NO UNO. `runMonthlyAmortization` crea un asiento
// de ajuste por anticipo, de dos líneas: cargo al gasto, abono a la 1160. La
// vista previa lo numera para que se vea que son N y no una, porque el día que
// alguien quiera reversar la corrida son N reversas.
//
// LA SÉPTIMA · LA VISTA PREVIA DE `run` PREGUNTA LO MISMO QUE EL MOTOR, Y
// DESPUÉS SE COMPARA CONTRA LO QUE PASÓ. El motor no expone un plan, así que
// la previa se arma con SUS funciones puras —`calcularAmortizacion`,
// `indiceDeCalendario`, `esImporteCero`— y con `revisionDeAmortizacionAlCierre`
// para el freno de doble corrida, que es la única de las tres guardas que
// necesita la base. Queda un cálculo repetido: el tope contra el saldo
// remanente (`min(teórico, restante)`). Por eso, tras la corrida real, se
// COMPARA lo procesado contra lo que la previa prometió y se dice en voz alta
// si no coincide, en vez de descubrirlo en una balanza.
//
// LA OCTAVA · LAS HOJAS HABLAN POR CLAVE (MNE-001-227, I8.8). Every sentence
// comes from the I8.8 block of the catalogue, with ICU plurals instead of
// «(s)», and the currency is the parameter `{currency}`, never text: see
// `PREPAID_CURRENCY`. What scripts read (--json, csv) stays English under
// every locale; the table labels it in the user's language.
// ============================================================

/**
 * The currency every amount of this module is in, passed to the catalogue as
 * a parameter. `prepaid_expenses` has no currency column (migration 059) and
 * the panel threshold is `umbral_anticipado_mxn`, so the books' pesos are the
 * only currency the module handles today. A sentence that wrote «MXN» would
 * have to be found and rewritten the day an entity keeps other books; this
 * constant is the one line that changes then.
 */
export const PREPAID_CURRENCY = 'MXN';

export interface PrepaidCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Costura de prueba: responde la confirmación de `prepaid run`. */
  confirm?: (question: string) => Promise<boolean>;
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

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const IMPORTE_RE = /^\d+(\.\d+)?$/;

/**
 * Una bandera mal escrita es error de USO (2), no una validación de dominio
 * fallida (4). La ida y vuelta rechaza los días que no existen: JavaScript
 * acepta `2026-02-31` y lo corre al 3 de marzo, que es como una cobertura
 * acaba empezando un día que nadie tecleó.
 */
export function exigirFecha(flag: string, valor: string): string {
  if (!FECHA_RE.test(valor) || !isRealCalendarDate(valor)) {
    throw usageError({ key: 'ap.prepaid.flag.date_invalid', params: { flag, value: valor } });
  }
  return valor;
}

/**
 * El dinero entra como CADENA con los cuatro decimales de `DECIMAL(19,4)`.
 * Con Decimal y no con Number: un importe de nueve cifras con cuatro decimales
 * pierde por el flotante justo lo que la columna guarda.
 */
export function exigirImporte(flag: string, valor: string): string {
  const limpio = valor.trim().replace(/,/g, '');
  if (!IMPORTE_RE.test(limpio)) {
    throw usageError({ key: 'ap.prepaid.flag.amount_invalid', params: { flag, value: valor } });
  }
  return new Decimal(limpio).toFixed(4);
}

export function exigirPeriodo(periodo: string | undefined): string {
  if (!periodo) {
    throw usageError({ key: 'ap.prepaid.run.period_missing' });
  }
  return periodo;
}

export const ORIGENES_DE_ANTICIPO = ['cfdi', 'manual', 'saldo_preexistente'] as const;
export type OrigenDeAnticipo = (typeof ORIGENES_DE_ANTICIPO)[number];

/**
 * De dónde salió el cargo que ya está en la 1160. NO tiene valor por omisión,
 * por lo mismo que `--capitalized` en `asset create`: adoptar el cargo de una
 * factura, adoptar un saldo heredado que nadie reclama y anotar un pago que
 * alguien contabilizó a mano son tres hechos distintos, y suponer uno de los
 * tres deja el rastro apuntando a un asiento que no es.
 */
export function exigirOrigen(valor: string | undefined): OrigenDeAnticipo {
  if (valor === undefined) {
    throw usageError({ key: 'ap.prepaid.create.origin_missing', params: { origins: ORIGENES_DE_ANTICIPO.join(', ') } });
  }
  const v = valor.trim().toLowerCase();
  if (!(ORIGENES_DE_ANTICIPO as readonly string[]).includes(v)) {
    throw usageError({
      key: 'ap.prepaid.create.origin_unknown',
      params: { value: valor, origins: ORIGENES_DE_ANTICIPO.join(', ') },
    });
  }
  return v as OrigenDeAnticipo;
}

/**
 * Rechaza una `--convention` que contradice al panel.
 *
 * Devuelve la del panel para que el llamador la imprima. Nunca la de la
 * bandera: cuál de los dos recortes del calendario se postea es criterio del
 * despacho, y una bandera que lo sobreescribiera dejaría que cada orden pusiera
 * un criterio contable distinto sin que nadie lo viera. Mismo trato que
 * `--book` en `asset create` (exigirLibroDelPanel).
 */
export function exigirConvencionDelPanel(
  declarada: string | undefined,
  criterios: { convencion: ConvencionAmortizacion; convencionDefinida: boolean }
): ConvencionAmortizacion {
  if (declarada === undefined) return criterios.convencion;
  const pedida = declarada.trim().toLowerCase();
  if (!esConvencionDeAmortizacion(pedida)) {
    throw usageError({
      key: 'ap.prepaid.create.convention_unknown',
      params: { value: declarada, days: CONVENCIONES_AMORTIZACION[0], months: CONVENCIONES_AMORTIZACION[1] },
    });
  }
  if (pedida !== criterios.convencion) {
    throw validationFailed({
      key: 'ap.prepaid.create.convention_contradicts_panel',
      params: {
        requested: pedida,
        panel: criterios.convencion,
        source: criterios.convencionDefinida ? 'answered' : 'default',
        hint: changePolicyHint('amortizacion_anticipados_convencion'),
      },
    });
  }
  return criterios.convencion;
}

// ---- Las filas que se imprimen ------------------------------------------

/** El calendario teórico, renglón a renglón. */
export function filasDelCalendario(calendario: AmortizationResult[]): Row[] {
  return calendario.map((r) => ({
    periodo: r.period_number,
    indice: r.indice_calendario,
    mes: r.period_start_date,
    cobertura_inicio: r.coverage_start_date,
    cobertura_fin: r.coverage_end_date,
    dias: r.days_covered,
    amortizacion: r.amortization_amount,
    acumulada: r.accumulated_amortization,
    saldo: r.remaining_balance,
  }));
}

/**
 * Cuántos renglones del calendario quedan por delante de una fecha.
 *
 * Se cuenta sobre el calendario TEÓRICO y no sobre lo posteado, y por eso la
 * columna se llama así y no «meses que faltan por devengar»: el motor no
 * expone un lector de `prepaid_amortization_schedules`, de modo que un mes
 * saltado sigue contando aquí como pasado. Lo que sí es del mayor —cuánto se
 * lleva devengado— viaja en su propia columna.
 */
export function periodosRestantes(calendario: AmortizationResult[], alDia: Date): number {
  return calendario.filter((r) => r.period_end_date.getTime() >= alDia.getTime()).length;
}

/** El calendario de un anticipo, o null si su convención guardada no se entiende. */
function calendarioDe(a: PrepaidExpenseRow): AmortizationResult[] | null {
  if (!esConvencionDeAmortizacion(a.amortization_convention)) return null;
  return calcularAmortizacion({
    importe: a.total_amount,
    inicio: medianocheLocal(a.coverage_start_date),
    fin: medianocheLocal(a.coverage_end_date),
    convencion: a.amortization_convention,
  });
}

export function filasDeAnticipos(anticipos: PrepaidExpenseRow[], alDia: Date): Row[] {
  return anticipos.map((a) => {
    const calendario = calendarioDe(a);
    return {
      id: a.id,
      description: a.description,
      vendor: a.vendor_name ?? '',
      total_amount: a.total_amount,
      amortized_to_date: a.amortized_to_date,
      remaining_amount: a.remaining_amount,
      coverage_start: a.coverage_start_date,
      coverage_end: a.coverage_end_date,
      convencion: a.amortization_convention,
      periodos: calendario === null ? '' : calendario.length,
      periodos_restantes: calendario === null ? '' : periodosRestantes(calendario, alDia),
      origen: a.origin,
      ultima_amortizacion: a.last_amortization_date,
    };
  });
}

// ---- La previa de la corrida --------------------------------------------

export interface RenglonPrevisto {
  estado: 'entra';
  id: string;
  description: string;
  convencion: ConvencionAmortizacion;
  indice: number;
  periodos: number;
  dias: number;
  /** Lo que el calendario dice que tocaría este mes. */
  teorico: string;
  /** Lo que se postearía: el teórico topado contra lo que queda. */
  importe: string;
  topado: boolean;
  expense_account_id: string;
  prepaid_account_id: string;
}

/** Why a schedule does not enter the month's run: a code, never prose. */
export type SkipCause = 'unknown_convention' | 'not_started' | 'ended' | 'zero_row' | 'nothing_left';

const CAUSE_KEYS: Readonly<Record<SkipCause, TranslationKey>> = Object.freeze({
  unknown_convention: 'ap.prepaid.skip.unknown_convention',
  not_started: 'ap.prepaid.skip.not_started',
  ended: 'ap.prepaid.skip.ended',
  zero_row: 'ap.prepaid.skip.zero_row',
  nothing_left: 'ap.prepaid.skip.nothing_left',
});

export interface RenglonOmitido {
  estado: 'omitido';
  id: string;
  description: string;
  cause: SkipCause;
  /** The stored convention, for `unknown_convention`; empty otherwise. */
  storedConvention: string;
}

/** The reason of an omitted row, in `language` (the user's by default). */
export function skipReason(p: RenglonOmitido, language?: Language): string {
  return t(CAUSE_KEYS[p.cause], { convention: p.storedConvention }, language);
}

export type PrevisionDelPeriodo = RenglonPrevisto | RenglonOmitido;

/**
 * Qué haría la corrida con UN anticipo en UN periodo.
 *
 * Reproduce los pasos 2 y 3 de `devengarUnAnticipo` (amortization-run.ts) con
 * sus mismas funciones puras. El paso 1 —¿ya tiene renglón este mes?— no está
 * aquí: lo contesta la base y lo trae el llamador. Ver la SÉPTIMA decisión de
 * la cabecera: esto es una repetición conocida y por eso la corrida real se
 * compara contra la previa al terminar.
 */
export function renglonDelPeriodo(a: PrepaidExpenseRow, inicioDelPeriodo: Date): PrevisionDelPeriodo {
  const omitido = (cause: SkipCause): RenglonOmitido => ({
    estado: 'omitido',
    id: a.id,
    description: a.description,
    cause,
    storedConvention: cause === 'unknown_convention' ? a.amortization_convention : '',
  });

  if (!esConvencionDeAmortizacion(a.amortization_convention)) return omitido('unknown_convention');
  const convencion: ConvencionAmortizacion = a.amortization_convention;
  const inicio = medianocheLocal(a.coverage_start_date);
  const calendario = calcularAmortizacion({
    importe: a.total_amount,
    inicio,
    fin: medianocheLocal(a.coverage_end_date),
    convencion,
  });

  // El índice es una diferencia de MESES DE CALENDARIO y no una división de
  // milisegundos: fue el defecto A de F06a, donde marzo repetía la fila de
  // febrero y desde abril el índice quedaba atrasado para siempre.
  const indice = indiceDeCalendario(primerDiaDelMes(inicio), inicioDelPeriodo);
  if (indice < 0) return omitido('not_started');
  const fila = calendario[indice];
  if (!fila) return omitido('ended');
  if (esImporteCero(fila.amortization_amount)) return omitido('zero_row');

  // MNE-001-862: the same cut as the run (`amountToPost`): cents, never more than is left.
  const restante = new Decimal(a.remaining_amount);
  if (amountToPost(restante, restante).isZero()) return omitido('nothing_left');

  const teorico = new Decimal(fila.amortization_amount);
  const monto = amountToPost(teorico, restante);
  if (monto.isZero()) return omitido('zero_row');
  return {
    estado: 'entra',
    id: a.id,
    description: a.description,
    convencion,
    indice,
    periodos: calendario.length,
    dias: fila.days_covered,
    teorico: teorico.toFixed(4),
    importe: monto.toFixed(4),
    topado: !monto.equals(teorico),
    expense_account_id: a.expense_account_id,
    prepaid_account_id: a.prepaid_account_id,
  };
}

/**
 * Un renglón por anticipo, entre o no, con su motivo. The `motivo` column is
 * English under every locale, because --json and csv are read by scripts; a
 * table renders it in the user's language through `reasonLabel`.
 */
export function filasPrevistas(previsiones: PrevisionDelPeriodo[]): Row[] {
  return previsiones.map((p) =>
    p.estado === 'entra'
      ? {
          id: p.id,
          description: p.description,
          estado: 'entra',
          motivo: '',
          convencion: p.convencion,
          indice: p.indice,
          periodos: p.periodos,
          dias: p.dias,
          amortizacion: p.importe,
          topado: p.topado ? p.teorico : '',
        }
      : {
          id: p.id,
          description: p.description,
          estado: 'omitido',
          motivo: skipReason(p, 'en'),
          convencion: '',
          indice: '',
          periodos: '',
          dias: '',
          amortizacion: '',
          topado: '',
        }
  );
}

/** The table's label of the `motivo` column: the same reason in the user's language. */
export function reasonLabel(previsiones: PrevisionDelPeriodo[]): (value: string, row: Row) => string {
  return (value, row) => {
    const p = previsiones.find((x) => x.id === row.id);
    return p?.estado === 'omitido' ? skipReason(p) : value;
  };
}

/**
 * Las líneas de los asientos que la corrida crearía, anticipo por anticipo.
 *
 * Es la vista previa que el mayor inmutable exige: un asiento posteado no se
 * edita, así que la única oportunidad de mirarlo es antes. Las descripciones
 * son LITERALMENTE las que escribe `devengarUnAnticipo`, para que lo que se lee
 * aquí sea lo que quedará en el mayor.
 */
export function filasDelAsiento(
  entran: RenglonPrevisto[],
  fecha: Date,
  cuenta: (id: string) => string
): Row[] {
  const filas: Row[] = [];
  entran.forEach((r, i) => {
    const asiento = `${i + 1}/${entran.length}`;
    filas.push({
      asiento,
      fecha,
      anticipo: r.description,
      cuenta: cuenta(r.expense_account_id),
      descripcion: `Accrued expense - ${r.description}`,
      debe: r.importe,
      haber: '',
    });
    filas.push({
      asiento,
      fecha,
      anticipo: r.description,
      cuenta: cuenta(r.prepaid_account_id),
      descripcion: `Prepaid expenses - ${r.description}`,
      debe: '',
      haber: r.importe,
    });
  });
  return filas;
}


// ============================================================
// EJEMPLOS DE AYUDA. Invocaciones copiables, no plantillas: cada una parsea
// contra el commander embarcado (lo comprueba tests/cli/ejemplos-de-ayuda.spec.ts)
// y sus valores salen del vocabulario cerrado que el propio marcador deletrea.
// La prosa va en inglés, que es el idioma del nodo; los datos son mexicanos.
// ============================================================
const EJEMPLOS = {
  create: `
Examples:
  # An annual insurance premium already charged to prepaid expenses: the schedule
  # says how it becomes expense, month by month. Nothing posts here.
  mnemosine prepaid create "Seguro de flotilla 2026-2027" --amount 84000.00 --start 2026-08-01 --end 2027-07-31 --origin cfdi
  # A balance the client arrives with, mid-coverage. --origin has NO default on
  # purpose: where the charge came from changes what a reviewer has to check.
  mnemosine prepaid create "Renta anticipada de bodega" --amount 36000.00 --start 2026-01-01 --end 2026-12-31 --origin saldo_preexistente --note "Saldo migrado de CONTPAQi, cedula de abril"
`,
  list: `
Examples:
  # What is still amortising, with what is left and how many periods remain.
  mnemosine prepaid list
  # Only what was open on a given date — the view a working paper needs.
  mnemosine prepaid list --as-of 2026-07-31 --limit 50
`,
  show: `
Examples:
  # The full period-by-period table of one schedule.
  mnemosine prepaid show "Seguro de flotilla"
  # By id when the description is ambiguous; the table is the same.
  mnemosine prepaid show 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --json
`,
  run: `
Examples:
  # ALWAYS this one first: the month accrual is irreversible, and --dry-run
  # computes and shows every entry it would post, writing nothing.
  mnemosine prepaid run --period 2026-08 --dry-run
  # The real run, with a key: a retry after a dropped connection returns the
  # recorded result instead of accruing the month twice.
  mnemosine prepaid run --period 2026-08 --yes --idempotency-key devengo-2026-08
`,
};

/** What `conLlave` records for a `prepaid run`. */
interface RecordedRun extends Record<string, unknown> {
  processed: number;
  total: string;
  skipped: number;
  /** By key: a replay reads in its reader's language. One recorded as prose reads as it was. */
  errors: (string | KeyedText)[];
  /**
   * The entries this run posted. Always present: a result recorded before
   * MNE-001-053 was keyed on another payload (it also hashed the previewed
   * count and total), so its key no longer matches and `mirarLlave` reports
   * reuse (exit 6) instead of handing that result back.
   */
  journalEntryIds: string[];
}

/**
 * The entries this run posted: the standing schedule rows of the period that
 * were written after `since` (the database clock read just before the engine
 * ran) by this reviewer. Not "the rows of the prepaids the preview listed":
 * the engine re-reads the prepaids and may post one the preview did not see,
 * and a row of a listed prepaid may belong to another run. The engine writes
 * a fresh row (it deletes the voided one first), so `created_at` is the
 * moment of this run's own transaction. Scoped by entity inside the SQL.
 */
async function entriesOfRun(entityId: string, periodId: string, since: Date, userId: string): Promise<string[]> {
  const r = await query<{ journal_entry_id: string }>(
    `SELECT s.journal_entry_id FROM prepaid_amortization_schedules s
       JOIN journal_entries je ON je.id = s.journal_entry_id AND je.entity_id = s.entity_id
      WHERE s.entity_id = $1 AND s.fiscal_period_id = $2 AND s.created_at >= $3
        AND je.created_by = $4 AND ${RENGLON_VIGENTE}
      ORDER BY s.journal_entry_id`,
    [entityId, periodId, since, userId]
  );
  return r.rows.map((row) => row.journal_entry_id);
}

/**
 * The advisory lock that serializes keyed runs of the same key. Exported so
 * the integration test can hold it and watch two runs queue behind it.
 */
export function keyLockName(tenantId: string, scope: string, key: string): string {
  return `idempotency-key:${tenantId}:${scope}:${key}`;
}

/**
 * Runs `fn` holding the lock of one idempotency key.
 *
 * `mirarLlave` and `conLlave` read the key and record it AFTER the act, so two
 * processes with the same new key both miss it, both run the engine, and the
 * loser — the one the schedule's UNIQUE refused — could record its
 * `{processed: 0, errors: [duplicate key]}` first, which every retry would
 * then replay. Under this lock the second one waits, looks the key up again,
 * and replays the winner's result instead of running.
 *
 * Same mechanism as the closing conductor (`withConductorLock`): a
 * transaction-scoped lock on a dedicated connection, released by its COMMIT or
 * by Postgres if the process dies, with a keepalive against an
 * idle-in-transaction timeout. Unlike the conductor it WAITS for the lock,
 * because the holder is a retry of the same order and its result is the
 * answer; the wait is bounded by the pool's `lock_timeout`.
 */
async function underKeyLock<T>(name: string, key: string, fn: () => Promise<T>): Promise<T> {
  const client = await getClient();
  const watch = watchLockConnection(client);
  try {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [name]);
    } catch (e) {
      // 55P03 lock_not_available: `lock_timeout` ran out while the other run held it.
      if ((e as { code?: string }).code === '55P03') {
        throw blockedByState({ key: 'prepaid.run.key_busy', params: { key } });
      }
      throw e;
    }
    const keepalive = startLockKeepalive(client, KEY_LOCK_KEEPALIVE_MS);
    try {
      return await fn();
    } finally {
      await keepalive.stop();
    }
  } finally {
    try {
      await releaseLockConnection(client);
    } finally {
      watch.stop();
    }
  }
}

const KEY_LOCK_KEEPALIVE_MS = 5_000;

/**
 * Of the recorded entries, those that no longer stand: not posted, or
 * reversed for good. Same predicate as `RENGLON_VIGENTE`, scoped by entity.
 */
async function reversedEntries(entityId: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const r = await query<{ id: string }>(
    `SELECT je.id FROM journal_entries je
      WHERE je.entity_id = $1 AND je.id = ANY($2::uuid[])
        AND ${entryStands('je')}`,
    [entityId, ids]
  );
  const standing = new Set(r.rows.map((row) => row.id));
  return ids.filter((id) => !standing.has(id));
}

export function registerPrepaidCommand(program: Command, deps: PrepaidCommandDeps): void {
  const prepaid = describeCommand(program.command('prepaid').alias('pago-anticipado'), 'help.prepaid.description');

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const entityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
    return ctx;
  };

  /** Una escritura no adivina la entidad: la nombra o la tiene fijada. */
  const entityForWrite = async (opts: CommonOpts) => {
    // Inquilino PRIMERO: la resolución de entidad va acotada por RLS, así que
    // un --tenant aplicado después no resuelve nada.
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
  };

  const ask = async (question: string): Promise<boolean> => {
    if (deps.confirm) return deps.confirm(question);
    if (!stdin.isTTY) return false;
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      // Por el kernel: la gramática de «sí» es una sola en todo el CLI y
      // entiende los dos idiomas. Una escrita a mano aquí volvería a contar
      // como NO un «sí» tecleado en español.
      const veredicto = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        deps.palette.cyan(yesNoPrompt(question))
      );
      if (veredicto.incomprendida !== undefined) {
        process.stderr.write(`${t('bank.confirm.taken_as_no', { reason: noEntendi(veredicto.incomprendida) })}\n`);
      }
      return veredicto.si;
    } finally {
      rl.close();
    }
  };

  /** Cede la ficha escrita a mano en cuanto el usuario pide otra forma. */
  const legible = (opts: CommonOpts): boolean =>
    !opts.json &&
    (opts.format ?? 'table') === 'table' &&
    !opts.quiet &&
    opts.output === undefined &&
    opts.fields === undefined;

  /**
   * El aviso de la deuda heredada.
   *
   * Va siempre a stderr y en todos los formatos: el hueco no es una fila de la
   * tabla —es dinero que NINGUNA fila reclama—, y esconderlo en la salida
   * legible lo dejaría invisible justo para quien lee con `--json`.
   */
  const avisoDelHueco = async (entityId: string): Promise<void> => {
    const hueco = await huecoDeAnticipados(entityId);
    if (!hueco.hayHueco) return;
    process.stderr.write(
      deps.palette.yellow(
        `  ⚠ ${t('ap.prepaid.gap.warning', {
          amount: new Decimal(hueco.hueco).toFixed(2),
          currency: PREPAID_CURRENCY,
          count: hueco.asientos.length,
        })}\n`
      )
    );
    for (const a of hueco.asientos) {
      process.stderr.write(
        deps.palette.dim(
          `      · ${a.entry_number} ${new Decimal(a.cargo).toFixed(2)} — ${a.description ?? ''} [${a.journal_entry_id}]\n`
        )
      );
    }
  };

  const cabeceraDeCriterios = (criterios: CriteriosDeAnticipo): void => {
    process.stderr.write(
      deps.palette.dim(
        `${t('ap.prepaid.criteria.header', {
          convention: criterios.convencion,
          convention_source: criterios.convencionDefinida ? 'answered' : 'default',
          threshold: new Decimal(criterios.umbral).toFixed(2),
          currency: criterios.thresholdCurrency,
          threshold_source: criterios.umbralDefinido ? 'answered' : 'default',
        })}\n`
      )
    );
    if (!criterios.convencionDefinida || !criterios.umbralDefinido) {
      process.stderr.write(
        deps.palette.yellow(
          `  ⚠ ${t('ap.prepaid.criteria.default_rules')}\n`
        )
      );
    }
  };

  // ---- prepaid create --------------------------------------------------
  const crear = describeCommand(prepaid.command('create').alias('crear'), 'help.prepaid.create.description');
  argumentByKey(crear, '<description>', 'help.prepaid.create.argument.description');
  withContext(crear);
  withOutput(crear);
  withNote(crear);
  withForce(crear);
  optionByKey(crear, '--amount <amount>', 'help.prepaid.create.option.amount');
  optionByKey(crear, '--start <date>', 'help.prepaid.create.option.start');
  optionByKey(crear, '--end <date>', 'help.prepaid.create.option.end');
  optionByKey(crear, `--origin <${ORIGENES_DE_ANTICIPO.join('|')}>`, 'help.prepaid.create.option.origin');
  optionByKey(crear, '--source-entry <id>', 'help.prepaid.create.option.source_entry');
  optionByKey(crear, '--cfdi-uuid <uuid>', 'help.prepaid.create.option.cfdi_uuid');
  optionByKey(crear, '--vendor <name>', 'help.prepaid.create.option.vendor');
  optionByKey(crear, '--reference <text>', 'help.prepaid.create.option.reference');
  optionByKey(crear, '--convention <convention>', 'help.prepaid.create.option.convention', {
    params: { conventions: CONVENCIONES_AMORTIZACION.join('|') },
  });
  optionByKey(crear, '--prepaid-account <idOrCode>', 'help.prepaid.create.option.prepaid_account');
  optionByKey(crear, '--expense-account <idOrCode>', 'help.prepaid.create.option.expense_account');
  optionByKey(crear, '--reason <text>', 'help.prepaid.create.option.reason');
  optionByKey(crear, '--dry-run', 'help.prepaid.create.option.dry_run');
  // ESCRITURA de dato maestro, y el agente NO puede llamarla. `prepaid_expenses`
  // no es una cola de revisión y `declareRisk` sólo admite escritura + agente
  // con `draftOnly`, que aquí sería mentira. Misma resolución que `asset
  // create`, `customer create` e `invoice create`.
  declareRisk(crear, {
    risk: 'escritura',
    agent: false,
    writes: 'prepaid_expenses (the schedule header); no journal entry — the charge is already in the ledger',
  });
  crear.addHelpText('after', EJEMPLOS.create);
  crear.action((
    descripcion: string,
    opts: CommonOpts & {
      amount?: string;
      start?: string;
      end?: string;
      origin?: string;
      sourceEntry?: string;
      cfdiUuid?: string;
      vendor?: string;
      reference?: string;
      convention?: string;
      prepaidAccount?: string;
      expenseAccount?: string;
      note?: string;
      force?: boolean;
      reason?: string;
      dryRun?: boolean;
    },
    cmd: Command
  ) =>
    run(async () => {
      // La compuerta primero: es la que exige --reason junto a --force.
      const { dryRun, reason } = gateMutation(cmd, opts as unknown as Record<string, unknown>);

      // Las cuatro obligatorias se nombran JUNTAS: pedirlas de una en una
      // obliga a cuatro viajes por una orden que se teclea entera.
      const faltantes = [
        opts.amount ? null : '--amount',
        opts.start ? null : '--start',
        opts.end ? null : '--end',
        opts.origin ? null : '--origin',
      ].filter((f): f is string => f !== null);
      if (faltantes.length > 0) {
        throw usageError({
          key: 'ap.prepaid.create.flags_missing',
          params: { count: faltantes.length, flags: faltantes.join(', ') },
        });
      }

      const importe = exigirImporte('--amount', opts.amount as string);
      const inicio = exigirFecha('--start', opts.start as string);
      const fin = exigirFecha('--end', opts.end as string);
      const origen = exigirOrigen(opts.origin);
      if (origen === 'cfdi' && opts.sourceEntry === undefined) {
        throw usageError({ key: 'ap.prepaid.create.cfdi_needs_source_entry' });
      }

      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

      // Los criterios del panel se leen ANTES que nada, porque la convención
      // que se congela en la cabecera sale de ahí y la bandera sólo la declara.
      const criterios = await criteriosDeAnticipo(ctx.tenantId, ctx.entityId);
      const convencion = exigirConvencionDelPanel(opts.convention, criterios);

      // Las dos cuentas se aceptan por CÓDIGO o por id, y se resuelven DENTRO
      // de la entidad: `resolveAccount` lleva el `entity_id` en el SQL.
      const prepaidAccountId =
        opts.prepaidAccount === undefined
          ? undefined
          : (await resolveAccount(ctx.entityId, opts.prepaidAccount)).id;
      const expenseAccountId =
        opts.expenseAccount === undefined
          ? undefined
          : (await resolveAccount(ctx.entityId, opts.expenseAccount)).id;

      cabeceraDeCriterios(criterios);

      if (dryRun) {
        // EL ENSAYO. Ver la SEGUNDA decisión de la cabecera: se hacen las
        // mismas preguntas a las mismas funciones y se salta el INSERT. Lo
        // único que no se reproduce es la guarda del respaldo, y se dice.
        const calendario = calcularAmortizacion({
          importe,
          inicio: medianocheLocal(inicio),
          fin: medianocheLocal(fin),
          convencion,
        });
        render(filasDelCalendario(calendario), {
          ...opts,
          idField: 'periodo',
          numeric: ['amortizacion', 'acumulada', 'saldo', 'dias', 'periodo', 'indice'],
        });
        const err = process.stderr;
        const bajoUmbral = new Decimal(importe).lessThan(criterios.umbral);
        if (bajoUmbral && opts.force !== true) {
          err.write(
            deps.palette.yellow(
              `  ⚠ ${t('ap.prepaid.create.below_threshold', {
                amount: new Decimal(importe).toFixed(2),
                threshold: new Decimal(criterios.umbral).toFixed(2),
                currency: criterios.thresholdCurrency,
              })}\n`
            )
          );
        }
        err.write(
          deps.palette.dim(
            `${t('ap.prepaid.create.dry_run_done', {
              count: calendario.length,
              amount: new Decimal(importe).toFixed(2),
              currency: PREPAID_CURRENCY,
              convention: convencion,
            })}\n`
          )
        );
        err.write(
          deps.palette.dim(
            `${t('ap.prepaid.create.dry_run_no_backing')}\n`
          )
        );
        return ExitCode.OK;
      }

      const alta = await registrarPagoAnticipado({
        entityId: ctx.entityId,
        descripcion,
        importe,
        inicio,
        fin,
        origen,
        createdBy: reviewer.userId,
        proveedor: opts.vendor,
        referencia: opts.reference,
        cfdiUuid: opts.cfdiUuid,
        sourceJournalEntryId: opts.sourceEntry,
        cuentas:
          prepaidAccountId === undefined && expenseAccountId === undefined
            ? undefined
            : { prepaidAccountId, expenseAccountId },
        // El motivo del `--force` viaja a las notas: forzar el umbral es una
        // decisión humana explícita y tiene que quedar escrita en la fila, no
        // sólo en la bitácora.
        notas: [opts.note, reason ? `--force: ${reason}` : null].filter(Boolean).join(' · ') || undefined,
        forzarBajoUmbral: opts.force === true,
      });

      const fila: Row = {
        id: alta.anticipo.id,
        description: alta.anticipo.description,
        total_amount: alta.anticipo.total_amount,
        coverage_start: alta.anticipo.coverage_start_date,
        coverage_end: alta.anticipo.coverage_end_date,
        convencion: alta.anticipo.amortization_convention,
        periodos: alta.calendario.length,
        origen: alta.anticipo.origin,
        remaining_amount: alta.anticipo.remaining_amount,
        status: alta.anticipo.status,
      };
      // `--fields` lo aplica `render`, así que se honra también en la tabla por
      // omisión y no sólo en --json.
      render([fila], { ...opts, idField: 'id', numeric: ['total_amount', 'remaining_amount', 'periodos'] });

      const err = process.stderr;
      for (const aviso of alta.avisos) err.write(deps.palette.yellow(`  ⚠ ${textIn(aviso, getLanguage())}\n`));
      if (legible(opts)) {
        err.write(
          deps.palette.green(
            `✔ ${t('ap.prepaid.create.done', { count: alta.calendario.length })}\n`
          )
        );
      }
      return ExitCode.OK;
    })
  );

  // ---- prepaid list ----------------------------------------------------
  const listar = describeCommand(prepaid.command('list').alias('listar'), 'help.prepaid.list.description');
  withContext(listar);
  withOutput(listar);
  // LAS CUATRO BANDERAS DE ESTA HOJA SE DECLARAN A MANO Y NO CON
  // `withSelection`, Y NO ES CAPRICHO: ese grupo trae también `-s/--status`, y
  // el lector que el motor expone (`anticiposActivos`) devuelve SÓLO los
  // vivos. Una `--status` que no filtra nada es la bandera declarada que nadie
  // lee — el defecto que este repositorio ya cazó en `ap reconcile`. Por lo
  // mismo `-a/--all` se documenta por lo que de verdad hace aquí: quitar la
  // ventana de `--as-of` y el tope de filas, no resucitar los cancelados.
  optionByKey(listar, '-n, --limit <n>', 'help.prepaid.list.option.limit', { parser: enteroPositivo('--limit') });
  optionByKey(listar, '--offset <n>', 'help.prepaid.list.option.offset', { parser: enteroPositivo('--offset') });
  optionByKey(listar, '-a, --all', 'help.prepaid.list.option.all');
  optionByKey(listar, '--as-of <date>', 'help.prepaid.list.option.as_of');
  declareRisk(listar, { risk: 'lectura', agent: true });
  listar.addHelpText('after', EJEMPLOS.list);
  listar.action((opts: CommonOpts & { limit?: number; offset?: number; all?: boolean; asOf?: string }) =>
    run(async () => {
      const alDia = medianocheLocal(opts.asOf === undefined ? new Date() : exigirFecha('--as-of', opts.asOf));
      const ctx = await entityOf(opts);
      const todos = await anticiposActivos(ctx.entityId);

      // EL FILTRO ES DE PRESENTACIÓN Y SE DICE. Las filas ya vienen acotadas
      // por entidad dentro del SQL; lo que se recorta aquí es la ventana de
      // cobertura, que se calcula de columnas que ya están en la fila.
      const enVentana = opts.all === true
        ? todos
        : todos.filter(
            (a) =>
              medianocheLocal(a.coverage_start_date).getTime() <= alDia.getTime() &&
              medianocheLocal(a.coverage_end_date).getTime() >= alDia.getTime()
          );
      const desde = opts.offset ?? 0;
      const pagina =
        opts.all === true || opts.limit === undefined
          ? enVentana.slice(desde)
          : enVentana.slice(desde, desde + opts.limit);

      render(filasDeAnticipos(pagina, alDia), {
        ...opts,
        idField: 'id',
        total: enVentana.length,
        numeric: ['total_amount', 'amortized_to_date', 'remaining_amount', 'periodos', 'periodos_restantes'],
      });

      if (legible(opts) && enVentana.length === 0) {
        process.stderr.write(
          deps.palette.dim(
            opts.all === true
              ? `${t('ap.prepaid.list.none_alive')}\n`
              : `${t('ap.prepaid.list.none_on_date', { date: dateOnly(alDia) })}\n`
          )
        );
      }
      // La deuda heredada al final, cuando el operador ya vio lo que SÍ tiene
      // calendario: es la comparación que hace que el número signifique algo.
      await avisoDelHueco(ctx.entityId);
      return ExitCode.OK;
    })
  );

  // ---- prepaid show ----------------------------------------------------
  const ver = describeCommand(prepaid.command('show').alias('ver'), 'help.prepaid.show.description');
  argumentByKey(ver, '<idOrDescription>', 'help.prepaid.show.argument.id_or_description');
  withContext(ver);
  withOutput(ver);
  declareRisk(ver, { risk: 'lectura', agent: true });
  ver.addHelpText('after', EJEMPLOS.show);
  ver.action((ref: string, opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const anticipo = elegirAnticipo(await anticiposActivos(ctx.entityId), ref);
      const calendario = calendarioDe(anticipo);
      if (calendario === null) {
        throw validationFailed({
          key: 'ap.prepaid.show.unknown_convention',
          params: {
            description: anticipo.description,
            convention: anticipo.amortization_convention,
            conventions: CONVENCIONES_AMORTIZACION.join(', '),
          },
        });
      }

      render(filasDelCalendario(calendario), {
        ...opts,
        idField: 'periodo',
        numeric: ['amortizacion', 'acumulada', 'saldo', 'dias', 'periodo', 'indice'],
      });

      const err = process.stderr;
      err.write(
        deps.palette.dim(
          `${t('ap.prepaid.show.summary', {
            description: anticipo.description,
            total: new Decimal(anticipo.total_amount).toFixed(2),
            currency: PREPAID_CURRENCY,
            convention: anticipo.amortization_convention,
            origin: anticipo.origin,
            accrued: new Decimal(anticipo.amortized_to_date).toFixed(2),
            remaining: new Decimal(anticipo.remaining_amount).toFixed(2),
          })}\n`
        )
      );
      // LA TABLA ES EL CALENDARIO, NO LO POSTEADO, y la diferencia importa: el
      // motor no expone hoy un lector de `prepaid_amortization_schedules`, así
      // que no se puede marcar qué renglones ya tienen asiento. Lo que sí sale
      // del mayor es el devengado de arriba: la SUMA de los
      // renglones vigentes, leída al momento (MNE-001-1433). Decirlo evita leer esta tabla como un extracto.
      err.write(
        deps.palette.dim(
          `${t('ap.prepaid.show.rows_are_schedule')}\n`
        )
      );
      return ExitCode.OK;
    })
  );

  // ---- prepaid run -----------------------------------------------------
  const ejecutar = describeCommand(prepaid.command('run').alias('ejecutar'), 'help.prepaid.run.description');
  withContext(ejecutar);
  withOutput(ejecutar);
  optionByKey(ejecutar, '--period <expr>', 'help.prepaid.run.option.period');
  // IRREVERSIBLE: postea al mayor de la 041, donde un asiento no se edita ni se
  // borra. El núcleo inyecta --dry-run, --yes y --idempotency-key, y
  // `declareRisk` REHÚSA arrancar si alguien intenta darle acceso al agente.
  declareRisk(ejecutar, {
    risk: 'irreversible',
    agent: false,
    writes:
      'journal_entries + journal_entry_lines (one adjusting entry per prepaid), ' +
      'prepaid_amortization_schedules, prepaid_expenses',
    // The key is honoured and declared so R11 can cross the scope against the
    // call to the store (tests/cli/kernel/llave-honrada.spec.ts).
    llave: { scope: 'prepaid run' },
  });
  ejecutar.addHelpText('after', EJEMPLOS.run);
  ejecutar.action((
    opts: CommonOpts & {
      period?: string;
      dryRun?: boolean;
      yes?: boolean;
      idempotencyKey?: string;
    },
    cmd: Command
  ) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const periodo = await resolvePeriod(ctx.entityId, exigirPeriodo(opts.period));

      // Las dos preguntas que el motor hace contra la base, hechas con SUS
      // funciones: el periodo acotado por entidad, y qué calendarios no tienen
      // todavía renglón en él. La revisión del cierre contesta exactamente el
      // freno de doble corrida; su veredicto de bloqueo NO se usa aquí —esta
      // hoja es la que repara lo que esa casilla denuncia, negarse a correr
      // porque hay pendientes sería negarse a arreglarlos—.
      const corrida = await periodoDeLaCorrida(ctx.entityId, periodo.id);
      const revision = await revisionDeAmortizacionAlCierre(ctx.entityId, periodo.id);
      const pendientes = new Set([...revision.pendientes, ...revision.nothingToPost].map((p) => p.id));
      const vivos = await anticiposActivos(ctx.entityId);
      const candidatos = vivos.filter((a) => pendientes.has(a.id));
      // MNE-001-1433 · left out though not run as they should: they are said apart, and are not «already run».
      const apart = new Set(revision.settledLater.filter((s) => s.after !== 'put_back').map((s) => s.id));
      const skippedApart = vivos.filter((a) => apart.has(a.id)).length;
      const yaCorridos = vivos.length - candidatos.length - skippedApart;

      const previsiones = candidatos.map((a) => renglonDelPeriodo(a, corrida.inicio));
      const entran = previsiones.filter((p): p is RenglonPrevisto => p.estado === 'entra');
      const total = entran.reduce((s, r) => s.plus(r.importe), new Decimal(0));
      const fecha = fechaDelAsiento(corrida);

      const err = process.stderr;
      err.write(
        deps.palette.dim(
          `${t('ap.prepaid.run.header', {
            period: corrida.nombre,
            from: dateOnly(corrida.inicio),
            to: dateOnly(corrida.fin),
            date: dateOnly(fecha),
            entering: entran.length,
            skipped: previsiones.length - entran.length + skippedApart,
            already: yaCorridos,
            total: total.toFixed(4),
          })}\n`
        )
      );

      // THE KEY IS LOOKED UP BEFORE ANY WORK (MNE-001-053, same fix as #180 in
      // `payroll accrue`). `conLlave` wraps the act, so it was only consulted
      // when the handler reached it — and a retry never did: the month is
      // already accrued, `entran.length` is 0 and the leaf left through the
      // "nothing to accrue" door below, which is exactly the one case in which
      // someone retries.
      //
      // THE PAYLOAD IS THE ORDER, NOT ITS RESULT. It used to hash
      // `entran.length` and the previewed total, which are what the ledger
      // looks like now, not what the operator asked for: they collapse on the
      // retry, and after a reversal they hashed equal again and replayed a
      // result that no longer holds. The order is "accrue this period of this
      // entity"; the same key on another period is still reuse (exit 6).
      const keyAct = {
        scope: 'prepaid run',
        clave: opts.idempotencyKey,
        payloadHash: hashDeCarga(ctx.entityId, corrida.id),
      };
      const key = opts.idempotencyKey ?? '';

      // What a keyed retry answers with the recorded result, instead of running.
      const replay = async (recorded: RecordedRun): Promise<ExitCodeValue> => {
        // A recorded result whose entries were reversed no longer describes
        // the ledger: replaying "accrued" would hide a month that is not. The
        // engine lets a reversed month run again, so the answer is a new key.
        const reversed = await reversedEntries(ctx.entityId, recorded.journalEntryIds);
        if (reversed.length > 0) {
          throw usageError({
            key: 'prepaid.run.key_reversed',
            params: { key, entries: reversed.join(', '), period: corrida.nombre },
          });
        }
        // Nor is a PARTIAL result replayed while the month is still missing
        // prepaids: the key would repeat that failure on every retry, even
        // after the broken prepaid is fixed, and never try it again. Once
        // nothing is pending (fixed and run by other means), the recorded
        // failure is history and is replayed as it was, errors included.
        if (recorded.errors.length > 0) {
          const left = await revisionDeAmortizacionAlCierre(ctx.entityId, periodo.id);
          const pending = [...left.pendientes, ...left.settledLater.filter((s) => s.after === 'unproven')];
          if (pending.length > 0) {
            throw usageError({
              key: 'prepaid.run.key_partial',
              params: { key, period: corrida.nombre, failed: recorded.errors.length, pending: pending.length },
            });
          }
        }
        err.write(deps.palette.dim(`${t('prepaid.run.key_replayed')}\n`));
        for (const e of recorded.errors) err.write(deps.palette.yellow(`  ⚠ ${textIn(e, getLanguage())}\n`));
        render(
          [
            {
              periodo: corrida.nombre,
              devengados: recorded.processed,
              omitidos: recorded.skipped,
              total: recorded.total,
              asientos: recorded.journalEntryIds.join(', ') || '—',
            },
          ],
          { ...opts, idField: 'periodo', numeric: ['total'] }
        );
        return recorded.errors.length > 0 ? ExitCode.VALIDATION : ExitCode.OK;
      };

      const recorded = await mirarLlave<RecordedRun>({ tenantId: ctx.tenantId }, keyAct);
      if (recorded !== undefined) return replay(recorded);
      const done = sayNotPosted(revision, deps.palette) ? ExitCode.VALIDATION : ExitCode.OK;

      if (entran.length === 0) {
        render(filasPrevistas(previsiones), { ...opts, idField: 'id', labelled: { motivo: reasonLabel(previsiones) } });
        err.write(deps.palette.dim(`${t('ap.prepaid.run.nothing', { period: corrida.nombre })}\n`));
        return done;
      }

      // CONTRACT (MNE-001-1433): what the run would answer, before the entries are shown.
      const refused = await accrualMonthRefusal(ctx.entityId, corrida, 'prepaid_expense');
      if (refused !== null) throw refused;

      // Las cuentas se resuelven a CÓDIGO para la vista previa —un asiento que
      // enseña UUIDs no se puede revisar—, memoizadas: dos consultas y no dos
      // por anticipo.
      const codigos = new Map<string, string>();
      for (const id of new Set(entran.flatMap((r) => [r.expense_account_id, r.prepaid_account_id]))) {
        const cuenta = await resolveAccount(ctx.entityId, id);
        codigos.set(id, `${cuenta.code} ${cuenta.name}`);
      }

      // EL ASIENTO, ANTES DE CREARLO. En dry-run es toda la salida; en el
      // camino real es lo que se enseña antes de preguntar.
      render(filasDelAsiento(entran, fecha, (id) => codigos.get(id) ?? id), {
        ...opts,
        idField: 'asiento',
        numeric: ['debe', 'haber'],
      });
      if (legible(opts)) {
        for (const p of previsiones) {
          if (p.estado === 'omitido') {
            err.write(
              deps.palette.dim(
                `  · ${t('ap.prepaid.run.skipped_line', { description: p.description, reason: skipReason(p) })}\n`
              )
            );
          } else if (p.topado) {
            err.write(
              deps.palette.yellow(
                `  ⚠ ${t('ap.prepaid.run.capped', {
                  description: p.description,
                  theoretical: p.teorico,
                  amount: p.importe,
                })}\n`
              )
            );
          }
        }
        err.write(
          deps.palette.dim(
            `${t('ap.prepaid.run.entries_note', { count: entran.length })}\n`
          )
        );
      }

      if (dryRun) {
        err.write(deps.palette.dim(`${t('ap.prepaid.run.dry_run_done')}\n`));
        return done;
      }

      if (opts.yes !== true) {
        const ok = await ask(
          t('ap.prepaid.run.confirm', {
            total: total.toFixed(2),
            currency: PREPAID_CURRENCY,
            count: entran.length,
            period: corrida.nombre,
          })
        );
        if (!ok) {
          throw abortedByUser({ key: stdin.isTTY ? 'ap.prepaid.run.aborted' : 'ap.prepaid.run.aborted_no_tty' });
        }
      }

      // `--idempotency-key`, honoured. The engine runs under the key's lock
      // (see `underKeyLock`), and the key is looked up AGAIN under it: a run
      // with the same key that was working while this one previewed has
      // recorded its result by now, and that result is the answer.
      const accrue = async (): Promise<RecordedRun> => {
        // The entry ids are what lets a replay tell whether the recorded
        // result still stands; they are only looked up when there is a key to
        // record them under, from the database clock read before the engine.
        const since = opts.idempotencyKey
          ? (await query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now
          : undefined;
        const r = await runMonthlyAmortization(ctx.entityId, corrida.id, reviewer.userId);
        // Copied into a plain object because `conLlave` stores it as JSON and
        // its signature wants it indexable.
        return {
          processed: r.processed,
          total: r.total,
          skipped: r.skipped,
          errors: r.errors,
          journalEntryIds: since ? await entriesOfRun(ctx.entityId, corrida.id, since, reviewer.userId) : [],
        };
      };
      const keyed = async (): Promise<ActoIdempotente<RecordedRun> | ExitCodeValue> => {
        const now = await mirarLlave<RecordedRun>({ tenantId: ctx.tenantId }, keyAct);
        if (now !== undefined) return replay(now);
        return conLlave<RecordedRun>({ tenantId: ctx.tenantId, entityId: ctx.entityId }, keyAct, accrue);
      };
      const outcome = opts.idempotencyKey
        ? await underKeyLock(keyLockName(ctx.tenantId, keyAct.scope, key), key, keyed)
        : { repetido: false, resultado: await accrue() };
      if (typeof outcome === 'number') return outcome;
      const repeated = outcome.repetido;
      const result = outcome.resultado;

      if (repeated) err.write(deps.palette.dim(`${t('prepaid.run.key_replayed')}\n`));

      // LA COMPARACIÓN CONTRA LO QUE DE VERDAD PASÓ. La previa y el motor
      // comparten las funciones puras pero no el bucle, y ésta es la red que
      // impide que se separen en silencio (ver la SÉPTIMA decisión).
      if (!repeated && result.processed !== entran.length) {
        err.write(
          deps.palette.yellow(
            `  ⚠ ${t('ap.prepaid.run.count_mismatch', { previewed: entran.length, processed: result.processed })}\n`
          )
        );
      }
      if (!repeated && !new Decimal(result.total).equals(total)) {
        err.write(
          deps.palette.yellow(
            `  ⚠ ${t('ap.prepaid.run.total_mismatch', { previewed: total.toFixed(4), accrued: result.total })}\n`
          )
        );
      }
      for (const e of result.errors) err.write(deps.palette.yellow(`  ⚠ ${textIn(e, getLanguage())}\n`));
      err.write(
        deps.palette.green(
          `✔ ${t('ap.prepaid.run.done', { count: result.processed, period: corrida.nombre, total: result.total })}\n`
        )
      );

      return result.errors.length > 0 ? ExitCode.VALIDATION : done;
    })
  );

  // ---- prepaid cancel (MNE-001-888) --------------------------------------
  registerCancelLeaf(prepaid, 'prepaid_expense', { palette: deps.palette, home: deps.home, run });
}

/**
 * El calendario que el operador nombró: por id exacto, o por un trozo de la
 * descripción que sólo case con uno.
 *
 * Ambiguo no es «el primero»: es una pregunta. Se enumeran los candidatos con
 * su id, porque el id siempre desambigua.
 */
export function elegirAnticipo(anticipos: PrepaidExpenseRow[], ref: string): PrepaidExpenseRow {
  const buscado = ref.trim().toLowerCase();
  const porId = anticipos.find((a) => a.id.toLowerCase() === buscado);
  if (porId) return porId;
  const candidatos = anticipos.filter((a) => a.description.toLowerCase().includes(buscado));
  if (candidatos.length === 1) return candidatos[0];
  if (candidatos.length === 0) {
    throw notFound({ key: 'ap.prepaid.show.not_found', params: { ref } }, ref);
  }
  throw usageError({
    key: 'ap.prepaid.show.ambiguous',
    params: {
      ref,
      count: candidatos.length,
      candidates: candidatos.map((a) => `${a.description} [${a.id}]`).join(', '),
    },
  });
}

/**
 * Con `InvalidArgumentError` y no con `usageError`: Commander parsea las
 * banderas ANTES de entrar a la acción, así que un CliError lanzado aquí caería
 * fuera del `try` que traduce errores a códigos de salida.
 */
function enteroPositivo(nombre: string) {
  return (valor: string): number => {
    const n = Number(valor);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new InvalidArgumentError(t('cli.flag.error_not_whole_number', { name: nombre, value: valor }));
    }
    return n;
  };
}
