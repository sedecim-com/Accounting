import { Decimal } from './ledger-decimal.js';
import { query, currentTenant } from '../../database/connection.js';
import { ValidationError } from '../../utils/errors.js';
import { getPolicy } from '../policy/policy-service.js';
import { isUnknownPolicyValue } from '../policy/policy-hint.js';
import { avisoDeCierreEnRango, type AvisoDeCierre } from './criterio-cierre.js';
import { ASSET_DISPOSAL_PRODUCER } from '../assets/asset-disposal-link.js';
import { jurisdictionOf } from '../jurisdiction/jurisdiction.js';
// El punto ÚNICO de crecimiento de «qué rol significa efectivo». Se importa —no
// se repite el literal— porque la lista se declara con esa promesa por escrito
// («el conjunto crece aquí y en ningún otro sitio») y este archivo la estaba
// incumpliendo con un `ar.role = 'banco'` a mano.
import { cashFlowRange, ROLES_DE_EFECTIVO, SUBTIPOS_DE_EFECTIVO, type ViaDeEfectivo } from './cash-flow-reconcile.js';
import {
  LEDGER_SCALE,
  queryAssetDisposalMovements,
  queryEntryMovementsTouching,
  queryClosingMovement,
  queryMovementFromSourceOnAccounts,
  queryPeriodMovementByAccount,
  type DisposalMovementRow,
  type EntryAccountMovementRow,
  type PeriodAccountMovementRow,
} from './report-service.js';

// ============================================================
// G1b · EL ESTADO DE FLUJOS DE EFECTIVO (NIF B-2 / ASC 230)
//
// Era el único informe que NO había salido de la ruta REST: vivía entero
// dentro de src/api/rest/routes/reports.ts, así que el CLI no lo tenía y el
// agente tampoco. Sale aquí por la misma razón que salió el criterio del
// cierre: un estado financiero que se calcula en un solo sitio se arregla
// una vez.
//
// Lo que había dentro no era un estado de flujos; era su silueta:
//
//   · `method` se aceptaba, se devolvía en la respuesta y NUNCA cambiaba el
//     cálculo. Quien pidió el método directo recibió el indirecto, rotulado
//     como directo.
//   · El financiamiento era la cadena '0.0000'. No salía de ningún lado: se
//     afirmaba.
//   · Las cuentas por cobrar y por pagar se detectaban con
//     `name ILIKE '%receivable%'` y `'%payable%'` —en INGLÉS— contra el
//     catálogo que este producto siembra en ESPAÑOL («Clientes»,
//     «Proveedores»). No casaba nada: el capital de trabajo salía en cero
//     siempre, y en cero se ve igual que «no cambió».
//   · La inversión salía de la tabla `fixed_assets`, no del mayor: un activo
//     comprado a crédito aparecía como salida de efectivo que nunca ocurrió.
//   · Y nada lo amarraba contra el efectivo real, que es lo peculiar de este
//     documento: es el único estado financiero cuyo error es comprobable
//     desde fuera. Cualquiera lo compara contra el banco.
//
// ── DE DÓNDE SALE QUE ESTO CUADRE ────────────────────────────
//
// La construcción no persigue el efectivo movimiento por movimiento: lo
// DEDUCE de la partida doble. Para cualquier conjunto de asientos
// balanceados, la suma de los movimientos netos de TODAS las cuentas es
// cero, así que
//
//     Δefectivo = − Σ (movimiento neto de las cuentas que NO son efectivo)
//
// De ahí sale la regla que gobierna todo este archivo: el APORTE de una
// cuenta al efectivo es MENOS su movimiento neto en cargo-positivo. Sirve
// igual para un activo (crece la cartera, baja el efectivo), para un pasivo
// (crece el proveedor, sube el efectivo) y para el resultado (el ingreso es
// de saldo acreedor y aporta en positivo). Una sola regla de signo, aplicada
// a cada renglón, en vez de un signo distinto por sección.
//
// Que los asientos estén balanceados no es una esperanza: la 001 lo tiene
// como CHECK de tabla —`status != 'posted' OR total_debits = total_credits`—,
// de modo que la identidad de arriba se apoya en una restricción de la base
// y no en una convención.
//
// La consecuencia útil es que el residuo deja de ser un misterio: si cada
// cuenta que se movió cae en una sección, el estado cuadra por construcción,
// y lo que no cuadra es EXACTAMENTE el movimiento de las cuentas que el motor
// no supo clasificar. Por eso el residuo se imprime con nombre y apellido de
// las cuentas que lo causaron en vez de absorberse en un renglón.
//
// MONEY IS A STRING, como en report-service.ts: Decimal para la aritmética y
// .toFixed(scale) al salir. Ningún importe es un número de JS en ningún punto.
// ============================================================

/**
 * The closing revaluation's `source_type` (FX_REVALUATION_SOURCE in
 * fx-revaluation.ts). Written here, as posting.ts writes it, so the statement
 * does not load the revaluation engine to read one word (MNE-001-873).
 */
const FX_REVALUATION_SOURCE = 'fx_revaluation';

// ------------------------------------------------------------
// LAS TRES POLÍTICAS
// ------------------------------------------------------------

export type MetodoDeFlujo = 'indirecto' | 'directo';
export type CriterioDeEfectivo = 'rol' | 'subtipo' | 'lista';
export type CriterioDeDescuadre = 'avisar' | 'bloquear' | 'silencio';

export interface PoliticasDeFlujo {
  metodo: MetodoDeFlujo;
  cuentasDeEfectivo: CriterioDeEfectivo;
  descuadre: CriterioDeDescuadre;
  /** Qué hacer con una cuenta que se movió y no cayó en ninguna sección. */
  sinClasificar: 'avisar' | 'bloquear';
}

/**
 * Los valores por omisión se repiten aquí, igual que en criterio-cierre.ts y
 * por el mismo motivo: un informe NO debe morir por no poder leer una
 * política. Si la entidad no resuelve inquilino —una entidad que no existe no
 * tiene flujos que informar— se aplica lo que el panel declara.
 */
const POLITICAS_POR_OMISION: PoliticasDeFlujo = {
  metodo: 'indirecto',
  cuentasDeEfectivo: 'rol',
  descuadre: 'avisar',
  sinClasificar: 'avisar',
};

function comoMetodo(v: string): MetodoDeFlujo {
  return v === 'directo' ? 'directo' : 'indirecto';
}

function comoCriterioDeEfectivo(v: string): CriterioDeEfectivo {
  return v === 'subtipo' || v === 'lista' ? v : 'rol';
}

function comoCriterioDeDescuadre(v: string): CriterioDeDescuadre {
  return v === 'bloquear' || v === 'silencio' ? v : 'avisar';
}

/**
 * La ficha nueva sólo ofrece dos respuestas: no hay «silencio» aquí a
 * propósito. Una cuenta que se movió y no cayó en ninguna sección es un
 * subtotal mal sin que el total lo delate —invisible desde fuera, a diferencia
 * del descuadre contra el banco—, así que callarla no es una opción que este
 * motor deba ofrecer.
 */
function comoCriterioDeSinClasificar(v: string): 'avisar' | 'bloquear' {
  return v === 'bloquear' ? 'bloquear' : 'avisar';
}

async function inquilinoDe(entityId: string): Promise<string | undefined> {
  const r = await query<{ tenant_id: string }>(
    'SELECT tenant_id FROM legal_entities WHERE id = $1',
    [entityId]
  );
  return r.rows[0]?.tenant_id;
}

