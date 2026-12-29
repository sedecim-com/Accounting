import Decimal from 'decimal.js';
import { query, currentTenant } from '../../database/connection.js';
import { ValidationError, type KeyedText } from '../../utils/errors.js';
import { readCalendarDate } from '../../utils/calendar-date.js';
import { getPolicy } from '../policy/policy-service.js';
import { isUnknownPolicyValue } from '../policy/policy-hint.js';
import { ASSET_DISPOSAL_PRODUCER } from '../assets/asset-disposal-link.js';
import {
  LEDGER_SCALE,
  queryAssetDisposalMovements,
  queryEntryEffectByCounterpart,
  queryOpeningAndMovement,
  type EntryEffectByCounterpartRow,
} from './report-service.js';
// The two modules import each other: the statement takes the cash roles and
// subtypes from here, and this file takes the statement's resolver. Neither
// reads the other at load time, only inside functions, so either may load
// first (tests/services/reporting/cash-flow-reconcile.spec.ts loads this one).
import { resolveCashAccounts } from './cash-flow-service.js';

// ============================================================
// G1b · EL AMARRE DEL FLUJO DE EFECTIVO CONTRA EL EFECTIVO REAL
//
// El estado de flujos es el ÚNICO estado financiero cuyo error es
// comprobable desde fuera: cualquiera lo compara contra su banco. Y hasta
// hoy nada lo comparaba — la ruta REST publicaba un neto derivado que
// podía no tener ninguna relación con la variación de caja y bancos, y
// nadie lo decía.
//
// Este módulo contesta una sola pregunta y la contesta con dos cifras
// independientes:
//
//   DERIVADO — el neto del estado (operación + inversión + financiamiento),
//   que llega como parámetro. Este módulo NO lo construye: duplicar la
//   construcción daría dos estados de flujos, que es exactamente lo que
//   `report-service` existe para evitar.
//
//   REAL — la variación de caja y bancos entre el inicio y el fin del
//   periodo, tomada del MAYOR. No de `bank_accounts`, no de los extractos
//   bancarios, no de las conciliaciones: del libro. El extracto es lo que
//   el banco dice; el estado de flujos afirma algo sobre los LIBROS, y
//   contrastarlo contra el extracto mezclaría dos discrepancias distintas
//   (la del estado contra sus propios libros, y la de los libros contra el
//   banco — que es lo que concilia `bank reconcile`).
//
// La diferencia es EL RESIDUO, y el residuo se imprime. Jamás se mete
// dentro de un renglón: absorberlo esconde justo lo que el lector habría
// cazado comparando contra su banco, y deja el documento con aspecto de
// cuadrado. Un estado que no amarra y lo dice sigue siendo utilizable; uno
// que no amarra y se calla es el que alguien firma.
// ============================================================

/**
 * Los roles de `account_roles` que significan «esto es efectivo».
 *
 * Se declara como lista y no como constante suelta porque el conjunto crece
 * aquí y en ningún otro sitio.
 *
 * BAN-1 (#324): cash is anchored on `efectivo`, a role that does not post and
 * that the seed points at 1110 «Caja y Bancos», the parent of every bank
 * account. `banco` stays in the list because it is where money actually
 * lands: once it moves to its leaf (1111) it is still cash, and a qualified
 * `banco` variant outside the 1110 tree still has to count. It also keeps an
 * entity seeded before `efectivo` existed reading exactly what it read before.
 */
export const ROLES_DE_EFECTIVO = ['efectivo', 'banco'] as const;

/**
 * Subtipos que se aceptan como efectivo cuando la política pide `subtipo`.
 *
 * `current_asset` NO está y no puede estar: es el subtipo de clientes,
 * inventarios e IVA acreditable en el catálogo que este producto siembra, y
 * meterlo declararía como efectivo medio activo circulante.
 */
