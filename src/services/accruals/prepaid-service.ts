import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import Decimal from 'decimal.js';
import { query, currentTenant, withTransaction } from '../../database/connection.js';
import { getPolicy } from '../policy/policy-service.js';
import {
  heldByEndSql, holdsMonthSql, lastOfChainSql, ledgerHoldsEntrySql, monthIdSql, type SettledLater,
} from '../accounting/periodo-de-corrida.js';
import { canonicalCfdiUuid } from '../../utils/cfdi-uuid.js';
import { ValidationError, textIn, type KeyedText } from '../../utils/errors.js';
import {
  CONVENCIONES_AMORTIZACION,
  SMALLEST_POSTABLE,
  amountToPost,
  calcularAmortizacion,
  esConvencionDeAmortizacion,
  type AmortizationResult,
  type ConvencionAmortizacion,
} from './amortization-math.js';
import { indiceDeCalendario, primerDiaDelMes } from '../assets/depreciation-math.js';
import { SCHEDULE_CANCELLATION_PRODUCER, cancellationReference } from './schedule-cancellation-link.js';
import {
  queryAccountBalance,
  queryAccumulatedBalances,
  queryEntryMovementsOnAccount,
  sharedDayOfAnotherPeriod,
} from '../reporting/report-service.js';

// ============================================================
// EL ALTA DEL PAGO ANTICIPADO, Y EL HUECO QUE YA EXISTE (D1a)
//
// Este archivo hace TRES cosas y ninguna de ellas es postear el cargo a la
// 1160. Conviene decirlo primero porque es la decisión de diseño que explica
// todo lo demás:
//
//   **ESTE MÓDULO NUNCA CARGA LA 1160. SIEMPRE ADOPTA UN SALDO QUE YA ESTÁ EN
//   EL MAYOR.**
//
// El cargo lo hace el camino del CFDI —el clasificador manda el importe al rol
// `gasto_anticipado`, que es la 1160— o un asiento manual. Ese camino LLEVA
// AÑOS VIVO y no tenía contrapartida: la opción «Prepaid expenses (accrued
// month by month)» existe en `cfdi-decisions.ts:121-142` desde antes que este
// tramo, citando el postulado de devengación. Si el alta del calendario volviera a postear el
// cargo, un anticipo dado de alta sobre una factura ya contabilizada cargaría
// la 1160 DOS VECES. Adoptar es la única operación que compone bien con lo
// que ya corre.
//
// De ahí las tres:
//   1. `registrarPagoAnticipado` — da de alta el calendario sobre un saldo ya
//      posteado, con el umbral y la convención del panel.
//   2. `huecoDeAnticipados` — mide lo que NO tiene calendario: la deuda
//      heredada, con su tamaño y con los asientos que la componen.
//   3. `revisionDeAmortizacionAlCierre` — la casilla del cierre: qué
//      calendarios no se han corrido en el periodo que se va a cerrar, y si
//      eso avisa o bloquea.
//
// LAS TRES POLÍTICAS QUE SE LEEN AQUÍ, con su clave literal:
//   · `amortizacion_anticipados_convencion` — en el alta, y se CONGELA.
//   · `umbral_anticipado_mxn` — en el alta, para no partir en doce una
//     suscripción de 900 pesos.
//   · `amortizacion_faltante_al_cierre` — en la revisión del cierre.
// ============================================================

/**
 * MNE-001-299 (#111, migration 347). The register holds both sides of a
 * calendar: an asset (1160) amortized to expense, and a contract liability
 * (2158) recognized to revenue (NIF D-1). Same window, same arithmetic, same
 * guards; the kind decides the roles, the panel key and the entry's direction.
 */
export type PrepaidKind = 'prepaid_expense' | 'deferred_revenue';

export interface PrepaidExpenseRow {
  id: string;
  kind: PrepaidKind;
  entity_id: string;
  description: string;
  vendor_name: string | null;
  reference: string | null;
  total_amount: string;
  coverage_start_date: Date;
  coverage_end_date: Date;
  prepaid_account_id: string;
  expense_account_id: string;
  /**
   * VARCHAR con CHECK en la base, `string` aquí a propósito. Declararlo como
   * la unión sería afirmar que Postgres no puede devolver otra cosa, y
   * entonces la comprobación que la corrida hace antes de calcular quedaría
   * como rama muerta — justo la comprobación que existe para el día en que
   * alguien escriba la fila por SQL a mano.
   */
  amortization_convention: string;
  origin: 'cfdi' | 'manual' | 'saldo_preexistente';
  source_journal_entry_id: string | null;
  cfdi_uuid: string | null;
  amortized_to_date: string;
  remaining_amount: string;
  last_amortization_date: Date | null;
  status: 'active' | 'fully_amortized' | 'cancelled';
  notes: string | null;
}

const FIXED_COLUMNS = `id, entity_id, kind, description, vendor_name, reference, total_amount,
  coverage_start_date, coverage_end_date, prepaid_account_id, expense_account_id,
  amortization_convention, origin, source_journal_entry_id, cfdi_uuid, notes`;
const COLUMNAS = `${FIXED_COLUMNS}, amortized_to_date, remaining_amount, last_amortization_date, status`;

/**
 * SQL: whether what the entry of this alias posted is in the ledger. A mirror can
 * be reversed too, and that puts the entry back (MNE-001-852): it stands while
 * the chain of its reversals has an even length, none included. Looking at the
 * first mirror alone left a month put back with nobody to answer for it: its
 * schedule still asked for it and the run posted it a second time.
 * CONTRACT (MNE-001-852): the runs of prepaid, deferred revenue and benefit provisions skip such a month.
 */
export const entryStands = (entry: string): string => `${entry}.status = 'posted' AND (${entry}.reversed_by_entry_id IS NULL OR (
        WITH RECURSIVE mirrors AS (
          SELECT ${entry}.reversed_by_entry_id AS next, 0 AS depth
          UNION ALL
          SELECT m.reversed_by_entry_id, mirrors.depth + 1
            FROM mirrors JOIN journal_entries m ON m.id = mirrors.next AND m.entity_id = ${entry}.entity_id
        ) SELECT max(depth) % 2 = 0 FROM mirrors))`;