/**
 * El valor efectivo de una política, o el defecto declarado arriba.
 *
 * EL `catch` NO ES DECORATIVO Y NO SOBRA. `getPolicy` no devuelve un defecto
 * cuando la clave no está en `pending-catalog.ts`: LANZA («Policy "x" does
 * not exist in the catalog or in the database»). Las tres claves de este
 * estado todavía no están declaradas en el catálogo, así que sin esto
 * `getCashFlowStatement` revienta para TODA entidad de TODA instalación —el
 * informe entero queda inalcanzable— y encima con un error que habla de
 * catálogos de políticas a quien pidió un estado de flujos.
 *
 * La conciliación no vuelve a leer: recibe esta misma lectura con el estado
 * (`cash_basis`, MNE-001-1301). Dos lecturas de la misma ficha podían dar dos
 * respuestas para un solo documento.
 *
 * Lo que este catch NO hace es tapar la ausencia: la fila sigue faltando en
 * el panel y `mnemosine pending` no puede preguntarla. Lo que hace es que la
 * falta de una decisión no borre el informe.
 */
/**
 * La clave literal viaja DENTRO de la llamada a getPolicy, no como parámetro
 * de este envoltorio: el criterio E1.3 comprueba que toda política del panel
 * tenga un lector REAL, y lo comprueba viendo la clave junto a su lectura. Un
 * envoltorio que recibe `key: string` lee igual de bien y es INVISIBLE para
 * ese criterio — y una política que el instrumento no ve leída es, para el
 * tablero, una que nadie lee. Pasando el thunk se conserva el try/catch
 * compartido y la clave queda donde el criterio la busca.
 */
async function conDefecto(
  leer: () => Promise<{ value: string; defined: boolean }>,
  porOmision: string
): Promise<{ value: string; defined: boolean }> {
  try {
    const { value, defined } = await leer();
    return { value, defined };
  } catch (err) {
    // An answer the system cannot read is not a panel it cannot reach (MNE-001-1276).
    if (isUnknownPolicyValue(err)) throw err;
    return { value: porOmision, defined: false };
  }
}

/** The panel's answers in force, and which of the two the tie-out uses somebody gave. */
interface PanelReading {
  policies: PoliticasDeFlujo;
  defined: { criterion: boolean; untied: boolean };
}

/** Las decisiones del panel que gobiernan este estado, ya resueltas. */
export async function politicasDeFlujo(entityId: string): Promise<PoliticasDeFlujo> {
  return (await readPanel(entityId)).policies;
}

async function readPanel(entityId: string): Promise<PanelReading> {
  const tenantId = currentTenant() ?? (await inquilinoDe(entityId));
  if (!tenantId) return { policies: POLITICAS_POR_OMISION, defined: { criterion: false, untied: false } };
  const ctx = { tenantId, entityId };
  const [metodo, efectivo, descuadre, sinClasificar] = await Promise.all([
    conDefecto(() => getPolicy(ctx, 'flujo_efectivo_metodo'), POLITICAS_POR_OMISION.metodo),
    conDefecto(() => getPolicy(ctx, 'flujo_efectivo_cuentas_de_efectivo'), POLITICAS_POR_OMISION.cuentasDeEfectivo),
    conDefecto(() => getPolicy(ctx, 'flujo_efectivo_descuadre'), POLITICAS_POR_OMISION.descuadre),
    // SON DOS PREGUNTAS, NO UNA. `flujo_efectivo_descuadre` pregunta qué hacer
    // cuando el estado NO ATA contra el efectivo real —«refuse until it ties»—.
    // Una cuenta sin sección cuyos importes se compensan deja el estado ATANDO,
    // así que rehusarlo con esa política sería rehusar por una condición que su
    // propia etiqueta declara satisfecha, y el despacho habría contestado una
    // pregunta distinta de la que se le aplica. La pregunta nueva tiene su
    // ficha propia en el panel.
    conDefecto(() => getPolicy(ctx, 'flujo_efectivo_sin_clasificar'), POLITICAS_POR_OMISION.sinClasificar),
  ]);
  return {
    policies: {
      metodo: comoMetodo(metodo.value),
      cuentasDeEfectivo: comoCriterioDeEfectivo(efectivo.value),
      descuadre: comoCriterioDeDescuadre(descuadre.value),
      sinClasificar: comoCriterioDeSinClasificar(sinClasificar.value),
    },
    defined: { criterion: efectivo.defined, untied: descuadre.defined },
  };
}

// ------------------------------------------------------------
// QUÉ CUENTAS SON EFECTIVO
// ------------------------------------------------------------

export interface CuentaDeEfectivo {
  id: string;
  code: string;
  name: string;
}

/**
 * Subtipos que declaran efectivo de manera explícita. La siembra de esta casa
 * no usa ninguno —todo el circulante nace como 'current_asset'—, así que el
 * criterio 'subtipo' sólo sirve sobre un catálogo importado que sí los traiga.
 * Cuando no encuentra nada, el motor FALLA en vez de devolver un estado sin
 * efectivo, que es la manera elegante de mentir.
 */


/** One cash account and the way it came into the set (MNE-001-438). */
export interface ResolvedCashAccount extends CuentaDeEfectivo {
  via: ViaDeEfectivo;
}

/**
 * What a statement was built with and its tie-out must use too: the panel's
 * answers as they were read and the cash accounts they gave (MNE-001-1301).
 * Read again, either may differ by then, or fail and fall to the default: the
 * tie would measure other accounts than the ones published, or answer to
 * another policy.
 */
export interface CashBasis {
  criterion: CriterioDeEfectivo;
  criterion_defined: boolean;
  accounts: ResolvedCashAccount[];
  /** The answer of `flujo_efectivo_descuadre`. */
  untied: CriterioDeDescuadre;
  untied_defined: boolean;
}

const basisOf = ({ policies, defined }: PanelReading, accounts: ResolvedCashAccount[]): CashBasis => ({
  criterion: policies.cuentasDeEfectivo,
  criterion_defined: defined.criterion,
  accounts,
  untied: policies.descuadre,
  untied_defined: defined.untied,
});

/** The basis read now, for figures that no statement of this engine brought. */
export async function readCashBasis(entityId: string): Promise<CashBasis> {
  const read = await readPanel(entityId);
  return basisOf(read, await resolveCashAccounts(entityId, read.policies.cuentasDeEfectivo));
}

/**
 * THE ONE RESOLVER of «which accounts are cash» (MNE-001-438, #101). The
 * statement reads it here and its tie-out against the ledger reads it through
 * `cuentasDeEfectivo` (cash-flow-reconcile.ts): one definition, so the two
 * cannot publish different residues for the same period. Until MNE-001-438
 * the same set was written twice, as two queries that only agreed by care.
 *
 * EL ARREGLO DEL DEFECTO DE LOS NOMBRES.
 *
 * El motor viejo preguntaba `name ILIKE '%receivable%'`. Aquí se pregunta por
 * el MAPA DE ROLES, que es la capa semántica que esta casa ya usa en todo el
 * posteo automático y que sobrevive a renombres, traducciones y catálogos
 * importados — que es exactamente lo que un nombre no hace.
 *
 * Dos fuentes, unidas, porque el efectivo entra al mayor por dos puertas y
 * `ar-ap-posting.ts` lo dice en su propia firma («the linked bank account's
 * gl_account_id, else the banco role»):
 *
 *   · los roles que `ROLES_DE_EFECTIVO` declara efectivo —`efectivo` y `banco`, y
 *     la lista se importa en vez de repetirse: es el punto único donde crece—, y
 *   · toda cuenta de mayor atada a una `bank_accounts` de la entidad.
 *
 * `gl_account_id` lo fija el usuario con `bank account set`, y NADA obliga a
 * que cuelgue del árbol del rol: con una sola puerta, ese dinero sería
 * invisible y el residuo saldría inventado.
 *
 * Los roles se toman CON CUALQUIER cualificador, al revés que el posteo
 * (`ar-ap-posting`, `treasury-posting`), que exige `qualifier IS NULL`: allí
 * el cualificador desglosa por tercero y se quiere el genérico; aquí se
 * pregunta «¿cuánto efectivo hay?», y un despacho que mapeó una variante por
 * banco tiene su dinero repartido entre ellas.
 *
 * Y el ÁRBOL, no la cuenta suelta: el rol `efectivo` apunta a 1110 «Caja y
 * Bancos», que en el catálogo base es la MADRE de 1111, 1112 y 1115, donde de
 * verdad caen los cargos y abonos. Resolver sólo la cuenta del rol dejaba el
 * conjunto de efectivo vacío de movimiento y mandaba el estado entero al
 * residuo.
 *
 * SIN filtro por `is_active`, en ninguna rama: una cuenta de efectivo
 * archivada a medio periodo movió dinero de verdad, y dejarla fuera fabrica
 * un residuo que nadie podrá encontrar.
 *
 * An empty set is handed back, not refused: each caller refuses it in its own
 * words. «lista» is refused here, once, for both.
 */