export const SUBTIPOS_DE_EFECTIVO = [
  'cash',
  'cash_equivalent',
  'cash_and_equivalents',
  'bank',
  'efectivo',
  'equivalentes_de_efectivo',
] as const;
// CRECE AQUÍ Y EN NINGÚN OTRO SITIO, igual que ROLES_DE_EFECTIVO y por la misma
// razón: dos listas de subtipos son dos definiciones de efectivo para el mismo
// periodo, que es el residuo inventado que este par de módulos existe para no
// producir. Vivía duplicada —tres entradas aquí, SEIS en cash-flow-service.ts—
// y la divergencia no era hipotética: una cuenta marcada `efectivo` era
// efectivo para el estado y no lo era para el cotejo. Se conservan las seis y
// no las tres: encoger la lista habría dejado de tratar como efectivo, EN
// SILENCIO, a las cuentas que hoy sí lo son.

export type CriterioDeEfectivo = 'rol' | 'subtipo' | 'lista';

export type PoliticaDeDescuadre = 'avisar' | 'bloquear' | 'silencio';

/** Cómo entró una cuenta al conjunto de efectivo. */
export type ViaDeEfectivo = 'rol' | 'cuenta_bancaria' | 'descendiente' | 'subtipo';

export interface CuentaDeEfectivo {
  account_id: string;
  code: string;
  name: string;
  via: ViaDeEfectivo;
}

export interface MovimientoRealDeEfectivo {
  criterio: CriterioDeEfectivo;
  /** true cuando el criterio salió del panel y no del defecto del catálogo. */
  criterio_definido: boolean;
  cuentas: CuentaDeEfectivo[];
  /** Saldo acumulado del mayor ANTES del primer día del periodo. */
  saldo_inicial: string;
  /** Saldo acumulado al último día del periodo. */
  saldo_final: string;
  /** final − inicial. Positivo = entró efectivo. */
  variacion: string;
}

/**
 * Lo que este módulo necesita del estado de flujos, y nada más.
 *
 * Tipado ESTRUCTURAL a propósito: es la forma que la ruta REST ya publica
 * (`operating_activities.total`, …), así que el motor que construya el
 * estado la satisface sin que este archivo dependa de él. La conciliación
 * no debe poder quedarse atrás de un cambio en la CARA del estado; sólo le
 * importan sus tres totales.
 */
export interface FlujoDerivado {
  method?: string;
  operating_activities: { total: string };
  investing_activities: { total: string };
  financing_activities: { total: string };
  /**
   * MNE-001-873 · the effect of exchange-rate changes on cash, outside the
   * three activities. It moves cash in the ledger, so the net under contrast
   * adds it; a statement without it counts zero.
   */
  fx_effect_on_cash?: { total: string };
  /**
   * La autocomprobación del motor, si viene. Este módulo COTEJA el neto contra
   * el efectivo real y por eso no ve la cuenta que se movió sin caer en ninguna
   * sección cuando sus importes se compensan: el neto ata igual. Pero ésta es
   * la hoja del veredicto —la única con `--strict`—, así que lo que sólo el
   * motor sabe tiene que llegarle, o el hallazgo no puede parar una tubería.
   */
  self_check?: { all_classified: boolean; candidates: Array<{ code: string }> };
}

export interface Residuo {
  /** The statement's net: operating + investing + financing + the exchange-rate effect on cash. */
  derivado: string;
  /** Variación real de caja y bancos en el mayor. */
  real: string;
  /** derivado − real. Positivo = el estado afirma más efectivo del que entró. */
  importe: string;
  cuadra: boolean;
}

/** A qué sección del estado pertenecería la contrapartida de un movimiento. */
export type CategoriaProbable = 'operacion' | 'inversion' | 'financiamiento' | 'sin_clasificar';

/** Por qué una línea entra a la lista de sospechosos. */
export type MotivoDeSospecha = 'sin_reclamar' | 'doble_conteo';

export interface Sospechoso {
  entry_number: string;
  entry_date: string;
  description: string | null;
  /** Efecto de la póliza sobre el efectivo. Positivo = entró. */
  efecto_en_efectivo: string;
  counterpart_code: string;
  counterpart_name: string;
  counterpart_type: string;
  categoria_probable: CategoriaProbable;
  motivo: MotivoDeSospecha;
}

/** Qué hizo la política con el residuo. */
export type TratoDelResiduo = 'sin_residuo' | 'nombrado' | 'bloqueado' | 'silenciado';