/**
 * UN RENGLÓN VALE MIENTRAS EL MAYOR LO RESPALDE. Predicado para el alias `s`.
 *
 * `is_posted` sola no basta, y esto no es teórico: el ataque adversarial de
 * D1a revirtió el asiento de una amortización y encontró CUATRO instrumentos
 * mintiendo a la vez. El renglón seguía diciendo `is_posted = true` —el CHECK
 * de la 059 aguanta, porque su `journal_entry_id` sigue apuntando a un asiento
 * que existe— pero ese asiento ya tenía espejo: el gasto había salido del
 * resultado y los 9.000 habían vuelto enteros a la 1160. Con el renglón
 * contando igual,
 *
 *   · la ficha afirmaba 3.100 devengados que el mayor no tenía,
 *   · `respaldoDisponible` ofrecía esos 3.100 como saldo libre, e invitaba a
 *     adoptar DOS VECES el mismo cargo,
 *   · la casilla del cierre daba enero por corrido, y
 *   · el freno de doble corrida impedía volver a correrlo: el gasto de enero
 *     no volvía al resultado NUNCA.
 *
 * La reversa es la única corrección que el mayor admite (041). Un módulo que
 * la ignora convierte «corregir» en «perder el gasto para siempre».
 *
 * Se comprueba el espejo Y el estado: un asiento anulado por la vía de
 * `voidJournalEntryInTx` sin llegar a postear queda 'void', y tampoco respalda
 * nada. A mirror reversed in its turn gives the row back (`entryStands`).
 */
export const RENGLON_VIGENTE = `s.is_posted = true AND EXISTS (
        SELECT 1 FROM journal_entries je_v
         WHERE je_v.id = s.journal_entry_id
           AND ${entryStands('je_v')}
      )`;

/** Lo devengado de un anticipo SEGÚN EL MAYOR: la suma de sus renglones vigentes. */
export const DEVENGADO_VIGENTE = `COALESCE((
        SELECT SUM(s.amortization_amount)
          FROM prepaid_amortization_schedules s
         WHERE s.prepaid_expense_id = pe.id
           AND s.entity_id = pe.entity_id
           AND ${RENGLON_VIGENTE}
      ), 0)`;

/**
 * MEDIANOCHE LOCAL, NUNCA UTC.
 *
 * `new Date('2026-12-01T00:00:00Z')` es medianoche UTC, que en México es el 30
 * de noviembre a las 18:00: la cobertura arrancaría un mes antes y el
 * calendario entero se correría un renglón. Mismo criterio y mismo motivo que
 * `medianocheLocal` en depreciation.ts:77-88; se repite aquí en vez de
 * importarse porque aquél vive en el módulo que habla con el mayor de los
 * activos y arrastrarlo entero por una conversión de fecha ataría este tramo
 * al de depreciación por el sitio equivocado.
 */
export function medianocheLocal(valor: Date | string): Date {
  if (typeof valor === 'string') return new Date(`${valor.slice(0, 10)}T00:00:00`);
  return new Date(valor.getFullYear(), valor.getMonth(), valor.getDate());
}

export async function inquilinoDeLaEntidad(entityId: string): Promise<string> {
  const delContexto = currentTenant();
  if (delContexto) return delContexto;
  const r = await query<{ tenant_id: string }>(
    'SELECT tenant_id FROM legal_entities WHERE id = $1',
    [entityId]
  );
  const tenantId = r.rows[0]?.tenant_id;
  if (!tenantId) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.prepaid.tenant_unknown', params: { entityId } });
  }
  return tenantId;
}

// ---- Las cuentas, por ROL y acotadas por entidad -------------------------

/** The balance-sheet role and the income-statement role of each kind. */
export const ROLES_OF_KIND: Readonly<Record<PrepaidKind, readonly [string, string]>> = {
  prepaid_expense: ['gasto_anticipado', 'gasto'],
  deferred_revenue: ['ingreso_cobrado_por_anticipado', 'ingreso'],
};

/** The panel key that cuts a deferred revenue's calendar (§3 of the plan of MNE-001-299). */
export const DEFERRED_REVENUE_CONVENTION_KEY = 'deferred_revenue_recognition_convention';

/** The panel key that cuts each kind's calendar. */
export const CONVENTION_KEY_OF_KIND: Readonly<Record<PrepaidKind, string>> = {
  prepaid_expense: 'amortizacion_anticipados_convencion',
  deferred_revenue: DEFERRED_REVENUE_CONVENTION_KEY,
};

export interface CuentasDelAnticipo {
  prepaidAccountId: string;
  expenseAccountId: string;
}

/**
 * El par de cuentas del devengo, resuelto por ROL.
 *
 * `gasto_anticipado` → 1160 y `gasto` → 6100 en el mapa sembrado
 * (account-roles-seed.ts:250 y :243). Se resuelven en el ALTA y se congelan en
 * la cabecera: el mapa de roles se puede reasignar, y un anticipo que empezó
 * devengándose contra una cuenta y termina contra otra parte el gasto en dos
 * sin que nada lo diga.
 *
 * EL ROL DE GASTO ES GENÉRICO, Y HAY QUE DECIRLO. `gasto` apunta a la 6100
 * «Gastos Generales» para todo: un seguro, una renta anticipada y una licencia
 * de software acaban en la misma cuenta. Contablemente no es incorrecto, pero
 * tampoco es lo que un despacho quiere ver en el estado de resultados, y el
 * catálogo de roles NO TIENE hoy un rol de gasto por naturaleza (`seguros`,
 * `rentas`, `suscripciones`). No se inventa aquí —el mapa de roles es de otro
 * frente—: se acepta la cuenta que el llamador pase, y si no pasa ninguna se
 * cae al rol genérico. Queda anotado como hueco en el informe de este tramo.
 */
export async function cuentasDelAnticipo(
  entityId: string,
  override?: Partial<CuentasDelAnticipo>,
  client?: pg.PoolClient,
  kind: PrepaidKind = 'prepaid_expense'
): Promise<CuentasDelAnticipo> {
  const ejecutar = client
    ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => client.query<T>(sql, params)
    : query;

  // El alcance por entidad DENTRO del SQL, no por un id que venía de una
  // consulta anterior: van cuatro fugas cerradas en este proyecto por eso.
  const [balanceRole, resultRole] = ROLES_OF_KIND[kind];
  const r = await ejecutar<{ role: string; account_id: string }>(
    `SELECT role, account_id FROM account_roles
      WHERE entity_id = $1 AND role = ANY($2::text[]) AND qualifier IS NULL`,
    [entityId, [balanceRole, resultRole]]
  );
  const mapa = new Map(r.rows.map((f) => [f.role, f.account_id]));

  if (kind === 'deferred_revenue') {
    const balance = override?.prepaidAccountId ?? mapa.get(balanceRole);
    const result = override?.expenseAccountId ?? mapa.get(resultRole);
    const missing = !balance ? balanceRole : !result ? resultRole : null;
    if (missing) {
      throw new ValidationError(
        `No account is mapped to the role "${missing}" in this entity, so a deferred-revenue schedule has ` +
          'nothing to run. Seed the roles with: mnemosine init --section identity'
      );
    }
    if (balance === result) {
      throw new ValidationError(
        `The roles "${balanceRole}" and "${resultRole}" point to the same account: the recognition entry would ` +
          'debit and credit itself and move nothing.'
      );
    }
    return { prepaidAccountId: balance as string, expenseAccountId: result as string };
  }

  const prepaidAccountId = override?.prepaidAccountId ?? mapa.get('gasto_anticipado');
  const expenseAccountId = override?.expenseAccountId ?? mapa.get('gasto');

  if (!prepaidAccountId) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.prepaid.role_prepaid_unmapped' });
  }
  if (!expenseAccountId) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.prepaid.role_expense_unmapped' });
  }
  if (prepaidAccountId === expenseAccountId) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.prepaid.roles_same_account' });
  }
  return { prepaidAccountId, expenseAccountId };
}