export async function resolveCashAccounts(
  entityId: string,
  criterion: CriterioDeEfectivo
): Promise<ResolvedCashAccount[]> {
  if (criterion === 'lista') {
    // FALLA CERRADO: no hay dónde guardar la lista todavía. Declararla exige
    // la columna `cash_flow_category` en accounts, que es migración y es la
    // fase 2 del catálogo (`cashflow category set`). Aceptar 'lista' hoy sería
    // silenciosamente el criterio por rol con otro nombre.
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.cash_flow.list_not_supported' });
  }

  const rows =
    criterion === 'subtipo'
      ? await query<ResolvedCashAccount>(
          `SELECT a.id, a.code, a.name, 'subtipo'::text AS via
             FROM accounts a
            WHERE a.entity_id = $1 AND a.account_subtype = ANY($2::text[])
            ORDER BY a.code`,
          [entityId, SUBTIPOS_DE_EFECTIVO]
        )
      : await query<ResolvedCashAccount>(
          // El árbol se recorre con una recursiva y la frontera de entidad va
          // DENTRO, en cada brazo: una cuenta hija de otra entidad no entra al
          // conjunto de efectivo de ésta ni por el paso recursivo.
          `WITH RECURSIVE raices AS (
             SELECT a.id, 'rol'::text AS via
               FROM account_roles ar
               JOIN accounts a ON a.id = ar.account_id AND a.entity_id = $1
              WHERE ar.entity_id = $1 AND ar.role = ANY($2::text[])
              UNION
             SELECT a.id, 'cuenta_bancaria'::text AS via
               FROM bank_accounts b
               JOIN accounts a ON a.id = b.gl_account_id AND a.entity_id = $1
              WHERE b.entity_id = $1
           ),
           arbol AS (
             SELECT id, via FROM raices
              UNION
             SELECT h.id, 'descendiente'::text FROM accounts h JOIN arbol t ON h.parent_id = t.id
              WHERE h.entity_id = $1
           ),
           -- La prioridad se ESCRIBE, no se hereda del alfabeto. Una cuenta
           -- puede llegar por varias vías a la vez (un rol apuntado a una
           -- subcuenta que además cuelga de otra cuenta con rol, o una cuenta
           -- bancaria atada dentro del árbol del rol) y se informa la más
           -- directa: por orden alfabético ganaría 'descendiente'.
           ranked AS (
             SELECT DISTINCT ON (id) id, via
               FROM arbol
              ORDER BY id, CASE via WHEN 'rol' THEN 1 WHEN 'cuenta_bancaria' THEN 2 ELSE 3 END
           )
           SELECT a.id, a.code, a.name, ranked.via
             FROM accounts a JOIN ranked ON ranked.id = a.id
            ORDER BY a.code`,
          // La LISTA, no el literal: `cash-flow-reconcile` la declara punto
          // único de crecimiento y este archivo tiene que crecer con ella. El
          // día que la taxonomía separe caja de bancos, un `ar.role = 'banco'`
          // escrito aquí a mano dejaba fuera el efectivo de la cuenta nueva.
          [entityId, ROLES_DE_EFECTIVO]
        );
  return rows.rows.map((f) => ({
    id: f.id,
    code: f.code,
    name: f.name,
    via: f.via === 'rol' || f.via === 'cuenta_bancaria' || f.via === 'subtipo' ? f.via : 'descendiente',
  }));
}

/**
 * The statement's cash accounts: the one resolver, and a refusal when it finds
 * nothing.
 */
export async function resolverCuentasDeEfectivo(
  entityId: string,
  criterio: CriterioDeEfectivo
): Promise<ResolvedCashAccount[]> {
  const rows = await resolveCashAccounts(entityId, criterio);
  if (rows.length === 0) {
    // También cerrado. Sin cuentas de efectivo no hay contra qué amarrar el
    // estado, y un estado de flujos que no se amarra es justo el defecto que
    // este archivo vino a matar.
    throw new ValidationError(
      criterio === 'subtipo'
        ? {
            key: 'error.VALIDATION_ERROR.cash_flow.no_cash_subtype',
            params: { subtypes: SUBTIPOS_DE_EFECTIVO.join(', ') },
          }
        : { key: 'error.VALIDATION_ERROR.cash_flow.no_cash_role' }
    );
  }
  return rows;
}

// ------------------------------------------------------------
// EL MOVIMIENTO DEL PERIODO, CUENTA POR CUENTA
// ------------------------------------------------------------

/** One account's movement in the period, as report-service reads it. */
export type MovimientoDeCuenta = PeriodAccountMovementRow;

/** Movimiento neto en CARGO-POSITIVO: cargos − abonos. */
export function netoDe(m: Pick<MovimientoDeCuenta, 'debit_total' | 'credit_total'>): Decimal {
  return new Decimal(m.debit_total).minus(new Decimal(m.credit_total));
}

/**
 * El movimiento de cada cuenta que NO es efectivo.
 *
 * The SQL lives in report-service (`queryPeriodMovementByAccount`, MNE-001-052):
 * one balance layer, so a fix to how the ledger is read lands once.
 *
 * The closing entries are never in it, whatever the panel answers for the
 * income statement (MNE-001-1301): the method starts from what the period
 * earned, and the close is the act of putting it away. It does not move the
 * tie to the bank either way, for a closing entry never touches cash.
 */
export async function queryMovimientosNoEfectivo(
  entityId: string,
  opts: { startDate: string; endDate: string; cashAccountIds: string[] }
): Promise<MovimientoDeCuenta[]> {
  return queryPeriodMovementByAccount(entityId, {
    startDate: opts.startDate,
    endDate: opts.endDate,
    excludeAccountIds: opts.cashAccountIds,
  });
}

// ------------------------------------------------------------
// LA CLASIFICACIÓN
// ------------------------------------------------------------

/**
 * Dónde cae el movimiento de una cuenta dentro del estado.
 *
 * `resultado` y `no_monetario` y `capital_de_trabajo` son las tres piezas de
 * la sección de operación por el método indirecto: utilidad, partidas que no
 * movieron dinero, y el cambio en el capital de trabajo.
 */
export type RenglonDeFlujo =
  | 'resultado'
  | 'no_monetario'
  | 'capital_de_trabajo'
  | 'inversion'
  | 'financiamiento'
  | 'sin_clasificar';

/** The section each declared activity names (migration 373's CHECK holds the three words). */
const DECLARED_SECTION: Readonly<Record<string, RenglonDeFlujo>> = {
  operating: 'capital_de_trabajo',
  investing: 'inversion',
  financing: 'financiamiento',
};