/**
 * CUÁNTO DEL RESIDUO EXPLICAN LOS SOSPECHOSOS.
 *
 * Es lo que convierte una lista en una pista. Un residuo de 65 000 con un
 * sospechoso de 50 000 deja 15 000 que NADIE de la lista explica, y esa
 * segunda cifra es la que dice si hay que seguir buscando o no.
 *
 * Each suspect counts with the sign its motive gives the residue, which is
 * the derived net minus the actual movement (MNE-001-816). The two motives
 * are `sin_reclamar` and `doble_conteo`, on each suspect:
 *
 *   unclaimed: the cash moved and no section counts it. It is missing from
 *   the derived net, so a movement of e pushes the residue by −e.
 *   counted twice: the cash moved once and the statement counts it twice, by
 *   the ledger and by the fixed-asset table. It is in the derived net once
 *   too often, so a movement of e pushes the residue by +e.
 *
 * The arithmetic holds under an assumption said out loud: each unclaimed
 * suspect is missing WHOLE from the statement, and each double count is in it
 * exactly twice. The classification here and the one the engine used are not
 * guaranteed equal; when they differ, the coverage misleads. That is why it
 * travels with the list and under the same label: they are suspects.
 */
export interface CoberturaDeSospechosos {
  /** Cuánto del residuo explican los listados, en unidades del residuo. */
  explicado: string;
  /** Lo que ninguno explica: residuo − explicado. */
  sin_explicar: string;
}

export interface Conciliacion {
  entity_id: string;
  start_date: string;
  end_date: string;
  /** El método que el estado dice haber usado. */
  method: string;
  efectivo: MovimientoRealDeEfectivo;
  residuo: Residuo;
  politica_descuadre: PoliticaDeDescuadre;
  politica_descuadre_definida: boolean;
  trato: TratoDelResiduo;
  /** La frase que tiene que viajar con el estado. null cuando cuadra. */
  /** What to say of the residue, in order, for the surface to render; null when there is nothing to say. */
  aviso: readonly KeyedText[] | null;
  /**
   * Cuenta de hallazgos, en el vocabulario del contrato de códigos de salida
   * (`checkExitCode`). El residuo es SIEMPRE al menos advertencia: la
   * política decide si además bloquea.
   */
  hallazgos: { blocking: number; warning: number };
  /** Sólo cuando se pidieron. Lista de SOSPECHOSOS, nunca un veredicto. */
  candidatos?: Sospechoso[];
  /** Acompaña a `candidatos`: cuánto del residuo cubren y cuánto queda. */
  cobertura?: CoberturaDeSospechosos;
}

export interface OpcionesDeConciliacion {
  startDate: string;
  endDate: string;
  /** Los tres totales del estado ya construido. */
  derivado: FlujoDerivado;
  /** Cuántos sospechosos ofrecer. Sin esto no se calculan. */
  candidatos?: number;
}

const cero = (valor: string | null | undefined): Decimal =>
  new Decimal(valor === null || valor === undefined || valor === '' ? 0 : valor);

const money = (valor: Decimal): string => valor.toFixed(LEDGER_SCALE);

/**
 * El inquilino del contexto RLS, o el de la entidad cuando no lo hay.
 *
 * Mismo molde que `criterio-cierre.ts`: el CLI y REST fijan el contexto, y
 * una llamada suelta (una prueba, un script) todavía tiene que poder leer
 * la política de la entidad que le pasan.
 */
async function inquilinoDe(entityId: string): Promise<string | null> {
  const r = await query<{ tenant_id: string }>(
    'SELECT tenant_id FROM legal_entities WHERE id = $1',
    [entityId]
  );
  return r.rows[0]?.tenant_id ?? null;
}

/**
 * El valor efectivo de una política, o su defecto declarado.
 *
 * UN INFORME NO MUERE POR NO PODER LEER UNA POLÍTICA. Es el mismo criterio
 * que `criterio-cierre.ts` fijó y por la misma razón: si la entidad no
 * resuelve inquilino —o si la fila del panel todavía no está sembrada en
 * esta base—, se aplica el defecto en vez de reventar la lectura. Lo que NO
 * se pierde es la distinción: el `defined:false` viaja hasta la salida, así
 * que el lector siempre sabe si la cifra salió de una decisión suya o del
 * defecto de la casa.
 */