// ---- Los criterios del panel --------------------------------------------

export interface CriteriosDeAnticipo {
  convencion: ConvencionAmortizacion;
  convencionDefinida: boolean;
  umbral: string;
  umbralDefinido: boolean;
  /**
   * The currency of the threshold: the legal currency of the entity's fiscal
   * jurisdiction (MNE-001-325 part 2b), USD for a United States entity.
   */
  thresholdCurrency: 'MXN' | 'USD';
}

/**
 * LAS DOS DECISIONES QUE ESTE CÓDIGO NO TOMA, leídas del panel.
 *
 * Si el primer mes devenga entero o sólo los días que cubre, y desde qué
 * importe vale la pena partir un gasto en doce, son criterio del despacho: las
 * dos respuestas son defendibles y postean importes distintos todos los meses.
 *
 * Un valor fuera del vocabulario DETIENE el alta en vez de caer al defecto: un
 * `amortizacion_anticipados_convencion` mal tecleado elegiría en silencio el
 * otro recorte del calendario, y el silencio es lo que hace que un importe
 * equivocado se descubra un año después. Mismo criterio que
 * `criteriosDeLaCorrida` en depreciation.ts:166-196.
 */
export async function criteriosDeAnticipo(
  tenantId: string,
  entityId: string,
  kind: PrepaidKind = 'prepaid_expense'
): Promise<CriteriosDeAnticipo> {
  if (kind === 'deferred_revenue') {
    // No threshold: the prepaid threshold key is the materiality line for
    // spreading an expense, and NIF D-1 has no amount below which an
    // obligation not yet rendered is revenue.
    const key = DEFERRED_REVENUE_CONVENTION_KEY;
    const c = await getPolicy({ tenantId, entityId }, DEFERRED_REVENUE_CONVENTION_KEY);
    if (!esConvencionDeAmortizacion(c.value)) {
      // The key spells out the two commands of changePolicyHint (policy-hint.ts).
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.prepaid.deferred_convention_unknown',
        params: { policy: key, value: c.value, known: CONVENCIONES_AMORTIZACION.join(', ') },
      });
    }
    return { convencion: c.value, convencionDefinida: c.defined, umbral: '0.0000', umbralDefinido: false, thresholdCurrency: 'MXN' };
  }
  const convencion = await getPolicy({ tenantId, entityId }, 'amortizacion_anticipados_convencion');
  const umbral = await getPolicy({ tenantId, entityId }, 'umbral_anticipado_mxn');

  if (!esConvencionDeAmortizacion(convencion.value)) {
    // The key spells out the two commands of changePolicyHint (policy-hint.ts).
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.prepaid.policy_convention_unknown',
      params: { value: convencion.value, known: CONVENCIONES_AMORTIZACION.join(', ') },
    });
  }

  // El umbral se valida como NÚMERO y se guarda como string: es dinero.
  let umbralDecimal: Decimal;
  try {
    umbralDecimal = new Decimal(umbral.value);
  } catch {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.prepaid.policy_threshold_not_amount',
      params: { value: umbral.value },
    });
  }
  if (!umbralDecimal.isFinite() || umbralDecimal.isNegative()) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.prepaid.policy_threshold_negative',
      params: { value: umbral.value },
    });
  }

  return {
    convencion: convencion.value,
    convencionDefinida: convencion.defined,
    umbral: umbralDecimal.toFixed(4),
    umbralDefinido: umbral.defined,
    thresholdCurrency: umbral.currency ?? 'MXN',
  };
}

// ---- El alta ------------------------------------------------------------

export interface AltaDeAnticipo {
  entityId: string;
  /** Prepaid expense by default; `deferred_revenue` adopts a credit on the contract liability (MNE-001-299). */
  kind?: PrepaidKind;
  descripcion: string;
  importe: string;
  inicio: Date | string;
  fin: Date | string;
  origen: 'cfdi' | 'manual' | 'saldo_preexistente';
  createdBy: string;
  proveedor?: string;
  referencia?: string;
  cfdiUuid?: string;
  /** El asiento que cargó la 1160. OBLIGATORIO cuando el origen es 'cfdi'. */
  sourceJournalEntryId?: string;
  cuentas?: Partial<CuentasDelAnticipo>;
  notas?: string;
  /**
   * Da de alta el calendario aunque el importe quede por debajo del umbral del
   * panel. Es una decisión humana explícita, y por eso queda escrita en las
   * notas de la fila en vez de pasar en silencio.
   */
  forzarBajoUmbral?: boolean;
}

export interface AnticipoRegistrado {
  anticipo: PrepaidExpenseRow;
  calendario: AmortizationResult[];
  criterios: CriteriosDeAnticipo;
  /** By key: the surface that shows them renders them in the reader's language. */
  avisos: KeyedText[];
}

/**
 * DA DE ALTA EL CALENDARIO DE UN SALDO QUE YA ESTÁ EN LA 1160.
 *
 * Las dos guardas que trae, y por qué cada una:
 *
 * 1. EL UMBRAL (`umbral_anticipado_mxn`). Materialidad, NIF A-4: una
 *    suscripción de 900 pesos partida en doce asientos de 75 cuesta más en
 *    teneduría que la precisión que compra. Por debajo del umbral el alta se
 *    DETIENE con el motivo, y se puede forzar — pero forzar deja rastro.
 *
 * 2. EL RESPALDO EN LA CUENTA. Es la guarda importante y es propia de adoptar:
 *    nada impide dar de alta dos calendarios sobre el MISMO cargo a la 1160, y
 *    entonces el motor abonaría la cuenta dos veces y la dejaría en negativo
 *    —un activo con saldo acreedor, que el balance sigue cuadrando—. Se
 *    comprueba contra el saldo POSTEADO de la cuenta, no contra el asiento de
 *    origen, porque un asiento puede traer dos pólizas y un saldo puede venir
 *    de varios asientos: lo que no puede pasar es que la suma de lo que queda
 *    por devengar supere lo que hay.
 */