/**
 * La clasificación se hace por COLUMNAS ESTRUCTURALES, nunca por el nombre.
 *
 * `account_type` y `fs_category` son dos enumeraciones con CHECK en la 001:
 * su dominio está cerrado por la base y no depende del idioma del catálogo,
 * de quién lo importó ni de cómo se llamen las cuentas hoy. Ése es todo el
 * argumento contra el `ILIKE '%receivable%'` que había aquí: no es que el
 * inglés estuviera mal, es que el nombre no es un dato del que se pueda
 * deducir nada.
 *
 * El orden de las reglas importa:
 *
 *  1. Ingreso y gasto COMPONEN la utilidad neta, que es el primer renglón del
 *     método indirecto. An income or expense account marked as interest
 *     (`cash-flow-interest=received|paid`, migration 398, MNE-001-1172) is
 *     still result here: net income must be the income statement's, and
 *     `construirIndirecto` moves its movement out of operating when the
 *     entity keeps NIF books.
 *  2. Un contra-activo (depreciación acumulada, estimación de incobrables) es
 *     una valuación: mueve el balance sin mover un peso. Va como partida no
 *     monetaria ANTES de mirar su categoría, porque la depreciación acumulada
 *     vive en `non_current_assets` y por categoría caería en inversión, donde
 *     fingiría una entrada de efectivo por la depreciación del año. The one
 *     exception is the depreciation an asset disposal releases, which
 *     `construirIndirecto` moves to investing with the asset (decision review
 *     #1504): this rule classifies the account, not that entry.
 *  3. The activity the account DECLARES (`account set <code>
 *     cash-flow-activity=…`, migration 373, MNE-001-873) wins over its
 *     category: a 90-day bank loan is a current liability and a financing
 *     flow, and the firm knows it, not the category. Only an asset or a
 *     liability declares one (account-service.ts), so the two rules above
 *     never see it.
 *  4. Capital y deuda de largo plazo son financiamiento.
 *  5. El activo no circulante es inversión.
 *  6. El circulante —de los dos lados— es capital de trabajo.
 *
 * Lo que no encaja NO se acomoda: cae en `sin_clasificar`, que es el renglón
 * que después aparece con nombre en el residuo. Una cuenta sin `fs_category`
 * (la columna es nullable) es el caso típico, y adivinarle la sección sería
 * volver a inventar.
 */
export function clasificarCuenta(
  c: Pick<MovimientoDeCuenta, 'account_type' | 'fs_category' | 'cash_flow_activity'>
): RenglonDeFlujo {
  if (c.account_type === 'revenue' || c.account_type === 'expense') return 'resultado';
  if (c.account_type === 'contra_asset') return 'no_monetario';
  const declared = c.cash_flow_activity ? DECLARED_SECTION[c.cash_flow_activity] : undefined;
  if (declared) return declared;
  if (c.account_type === 'equity' || c.account_type === 'contra_equity') return 'financiamiento';
  switch (c.fs_category) {
    case 'long_term_liabilities':
      return 'financiamiento';
    case 'non_current_assets':
      return 'inversion';
    case 'current_assets':
    case 'current_liabilities':
    // `tax` es categoría de impuestos por pagar o a favor: capital de trabajo,
    // no una sección propia. El impuesto que es GASTO ya salió en la regla 1.
    case 'tax':
      return 'capital_de_trabajo';
    default:
      return 'sin_clasificar';
  }
}

// ------------------------------------------------------------
// LAS OPERACIONES QUE NO MOVIERON EFECTIVO
// ------------------------------------------------------------

/** One entry's movement on one account, as report-service reads it. */
export type LineaSinEfectivo = EntryAccountMovementRow;

export interface OperacionSinEfectivo {
  entry_id: string;
  entry_number: string;
  entry_date: string;
  description: string | null;
  /** Lo que habría entrado a inversión o financiamiento de no excluirse. */
  amount: string;
  accounts: Array<{ code: string; name: string; renglon: RenglonDeFlujo; neto: string }>;
}

/**
 * LOS ASIENTOS QUE TOCAN INVERSIÓN O FINANCIAMIENTO SIN TOCAR EFECTIVO.
 *
 * Éste es el arreglo del cuarto defecto, y es la razón de que la inversión
 * salga del MAYOR y no de la tabla `fixed_assets`. Un activo comprado a
 * crédito —DR activo fijo / CR proveedores— no movió un peso: presentarlo
 * como salida de efectivo es inventar una salida, y presentarlo como salida
 * compensada con un aumento de proveedores en operación infla dos secciones a
 * la vez. NIF B-2 y ASC 230 dicen lo mismo: las operaciones de inversión y
 * financiamiento que no movieron efectivo se EXCLUYEN del estado y se
 * REVELAN aparte. Eso es exactamente lo que hace esta consulta.
 *
 * Sacarlas no rompe el amarre: un asiento está balanceado por CHECK de tabla,
 * así que la suma de sus aportes es cero y quitarlo entero deja el Δefectivo
 * intacto. Sólo se quitan los que tocan inversión o financiamiento; los que
 * se quedan dentro de operación —la depreciación del mes, un devengo, una
 * reclasificación— se quedan donde están, porque ahí se cancelan solos: la
 * depreciación baja la utilidad y la partida no monetaria la devuelve.
 *
 * `inversionOFinanciamientoIds` lo calcula el clasificador de arriba y viaja
 * como parámetro: la regla de clasificación existe UNA vez, en TypeScript, y
 * no se reescribe en SQL para que las dos puedan discrepar.
 *
 * The SQL lives in report-service (`queryEntryMovementsTouching`, MNE-001-052).
 */
export async function queryOperacionesSinEfectivo(
  entityId: string,
  opts: {
    startDate: string;
    endDate: string;
    cashAccountIds: string[];
    inversionOFinanciamientoIds: string[];
  }
): Promise<LineaSinEfectivo[]> {
  if (opts.inversionOFinanciamientoIds.length === 0) return [];
  return queryEntryMovementsTouching(entityId, {
    startDate: opts.startDate,
    endDate: opts.endDate,
    withLineOn: opts.inversionOFinanciamientoIds,
    withoutLineOn: opts.cashAccountIds,
  });
}

/**
 * Descuenta del movimiento por cuenta lo que aportaron esos asientos, y arma
 * la revelación. Es pura: la aritmética se prueba sin base de datos.
 */