async function politicaDe(
  entityId: string,
  key: string,
  porOmision: string
): Promise<{ value: string; defined: boolean }> {
  const tenantId = currentTenant() ?? (await inquilinoDe(entityId));
  if (!tenantId) return { value: porOmision, defined: false };
  try {
    const p = await getPolicy({ tenantId, entityId }, key);
    return { value: p.value, defined: p.defined };
  } catch (err) {
    // An answer the system cannot read is not a panel it cannot reach (MNE-001-1276).
    if (isUnknownPolicyValue(err)) throw err;
    return { value: porOmision, defined: false };
  }
}

/**
 * LAS CUENTAS QUE SON EFECTIVO, as the tie-out reads them: `{ account_id,
 * code, name, via }`, from the statement's one resolver (`resolveCashAccounts`
 * in cash-flow-service.ts, MNE-001-438). The statement and its tie-out used to
 * resolve the set with two queries; with one, `generate` and `reconcile`
 * cannot call different accounts «cash» for the same period. The resolver's
 * docblock says why the role map and not the names, why any qualifier, why
 * the bank accounts' own GL accounts and why the descendants.
 *
 * An empty set comes back empty: `movimientoRealDeEfectivo` refuses it with
 * the way out for its criterion. «lista» is refused by the resolver.
 */
export async function cuentasDeEfectivo(
  entityId: string,
  criterio: CriterioDeEfectivo
): Promise<CuentaDeEfectivo[]> {
  return (await resolveCashAccounts(entityId, criterio)).map((c) => ({
    account_id: c.id,
    code: c.code,
    name: c.name,
    via: c.via,
  }));
}

/**
 * LA VARIACIÓN REAL DE CAJA Y BANCOS, del mayor.
 *
 * El saldo inicial es el acumulado de TODO lo posteado antes del primer día
 * del periodo, no `account_balances.beginning_balance`: esa columna sólo la
 * siembra el cierre duro, y una entidad que nunca corrió `close --hard` la
 * tiene en cero — el amarre saldría perfecto por no tener contra qué fallar.
 *
 * Los asientos de cierre entran sin filtrar y eso es correcto: el cierre
 * barre resultados contra capital y no toca una sola cuenta de efectivo, así
 * que excluirlos no cambiaría una cifra y sí introduciría un criterio de
 * presentación donde aquí sólo hay hechos del libro.
 *
 * The ledger read is `queryOpeningAndMovement` in report-service
 * (MNE-001-433): one statement for the opening and the movement, so one
 * snapshot, and the same answer as before on every range.
 */
export async function movimientoRealDeEfectivo(
  entityId: string,
  opts: { startDate: string; endDate: string; criterio?: CriterioDeEfectivo }
): Promise<MovimientoRealDeEfectivo> {
  const politica = opts.criterio
    ? { value: opts.criterio, defined: true }
    : await politicaDe(entityId, 'flujo_efectivo_cuentas_de_efectivo', 'rol');
  const criterio = politica.value as CriterioDeEfectivo;

  const cuentas = await cuentasDeEfectivo(entityId, criterio);
  if (cuentas.length === 0) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.cash_flow.no_cash_accounts',
      params: { criterion: criterio, subtypes: SUBTIPOS_DE_EFECTIVO.join(', ') },
    });
  }

  const r = await queryOpeningAndMovement(entityId, {
    accountIds: cuentas.map((c) => c.account_id),
    startDate: opts.startDate,
    endDate: opts.endDate,
  });

  const inicial = cero(r.opening);
  const variacion = cero(r.movement);
  return {
    criterio,
    criterio_definido: politica.defined,
    cuentas,
    saldo_inicial: money(inicial),
    saldo_final: money(inicial.plus(variacion)),
    variacion: money(variacion),
  };
}