export async function registrarPagoAnticipado(alta: AltaDeAnticipo): Promise<AnticipoRegistrado> {
  const inicio = medianocheLocal(alta.inicio);
  const fin = medianocheLocal(alta.fin);
  const importe = new Decimal(alta.importe);
  const avisos: KeyedText[] = [];
  const kind: PrepaidKind = alta.kind ?? 'prepaid_expense';

  if (alta.origen === 'cfdi' && !alta.sourceJournalEntryId) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.prepaid.cfdi_needs_entry' });
  }

  const tenantId = await inquilinoDeLaEntidad(alta.entityId);
  const criterios = await criteriosDeAnticipo(tenantId, alta.entityId, kind);

  // 1 · EL UMBRAL.
  const umbral = new Decimal(criterios.umbral);
  const bajoUmbral = importe.lessThan(umbral);
  if (bajoUmbral && !alta.forzarBajoUmbral) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.prepaid.below_threshold',
      params: {
        amount: importe.toFixed(2),
        threshold: umbral.toFixed(2),
        currency: criterios.thresholdCurrency,
        answered: criterios.umbralDefinido ? 'yes' : 'no',
      },
    });
  }
  if (bajoUmbral) {
    avisos.push({
      key: 'ap.prepaid.create.forced_below_threshold',
      params: { threshold: umbral.toFixed(2), currency: criterios.thresholdCurrency },
    });
  }

  // El calendario se calcula ANTES de escribir: si la aritmética rechaza la
  // ventana o el importe, no queda una cabecera huérfana que nadie devengará.
  const calendario = calcularAmortizacion({
    importe: importe.toFixed(4),
    inicio,
    fin,
    convencion: criterios.convencion,
  });

  const cuentas = await cuentasDelAnticipo(alta.entityId, alta.cuentas, undefined, kind);
  // Stored text keeps the language it was written in, whoever reads it later: Spanish.
  const notas = [alta.notas, ...avisos.map((a) => textIn(a, 'es'))].filter(Boolean).join(' · ') || null;

  // 2 · EL RESPALDO EN LA CUENTA, MEDIDO Y CONSUMIDO EN LA MISMA TRANSACCIÓN.
  //
  // La comprobación y el INSERT corrían en dos conexiones distintas, y entre
  // una y otro no había nada. El ataque de D1a lanzó dos altas del mismo
  // importe sobre el mismo cargo con `Promise.all` y LAS DOS PASARON: los dos
  // `SELECT` vieron los 24.000 libres antes de que ninguno escribiera. Con dos
  // calendarios de 24.000 sobre un cargo de 24.000, la corrida abona 48.000 y
  // deja la 1160 en −24.000 — un activo con saldo acreedor, y el balance
  // cuadrando todos los meses, que es la forma exacta del defecto que este
  // tramo vino a cerrar.
  //
  // EL CANDADO ES LA FILA DE LA CUENTA. No hay una fila «saldo de la 1160» que
  // bloquear —el saldo es una suma sobre el mayor—, así que se toma como
  // testigo la única fila que identifica ese saldo: la cuenta. Serializa las
  // altas que compiten por la MISMA cuenta de la MISMA entidad y no molesta a
  // ninguna otra; y `accounts` no se escribe en el camino de posteo (sólo la
  // mantiene el servicio de catálogo), así que el candado no se cruza con el
  // mayor. El `entity_id` va dentro del SQL: con la cuenta de la entidad
  // hermana no hay fila que bloquear y el alta se detiene aquí, antes de que
  // la foránea compuesta tenga que decirlo.
  const anticipo = await withTransaction(async (client) => {
    const cuenta = await client.query(
      'SELECT id FROM accounts WHERE id = $1 AND entity_id = $2 FOR UPDATE',
      [cuentas.prepaidAccountId, alta.entityId]
    );
    if (cuenta.rowCount !== 1) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.prepaid.account_outside_entity',
        params: { account: cuentas.prepaidAccountId, entityId: alta.entityId },
      });
    }

    const respaldo = await respaldoDisponible(alta.entityId, cuentas.prepaidAccountId, client, kind);
    if (importe.greaterThan(respaldo.disponible) && kind === 'deferred_revenue') {
      throw new ValidationError(
        `No posted credit backs this schedule. The contract liability holds ` +
          `${new Decimal(respaldo.saldoPosteado).toFixed(2)} in the ledger, of which ` +
          `${new Decimal(respaldo.yaAdoptado).toFixed(2)} already has a schedule: ` +
          `${new Decimal(respaldo.disponible).toFixed(2)} is left and this schedule asks for ${importe.toFixed(2)}. ` +
          'Post the invoice or the reclassification to the liability first.'
      );
    }
    if (importe.greaterThan(respaldo.disponible)) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.prepaid.not_backed',
        params: {
          posted: new Decimal(respaldo.saldoPosteado).toFixed(2),
          scheduled: new Decimal(respaldo.yaAdoptado).toFixed(2),
          left: new Decimal(respaldo.disponible).toFixed(2),
          asked: importe.toFixed(2),
        },
      });
    }

    const insercion = await client.query<PrepaidExpenseRow>(
      `INSERT INTO prepaid_expenses (
         id, entity_id, description, vendor_name, reference, total_amount,
         coverage_start_date, coverage_end_date, prepaid_account_id, expense_account_id,
         amortization_convention, origin, source_journal_entry_id, cfdi_uuid, notes, created_by, kind
       )
       SELECT $1, e.id, $3, $4, $5, $6, $7::date, $8::date, $9, $10, $11, $12, $13, $14, $15, $16, $17
         FROM legal_entities e
        WHERE e.id = $2
       RETURNING ${COLUMNAS}`,
      [
        uuidv4(),
        alta.entityId,
        alta.descripcion,
        alta.proveedor ?? null,
        alta.referencia ?? null,
        importe.toFixed(4),
        inicio,
        fin,
        cuentas.prepaidAccountId,
        cuentas.expenseAccountId,
        criterios.convencion,
        alta.origen,
        alta.sourceJournalEntryId ?? null,
        alta.cfdiUuid ? canonicalCfdiUuid(alta.cfdiUuid) : null,
        notas,
        alta.createdBy,
        kind,
      ]
    );
    const fila = insercion.rows[0];
    if (!fila) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.prepaid.entity_outside_tenant',
        params: { entityId: alta.entityId },
      });
    }
    return fila;
  });

  return { anticipo, calendario, criterios, avisos };
}

// ---- La deuda heredada: lo que ya está en la 1160 sin calendario --------

export interface RespaldoDeLaCuenta {
  /** Saldo deudor POSTEADO de la cuenta de anticipos, de todos los tiempos. */
  saldoPosteado: string;
  /** Lo que los calendarios vivos todavía tienen que devengar. */
  yaAdoptado: string;
  /** Saldo sin calendario: el hueco. */
  disponible: string;
}

/**
 * Cuánto del saldo de la 1160 NO tiene todavía quién lo devengue.
 *
 * Se pregunta al MAYOR y no a `account_balances`: la tabla de saldos se
 * refresca desde el posteo (042) y es un derivado, mientras que la suma de
 * líneas de asientos posteados es el hecho. Es el mismo criterio con el que
 * F06a rehizo la ficha del activo — la tarjeta se arma de lo posteado.
 *
 * Todo acotado por entidad DENTRO del SQL, en las dos mitades.
 */