export function descontarOperacionesSinEfectivo(
  movimientos: MovimientoDeCuenta[],
  lineas: LineaSinEfectivo[],
  scale: number = LEDGER_SCALE
): { movimientos: MovimientoDeCuenta[]; operaciones: OperacionSinEfectivo[] } {
  if (lineas.length === 0) return { movimientos, operaciones: [] };

  const porCuenta = new Map<string, Decimal>();
  const porAsiento = new Map<string, OperacionSinEfectivo>();
  const sides = new Map<string, { debit: Decimal; credit: Decimal }>();
  const indice = new Map(movimientos.map((m) => [m.account_id, m]));

  for (const l of lineas) {
    const neto = netoDe(l);
    porCuenta.set(l.account_id, (porCuenta.get(l.account_id) ?? new Decimal(0)).plus(neto));

    let op = porAsiento.get(l.entry_id);
    if (!op) {
      op = {
        entry_id: l.entry_id,
        entry_number: l.entry_number,
        entry_date: l.entry_date,
        description: l.description,
        amount: new Decimal(0).toFixed(scale),
        accounts: [],
      };
      porAsiento.set(l.entry_id, op);
    }
    const movimiento = indice.get(l.account_id);
    const renglon = movimiento
      ? clasificarCuenta(movimiento)
      : /* la cuenta no vino en el movimiento del periodo: no se le inventa sección */
        'sin_clasificar';
    op.accounts.push({ code: l.code, name: l.name, renglon, neto: neto.toFixed(scale) });
    if (renglon === 'inversion' || renglon === 'financiamiento') {
      // Decision review #1504 · ONE TRANSACTION, ONE AMOUNT. Equipment bought
      // with a long-term loan is one transaction of 100,000.00 with a line on
      // each side; adding the two absolute nets disclosed it at 200,000.00.
      // Its investing and financing lines are kept apart by side and the
      // amount is the larger side, which for a balanced entry with one line
      // per side is either of them. IAS 7 discloses the transaction itself,
      // once, as the IAS 7 section of the presentation manual in the corpus says.
      const side = sides.get(l.entry_id) ?? { debit: new Decimal(0), credit: new Decimal(0) };
      if (neto.isPositive()) side.debit = side.debit.plus(neto);
      else side.credit = side.credit.minus(neto);
      sides.set(l.entry_id, side);
      op.amount = Decimal.max(side.debit, side.credit).toFixed(scale);
    }
  }

  const ajustados = movimientos.map((m) => {
    const quitar = porCuenta.get(m.account_id);
    if (!quitar) return m;
    // Se descuenta sobre el NETO, no sobre cargos y abonos por separado: lo
    // que importa para el flujo es el neto, y repartir el descuento entre las
    // dos columnas exigiría decidir cuál de las dos se toca.
    const neto = netoDe(m).minus(quitar);
    return {
      ...m,
      debit_total: neto.isPositive() ? neto.toFixed(scale) : new Decimal(0).toFixed(scale),
      credit_total: neto.isNegative() ? neto.negated().toFixed(scale) : new Decimal(0).toFixed(scale),
    };
  });

  return { movimientos: ajustados, operaciones: [...porAsiento.values()] };
}

// ------------------------------------------------------------
// EL MÉTODO INDIRECTO
// ------------------------------------------------------------

export interface LineaDeFlujo {
  account_id: string;
  code: string;
  name: string;
  renglon: RenglonDeFlujo;
  /** Movimiento neto de la cuenta, cargo-positivo. */
  neto: string;
  /** Lo que ese movimiento aportó al efectivo: −neto. */
  amount: string;
  /**
   * Decision review #1504 · a line an asset disposal moved: in investing, the
   * accumulated depreciation released and the gain or loss, which with the
   * cost add up to the proceeds; in `non_cash`, the gain or loss taken out of
   * net income, whose debit-positive net is then the movement reversed.
   * Absent on every other line.
   */
  on_disposal?: true;
  /**
   * MNE-001-1172 · a line the interest mark of an income or expense account
   * moved under NIF B-2: in investing (received) or financing (paid), the
   * account's movement; in `non_cash`, the same amount taken out of net
   * income. Absent on every other line.
   */
  interest?: 'received' | 'paid';
}

export interface SeccionDeFlujo {
  total: string;
  lines: LineaDeFlujo[];
}

/**
 * LOS NOMBRES DE LAS TRES SECCIONES SON LOS QUE LA RUTA YA PUBLICABA.
 *
 * `operating_activities` / `investing_activities` / `financing_activities` no
 * son una elección estética: son el juego de claves que /v1/reports/cash-flow
 * lleva publicando desde siempre, y también la forma que `cash-flow-reconcile`
 * declara necesitar del estado (`FlujoDerivado`). Conservarlos deja el
 * contrato HTTP intacto y hace que el amarre consuma este estado sin una capa
 * de traducción en medio. Lo que cambia bajo esas claves son los NÚMEROS, que
 * es lo que había que arreglar.
 */
export interface FlujoIndirecto {
  net_income: string;
  operating_activities: {
    net_income: string;
    non_cash: SeccionDeFlujo;
    working_capital: SeccionDeFlujo;
    /**
     * MNE-001-873 · −(exchange-rate effect on cash): the revaluation of
     * foreign-currency cash is inside net income and is not an operating flow,
     * so it leaves operating here and is presented in its own line below.
     */
    fx_effect_adjustment: string;
    total: string;
  };
  investing_activities: SeccionDeFlujo;
  financing_activities: SeccionDeFlujo;
  /** Lo que el motor no supo clasificar. NO entra en `net_cash_flow`. */
  unclassified: SeccionDeFlujo;
  /** Operating + investing + financing: the flows of the three activities. */
  net_cash_flow: string;
  /**
   * MNE-001-873 · the effect of exchange-rate changes on cash, per cash
   * account: what the closing revaluation and its day-1 mirror moved on them.
   * Outside the three activities.
   */
  fx_effect_on_cash: SeccionDeFlujo;
  /** `net_cash_flow` + the exchange-rate effect: the change of cash in the ledger. */
  net_change_in_cash: string;
}

/** One line of an entry that disposed of an asset, as report-service reads it (decision review #1504). */
export type DisposalLine = DisposalMovementRow;

/**
 * DECISION REVIEW #1504 · WHAT AN ASSET DISPOSAL MOVES, AND WHERE TO.
 *
 * IAS 7, in the IASB summary decision review #1504 quotes: investing is «the
 * acquisition and disposal of long-term assets», and the indirect method
 * adjusts profit for «items of income or expense associated with investing
 * or financing cash flows». The corpus carries the IAS 7 section in its
 * presentation manual, and the convergence of NIF B-2 with it in
 * the file niif-pymes-convergencia.md. The sale of a machine, DR bank 30,000.00 ·
 * DR accumulated depreciation 80,000.00 · CR equipment 100,000.00 · CR gain
 * 10,000.00, is a 30,000.00 investing inflow and nothing in operating. Read
 * account by account it was not: the released depreciation, a contra-asset,
 * went to non-cash (−80,000.00) and the gain stayed in net income, so
 * operating said −70,000.00 and investing +100,000.00.
 *
 * From the lines of the disposal entries (`queryAssetDisposalMovements`):
 *   · the contra-asset's line leaves the account's movement and enters
 *     investing, beside the cost: the two net to the book value;
 *   · the gain or loss stays in net income, which must be the income
 *     statement's, and is taken out of it by an adjustment in `non_cash`; its
 *     movement enters investing, and investing nets to the proceeds.
 * Every other line keeps its section: the cost is investing already, and the
 * VAT a sale transfers is working capital. A sale and its reversal in the
 * range cancel and print nothing, as any account that moved and came back.
 */
function splitDisposals(
  movements: MovimientoDeCuenta[],
  disposals: DisposalLine[],
  scale: number
): { movements: MovimientoDeCuenta[]; investing: LineaDeFlujo[]; adjustments: LineaDeFlujo[] } {
  const released = new Map<string, { row: DisposalLine; net: Decimal }>();
  const result = new Map<string, { row: DisposalLine; net: Decimal }>();
  for (const d of disposals) {
    const section = clasificarCuenta(d);
    const target = section === 'no_monetario' ? released : section === 'resultado' ? result : null;
    if (!target) continue;
    target.set(d.account_id, { row: d, net: (target.get(d.account_id)?.net ?? new Decimal(0)).plus(netoDe(d)) });
  }
  const line = (row: DisposalLine, section: RenglonDeFlujo, net: Decimal): LineaDeFlujo => ({
    account_id: row.account_id,
    code: row.code,
    name: row.name,
    renglon: section,
    neto: net.toFixed(scale),
    amount: net.negated().toFixed(scale),
    on_disposal: true,
  });
  const moved = (m: Map<string, { row: DisposalLine; net: Decimal }>) => [...m.values()].filter((x) => !x.net.isZero());
  return {
    movements: movements.map((m) => {
      const taken = released.get(m.account_id)?.net;
      if (!taken || taken.isZero()) return m;
      const net = netoDe(m).minus(taken);
      return {
        ...m,
        debit_total: net.isPositive() ? net.toFixed(scale) : new Decimal(0).toFixed(scale),
        credit_total: net.isNegative() ? net.negated().toFixed(scale) : new Decimal(0).toFixed(scale),
      };
    }),
    investing: [...moved(released), ...moved(result)].map(({ row, net }) => line(row, 'inversion', net)),
    adjustments: moved(result).map(({ row, net }) => line(row, 'no_monetario', net.negated())),
  };
}

