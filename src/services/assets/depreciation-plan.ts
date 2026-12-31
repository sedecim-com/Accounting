import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { getPolicy } from '../policy/policy-service.js';
import { holdsMonthSql } from '../accounting/periodo-de-corrida.js';
import { instalmentsOfMonth, whyNotPosted } from '../accruals/instalment-state.js';
import { ValidationError, reasonOf, type ErrorMessageKey, type KeyedText } from '../../utils/errors.js';
import { DepreciationMethod } from '../../types/index.js';
import type { FixedAsset } from '../../types/index.js';
import {
  TIPO_DE_CALENDARIO,
  type BaseDepreciacion,
  type ConvencionPrimerMes,
} from './depreciation-math.js';
import {
  LIVE_ROW,
  basisLock,
  booksOf,
  depreciationFacts,
  depreciationMonthRefusal,
  fechaDelAsiento,
  inquilinoDeLaEntidad,
  metodoDeLaBase,
  monthInstalment,
  periodoDeLaEntidad,
  type MonthInstalment,
} from './depreciation.js';

// ============================================================
// EL PLAN DE LA CORRIDA: LO QUE VA A PASAR, ANTES DE QUE PASE (F06a)
//
// `runMonthlyDepreciation` calcula y postea de golpe. No tiene ensayo, y por
// eso la única forma de saber qué iba a hacer era dejarla hacerlo. Este módulo
// es la mitad que faltaba: recorre los mismos activos, con los mismos
// criterios y la misma aritmética, y devuelve el resultado SIN ESCRIBIR NADA.
//
// LO QUE NO HACE, A PROPÓSITO: no recalcula el periodo, ni relee las
// políticas por su cuenta, ni decide qué método rige. Las cuatro puertas
// —`periodoDeLaEntidad`, `depreciationFacts`, `monthInstalment`,
// `fechaDelAsiento`— son las de `depreciation.ts`, exportadas para esto. Un
// plan que dedujera esas cosas por su cuenta sería una SEGUNDA implementación
// del acto viviendo en la capa de presentación, y el día que las dos
// divergieran la que miente sería justo la que el operador leyó antes de decir
// que sí.
//
// WHAT IT STILL REPEATS, AND WHAT HOLDS IT. The row of the month, and whether
// there is none (not in service yet, life over, 0.00), come from the run's own
// rule, `monthInstalment`. The reasons the run's loop checks before it (already
// run, locked on the other book, units of production) are repeated here, in the
// same order; `depreciation post` compares the plan it showed with what the run
// did and reports any difference.
//
// TODA LECTURA ACOTADA POR ENTIDAD DENTRO DEL SQL. `depreciation_schedules` no
// tiene `entity_id`, así que el alcance entra por el JOIN contra
// `fixed_assets`; las cuentas se comprueban contra el catálogo de ESTA entidad
// y no por la foránea, que acepta la cuenta de cualquiera.
// ============================================================

/** The format of `DECIMAL(19,4)`; the figures are cents since MNE-001-862 part 2c. */
const DECIMALES = 4;

export const MOTIVOS_DE_OMISION = [
  /** Ya tiene renglón de este periodo y este libro: la corrida lo salta. */
  'ya_corrido',
  /** El periodo es anterior a su entrada en servicio. */
  'aun_no_en_servicio',
  /** Su calendario ya terminó. */
  'vida_terminada',
  /** La cola de un activo agotado: un asiento de cero no dice nada. */
  'importe_cero',
  /** Se deprecia por unidades y la corrida mensual no sabe cuántas se hicieron. */
  'unidades_de_produccion',
  /** El calendario no se pudo armar (datos incompletos del activo). */
  'sin_calendario',
  /** It posted rows on the other book: its basis is locked (#322). */
  'base_bloqueada',
  /** What was charged for the month cannot be told: the run stops on it (MNE-001-1433). */
  'unproven_charge',
] as const;
export type MotivoDeOmision = (typeof MOTIVOS_DE_OMISION)[number];

/**
 * Los motivos que dejan al periodo DEBIENDO un renglón.
 *
 * «Aún no en servicio», «vida terminada» e «importe cero» no son deudas: el
 * activo no debe nada este mes. «Ya corrido» tampoco: está hecho. Los otros
 * dos sí — hay un gasto que el mes tendría que reconocer y no lo va a
 * reconocer—, y son los que la política `depreciacion_faltante_al_cierre`
 * cuenta.
 */