/**
 * A qué sección del estado pertenecería una contrapartida — por TIPO y por
 * ROL, nunca por nombre.
 *
 * Es la misma decisión que el estado toma para armarse, hecha aquí desde
 * fuera. Que las dos coincidan no está garantizado, y por eso lo que sale de
 * aquí es una lista de sospechosos y no un veredicto.
 *
 * Decision review #1504 · the statement's rule for an asset disposal, here
 * too: in an entry that disposed of an asset (`disposal`), the accumulated
 * depreciation released and the gain or loss are investing, with the cost;
 * outside one, the gain or loss is operating and a contra-asset a non-cash
 * item of operating, as `clasificarCuenta` says.
 */
function categoriaDe(f: EntryEffectByCounterpartRow, disposal: boolean): CategoriaProbable {
  const tipo = f.counterpart_type;
  const result = tipo === 'revenue' || tipo === 'expense';
  if (disposal && (result || tipo === 'contra_asset')) return 'inversion';
  if (result || tipo === 'contra_asset') return 'operacion';
  if (f.counterpart_role === 'cxc' || f.counterpart_role === 'cxp') return 'operacion';
  if (f.counterpart_role === 'activo_fijo' || f.counterpart_role === 'depreciacion_acumulada') {
    return 'inversion';
  }
  if (f.counterpart_subtype === 'fixed_asset' || f.counterpart_fs === 'non_current_assets') {
    return 'inversion';
  }
  if (tipo === 'equity' || tipo === 'contra_equity') return 'financiamiento';
  if (f.counterpart_subtype === 'long_term_liability' || f.counterpart_fs === 'long_term_liabilities') {
    return 'financiamiento';
  }
  return 'sin_clasificar';
}

/**
 * Whether the period has acquisitions or disposals in `fixed_assets`, where
 * the investing section takes its figures from: an investing counterpart of
 * cash is then a suspect of being counted twice. It is not a ledger read, so
 * it stays here and not in report-service (MNE-001-434). As a second read it
 * may see another snapshot than the ledger statement; it only shapes a
 * diagnostic list, and the exit code reads `hallazgos` alone.
 */
async function fixedAssetsMovedInPeriod(
  entityId: string,
  opts: { startDate: string; endDate: string }
): Promise<boolean> {
  const r = await query<{ in_table: boolean }>(
    `SELECT EXISTS (
              SELECT 1 FROM fixed_assets fa
               WHERE fa.entity_id = $1
                 AND (fa.acquisition_date BETWEEN $2 AND $3
                      OR fa.disposal_date BETWEEN $2 AND $3)
            ) AS in_table`,
    [entityId, opts.startDate, opts.endDate]
  );
  return r.rows[0]?.in_table === true;
}

/**
 * LOS SOSPECHOSOS: movimientos de efectivo que probablemente expliquen el
 * residuo. No son un veredicto y la salida lo dice.
 *
 * Dos motivos, y los dos nombran defectos que este tramo encontró vivos:
 *
 *   `sin_reclamar` — la contrapartida cae en financiamiento o no cae en
 *   ninguna sección. Con el financiamiento clavado en '0.0000' (defecto 2),
 *   TODA aportación de capital, TODO préstamo dispuesto o amortizado y TODO
 *   dividendo pagado es invisible por construcción: el efectivo se movió y
 *   el estado no lo cuenta.
 *
 *   `doble_conteo` — la contrapartida es una cuenta de activo fijo y el
 *   periodo además tiene altas o bajas en la tabla `fixed_assets`, de donde
 *   la sección de inversión saca sus cifras (defecto 4). El mismo hecho
 *   económico puede entrar dos veces, por el mayor y por la tabla.
 *
 * The ledger read is `queryEntryEffectByCounterpart` in report-service
 * (MNE-001-434); the classification and the filter stay here.
 */