function seccion(lineas: LineaDeFlujo[], scale: number): SeccionDeFlujo {
  const total = lineas.reduce((s, l) => s.plus(new Decimal(l.amount)), new Decimal(0));
  return { total: total.toFixed(scale), lines: lineas };
}

/** MNE-001-1172 · the interest mark the account carries, read from the CHECK's two words. */
function interestOf(m: Pick<MovimientoDeCuenta, 'cash_flow_interest'>): 'received' | 'paid' | undefined {
  return m.cash_flow_interest === 'received' || m.cash_flow_interest === 'paid' ? m.cash_flow_interest : undefined;
}

/**
 * MNE-001-1172 · whether the entity keeps NIF books, the only framework whose
 * interest this statement moves: `jurisdictionOf` (the declared standard, else
 * the country). Under US GAAP and IFRS the interest stays in operating, as it
 * did, until the corpus carries a norm that gives the choice (ASC 230) and
 * the panel keys cash_flow_interest_paid and cash_flow_interest_received
 * answer it (decision of the owner of 10 Dec 2026, #1067).
 */
async function keepsNifBooks(entityId: string): Promise<boolean> {
  const r = await query<{ incorporation_country: string | null; accounting_standard: string | null }>(
    'SELECT incorporation_country, accounting_standard FROM legal_entities WHERE id = $1',
    [entityId]
  );
  const row = r.rows[0];
  return row !== undefined && jurisdictionOf(row).books === 'mx_nif';
}

/**
 * La aritmética del método indirecto, entera y sin base de datos.
 *
 *   utilidad neta
 *   + partidas que no movieron efectivo
 *   ± cambio en el capital de trabajo
 *   = flujo de operación
 *
 * La utilidad neta es −Σ(neto de las cuentas de resultado): el ingreso es de
 * saldo acreedor —su neto cargo-positivo es negativo— y el gasto de saldo
 * deudor, así que la misma resta produce ingresos − gastos sin un signo
 * especial para cada sección.
 *
 * THE EXCHANGE-RATE EFFECT (MNE-001-873). `cashRevaluation` is what the
 * revaluation moved on the CASH accounts, debit-positive. Its counterpart, the
 * exchange gain or loss, is already in net income, and by the double-entry
 * identity the statement counted it as an operating flow. No money came in or
 * went out: the dollars already held changed value. NIF B-2 asks for a
 * separate line for the conversion effect on cash, as the corpus says in the
 * convergence manual (niif-pymes-convergencia.md, the NIF B-2 ↔ IAS 7 row),
 * and IAS 7, which it converges with, presents that effect outside the three
 * activities, as the IAS 7 section of the corpus says under foreign currency
 * (niif-marco-presentacion.md). So operating takes it out in a named line and the
 * statement adds it after the three activities: the net change in cash is
 * still the ledger's, to the cent.
 *
 * `disposals` are the lines of the entries that disposed of an asset in the
 * range and moved cash (decision review #1504): `splitDisposals` says where
 * they go.
 *
 * INTEREST UNDER NIF B-2 (MNE-001-1172). With `interestByNifB2`, the
 * movement of an income account marked `received` and of an expense account
 * marked `paid` leaves operating and enters investing or financing. The corpus
 * says NIF B-2 classifies it with no choice: interest received in investing,
 * interest paid in financing, except financial entities (the IAS 7 section
 * of the presentation manual in the corpus). Net income stays the income
 * statement's: an adjustment line in `non_cash` takes the interest out of it,
 * as the gain on a disposal, and the section line puts it back where B-2
 * says. The statement's net does not change; only its sections do.
 */
export function construirIndirecto(
  accountMovements: MovimientoDeCuenta[],
  scale: number = LEDGER_SCALE,
  cashRevaluation: MovimientoDeCuenta[] = [],
  disposals: DisposalLine[] = [],
  interestByNifB2 = false
): FlujoIndirecto {
  const { movements, investing: disposalInvesting, adjustments } = splitDisposals(accountMovements, disposals, scale);
  const cubos: Record<RenglonDeFlujo, LineaDeFlujo[]> = {
    resultado: [],
    no_monetario: [],
    capital_de_trabajo: [],
    inversion: [],
    financiamiento: [],
    sin_clasificar: [],
  };

  for (const m of movements) {
    const neto = netoDe(m);
    // Una cuenta que se movió y volvió a su sitio no aporta nada al efectivo;
    // imprimirla en cero sólo alarga el estado.
    if (neto.isZero()) continue;
    const renglon = clasificarCuenta(m);
    cubos[renglon].push({
      account_id: m.account_id,
      code: m.code,
      name: m.name,
      renglon,
      neto: neto.toFixed(scale),
      amount: neto.negated().toFixed(scale),
    });
    const interest = interestByNifB2 && renglon === 'resultado' ? interestOf(m) : undefined;
    if (interest) {
      const section = interest === 'received' ? 'inversion' : 'financiamiento';
      const base = { account_id: m.account_id, code: m.code, name: m.name, interest };
      cubos.no_monetario.push({ ...base, renglon: 'no_monetario', neto: neto.negated().toFixed(scale), amount: neto.toFixed(scale) });
      cubos[section].push({ ...base, renglon: section, neto: neto.toFixed(scale), amount: neto.negated().toFixed(scale) });
    }
  }
  cubos.no_monetario.push(...adjustments);
  cubos.inversion.push(...disposalInvesting);

  const netIncome = cubos.resultado
    .reduce((s, l) => s.plus(new Decimal(l.amount)), new Decimal(0))
    .toFixed(scale);
  const nonCash = seccion(cubos.no_monetario, scale);
  const workingCapital = seccion(cubos.capital_de_trabajo, scale);
  const investing = seccion(cubos.inversion, scale);
  const financing = seccion(cubos.financiamiento, scale);
  const unclassified = seccion(cubos.sin_clasificar, scale);

  // A revalued cash account adds its net as it is: a debit to the dollar bank
  // is more cash.
  const fxEffect = seccion(
    cashRevaluation
      .filter((m) => !netoDe(m).isZero())
      .map((m) => ({
        account_id: m.account_id,
        code: m.code,
        name: m.name,
        renglon: 'no_monetario' as const,
        neto: netoDe(m).toFixed(scale),
        amount: netoDe(m).toFixed(scale),
      })),
    scale
  );
  const fxAdjustment = new Decimal(fxEffect.total).negated();

  const operatingTotal = new Decimal(netIncome)
    .plus(new Decimal(nonCash.total))
    .plus(new Decimal(workingCapital.total))
    .plus(fxAdjustment);
  const netCashFlow = operatingTotal.plus(new Decimal(investing.total)).plus(new Decimal(financing.total));

  return {
    net_income: netIncome,
    operating_activities: {
      net_income: netIncome,
      non_cash: nonCash,
      working_capital: workingCapital,
      fx_effect_adjustment: fxAdjustment.toFixed(scale),
      total: operatingTotal.toFixed(scale),
    },
    investing_activities: investing,
    financing_activities: financing,
    unclassified,
    net_cash_flow: netCashFlow.toFixed(scale),
    fx_effect_on_cash: fxEffect,
    net_change_in_cash: netCashFlow.plus(new Decimal(fxEffect.total)).toFixed(scale),
  };
}