export async function respaldoDisponible(
  entityId: string,
  prepaidAccountId: string,
  client?: pg.PoolClient,
  kind: PrepaidKind = 'prepaid_expense'
): Promise<RespaldoDeLaCuenta> {
  const ejecutar = client
    ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => client.query<T>(sql, params)
    : query;
  // The posted balance comes from the report layer (T14 · #101), on the
  // caller's connection so it is read under the caller's FOR UPDATE.
  // Debit-positive: a contract liability backs a schedule with its CREDIT.
  const debitPositive = await queryAccountBalance(entityId, prepaidAccountId, client);
  const postedBalance = kind === 'deferred_revenue' ? debitPositive.negated() : debitPositive;
  const r = await ejecutar<{ adoptado: string }>(
    // LAS DOS MITADES SE MIDEN CONTRA EL MAYOR, no una contra el mayor y otra
    // contra una columna guardada.
    //
    // `yaAdoptado` era `SUM(pe.remaining_amount)`, y `remaining_amount` se
    // deriva de `amortized_to_date`, que sólo se reescribe cuando la corrida
    // toca ese anticipo. Revertir un asiento devuelve el importe a la 1160 en
    // el acto —el numerador sube— pero deja la columna donde estaba: la resta
    // inventaba un hueco que no existe y ofrecía adoptar otra vez un cargo que
    // ya tiene calendario. Aquí lo pendiente de devengar se calcula igual que
    // el saldo: preguntándole al mayor.
    `SELECT
       COALESCE((
         SELECT SUM(pe.total_amount - ${DEVENGADO_VIGENTE})
           FROM prepaid_expenses pe
          WHERE pe.entity_id = $1
            AND pe.prepaid_account_id = $2
            AND pe.kind = $3
            AND pe.status <> 'cancelled'
       ), 0)::text AS adoptado`,
    [entityId, prepaidAccountId, kind]
  );
  const adoptado = new Decimal(r.rows[0]?.adoptado ?? '0');
  return {
    saldoPosteado: postedBalance.toFixed(4),
    yaAdoptado: adoptado.toFixed(4),
    disponible: postedBalance.minus(adoptado).toFixed(4),
  };
}

export interface AsientoSinCalendario {
  journal_entry_id: string;
  entry_number: string;
  entry_date: Date;
  description: string | null;
  cargo: string;
}

export interface HuecoDeAnticipados {
  prepaidAccountId: string;
  saldoPosteado: string;
  yaAdoptado: string;
  /** Lo que nadie va a devengar nunca si esto se queda como está. */
  hueco: string;
  hayHueco: boolean;
  /** Los asientos que cargaron la 1160 y que ningún calendario reclama. */
  asientos: AsientoSinCalendario[];
}

/**
 * EL HUECO: dinero en la 1160 que ningún calendario va a sacar de ahí.
 *
 * Existe porque el camino de ESCRITURA llevaba años vivo sin el de lectura.
 * Cualquiera que haya contestado «Prepaid expenses» a la decisión
 * `gasto_vs_anticipado` del clasificador tiene un importe parado en un activo
 * del que nada lo iba a mover: el gasto no llegó nunca al resultado y el
 * balance cuadró todos los meses.
 *
 * Esta función lo MIDE y lo DESGLOSA por asiento, que es lo que hace falta
 * para repararlo: cada asiento de la lista se adopta con
 * `registrarPagoAnticipado({ origen: 'saldo_preexistente', ... })` diciendo la
 * ventana de cobertura que el documento tenga. No se adopta automáticamente
 * —la ventana no está en ninguna parte del sistema: vive en la póliza de
 * seguro, no en el CFDI— y adivinarla sería inventar la fecha en la que el
 * gasto entra al resultado.
 */
export async function huecoDeAnticipados(
  entityId: string,
  prepaidAccountIdOverride?: string
): Promise<HuecoDeAnticipados> {
  const prepaidAccountId =
    prepaidAccountIdOverride ?? (await cuentasDelAnticipo(entityId)).prepaidAccountId;

  const respaldo = await respaldoDisponible(entityId, prepaidAccountId);

  // The entries that debited the account and that NO schedule claims. The
  // claims are read scoped to the entity: a prepaid of another entity cannot
  // "explain" a debit of this one. The per-entry movement itself comes from
  // the report layer (T14 · #101), not from a copy of its SQL.
  // Only the claimed entries that touch THIS account: every non-cancelled
  // schedule of the entity's life (completed ones included) would grow the
  // list without bound, and an entry with no line here cannot be excluded
  // from this account's movements anyway.
  const claimed = await query<{ id: string }>(
    `SELECT DISTINCT pe.source_journal_entry_id AS id
       FROM prepaid_expenses pe
       JOIN journal_entry_lines jel
         ON jel.journal_entry_id = pe.source_journal_entry_id
        AND jel.account_id = $2
      WHERE pe.entity_id = $1
        AND pe.status <> 'cancelled'`,
    [entityId, prepaidAccountId]
  );
  const movements = await queryEntryMovementsOnAccount(entityId, prepaidAccountId, {
    excludeEntryIds: claimed.rows.map((c) => c.id),
    netDebitsOnly: true,
    order: 'oldest',
  });

  const hueco = new Decimal(respaldo.disponible);
  return {
    prepaidAccountId,
    saldoPosteado: respaldo.saldoPosteado,
    yaAdoptado: respaldo.yaAdoptado,
    hueco: hueco.toFixed(4),
    hayHueco: hueco.greaterThan(0),
    asientos: movements.map((m) => ({
      journal_entry_id: m.journal_entry_id,
      entry_number: m.entry_number,
      entry_date: m.entry_date,
      description: m.description,
      cargo: m.amount,
    })),
  };
}

// ---- La casilla del cierre ----------------------------------------------

export interface AnticipoSinCorrer {
  id: string;
  description: string;
  remaining_amount: string;
}

export interface RevisionDeCierre {
  periodo: string;
  /** 'avisar' | 'bloquear', tal como lo dice el panel. */
  reaccion: string;
  reaccionDefinida: boolean;
  pendientes: AnticipoSinCorrer[];
  /** Of the month too, but its share of it is under a cent: no entry posts it, so the month does not owe it (MNE-001-1433). */
  nothingToPost: AnticipoSinCorrer[];
  /** What a later date settled (MNE-001-1433). A `reversed` one is in `pendientes` too: the run may post it, the box does not ask for it. */
  settledLater: Array<AnticipoSinCorrer & SettledLater>;
  /** true = el cierre no debe continuar hasta correr la amortización. */
  bloquea: boolean;
  /** By key for the prepaid expenses: whoever shows it renders it in the reader's language (`textIn`). */
  mensaje: string | KeyedText | null;
}

/**
 * MNE-001-1433 · Whether the month takes an entry of this schedule: its row of the
 * calendar, never more than is left, in whole cents, as the run posts it. 0.01 over
 * three months posts nothing in the first two. A stored convention nobody knows
 * stays owed: the run stops on it and says so.
 */