const MOTIVOS_PENDIENTES: ReadonlySet<string> = new Set<MotivoDeOmision>([
  'unidades_de_produccion',
  'sin_calendario',
  'base_bloqueada',
  'unproven_charge',
]);

export interface RenglonDelPlan {
  asset_id: string;
  asset_number: string;
  asset_name: string;
  categoria: string;
  metodo: DepreciationMethod;
  /** Meses de calendario desde la entrada en servicio. */
  indice: number;
  periodos: number;
  base_inicial: string;
  depreciacion: string;
  acumulada: string;
  valor_en_libros: string;
  cuenta_gasto: string;
  cuenta_gasto_id: string;
  cuenta_acumulada: string;
  cuenta_acumulada_id: string;
}

export interface OmisionDelPlan {
  asset_id: string;
  asset_number: string;
  asset_name: string;
  categoria: string;
  motivo: MotivoDeOmision;
  /** Why, for a person: a key each surface renders with `textIn`, or the prose of an error that has none. */
  detalle: string | KeyedText;
  /** true cuando el periodo se queda debiendo el renglón de este activo. */
  pendiente: boolean;
}

export interface PlanDeDepreciacion {
  entity_id: string;
  fiscal_period_id: string;
  periodo: string;
  inicio: string;
  fin: string;
  /** La fecha con la que se fecharán los asientos: el último día del periodo. */
  fecha_del_asiento: string;
  base: BaseDepreciacion;
  base_definida: boolean;
  convencion: ConvencionPrimerMes;
  convencion_definida: boolean;
  tipo_calendario: 'book' | 'tax';
  renglones: RenglonDelPlan[];
  omitidos: OmisionDelPlan[];
  /** Suma de lo que se posteará, con los cuatro decimales de la columna. */
  total: string;
  /** Cuántos activos dejan al periodo debiendo su renglón. */
  pendientes: number;
  /** Qué dijo el panel sobre cerrar con depreciación pendiente. */
  faltante_al_cierre: { politica: string; definida: boolean };
  /**
   * Identidad corta del plan, para el ojo y la bitácora: dos corridas con la
   * misma huella postean exactamente lo mismo. La verificación de
   * `depreciation post --file` NO se apoya en ella —compara par por par, que
   * es lo que permite nombrar el activo que se movió—, pero un operador que ve
   * la misma huella en la pantalla y en el archivo aprobado ya sabe que no
   * hace falta leer las cincuenta filas.
   */
  huella: string;
}

interface FilaDeActivo extends FixedAsset {
  categoria: string | null;
  cuenta_gasto: string | null;
  gasto_es_encabezado: boolean | null;
  cuenta_acumulada: string | null;
  acumulada_es_encabezado: boolean | null;
}

function iso(fecha: Date): string {
  const mes = String(fecha.getMonth() + 1).padStart(2, '0');
  const dia = String(fecha.getDate()).padStart(2, '0');
  return `${fecha.getFullYear()}-${mes}-${dia}`;
}

/**
 * La huella del plan.
 *
 * Cubre lo que cambiaría el asiento —el periodo, el libro, los criterios y el
 * par (activo, importe)— y nada más. No cubre el nombre del activo ni el orden
 * de presentación: un plan aprobado no debe rechazarse porque alguien corrigió
 * una falta de ortografía en la ficha, y sí debe rechazarse si un importe se
 * movió un centavo.
 */
function huellaDelPlan(a: {
  entityId: string;
  fiscalPeriodId: string;
  tipoDeCalendario: string;
  base: string;
  convencion: string;
  renglones: RenglonDelPlan[];
}): string {
  const partes = [
    a.entityId,
    a.fiscalPeriodId,
    a.tipoDeCalendario,
    a.base,
    a.convencion,
    ...[...a.renglones]
      .sort((x, y) => (x.asset_id < y.asset_id ? -1 : x.asset_id > y.asset_id ? 1 : 0))
      .map((r) => `${r.asset_id}:${r.depreciacion}`),
  ];
  return createHash('sha256').update(partes.join('|')).digest('hex');
}