// ------------------------------------------------------------
// DÓNDE ESTÁ EL AMARRE CONTRA EL EFECTIVO REAL
// ------------------------------------------------------------
//
// NO está aquí, y es deliberado. El contraste contra la variación real de
// caja y bancos vive entero en `cash-flow-reconcile.ts`, que recibe el neto
// derivado como parámetro y no construye estado alguno. Este archivo es la
// simetría de esa decisión: construye el estado y no vuelve a calcular el
// efectivo real. Dos módulos, una implementación de cada cosa — que es la
// regla de la casa que este informe llevaba años incumpliendo.
//
// Lo que sí se queda aquí es lo que este motor sabe de su propio descuadre
// sin preguntarle nada a nadie: las cuentas que NO supo clasificar. Por la
// identidad de la partida doble ése es, peso por peso, el hueco entre el
// estado y el efectivo, y se calcula con los datos que la construcción ya
// tiene en la mano. `unclassified` es esa lista.

export interface AutoComprobacion {
  /** Suma de lo que aportaron las cuentas sin sección. */
  unclassified_total: string;
  /** Las cuentas que lo causan, con nombre. */
  candidates: LineaDeFlujo[];
  /**
   * true cuando NINGUNA cuenta que se movió quedó fuera de las secciones.
   *
   * Es la afirmación que la nota lleva haciendo desde G1b —«every account that
   * moved was classified»— y la que nadie medía: se miraba la SUMA de las
   * cuentas sin sección, y una suma en cero no dice que la lista esté vacía.
   * Con una cuenta importada de +5 000 y otra de −5 000, las dos sin
   * `fs_category`, la suma daba cero y el estado afirmaba haber clasificado lo
   * que no clasificó.
   */
  all_classified: boolean;
  /**
   * What the closing entries the statement leaves out moved on cash
   * (MNE-001-1301). Zero for the close the system posts; a close typed by hand
   * against a bank moves it, and by that amount the statement and the ledger
   * differ although every account has its section.
   */
  closing_cash_movement: string;
  /**
   * true when the net of the statement ties to cash: the accounts with no
   * section and the cash of the closing entries left out add up to zero. It is
   * the same fact as `cash.ties`, and neither `all_classified` nor this one
   * implies the other.
   *
   * Dos cuentas sin sección que se compensan dejan el neto
   * exacto —el amarre contra el banco lo confirma— y las tres secciones mal
   * cada una por su parte. Publicar un solo booleano obligaba a elegir cuál de
   * las dos cosas se decía, y se decía la que no se había medido.
   */
  ties: boolean;
  note: string;
}

/**
 * Lo que el estado puede afirmar sobre sí mismo sin volver a la base.
 *
 * TO CLASSIFY IS NOT TO TIE (MNE-001-1301). By double entry the difference
 * against the cash of the ledger is the accounts with no section plus what the
 * closing entries left out moved on cash. `all_classified` answers for the first
 * and says nothing of the second; `ties` answers for both, and the tie of
 * `cash-flow-reconcile` confirms it against the ledger. Si `all_classified` dice
 * `false`, ya se sabe qué cuentas abren el hueco antes de que nadie compare
 * nada contra el banco, y `ties` dice si además el hueco llega al neto o se
 * queda dentro de las secciones.
 *
 * LA NOTA DICE LO QUE SE MIDIÓ, NI UNA PALABRA MÁS. Son tres estados y no dos,
 * porque el de en medio existe: cuentas sin clasificar cuyos importes se
 * cancelan. Ahí el neto sí ata —decir lo contrario sería el error simétrico,
 * inventar un descuadre que el banco desmentiría— y lo que está roto son los
 * subtotales de operación, inversión y financiamiento, cada uno por la parte
 * que le tocaba. La nota lo dice con esas palabras y con los códigos a la
 * vista, que es lo que convierte un aviso en una pista.
 */
export function autoComprobar(
  flujo: FlujoIndirecto,
  scale: number = LEDGER_SCALE,
  closingCash: string = '0'
): AutoComprobacion {
  const total = new Decimal(flujo.unclassified.total);
  const closing = new Decimal(closingCash);
  const sinSeccion = flujo.unclassified.lines;
  const todasClasificadas = sinSeccion.length === 0;
  const netoAta = total.isZero();
  const ties = total.plus(closing).isZero();
  const conNombre = sinSeccion.map((l) => `${l.code} ${l.name} (${l.amount})`).join('; ');
  return {
    unclassified_total: total.toFixed(scale),
    candidates: sinSeccion,
    all_classified: todasClasificadas,
    closing_cash_movement: closing.toFixed(scale),
    ties,
    note: !closing.isZero()
      ? (todasClasificadas
          ? 'Every account that moved outside the close was classified into a section'
          : `${sinSeccion.length} account(s) moved ${total.toFixed(scale)} without falling into any section (${conNombre})`) +
        `, and the year-end closing entries left out of this statement moved ${closing.toFixed(scale)} on cash: ` +
        (ties
          ? 'the two amounts cancel out, so the net ties to cash although neither belongs there.'
          : 'the statement does not tie to the cash of the ledger. Review the closing entries that touch a cash account.')
      : todasClasificadas
      ? 'Every account that moved was classified into a section, so the statement ties to cash by construction.'
      : netoAta
        ? // SE DICE LO MEDIDO Y NADA MÁS. Aquí se afirmaba que «los subtotales de
          // operación, inversión y financiamiento quedan mal cada uno por su
          // parte», y eso NO se mide: depende de si esas cuentas tocaron
          // efectivo, y si no lo tocaron los tres subtotales están bien y lo
          // que falta es otra cosa (la revelación de la operación sin efectivo,
          // NIF B-2). Afirmar más de lo que se comprueba es exactamente el
          // defecto que esta autocomprobación existe para dejar de cometer.
          `${sinSeccion.length} account(s) moved without falling into any section, and their ` +
          `amounts cancel out (${total.toFixed(scale)}): the net still ties to cash, so this ` +
          'statement can be read as sound when at least one section is not. ' +
          `Unclassified: ${conNombre}.`
        : `${sinSeccion.length} account(s) moved ${total.toFixed(scale)} without falling ` +
          'into any section: the statement cannot tie to cash by that amount until they are classified.',
  };
}


// ------------------------------------------------------------
// EL ESTADO, ARMADO
// ------------------------------------------------------------

export interface CashFlowStatement extends FlujoIndirecto {
  entity_id: string;
  start_date: string;
  end_date: string;
  /** Sólo 'indirect': el directo falla cerrado. Ya no se rotula lo que no es. */
  method: 'indirect';
  policies: PoliticasDeFlujo;
  /** Operaciones de inversión o financiamiento que no movieron efectivo. */
  non_cash_transactions: OperacionSinEfectivo[];
  /** Las cuentas de efectivo contra las que este estado se puede amarrar. */
  cash_accounts: CuentaDeEfectivo[];
  /** For the tie-out, and not published: the REST route leaves it out. */
  cash_basis: CashBasis;
  /**
   * Lo que el motor sabe de su propio descuadre. Ausente bajo la política
   * «silencio», que es la que pide publicar el neto sin contrastarlo.
   */
  self_check?: AutoComprobacion;
  /** Presente sólo cuando el rango contiene el cierre del ejercicio. */
  closing?: AvisoDeCierre;
}

export interface CashFlowOptions {
  startDate: string;
  endDate: string;
  scale?: number;
  /**
   * Fuerza el método por encima de la política, para el `--method` del CLI.
   * No cambia el hecho de que el directo no es construible: lo hace fallar
   * antes y con el mismo argumento.
   */
  metodo?: MetodoDeFlujo;
}