function postsInMonth(
  s: Pick<PrepaidExpenseRow, 'total_amount' | 'remaining_amount' | 'coverage_start_date' | 'coverage_end_date' | 'amortization_convention'>,
  monthStart: Date
): boolean {
  if (!esConvencionDeAmortizacion(s.amortization_convention)) return true;
  const start = medianocheLocal(s.coverage_start_date);
  const calendar = calcularAmortizacion({
    importe: s.total_amount, inicio: start, fin: medianocheLocal(s.coverage_end_date), convencion: s.amortization_convention,
  });
  const row = calendar[indiceDeCalendario(primerDiaDelMes(start), monthStart)];
  return row !== undefined && !amountToPost(row.amortization_amount, s.remaining_amount).isZero();
}

/**
 * LA CASILLA DEL CIERRE: qué calendarios no se corrieron en este periodo.
 *
 * Un calendario sin correr significa que el gasto de ese mes NO ESTÁ y que el
 * activo está sobrevaluado por el mismo importe — la forma exacta del defecto
 * que este tramo vino a cerrar, sólo que un mes cada vez. Si eso avisa o
 * detiene el cierre lo dice el despacho en `amortizacion_faltante_al_cierre`,
 * y el defecto declarado es 'avisar' porque es lo que ya contesta la casilla
 * hermana de la depreciación: dos situaciones idénticas donde una bloquea y la
 * otra avisa no enseñan nada a nadie.
 *
 * Devuelve el veredicto en vez de lanzarlo: quien cierra el periodo es otro
 * módulo y le toca a él decidir cómo lo presenta. Aquí sólo se responde qué
 * falta y qué dijo el panel.
 *
 * MNE-001-1433 · The year-end adjustment period asks about its month: December's
 * row is what is owed, and `prepaid run` refuses period 13. A row booked in
 * period 13 before that refusal already holds the month, so either counts.
 *
 * MNE-001-1433 · TWO QUESTIONS, TWO LEDGERS. What the run may post is asked of
 * the ledger as it stands (`pendientes`). What the month owes is asked of its own
 * ledger, at its end: a recognition put back in July, or a schedule cancelled
 * then, leaves June without it for good, and today's chain says nothing is
 * missing. Those go in `settledLater`, and the box counts them without asking
 * for a run: the amount is already in a later date.
 */
export async function revisionDeAmortizacionAlCierre(
  entityId: string,
  fiscalPeriodId: string,
  kind: PrepaidKind = 'prepaid_expense'
): Promise<RevisionDeCierre> {
  const tenantId = await inquilinoDeLaEntidad(entityId);
  const politica = await getPolicy({ tenantId, entityId }, 'amortizacion_faltante_al_cierre');

  const periodo = await query<{ id: string; period_name: string; start_date: Date; end_date: Date }>(
    `SELECT owes.id, owes.period_name, owes.start_date, owes.end_date
       FROM fiscal_periods fp
       JOIN fiscal_periods owes ON owes.id = COALESCE(${monthIdSql('fp')}, fp.id) AND owes.entity_id = fp.entity_id
      WHERE fp.id = $1 AND fp.entity_id = $2`,
    [fiscalPeriodId, entityId]
  );
  const p = periodo.rows[0];
  if (!p) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.prepaid.period_outside_entity',
      params: { period: fiscalPeriodId },
    });
  }

  // Un anticipo cuenta como pendiente si su cobertura TOCA el periodo y no
  // tiene en él un renglón VIGENTE. Lo segundo es lo que importa; lo primero
  // evita el falso rojo del anticipo que empieza el mes que viene o que
  // terminó el año pasado.
  //
  // DOS COSAS QUE EL ATAQUE DE D1a OBLIGÓ A CORREGIR:
  //
  //   · el renglón tiene que estar VIGENTE. Con `NOT EXISTS (renglón)` a
  //     secas, revertir el asiento de enero apagaba la casilla igual: el
  //     gasto no estaba en el resultado, la 1160 lo seguía mostrando como
  //     activo, y el cierre pasaba en verde. Es exactamente lo que esta
  //     revisión existe para no dejar pasar.
  //   · el filtro no puede ser `status = 'active'`. Revertir el ÚLTIMO mes de
  //     un anticipo ya marcado `fully_amortized` lo dejaba fuera de la
  //     consulta, y ese es justo el caso en que hay un mes sin devengar.
  const r = await query<AnticipoSinCorrer & Parameters<typeof postsInMonth>[0] & { left_at_end: string } & (SettledLater | { after: null })>(
    `SELECT pe.id, pe.description, pe.total_amount, pe.coverage_start_date, pe.coverage_end_date, pe.amortization_convention,
            (pe.total_amount - ${DEVENGADO_VIGENTE})::text AS remaining_amount,
            m.left_at_end::text AS left_at_end, m.after, changed.entry, changed.entry_date
       FROM prepaid_expenses pe
      CROSS JOIN LATERAL (
        SELECT pe.status <> 'cancelled' AND pe.total_amount > ${DEVENGADO_VIGENTE} AND mo.standing IS NULL AS owes,
               pe.total_amount - mo.held_by_end AS left_at_end,
               COALESCE(mo.standing, mo.held, gone.journal_entry_id) AS source,
               CASE WHEN mo.held IS NOT NULL THEN CASE WHEN mo.standing IS NULL AND pe.status <> 'cancelled' THEN 'reversed' END
                    WHEN mo.standing IS NOT NULL THEN 'put_back'
                    WHEN gone.journal_entry_id IS NOT NULL THEN 'cancelled' END AS after
          FROM (SELECT (array_agg(s.journal_entry_id) FILTER (WHERE of_month AND ${RENGLON_VIGENTE}))[1] AS standing,
                       (array_agg(s.journal_entry_id) FILTER (WHERE of_month AND held))[1] AS held,
                       COALESCE(SUM(s.amortization_amount) FILTER (WHERE held), 0) AS held_by_end
                  FROM (SELECT s.*, ${holdsMonthSql('s.fiscal_period_id', '$4')} AS of_month,
                               s.is_posted AND ${heldByEndSql('s.journal_entry_id', 's.entity_id', '$3')} AS held
                          FROM prepaid_amortization_schedules s
                         WHERE s.prepaid_expense_id = pe.id AND s.entity_id = pe.entity_id) s) mo
          LEFT JOIN LATERAL (
            SELECT d.journal_entry_id FROM ai_drafts d
             WHERE pe.status = 'cancelled' AND d.entity_id = pe.entity_id AND d.status = 'approved'
               AND d.ai_model = '${SCHEDULE_CANCELLATION_PRODUCER}' AND d.payload->>'reference' = '${cancellationReference('')}' || pe.id::text
               AND EXISTS (SELECT 1 FROM journal_entries je WHERE je.id = d.journal_entry_id AND je.entity_id = pe.entity_id AND ${entryStands('je')})
               AND NOT ${heldByEndSql('d.journal_entry_id', 'pe.entity_id', '$3')}
             LIMIT 1) gone ON true
      ) m
       LEFT JOIN LATERAL ${lastOfChainSql('m.source', 'pe.entity_id')} changed ON m.after IS NOT NULL
      WHERE pe.entity_id = $1
        AND pe.kind = $5
        AND pe.coverage_start_date <= $3::date
        AND pe.coverage_end_date   >= $2::date
        AND (m.owes OR m.after IS NOT NULL)
      ORDER BY pe.coverage_start_date ASC`,
    [entityId, p.start_date, p.end_date, fiscalPeriodId, kind]
  );

  const monthStart = medianocheLocal(p.start_date);
  const pending: AnticipoSinCorrer[] = [];
  const nothingToPost: AnticipoSinCorrer[] = [];
  const settledLater: RevisionDeCierre['settledLater'] = [];
  for (const s of r.rows) {
    const schedule = { id: s.id, description: s.description, remaining_amount: s.remaining_amount };
    // Not run when it was cancelled: what the run of the month would have posted then.
    const posts = s.after === 'put_back' || postsInMonth(s.after === 'cancelled' ? { ...s, remaining_amount: s.left_at_end } : s, monthStart);
    if (posts && s.after) settledLater.push({ ...schedule, after: s.after, entry: s.entry, entry_date: s.entry_date });
    if (!s.after || s.after === 'reversed') (posts ? pending : nothingToPost).push(schedule);
  }
  const missing = pending.length + settledLater.filter((s) => s.after !== 'reversed').length;

  const bloquea = politica.value === 'bloquear' && missing > 0;
  const mensaje: RevisionDeCierre['mensaje'] =
    pending.length === 0
      ? null
      : kind === 'deferred_revenue'
        ? `${pending.length} deferred-revenue schedule(s) not recognized in ${p.period_name}: that month's ` +
          'revenue is still in the liability. Run `deferred-revenue run` before closing.'
        : { key: 'ap.prepaid.close.not_amortized', params: { count: pending.length, period: p.period_name } };

  return {
    periodo: p.period_name,
    reaccion: politica.value,
    reaccionDefinida: politica.defined,
    pendientes: pending,
    nothingToPost,
    settledLater,
    bloquea,
    mensaje,
  };
}