/** One line of the stopped run: the account the asset does not resolve. `code` is null when the chart lacks it. */
function unresolvedAccount(asset: string, role: 'expense' | 'accumulated', code: string | null): KeyedText {
  return code === null
    ? { key: 'error.VALIDATION_ERROR.depreciation.account_not_in_chart', params: { asset, role } }
    : { key: 'error.VALIDATION_ERROR.depreciation.account_is_header', params: { asset, role, code } };
}

/** Why the month takes no row of the asset, for a person. */
function nothingToPost(month: MonthInstalment, period: string): KeyedText {
  switch (month.none) {
    case 'aun_no_en_servicio':
      return { key: 'assets.depreciation.skip.not_in_service', params: { date: iso(month.input.depreciation_start_date), period } };
    case 'vida_terminada':
      return { key: 'assets.depreciation.skip.life_ended', params: { month: month.index + 1, life: month.calendar.length } };
    default:
      return { key: 'assets.depreciation.skip.zero_amount' };
  }
}

/**
 * Lo que la corrida haría en este periodo, sin tocar una sola fila.
 *
 * Falla ENTERA —no por activo— cuando algún activo que la corrida tocaría no
 * resuelve sus cuentas contra el catálogo de esta entidad. Es lo que el
 * catálogo promete para `depreciation run`, y la razón es de frontera y no de
 * comodidad: `depreciation_expense_account_id` es una foránea a `accounts(id)`
 * sin filtro de entidad, así que un activo puede apuntar perfectamente a la
 * cuenta de gasto de OTRA empresa y depreciar contra su mayor todos los meses.
 * Postear veinte activos buenos y dejar ese fuera enterraría el hallazgo en un
 * renglón de avisos.
 */