export async function sospechososDelResiduo(
  entityId: string,
  opts: { startDate: string; endDate: string; cuentas: string[]; limite: number }
): Promise<Sospechoso[]> {
  const rows = await queryEntryEffectByCounterpart(entityId, {
    accountIds: opts.cuentas,
    startDate: opts.startDate,
    endDate: opts.endDate,
    limit: opts.limite * 4,
  });
  // Which of these entries disposed of an asset: asked only when a result or
  // a contra-asset counterpart could change section for it.
  const disposals = rows.some((f) => ['revenue', 'expense', 'contra_asset'].includes(f.counterpart_type))
    ? new Set(
        (
          await queryAssetDisposalMovements(entityId, {
            startDate: opts.startDate,
            endDate: opts.endDate,
            excludeAccountIds: opts.cuentas,
            producer: ASSET_DISPOSAL_PRODUCER,
          })
        ).map((l) => l.entry_number)
      )
    : new Set<string>();
  const categories = rows.map((f) => categoriaDe(f, disposals.has(f.entry_number)));
  // The fixed-asset question only changes an investing row, so without one it
  // is not asked.
  const inFixedAssets = categories.includes('inversion') && (await fixedAssetsMovedInPeriod(entityId, opts));

  const salida: Sospechoso[] = [];
  for (const [i, f] of rows.entries()) {
    const categoria = categories[i];
    const dobleConteo = categoria === 'inversion' && inFixedAssets;
    const sinReclamar = categoria === 'financiamiento' || categoria === 'sin_clasificar';
    if (!dobleConteo && !sinReclamar) continue;
    salida.push({
      entry_number: f.entry_number,
      entry_date: f.entry_date,
      description: f.description,
      efecto_en_efectivo: money(cero(f.effect)),
      counterpart_code: f.counterpart_code,
      counterpart_name: f.counterpart_name,
      counterpart_type: f.counterpart_type,
      categoria_probable: categoria,
      motivo: dobleConteo ? 'doble_conteo' : 'sin_reclamar',
    });
    if (salida.length >= opts.limite) break;
  }
  return salida;
}

/**
 * The range of a statement of cash flows, its two days written YYYY-MM-DD and
 * in order. Every reader of the statement passes through here before it reads
 * the ledger (MNE-001-1301): a range that ends before it starts holds no entry,
 * so the statement built over it is empty and ties to cash.
 */
export function cashFlowRange(asked: { startDate: string; endDate: string }): { startDate: string; endDate: string } {
  const day = (value: string, field: string): string => {
    const read = readCalendarDate(value);
    if (read === null) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.cash_flow.date_unreadable', params: { value } }, field);
    }
    return read;
  };
  const startDate = day(asked.startDate, 'start_date');
  const endDate = day(asked.endDate, 'end_date');
  if (startDate > endDate) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.cash_flow.period_reversed',
      params: { start: startDate, end: endDate },
    });
  }
  return { startDate, endDate };
}

/**
 * LA CONCILIACIÓN. Contrasta el neto derivado contra la variación real y
 * nombra el residuo.
 *
 * SOBRE LA POLÍTICA `flujo_efectivo_descuadre` Y POR QUÉ «silencio» NO
 * SILENCIA ESTO. La política gobierna qué pasa cuando el estado SE PUBLICA:
 * con «avisar» viaja con la diferencia dicha, con «bloquear» no se emite y
 * con «silencio» se emite sin advertencia. `cashflow reconcile` es el
 * acto de PREGUNTAR por la diferencia; callarla aquí sería apagar el único
 * instrumento que la caza, y este módulo existe justamente porque nada la
 * cazaba. Lo que «silencio» cambia es la GRAVEDAD y el aviso: el residuo
 * deja de ser bloqueante. The figures of the difference are always out: here,
 * in the rows of `cashflow generate` and in `cash` of GET /v1/reports/cash-flow
 * (MNE-001-1301).
 */