// ---- Lecturas sueltas ----------------------------------------------------

/**
 * Los anticipos vivos de una entidad. Acotado por entidad DENTRO del SQL.
 *
 * MNE-001-1433 · Alive is what the ledger still owes, not what the card says.
 * The card is a cache that only a run refreshes: with the last month reversed
 * it still reads `fully_amortized` and nothing left, so the preview of `prepaid
 * run` ended with nothing to do while the run would have posted that month.
 * The balance, the date and the state read here are the ledger's, as in
 * `anticiposPorDevengar`, and nothing is written.
 */
export async function anticiposActivos(
  entityId: string,
  kind: PrepaidKind = 'prepaid_expense'
): Promise<PrepaidExpenseRow[]> {
  const r = await query<PrepaidExpenseRow>(
    `SELECT ${FIXED_COLUMNS},
            (${DEVENGADO_VIGENTE})::numeric(19,4) AS amortized_to_date,
            (pe.total_amount - ${DEVENGADO_VIGENTE})::numeric(19,4) AS remaining_amount,
            (SELECT MAX(s.amortization_date) FROM prepaid_amortization_schedules s
              WHERE s.prepaid_expense_id = pe.id AND s.entity_id = pe.entity_id AND ${RENGLON_VIGENTE}) AS last_amortization_date,
            'active' AS status
       FROM prepaid_expenses pe
      WHERE pe.entity_id = $1 AND pe.kind = $2 AND pe.status <> 'cancelled'
        AND pe.total_amount - ${DEVENGADO_VIGENTE} >= $3::numeric
      ORDER BY pe.coverage_start_date ASC`,
    [entityId, kind, SMALLEST_POSTABLE]
  );
  return r.rows;
}

/**
 * LOS ANTICIPOS A LOS QUE EL MAYOR TODAVÍA LES DEBE GASTO. La lista de la corrida.
 *
 * No es `anticiposActivos`, y la diferencia es una reversa. La corrida se
 * gobernaba por la columna `status`, y `status` sólo cambia cuando la corrida
 * escribe: revertir el asiento del ÚLTIMO mes de un anticipo ya marcado
 * `fully_amortized` lo sacaba de la lista para siempre. El importe volvía a la
 * 1160 en el acto y nadie iba a devengarlo nunca — la promesa que este tramo
 * vino a cerrar, reabierta por la única corrección que el mayor admite.
 *
 * Aquí el criterio es el hecho, no la etiqueta: entra todo anticipo no
 * cancelado cuyo total supere lo que el mayor respalda. Un anticipo terminado
 * de verdad no entra porque la resta da cero, no porque una columna lo diga.
 */
export interface RunnableScheduleRow extends PrepaidExpenseRow {
  /** What the ledger backs as run so far (the live-rows sum), read in the same query. */
  posted_to_date: string;
  /** A live row already exists for the period being run: the double-run brake, read in the same query. */
  ran_in_period: boolean;
}

/**
 * MNE-001-299 · the run's list carries the two facts it used to ask per row
 * (the brake and the ledger's accrued-to-date): one query for the whole run.
 */
export async function anticiposPorDevengar(
  entityId: string,
  kind: PrepaidKind = 'prepaid_expense',
  fiscalPeriodId: string | null = null
): Promise<RunnableScheduleRow[]> {
  const r = await query<RunnableScheduleRow>(
    `SELECT ${COLUMNAS},
            (${DEVENGADO_VIGENTE})::text AS posted_to_date,
            EXISTS (
              SELECT 1 FROM prepaid_amortization_schedules s
               WHERE s.prepaid_expense_id = pe.id AND ${holdsMonthSql('s.fiscal_period_id', '$3')}
                 AND s.entity_id = pe.entity_id AND ${RENGLON_VIGENTE}
            ) AS ran_in_period
       FROM prepaid_expenses pe
      WHERE pe.entity_id = $1
        AND pe.kind = $2
        AND pe.status <> 'cancelled'
        AND pe.total_amount > ${DEVENGADO_VIGENTE}
      ORDER BY pe.coverage_start_date ASC`,
    [entityId, kind, fiscalPeriodId]
  );
  return r.rows;
}

export interface DeferredRevenueBacking {
  accountId: string;
  /** The liability's credit balance at the period's end, from report-service. */
  ledger: string;
  /** Σ of what its live schedules still have to recognize after that day. */
  scheduled: string;
}