export async function planDeDepreciacion(
  entityId: string,
  fiscalPeriodId: string
): Promise<PlanDeDepreciacion> {
  const periodo = await periodoDeLaEntidad(entityId, fiscalPeriodId);
  const tenantId = await inquilinoDeLaEntidad(entityId);
  const facts = await depreciationFacts(tenantId, entityId, periodo.id);
  const { criteria: criterios, posted } = facts;
  const tipoDeCalendario = TIPO_DE_CALENDARIO[criterios.base];

  // LA TERCERA POLÍTICA DE F06a. Su casilla natural es el checklist de cierre
  // (`period-close.ts` ya cuenta los activos sin depreciar), y aquí gobierna la
  // misma pregunta un paso antes: si el despacho eligió `bloquear`, la corrida
  // no se contabiliza mientras queden activos debiendo su renglón. Se lee en el
  // plan y no en cada hoja para que `run` y `post` no puedan contestarla
  // distinto.
  const faltante = await getPolicy({ tenantId, entityId }, 'depreciacion_faltante_al_cierre');

  const assets = await query<FilaDeActivo>(
    `SELECT fa.*,
            ac.name  AS categoria,
            cg.code  AS cuenta_gasto,
            cg.is_header    AS gasto_es_encabezado,
            ca.code  AS cuenta_acumulada,
            ca.is_header    AS acumulada_es_encabezado
       FROM fixed_assets fa
       LEFT JOIN asset_categories ac
              ON ac.id = fa.category_id AND ac.entity_id = fa.entity_id
       LEFT JOIN accounts cg
              ON cg.id = fa.depreciation_expense_account_id AND cg.entity_id = fa.entity_id
       LEFT JOIN accounts ca
              ON ca.id = fa.accumulated_depreciation_account_id AND ca.entity_id = fa.entity_id
      WHERE fa.entity_id = $1 AND fa.status = 'active' AND NOT fa.non_depreciable -- MNE-001-887: land
      ORDER BY fa.asset_number`,
    [entityId]
  );

  // LOS QUE YA NO PRODUCEN RENGLÓN, CON EL MISMO PREDICADO QUE LA CORRIDA.
  //
  // No es «este periodo y este libro»: es «este periodo y el mayor». Un
  // renglón POSTEADO de cualquier libro ya cargó el gasto del mes —la corrida
  // debita `depreciation_expense_account_id` sin mirar de qué libro salió el
  // número—, y uno del MISMO libro cierra además la UNIQUE del esquema. Si el
  // plan preguntara sólo por el tipo, prometería un renglón que la corrida ya
  // no hace, y `post` acusaría su propia diferencia todos los meses en que
  // alguien cambiara `base_depreciacion`.
  //
  // MNE-001-646 · and, like the run, it leaves out the DEAD row: a month
  // whose entry was reversed is owed again, and the plan must say so.
  // MNE-001-885 · and the unposted row, of either book: the run writes the
  // other base's row without posting it, and replaces one of its own book.
  // What stops the month is a LIVE row, the same predicate as the run, in the
  // month or in the adjustment period that closes it (MNE-001-1433).
  const corridos = await query<{ asset_id: string; schedule_type: string; is_posted: boolean }>(
    `SELECT ds.asset_id, ds.schedule_type, ds.is_posted
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id
      WHERE ${holdsMonthSql('ds.fiscal_period_id', '$1')} AND fa.entity_id = $2
        AND ${LIVE_ROW}`,
    [periodo.id, entityId]
  );
  const yaCorridos = new Map<string, KeyedText>(
    corridos.rows.map((r) => [
      r.asset_id,
      r.is_posted && r.schedule_type !== tipoDeCalendario
        ? { key: 'assets.depreciation.skip.posted_on_other_book', params: { period: periodo.nombre, book: r.schedule_type } }
        : { key: 'assets.depreciation.skip.already_run', params: { period: periodo.nombre, book: tipoDeCalendario } },
    ])
  );

  // CONTRACT (MNE-001-1433): what the run asks before it posts: a month a later date returned is out as well.
  const instalments = await instalmentsOfMonth('depreciation', entityId, periodo.id);

  const renglones: RenglonDelPlan[] = [];
  const omitidos: OmisionDelPlan[] = [];
  const sinCuenta: KeyedText[] = [];

  const omitir = (a: FilaDeActivo, motivo: MotivoDeOmision, detalle: string | KeyedText): void => {
    omitidos.push({
      asset_id: a.id,
      asset_number: a.asset_number,
      asset_name: a.asset_name,
      categoria: a.categoria ?? '',
      motivo,
      detalle,
      pendiente: MOTIVOS_PENDIENTES.has(motivo),
    });
  };

  for (const asset of assets.rows) {
    const instalment = instalments.get(asset.id);
    if (instalment && instalment.state !== 'unproven') {
      if (instalment.settled?.after === 'unproven') {
        omitir(asset, 'unproven_charge', whyNotPosted(instalment.settled, periodo.nombre));
        continue;
      }
      const returned = instalment.state === 'returned' && instalment.settled ? whyNotPosted(instalment.settled, periodo.nombre) : undefined;
      omitir(asset, 'ya_corrido', returned ?? yaCorridos.get(asset.id) ??
        { key: 'assets.depreciation.skip.already_run', params: { period: periodo.nombre, book: tipoDeCalendario } });
      continue;
    }
    const lock = basisLock(booksOf(posted.get(asset.id)), tipoDeCalendario);
    if (lock !== null) {
      omitir(asset, 'base_bloqueada', lock);
      continue;
    }

    const metodo = metodoDeLaBase(asset, criterios.base);
    if (metodo === DepreciationMethod.UNITS_OF_PRODUCTION) {
      omitir(asset, 'unidades_de_produccion', { key: 'assets.depreciation.skip.units_of_production' });
      continue;
    }

    // The run's own row, from the run's own rule, so the plan never promises
    // a figure the run would not post.
    let month: MonthInstalment;
    try {
      month = monthInstalment(asset, facts, periodo.inicio);
    } catch (err) {
      omitir(asset, 'sin_calendario', reasonOf(err));
      continue;
    }
    if (month.none !== null) {
      omitir(asset, month.none, nothingToPost(month, periodo.nombre));
      continue;
    }
    if (instalment?.settled) {
      omitir(asset, 'unproven_charge', whyNotPosted(instalment.settled, periodo.nombre));
      continue;
    }
    const { calendar: calendario, index: indice, row: fila } = month;

    // Las cuentas se juzgan aquí y no antes: un activo cuya vida terminó hace
    // tres años no debe bloquear la corrida por una cuenta que ya nadie usa.
    // Lo que sí bloquea es una cuenta irresoluble en un activo QUE SE VA A
    // POSTEAR.
    if (asset.cuenta_gasto === null || asset.gasto_es_encabezado === true) {
      sinCuenta.push(unresolvedAccount(asset.asset_number, 'expense', asset.cuenta_gasto));
      continue;
    }
    if (asset.cuenta_acumulada === null || asset.acumulada_es_encabezado === true) {
      sinCuenta.push(unresolvedAccount(asset.asset_number, 'accumulated', asset.cuenta_acumulada));
      continue;
    }

    renglones.push({
      asset_id: asset.id,
      asset_number: asset.asset_number,
      asset_name: asset.asset_name,
      categoria: asset.categoria ?? '',
      metodo,
      indice,
      periodos: calendario.length,
      base_inicial: fila.beginning_book_value,
      depreciacion: fila.depreciation_expense,
      acumulada: fila.accumulated_depreciation,
      valor_en_libros: fila.ending_book_value,
      cuenta_gasto: asset.cuenta_gasto,
      cuenta_gasto_id: asset.depreciation_expense_account_id,
      cuenta_acumulada: asset.cuenta_acumulada,
      cuenta_acumulada_id: asset.accumulated_depreciation_account_id,
    });
  }

  // CONTRACT (MNE-001-1433): the plan is refused where the run posts nothing: the month owes and takes no entry.
  if (renglones.length + sinCuenta.length > 0) {
    const refused = await depreciationMonthRefusal(tenantId, entityId, periodo);
    if (refused !== null) throw refused;
  }

  if (sinCuenta.length > 0) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.depreciation.accounts_unresolved',
      params: { count: sinCuenta.length },
      lists: { assets: { join: '; ', items: sinCuenta } },
    });
  }

  const total = renglones
    .reduce((suma, r) => suma.plus(r.depreciacion), new Decimal(0))
    .toFixed(DECIMALES);

  return {
    entity_id: entityId,
    fiscal_period_id: periodo.id,
    periodo: periodo.nombre,
    inicio: iso(periodo.inicio),
    fin: iso(periodo.fin),
    fecha_del_asiento: iso(fechaDelAsiento(periodo)),
    base: criterios.base,
    base_definida: criterios.baseDefinida,
    convencion: criterios.convencion,
    convencion_definida: criterios.convencionDefinida,
    tipo_calendario: tipoDeCalendario,
    renglones,
    omitidos,
    total,
    pendientes: omitidos.filter((o) => o.pendiente).length,
    faltante_al_cierre: { politica: faltante.value, definida: faltante.defined },
    huella: huellaDelPlan({
      entityId,
      fiscalPeriodId: periodo.id,
      tipoDeCalendario,
      base: criterios.base,
      convencion: criterios.convencion,
      renglones,
    }),
  };
}