export async function conciliarFlujoDeEfectivo(
  entityId: string,
  opts: OpcionesDeConciliacion
): Promise<Conciliacion> {
  const { startDate, endDate } = cashFlowRange(opts);

  const efectivo = await movimientoRealDeEfectivo(entityId, { startDate, endDate });

  const derivado = cero(opts.derivado.operating_activities.total)
    .plus(cero(opts.derivado.investing_activities.total))
    .plus(cero(opts.derivado.financing_activities.total))
    .plus(cero(opts.derivado.fx_effect_on_cash?.total));
  const real = new Decimal(efectivo.variacion);
  const importe = derivado.minus(real);
  const cuadra = importe.isZero();

  const politica = await politicaDe(entityId, 'flujo_efectivo_descuadre', 'avisar');
  const regla = politica.value as PoliticaDeDescuadre;

  let trato: TratoDelResiduo = 'sin_residuo';
  const avisos: KeyedText[] = [];
  const hallazgos = { blocking: 0, warning: 0 };

  if (!cuadra) {
    avisos.push({
      key: 'report.cashflow_reconcile.notice.residue',
      params: { derived: money(derivado), ledger: money(real), residue: money(importe) },
    });
    switch (regla) {
      case 'bloquear':
        trato = 'bloqueado';
        hallazgos.blocking = 1;
        avisos.push({ key: 'report.cashflow_reconcile.notice.blocked' });
        break;
      case 'silencio':
        trato = 'silenciado';
        hallazgos.warning = 1;
        avisos.push({ key: 'report.cashflow_reconcile.notice.silenced' });
        break;
      default:
        trato = 'nombrado';
        hallazgos.warning = 1;
        break;
    }
  }

  // LA CUENTA SIN SECCIÓN TAMBIÉN ES UN HALLAZGO, y tiene que serlo AQUÍ.
  //
  // `cashflow generate` la nombra por stderr, pero no lleva `--strict`: su
  // advertencia vale 0 y ninguna tubería la nota. Esta hoja es la del
  // VEREDICTO —la única de las dos con `--strict`, y a la que `generate` cede
  // el juicio por escrito—, así que si no la cuenta aquí, el defecto que este
  // tramo repara sigue siendo invisible para una máquina: el estado ata contra
  // el efectivo, `reconcile` dice «amarra», y al menos una sección está mal.
  //
  // Es advertencia y no bloqueo: quien juzga el neto es el residuo de arriba.
  // Con `--strict` escala a 4, que es donde una tubería puede pararse. That the
  // net ties is said only when it does (MNE-001-1301).
  const method = opts.derivado.method ?? 'indirecto';
  const sinSeccion = opts.derivado.self_check && !opts.derivado.self_check.all_classified;
  if (sinSeccion) {
    hallazgos.warning = Math.max(hallazgos.warning, 1);
    avisos.push({
      key: 'report.cashflow_reconcile.notice.unclassified',
      params: {
        count: String(opts.derivado.self_check?.candidates.length ?? 0),
        entity: entityId, start: startDate, end: endDate, method, ties: cuadra ? 'yes' : 'no',
      },
    });
  }

  const conciliacion: Conciliacion = {
    entity_id: entityId,
    start_date: startDate,
    end_date: endDate,
    method,
    efectivo,
    residuo: {
      derivado: money(derivado),
      real: money(real),
      importe: money(importe),
      cuadra,
    },
    politica_descuadre: regla,
    politica_descuadre_definida: politica.defined,
    trato,
    aviso: avisos.length > 0 ? avisos : null,
    hallazgos,
  };

  // Los sospechosos sólo tienen sentido cuando hay algo que explicar; con
  // residuo cero la lista sería un catálogo de pólizas normales presentadas
  // como si algo pasara con ellas.
  if (opts.candidatos && opts.candidatos > 0 && !cuadra) {
    const sospechosos = await sospechososDelResiduo(entityId, {
      startDate,
      endDate,
      cuentas: efectivo.cuentas.map((c) => c.account_id),
      limite: opts.candidatos,
    });
    conciliacion.candidatos = sospechosos;

    // The residue is derived minus actual. 50 000 that reached the bank with
    // no section claiming them push it 50 000 down: the effect with its sign
    // flipped. A purchase of 30 000 the statement counts twice pushes it
    // 30 000 down too: the effect as it is. The rule per motive is on the
    // coverage type, above.
    const explicado = sospechosos.reduce((acc, s) => {
      const effect = new Decimal(s.efecto_en_efectivo);
      return acc.plus(s.motivo === 'doble_conteo' ? effect : effect.negated());
    }, new Decimal(0));
    conciliacion.cobertura = {
      explicado: money(explicado),
      sin_explicar: money(importe.minus(explicado)),
    };
  }

  return conciliacion;
}