/**
 * MNE-001-299 · the close sees the balance against the calendar. Per
 * liability account (the role's and every schedule's), the ledger at the
 * period's end against what the schedules recognized up to that day leaves.
 * Two queries: the schedules' remainder, and one balance read over the set.
 * Both leave out what a later period that shares the day holds: a December
 * whose entry sits in period 13 is not in December's ledger (MNE-001-1433).
 * The credit a schedule names as its origin is cut the same way: while the
 * ledger does not hold it, the schedule has nothing to back, and nothing
 * recognized before it is backed either. That recognition stays apart in the
 * box: credited in period 13 and recognized in December, December's ledger
 * holds a debit no schedule explains.
 * A recognition or a credit that was reversed is read at the same cut
 * (`ledgerHoldsEntrySql`), not as it stands today: recognized in December and
 * reversed in period 13, December's ledger still holds the recognition, so its
 * schedule left nothing there. A credit whose reversal stands is no excuse:
 * what the schedule still has to recognize goes on being compared. And a
 * schedule cancelled after the cut is alive in it: its liability is there.
 */
export async function deferredRevenueBacking(
  entityId: string,
  period: { id: string; end: string }
): Promise<DeferredRevenueBacking[]> {
  const [balanceRole] = ROLES_OF_KIND.deferred_revenue;
  const inCut = `je.entry_date <= $2::date AND NOT ${sharedDayOfAnotherPeriod('>')}`;
  /** The entry is not in the ledger of the cut, and it is no reversal of its own that keeps it out for good. */
  const notYet = (id: string): string => `(NOT ${ledgerHoldsEntrySql(id, 'pe.entity_id', inCut)} AND EXISTS (
              SELECT 1 FROM journal_entries je WHERE je.id = ${id} AND je.entity_id = pe.entity_id
                 AND (NOT (${inCut}) OR ${entryStands('je')})))`;
  const alive = `(pe.status <> 'cancelled' OR EXISTS (
              SELECT 1 FROM ai_drafts d
               WHERE d.entity_id = pe.entity_id AND d.status = 'approved' AND d.ai_model = '${SCHEDULE_CANCELLATION_PRODUCER}'
                 AND d.payload->>'reference' = '${cancellationReference('')}' || pe.id::text AND ${notYet('d.journal_entry_id')}))`;
  const r = await query<{ account_id: string; scheduled: string }>(
    `SELECT a.account_id, COALESCE(SUM(x.left_after), 0)::text AS scheduled
       FROM (SELECT ar.account_id FROM account_roles ar
              WHERE ar.entity_id = $1 AND ar.role = $4 AND ar.qualifier IS NULL
             UNION
             SELECT pe.prepaid_account_id FROM prepaid_expenses pe
              WHERE pe.entity_id = $1 AND pe.kind = 'deferred_revenue' AND ${alive}) a
       LEFT JOIN LATERAL (
         SELECT CASE WHEN ${notYet('pe.source_journal_entry_id')}
                     THEN 0 ELSE pe.total_amount - COALESCE((
                  SELECT SUM(s.amortization_amount) FROM prepaid_amortization_schedules s
                   WHERE s.prepaid_expense_id = pe.id AND s.entity_id = pe.entity_id
                     AND s.is_posted = true
                     AND ${ledgerHoldsEntrySql('s.journal_entry_id', 's.entity_id', inCut)}), 0) END AS left_after
           FROM prepaid_expenses pe
          WHERE pe.entity_id = $1 AND pe.kind = 'deferred_revenue' AND ${alive}
            AND pe.prepaid_account_id = a.account_id
       ) x ON true
      GROUP BY a.account_id`,
    [entityId, period.end, period.id, balanceRole]
  );
  if (r.rows.length === 0) return [];
  const balances = await queryAccumulatedBalances(
    entityId,
    { date: period.end, inclusive: true, periodId: period.id },
    { ignoreClosingPolicy: true, accountIds: r.rows.map((x) => x.account_id) }
  );
  const byAccount = new Map(balances.map((b) => [b.account_id, new Decimal(b.balance)]));
  return r.rows.map((x) => ({
    accountId: x.account_id,
    ledger: new Decimal(0).minus(byAccount.get(x.account_id) ?? 0).toFixed(4),
    scheduled: new Decimal(x.scheduled).toFixed(4),
  }));
}

/**
 * PONE LAS FICHAS DE LA ENTIDAD AL DÍA CON EL MAYOR. Idempotente.
 *
 * `amortized_to_date` es una CACHÉ de una suma sobre el mayor, y una caché que
 * sólo se refresca cuando su propio anticipo postea se queda atrás en cuanto
 * el mayor cambia por otra vía. La vía es la reversa, que no pasa por este
 * módulo: quien anula el asiento de un devengo lo hace desde `entry reverse`,
 * y la ficha se quedaba afirmando un importe que el resultado ya no tenía.
 *
 * Las tres lecturas que GUARDAN DINERO —`respaldoDisponible`,
 * `huecoDeAnticipados` y la casilla del cierre— se calculan en vivo contra el
 * mayor y no dependen de esto. Esta función es para que la columna que se
 * enseña en pantalla converja también, y por eso la corrida la llama antes de
 * mirar nada: es el momento en que este módulo vuelve a tener la palabra.
 *
 * El `IS DISTINCT FROM` del final la deja en cero escrituras cuando no hay
 * nada que corregir, que es el caso normal.
 */
export async function refrescarFichasDeAnticipos(entityId: string): Promise<number> {
  const r = await query(
    `UPDATE prepaid_expenses pe SET
       amortized_to_date = ${DEVENGADO_VIGENTE},
       last_amortization_date = (
         SELECT MAX(s.amortization_date)
           FROM prepaid_amortization_schedules s
          WHERE s.prepaid_expense_id = pe.id
            AND s.entity_id = pe.entity_id
            AND ${RENGLON_VIGENTE}
       ),
       status = CASE
                  WHEN ${DEVENGADO_VIGENTE} >= pe.total_amount THEN 'fully_amortized'
                  WHEN pe.status = 'fully_amortized'           THEN 'active'
                  ELSE pe.status
                END,
       updated_at = NOW()
     WHERE pe.entity_id = $1
       AND pe.status <> 'cancelled'
       AND pe.amortized_to_date IS DISTINCT FROM ${DEVENGADO_VIGENTE}`,
    [entityId]
  );
  return r.rowCount ?? 0;
}

/** Lo que el MAYOR respalda como devengado de un anticipo. Acotado por entidad. */
export async function devengadoEnElMayor(
  prepaidId: string,
  entityId: string,
  client?: pg.PoolClient
): Promise<string> {
  const ejecutar = client
    ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => client.query<T>(sql, params)
    : query;
  const r = await ejecutar<{ devengado: string }>(
    `SELECT COALESCE(SUM(s.amortization_amount), 0)::text AS devengado
       FROM prepaid_amortization_schedules s
      WHERE s.prepaid_expense_id = $1 AND s.entity_id = $2 AND ${RENGLON_VIGENTE}`,
    [prepaidId, entityId]
  );
  return r.rows[0]?.devengado ?? '0';
}