// ============================================================
// EL PLAN APROBADO, DE VUELTA (`depreciation post --file`)
//
// El catálogo promete que `post` contabiliza «contra el plan aprobado,
// verificando que los datos no se movieron». No hay tabla `depreciation_runs`
// donde guardar una corrida —el propio catálogo la nombra como trabajo
// pendiente—, así que el plan aprobado es un ARCHIVO: el que salió de
// `depreciation run --format json -o plan.json`, revisado por quien firma.
//
// LO QUE SE COMPARA ES EL PAR (ACTIVO, IMPORTE), y no una huella opaca. Una
// huella distinta sólo puede decir «algo cambió»; los pares dicen QUÉ activo se
// movió y de cuánto a cuánto, que es lo único accionable a las diez de la noche
// de un cierre. El periodo y el libro no hacen falta en el archivo porque
// vienen en la orden (`--period`, `--book`) y ya se comprobaron contra el panel.
// ============================================================

/** Un renglón tal como salió de `depreciation run`, releído del archivo. */
export interface RenglonAprobado {
  asset_id: string;
  asset_number: string;
  depreciacion: string;
}

interface RenglonCrudo {
  asset_id?: unknown;
  asset_number?: unknown;
  depreciacion?: unknown;
  estado?: unknown;
}

/**
 * Los renglones de un plan guardado en disco.
 *
 * Admite las tres formas que `render` puede haber escrito: el sobre versionado
 * de `--format json` (`{schema, count, rows}`), un arreglo pelado, y ndjson
 * —un objeto por línea—. No admite csv ni tsv, y lo dice: reconstruir dinero
 * desde un csv exige decidir qué hacer con las comillas y los separadores
 * decimales, y equivocarse ahí es postear otro importe.
 */