/**
 * POR QUÉ EL MÉTODO DIRECTO FALLA CERRADO Y NO SE APROXIMA.
 *
 * El método directo presenta cobros y pagos BRUTOS por concepto: cobrado a
 * clientes, pagado a proveedores, pagado a empleados, impuestos pagados. Ese
 * dato no está en estos libros, y no por un hueco que se pueda rellenar con
 * una consulta más lista:
 *
 *  · El concepto es de la OPERACIÓN, no de la cuenta. Al pagar una factura
 *    —DR proveedores, DR IVA acreditable, CR banco— todo el dinero se fue al
 *    proveedor; repartir el pago entre sus contrapartidas reportaría la parte
 *    del IVA como «impuestos pagados al fisco», que es falso: ese IVA se le
 *    pagó al proveedor.
 *  · Un asiento con una línea de efectivo y varias contrapartidas no trae
 *    ninguna regla de reparto. Prorratear sería inventarla.
 *  · Nada clasifica un movimiento de efectivo por concepto en el momento de
 *    registrarlo, que es cuando se sabe. La fase 2 del catálogo
 *    (`cashflow category set`, columna `cash_flow_category`) clasifica
 *    CUENTAS, no movimientos, así que ni siquiera eso alcanzaría solo.
 *
 * Devolver el indirecto rotulado como directo es lo que hacía el motor viejo,
 * y es peor que no tenerlo: un estado equivocado que nadie sospecha. Así que
 * se falla, diciendo qué falta.
 */
function rechazarMetodoDirecto(): never {
  throw new ValidationError({ key: 'error.VALIDATION_ERROR.cash_flow.direct_method' });
}

/**
 * El estado de flujos de efectivo del periodo.
 *
 * Es la única implementación: la ruta REST, el CLI y el agente entran por
 * aquí. Ésa es la mitad del arreglo — la otra mitad es que los números sean
 * ciertos. Su forma satisface `FlujoDerivado`, así que
 * `conciliarFlujoDeEfectivo` lo amarra contra el mayor sin traducción.
 */
export async function getCashFlowStatement(
  entityId: string,
  opts: CashFlowOptions
): Promise<CashFlowStatement> {
  const { startDate, endDate } = cashFlowRange(opts);
  const scale = opts.scale ?? LEDGER_SCALE;
  const panel = await readPanel(entityId);
  const { policies } = panel;
  const metodo = opts.metodo ?? policies.metodo;
  if (metodo === 'directo') rechazarMetodoDirecto();

  const cuentas = await resolverCuentasDeEfectivo(entityId, policies.cuentasDeEfectivo);
  const cashAccountIds = cuentas.map((c) => c.id);

  const brutos = await queryMovimientosNoEfectivo(entityId, {
    startDate,
    endDate,
    cashAccountIds,
  });

  // Los ids que el clasificador —no el SQL— considera inversión o
  // financiamiento. Van como parámetro a la consulta siguiente para que la
  // regla siga viviendo en un solo sitio.
  const inversionOFinanciamientoIds = brutos
    .filter((m) => {
      const r = clasificarCuenta(m);
      return r === 'inversion' || r === 'financiamiento';
    })
    .map((m) => m.account_id);

  const lineasSinEfectivo = await queryOperacionesSinEfectivo(entityId, {
    startDate,
    endDate,
    cashAccountIds,
    inversionOFinanciamientoIds,
  });

  const { movimientos, operaciones } = descontarOperacionesSinEfectivo(
    brutos,
    lineasSinEfectivo,
    scale
  );

  // Decision review #1504 · the asset disposals of the range that moved cash.
  // A disposal credits the asset's cost, an investing account, so with none
  // moving there is nothing to ask. One that moved no cash (a write-off) left
  // the statement whole with the non-cash transactions above and is not moved
  // a second time.
  const disclosed = new Set(lineasSinEfectivo.map((l) => l.entry_id));
  const disposals = brutos.some((m) => clasificarCuenta(m) === 'inversion')
    ? (
        await queryAssetDisposalMovements(entityId, {
          startDate,
          endDate,
          excludeAccountIds: cashAccountIds,
          producer: ASSET_DISPOSAL_PRODUCER,
        })
      ).filter((l) => !disclosed.has(l.entry_id))
    : [];

  // MNE-001-873 · what the closing revaluation and its mirror moved on cash:
  // the exchange-rate effect, which leaves operating for its own line.
  const cashRevaluation = await queryMovementFromSourceOnAccounts(entityId, {
    startDate,
    endDate,
    accountIds: cashAccountIds,
    sourceType: FX_REVALUATION_SOURCE,
  });

  // MNE-001-1172 · the books are read only when an interest account moved.
  const interestByNifB2 = movimientos.some((m) => interestOf(m) !== undefined) && (await keepsNifBooks(entityId));

  const flujo = construirIndirecto(movimientos, scale, cashRevaluation, disposals, interestByNifB2);
  const closing = await avisoDeCierreEnRango(
    entityId,
    { sinceDate: startDate, untilDate: endDate },
    // Always left out here, so the note says so under every answer of the key.
    'cash-flow'
  );
  // Read only when there is a close in the range, which is one month a year.
  const closingCash = closing
    ? await queryClosingMovement(entityId, { startDate, endDate, accountIds: cashAccountIds })
    : '0';
  const autoComprobacion = autoComprobar(flujo, scale, closingCash);

  // «bloquear»: el estado NO se emite si el motor no pudo clasificar todo lo
  // que se movió. Es la opción del panel para quien prefiere no tener
  // documento a tener uno que no ata. Se comprueba con lo que este motor sabe
  // por sí solo —las cuentas sin sección—, no con una segunda lectura del
  // efectivo: el contraste contra el mayor lo hace `cash-flow-reconcile`, y
  // duplicarlo aquí daría dos respuestas a la misma pregunta.
  //
  // LA CONDICIÓN ES `all_classified`, NO `ties`, y ésa era la falla: el guardia
  // preguntaba por la SUMA de las cuentas sin sección, así que dos cuentas
  // importadas de +5 000 y −5 000 la dejaban en cero y la política que el
  // despacho puso en «bloquear» emitía el documento. Una política que no hace
  // lo que dice es peor que no tenerla: quien la eligió cree que hay un
  // guardia. Preguntar por `ties` además hacía redundante este guardia —el
  // neto contra el mayor ya lo contrasta `cashflow generate` con
  // `movimientoRealDeEfectivo`—; lo que sólo este motor sabe, y por lo que
  // existe el guardia, es qué cuentas se quedaron sin sección.
  if (!autoComprobacion.all_classified && policies.sinClasificar === 'bloquear') {
    const culpables = autoComprobacion.candidates
      .map((c) => `${c.code} ${c.name} (${c.amount})`)
      .join('; ');
    // El daño se nombra como es en cada caso. Con importes que se compensan
    // el neto SÍ ata, y decir «no puede cuadrar» sería inventar un descuadre
    // que el banco desmentiría en dos minutos; lo que está roto son las tres
    // secciones. Con importes que no se compensan, el hueco llega al neto.
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.cash_flow.unclassified_blocked',
      params: {
        count: String(autoComprobacion.candidates.length),
        offset: new Decimal(autoComprobacion.unclassified_total).isZero() ? 'yes' : 'no',
        difference: autoComprobacion.unclassified_total,
        accounts: culpables || '—',
      },
    });
  }

  return {
    entity_id: entityId,
    start_date: startDate,
    end_date: endDate,
    method: 'indirect',
    policies,
    ...flujo,
    non_cash_transactions: operaciones,
    cash_accounts: cuentas.map(({ id, code, name }) => ({ id, code, name })),
    cash_basis: basisOf(panel, cuentas),
    // «silencio» publica el neto calculado sin contrastarlo. Se omite la
    // auto-comprobación entera en vez de publicarla con el hueco escondido:
    // un cero que no se calculó es peor que un dato ausente.
    ...(policies.descuadre === 'silencio' ? {} : { self_check: autoComprobacion }),
    ...(closing ? { closing } : {}),
  };
}