export function leerPlanAprobado(contenido: string, origen: string): RenglonAprobado[] {
  const texto = contenido.trim();
  if (texto.length === 0) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.depreciation.plan_file_empty', params: { file: origen } });
  }

  let crudas: unknown[];
  if (texto.startsWith('{') || texto.startsWith('[')) {
    let documento: unknown;
    try {
      documento = JSON.parse(texto);
    } catch {
      // Un JSON que no parsea de una pieza puede ser ndjson cuyo primer
      // renglón empieza por `{`. Se intenta antes de rendirse.
      crudas = lineasNdjson(texto, origen);
      return normalizar(crudas, origen);
    }
    crudas = Array.isArray(documento)
      ? documento
      : Array.isArray((documento as { rows?: unknown }).rows)
        ? ((documento as { rows: unknown[] }).rows)
        : [];
    if (crudas.length === 0 && !Array.isArray(documento)) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.depreciation.plan_file_shape',
        // A parameter, because the catalogue reads a literal brace as a placeholder.
        params: { file: origen, envelope: '{ "rows": [...] }' },
      });
    }
  } else {
    crudas = lineasNdjson(texto, origen);
  }
  return normalizar(crudas, origen);
}

function lineasNdjson(texto: string, origen: string): unknown[] {
  return texto
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((linea, i): unknown => {
      try {
        return JSON.parse(linea) as unknown;
      } catch {
        throw new ValidationError({
          key: 'error.VALIDATION_ERROR.depreciation.plan_file_line_not_json',
          params: { file: origen, line: i + 1 },
        });
      }
    });
}

/**
 * Se quedan sólo los renglones que POSTEAN. Un archivo de `run` trae también
 * los omitidos —con su motivo y sin importe—, y compararlos exigiría decidir
 * si «ya corrido» del martes sigue valiendo el jueves: no vale, porque el
 * jueves ya está corrido de verdad.
 */
function normalizar(crudas: unknown[], origen: string): RenglonAprobado[] {
  const renglones: RenglonAprobado[] = [];
  for (const cruda of crudas) {
    const r = cruda as RenglonCrudo;
    if (typeof r?.asset_id !== 'string') continue;
    if (typeof r.depreciacion !== 'string' || r.depreciacion.trim() === '') continue;
    if (r.estado !== undefined && r.estado !== 'entra') continue;
    renglones.push({
      asset_id: r.asset_id,
      asset_number: typeof r.asset_number === 'string' ? r.asset_number : r.asset_id,
      depreciacion: r.depreciacion,
    });
  }
  if (renglones.length === 0) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.depreciation.plan_file_no_rows', params: { file: origen } });
  }
  return renglones;
}

/**
 * En qué se movieron los datos entre el plan aprobado y la realidad de ahora.
 *
 * Devuelve frases por clave y no un booleano a propósito: «el plan ya no corresponde» sin
 * decir en qué obliga a comparar dos archivos a ojo, y quien contabiliza tiene
 * derecho a saber si lo que cambió fue un centavo de redondeo o un activo
 * entero que alguien dio de alta después de la revisión.
 */
export function diferenciasContraPlan(
  aprobado: RenglonAprobado[],
  actual: PlanDeDepreciacion
): ErrorMessageKey[] {
  const diferencias: ErrorMessageKey[] = [];
  const antes = new Map(aprobado.map((r) => [r.asset_id, r]));
  const ahora = new Map(actual.renglones.map((r) => [r.asset_id, r]));

  for (const [id, r] of antes) {
    const hoy = ahora.get(id);
    if (!hoy) {
      diferencias.push({ key: 'assets.depreciation.plan_diff.gone', params: { asset: r.asset_number } });
      continue;
    }
    // Con Decimal y no con `===`: '100.5000' y '100.50' son el mismo dinero
    // escrito de dos maneras, y un archivo releído no tiene por qué conservar
    // la grafía. Comparar cadenas rechazaría planes idénticos.
    if (!new Decimal(hoy.depreciacion).equals(r.depreciacion)) {
      diferencias.push({
        key: 'assets.depreciation.plan_diff.amount',
        params: { asset: hoy.asset_number, approved: r.depreciacion, now: hoy.depreciacion },
      });
    }
  }
  for (const [id, r] of ahora) {
    if (!antes.has(id)) {
      diferencias.push({
        key: 'assets.depreciation.plan_diff.new',
        params: { asset: r.asset_number, amount: r.depreciacion },
      });
    }
  }
  return diferencias;
}
