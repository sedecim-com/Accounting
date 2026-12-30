import type pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { query, withTransaction, currentTenant } from '../../database/connection.js';
import { createJournalEntry, attestEntryAsync } from '../accounting/posting.js';
import { getPolicy } from '../policy/policy-service.js';
import { NotFoundError, ValidationError, reasonOf, type AppError, type KeyedText } from '../../utils/errors.js';
import type { FixedAsset } from '../../types/index.js';
import { AssetStatus, DepreciationMethod, JournalEntryType } from '../../types/index.js';
import {
  BASES_DE_DEPRECIACION,
  CONVENCIONES_PRIMER_MES,
  TIPO_DE_CALENDARIO,
  baseDeLaVida,
  calculateDepreciation,
  effectiveInvestmentBase,
  esImporteCero,
  indiceDeCalendario,
  metadatosDeCalculo,
  rowToPost,
  type BaseDepreciacion,
  type ConvencionPrimerMes,
  type DepreciationInput,
  type DepreciationResult,
  type InvestmentBase,
  type PostedMonth,
  type RowToPost,
} from './depreciation-math.js';
import {
  holdsMonthSql,
  ledgerHoldsEntrySql,
  monthIdSql,
  monthOfTheRun,
  monthRefusal,
  type PeriodoDeCorrida,
  type SettledLater,
} from '../accounting/periodo-de-corrida.js';
import { instalmentsOfMonth, mayBePosted } from '../accruals/instalment-state.js';
import { lockMonthOf } from '../accruals/month-lock.js';
import { taxStartOf } from './tax-months.js';

// ============================================================
// LA CORRIDA MENSUAL: DE LA ARITMÉTICA AL MAYOR (F06a)
//
// La aritmética vive en `depreciation-math.ts` y no toca Postgres a propósito
// (los defectos A y C se arreglan allí, con sus pruebas). Aquí queda lo que
// SÓLO se puede hacer contra la base: elegir la fila del calendario que
// corresponde al periodo que se corre, postear el asiento y dejar escrito con
// qué se calculó.
//
// LOS DOS DEFECTOS QUE SE REPARAN EN ESTE ARCHIVO:
//
//   B · el asiento se fechaba con `entry.period_start_date` —la fecha que
//       decía el calendario del activo— y no con el periodo que se está
//       corriendo. Combinado con el índice derivado (defecto A), correr
//       diciembre posteaba un asiento fechado en noviembre; y como
//       `createJournalEntry` deduce el periodo fiscal DE LA FECHA, la fila del
//       calendario decía un periodo y el mayor otro. Ver `fechaDelPeriodo`.
//   D · `journal_entry_id` y `calculation_metadata` (003:211-213) no se
//       escribían nunca: el motor insertaba la fila y creaba el asiento sin
//       atarlos. Desde la 056 eso ni siquiera es posible —el CHECK
//       `depreciacion_posteada_con_asiento` exige el asiento para
//       `is_posted`—, así que hoy el motor no podría ni postear.
//
// TODA LECTURA Y ESCRITURA ACOTADA POR ENTIDAD DENTRO DEL SQL. Van cuatro
// fugas cerradas en este proyecto por confiar en que el id venía de una
// consulta anterior; `depreciation_schedules` no tiene `entity_id`, así que el
// alcance entra por `fixed_assets` —en el JOIN de la lectura y en el SELECT
// del INSERT—, no por la foránea.
//
// POR QUÉ OCHO AYUDANTES DE ESTE ARCHIVO SE EXPORTAN. El plan que enseña
// `mnemosine depreciation run` antes de escribir nada (`depreciation-plan.ts`)
// tiene que decir EXACTAMENTE lo que esta corrida va a hacer. Si lo dedujera
// por su cuenta —su propio periodo, sus propios criterios, su propia elección
// de método— habría dos implementaciones del mismo acto, y el día que
// divergieran la que miente sería justo la que el operador leyó antes de decir
// que sí. Así que el plan entra por estas mismas puertas y no por copias.
// ============================================================

export {
  BASES_DE_DEPRECIACION,
  CONVENCIONES_PRIMER_MES,
  MACRS_TABLES,
  TIPO_DE_CALENDARIO,
  calculateDecliningBalance,
  calculateDepreciation,
  calculateMACRS,
  calculateStraightLine,
  calculateSumOfYearsDigits,
  calculateUnitsOfProduction,
  baseDeLaVida,
  diasDelMes,
  esImporteCero,
  fraccionDelPrimerMes,
  indiceDeCalendario,
  metadatosDeCalculo,
  primerDiaDelMes,
  ultimoDiaDelMes,
  type BaseDepreciacion,
  type ConvencionPrimerMes,
  type DepreciationInput,
  type DepreciationResult,
  type InvestmentBase,
} from './depreciation-math.js';

/**
 * DEFECTO B (mitad de la zona horaria) · MEDIANOCHE LOCAL, NUNCA UTC.
 *
 * `new Date('2026-12-01T00:00:00Z')` es medianoche UTC, que en México es el 30
 * de noviembre a las 18:00: el asiento se fecharía en el mes anterior —y
 * colgaría del periodo fiscal anterior— cuadrando igual de bien. Sin
 * `setTypeParser` en `src/database`, el driver devuelve una columna DATE ya
 * como `Date` a medianoche local, y reconstruirla por componentes locales la
 * deja igual; el rodeo por el string existe para el llamador que pase
 * 'YYYY-MM-DD'. Mismo criterio que journal-entry-service.ts:361 y
 * treasury-posting.ts:653.
 */
export function medianocheLocal(valor: Date | string): Date {
  if (typeof valor === 'string') return new Date(`${valor.slice(0, 10)}T00:00:00`);
  return new Date(valor.getFullYear(), valor.getMonth(), valor.getDate());
}

/**
 * EL PERIODO, ACOTADO POR ENTIDAD — AHORA DESDE UN SOLO SITIO.
 *
 * La consulta vivía aquí y `amortization-run.ts` la copió en D1a, dejando
 * escrito que si aparecía un TERCER motor periódico había que subirla a un
 * módulo común con el nombre del llamador como parámetro en vez de hacer una
 * tercera copia. El motor de provisiones de prestaciones (D1) es ese tercero,
 * así que la consulta subió a `accounting/periodo-de-corrida.ts` y aquí queda
 * la envoltura que pone «depreciación» en el mensaje: es lo único que
 * distinguía a las copias, y el mensaje lo lee un operador en mitad de un
 * cierre.
 *
 * Lo que la consulta defiende no cambia: con el id de un periodo de otra
 * entidad, la corrida habría fechado y numerado asientos de ésta contra el
 * calendario de aquélla. Que la corrida ya filtre los activos por entidad no
 * cubre esto —el periodo es el otro extremo del par—.
 */
export type { PeriodoDeCorrida };

export async function periodoDeLaEntidad(
  entityId: string,
  fiscalPeriodId: string
): Promise<PeriodoDeCorrida> {
  // MNE-001-1433 · The run and its plan ask here, so both refuse a period that is not a month.
  return monthOfTheRun(entityId, fiscalPeriodId, 'depreciation');
}

/** Reads on the caller's connection when it has one, so nobody inside a transaction asks the pool for a second. */
const reading = (client?: pg.PoolClient) =>
  <T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<pg.QueryResult<T>> =>
    client ? client.query<T>(sql, params) : query<T>(sql, params);

/**
 * MNE-001-989 · The month (1..12) the entity's tax year starts in, read from
 * the fiscal year of the period run: a MACRS percentage belongs to a tax year
 * (IRS Pub. 946, Table A-1), and a United States entity picks its own (IRC
 * §441). One query per run, by primary key, scoped by entity in the SQL.
 */
export async function taxYearStartMonth(entityId: string, fiscalPeriodId: string, client?: pg.PoolClient): Promise<number> {
  const r = await reading(client)<{ month: number }>(
    `SELECT EXTRACT(MONTH FROM fy.start_date)::int AS month
       FROM fiscal_periods fp
       JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id AND fy.entity_id = fp.entity_id
      WHERE fp.id = $1 AND fp.entity_id = $2`,
    [fiscalPeriodId, entityId]
  );
  if (r.rows.length !== 1) throw new NotFoundError('Fiscal period', fiscalPeriodId);
  return r.rows[0].month;
}

/**
 * DEFECTO B · LA FECHA DEL ASIENTO ES LA DEL PERIODO QUE SE CORRE.
 *
 * El último día del periodo, no el primero: la depreciación es un devengo de
 * mes cerrado y se reconoce cuando el mes termina, que es lo que ya hace
 * `generateClosingEntries` con `period.end_date` (period-close.ts:329). Lo que
 * importa para el defecto es que la fecha caiga DENTRO del periodo corrido:
 * `createJournalEntry` busca el periodo fiscal por la fecha, así que una fecha
 * de noviembre en la corrida de diciembre no era sólo una etiqueta torcida,
 * era el asiento colgado de otro periodo que el de la fila del calendario.
 */
export function fechaDelAsiento(periodo: PeriodoDeCorrida): Date {
  return periodo.fin;
}

export interface CriteriosDeCorrida {
  base: BaseDepreciacion;
  baseDefinida: boolean;
  convencion: ConvencionPrimerMes;
  convencionDefinida: boolean;
}

function esBase(valor: string): valor is BaseDepreciacion {
  return (BASES_DE_DEPRECIACION as readonly string[]).includes(valor);
}

function esConvencion(valor: string): valor is ConvencionPrimerMes {
  return (CONVENCIONES_PRIMER_MES as readonly string[]).includes(valor);
}

/**
 * LAS DOS DECISIONES QUE ESTE CÓDIGO NO TOMA.
 *
 * Qué depreciación rige el gasto —la vida útil de la NIF C-6 o la tasa máxima
 * de la LISR— y si el mes de compra se carga entero o por días son criterio
 * del despacho, no del programa: las dos respuestas son defendibles y postean
 * importes distintos todos los meses. Se leen del panel una vez por corrida,
 * y lo que se leyó queda escrito en cada renglón.
 *
 * Un valor fuera del vocabulario DETIENE la corrida en vez de caer al defecto:
 * un `base_depreciacion` mal tecleado elegiría en silencio el otro método de
 * cálculo, y el silencio es lo que hace que un importe equivocado se descubra
 * un año después.
 */
export async function criteriosDeLaCorrida(
  tenantId: string,
  entityId: string,
  client?: pg.PoolClient
): Promise<CriteriosDeCorrida> {
  const base = await getPolicy({ tenantId, entityId }, 'base_depreciacion', client);
  const convencion = await getPolicy({ tenantId, entityId }, 'convencion_primer_mes', client);

  if (!esBase(base.value)) {
    // The key spells out the two commands of changePolicyHint (policy-hint.ts).
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.depreciation.policy_base_unknown',
      params: { value: base.value, known: BASES_DE_DEPRECIACION.join(', ') },
    });
  }
  if (!esConvencion(convencion.value)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.depreciation.policy_convention_unknown',
      params: { value: convencion.value, known: CONVENCIONES_PRIMER_MES.join(', ') },
    });
  }

  return {
    base: base.value,
    baseDefinida: base.defined,
    convencion: convencion.value,
    convencionDefinida: convencion.defined,
  };
}

/**
 * El método que rige según la base elegida.
 *
 * `book_depreciation_method` y `tax_depreciation_method` existen desde la 003
 * y NADIE las leía: el motor usaba `depreciation_method` para todo y clavaba
 * `schedule_type: 'book'`. Que existan dos columnas no es redundancia —en
 * México la depreciación contable sigue la vida útil (NIF C-6) y la fiscal las
 * tasas de los artículos 31-38 de la LISR—, y la 056 les puso vocabulario
 * justo para que el valor mal tecleado no eligiera un método en silencio.
 *
 * Si la columna de la base elegida viene vacía se cae a `depreciation_method`,
 * que es NOT NULL: es el activo que se dio de alta sin distinguir las dos
 * depreciaciones, y para él ambas bases son la misma.
 *
 * `tasa_lisr` also changes the SPEED: see `taxRateForBasis`.
 */
export function metodoDeLaBase(
  asset: Pick<FixedAsset, 'depreciation_method' | 'book_depreciation_method' | 'tax_depreciation_method'>,
  base: BaseDepreciacion
): DepreciationMethod {
  const elegido = base === 'tasa_lisr' ? asset.tax_depreciation_method : asset.book_depreciation_method;
  return elegido ?? asset.depreciation_method;
}

/**
 * The annual rate the schedule runs at, or undefined to run on the life.
 *
 * Only under `tasa_lisr`, and only for an asset that stores its rate (088).
 * An asset registered before 088 has none and keeps running on its useful
 * life, as it did: inventing it from the class now would change the speed of
 * an asset that may already have posted months.
 */
export function taxRateForBasis(asset: FixedAsset, base: BaseDepreciacion): string | undefined {
  return base === 'tasa_lisr' && asset.tax_rate ? asset.tax_rate : undefined;
}

/**
 * The base the tax schedule applies its rate to.
 *
 * Under `tasa_lisr` it is the original investment, with no salvage value
 * subtracted: LISR art. 31 applies the maximum percentages to the *monto
 * original de la inversión* (owner decision MNE-001-135, #429). Under
 * `vida_util_nif` it stays cost less salvage, NIF C-6's depreciable amount.
 * This is the base asked for: an asset that does not run on the rate (no
 * stored rate, or not straight line) still subtracts salvage, and
 * `effectiveInvestmentBase` decides that and is what the row records.
 *
 * An asset that already posted tax rows keeps the base it started with, for
 * the same reason as `basisLock`: moving the base under posted months would
 * post a schedule whose earlier rows were computed on another amount.
 */
export function investmentBaseFor(
  base: BaseDepreciacion,
  started: InvestmentBase | undefined
): InvestmentBase {
  if (base !== 'tasa_lisr') return 'cost_less_salvage';
  return started ?? 'original_investment';
}

/** MNE-001-885 · The base the panel did not choose: its rows are written, never posted. */
export const OTHER_BASE: Record<BaseDepreciacion, BaseDepreciacion> = {
  vida_util_nif: 'tasa_lisr',
  tasa_lisr: 'vida_util_nif',
};

/**
 * MNE-001-887 · The life a schedule divides by. Land (401) has none: every
 * reader that computes a schedule leaves it out in its SQL, and this refuses
 * it by key instead of dividing by nothing if one ever reaches here.
 */
export function depreciableLife(asset: Pick<FixedAsset, 'asset_number' | 'useful_life_months'>): number {
  if (asset.useful_life_months === null) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.non_depreciable_no_schedule', params: { asset: asset.asset_number } });
  }
  return asset.useful_life_months;
}

/**
 * The schedule input of an asset on one base. The run posts the governing
 * base's and writes the other's from this same place, so the unposted row is
 * exactly what the run would post if the panel said the other base.
 */
export function inputOnBase(
  asset: FixedAsset,
  base: BaseDepreciacion,
  criteria: CriteriosDeCorrida,
  taxYearStart: number,
  started: InvestmentBase | undefined
): DepreciationInput {
  // MNE-001-1354 · The tax schedule starts on the first month used whole, so
  // the panel's first-month convention has nothing to split on it.
  const taxStart = base === 'tasa_lisr' ? taxStartOf(asset) : null;
  return {
    asset_id: asset.id,
    // MONEY AS A STRING: `parseFloat` on a DECIMAL(19,4) dropped exactly the
    // four decimals the column keeps.
    acquisition_cost: asset.acquisition_cost,
    salvage_value: asset.salvage_value,
    useful_life_months: depreciableLife(asset),
    depreciation_start_date: medianocheLocal(taxStart ?? asset.depreciation_start_date),
    method: metodoDeLaBase(asset, base),
    macrs_class: asset.macrs_class ?? undefined,
    tax_year_start_month: taxYearStart,
    convencion: taxStart === null ? criteria.convencion : 'mes_completo',
    annual_rate: taxRateForBasis(asset, base),
    investment_base: investmentBaseFor(base, started),
    // MNE-001-916 · LISR art. 36 fr. II caps what the TAX schedule deducts; the book never sees it.
    ...(base === 'tasa_lisr' && asset.tax_base ? { deductible_investment: asset.tax_base } : {}),
  };
}

/**
 * A ROW COUNTS WHILE THE LEDGER BACKS IT (MNE-001-646, #595).
 *
 * `is_posted` alone is not enough. Reversing a depreciation entry leaves its
 * row saying `is_posted = true` (056's CHECK still holds: the entry exists),
 * while the expense has left the result. With the row still counting, the
 * card kept the month, the close box called it done, and the run refused to
 * post it again: the month was lost. The reversal is the only correction the
 * ledger admits (041), so every reader here asks the ledger. Same rule as
 * `RENGLON_VIGENTE` (accruals/prepaid-service.ts).
 *
 * A voided entry is the same case: posted, it gets a mirror; a draft becomes
 * 'void'. A mirror reversed in its turn puts the row back (MNE-001-1433): it
 * went on asking for the month, and the run posted it a second time.
 * `asset` is the alias of the row's fixed asset, which the caller
 * scopes by entity; the row's alias is `ds`.
 */
const backedBy = (asset: string): string => ledgerHoldsEntrySql('ds.journal_entry_id', `${asset}.entity_id`);
export const LIVE_ROW = `ds.is_posted = true AND ${backedBy('fa')}`;
/** A posted row whose entry was reversed or voided. Aliases `ds` and `fa`. */
export const DEAD_ROW = `ds.is_posted = true AND NOT ${backedBy('fa')}`;

/**
 * The asset card is the sum of its LIVE rows, never the theoretical schedule.
 *
 * Months need not run in order (onboarding mid-year, a forgotten month): run
 * March, January, February on 120,000 over twelve months and the theoretical
 * row of February would leave the card at 20,000 against 30,000 in the
 * ledger, for good. The sum of live rows is the sum of the entries by
 * construction, and the book value comes from the cost, so it also closes
 * with MACRS and with salvage. Called by the run and by the reversal of a
 * depreciation entry (`reversalFollowUps`, posting.ts), each on its own
 * transaction. Returns the rows updated: the caller refuses anything but 1.
 * MNE-001-886 · The opening accumulated depreciation the asset entered with
 * is part of the card: the ledger holds it in the opening balance.
 */
export async function refreshAssetCard(
  client: pg.PoolClient,
  entityId: string,
  assetId: string
): Promise<number> {
  const r = await client.query(
    `UPDATE fixed_assets fa SET
       accumulated_depreciation = fa.opening_accumulated_depreciation + p.acumulada,
       current_book_value = fa.acquisition_cost - fa.opening_accumulated_depreciation - p.acumulada,
       last_depreciation_date = p.ultima,
       updated_at = NOW()
     FROM (
       SELECT COALESCE(SUM(ds.depreciation_expense), 0) AS acumulada,
              MAX(ds.depreciation_date)                 AS ultima
         FROM depreciation_schedules ds
         JOIN fixed_assets f2 ON f2.id = ds.asset_id
        WHERE ds.asset_id = $1 AND ds.is_posted = true
          AND f2.entity_id = $2
          AND ${backedBy('f2')}
     ) p
     WHERE fa.id = $1 AND fa.entity_id = $2`,
    [assetId, entityId]
  );
  return r.rowCount ?? 0;
}

/**
 * The investment base each asset's EARLIEST live tax row was computed on.
 *
 * A row posted before MNE-001-396 does not record `investment_base`, and every
 * such row was computed on cost less salvage (MACRS ran on the cost, where the
 * two bases give the same schedule). Read once per run and once per plan.
 */
export async function taxBasesStarted(entityId: string, client?: pg.PoolClient, assetId: string | null = null): Promise<Map<string, InvestmentBase>> {
  const r = await reading(client)<{ asset_id: string; investment_base: string | null }>(
    `SELECT DISTINCT ON (ds.asset_id)
            ds.asset_id, ds.calculation_metadata->>'investment_base' AS investment_base
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id
      WHERE fa.entity_id = $1 AND ds.schedule_type = 'tax' AND ($2::uuid IS NULL OR fa.id = $2) AND ${LIVE_ROW}
      ORDER BY ds.asset_id, ds.depreciation_date, ds.created_at`,
    [entityId, assetId]
  );
  return new Map(
    r.rows.map((row) => [
      row.asset_id,
      row.investment_base === 'original_investment' ? 'original_investment' : 'cost_less_salvage',
    ])
  );
}

/** A LIVE posted row of an asset: its book, the first day of its period and its amount. */
export interface PostedRow {
  book: string;
  start: string;
  expense: string;
}

/**
 * The LIVE posted rows of each asset of the entity, any month and any book.
 *
 * Read once per run (and once per plan, which must say what the run does), in
 * ONE statement scoped by entity: the books give the lock (`booksOf`), and
 * the amounts are what the month is read against (`postedMonthsOf`,
 * MNE-001-862 part 2c). MNE-001-1433 · And once more under the lock, of the
 * asset about to be posted.
 */
export async function postedRows(entityId: string, client?: pg.PoolClient, assetId: string | null = null): Promise<Map<string, PostedRow[]>> {
  const r = await reading(client)<{ asset_id: string; book: string; start: string; expense: string }>(
    `SELECT ds.asset_id, ds.schedule_type AS book, fp.start_date::text AS start,
            ds.depreciation_expense::text AS expense
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id
       JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id AND fp.entity_id = fa.entity_id
      WHERE fa.entity_id = $1 AND ($2::uuid IS NULL OR fa.id = $2) AND ${LIVE_ROW}`,
    [entityId, assetId]
  );
  const byAsset = new Map<string, PostedRow[]>();
  for (const { asset_id, ...row } of r.rows) byAsset.set(asset_id, [...(byAsset.get(asset_id) ?? []), row]);
  return byAsset;
}

/** MNE-001-1433 · Why the month takes no depreciation entry, or null. The plan and the run ask it in the same words. */
export const depreciationMonthRefusal = (tenantId: string, entityId: string, month: PeriodoDeCorrida): Promise<AppError | null> =>
  monthRefusal({ tenantId, entityId }, month, 'depreciation', {
    entry_type: JournalEntryType.AUTO_DEPRECIATION,
    source_type: 'depreciation',
  });

/** The books an asset has live rows under. */
export function booksOf(rows: readonly PostedRow[] | undefined): Set<string> {
  return new Set((rows ?? []).map((r) => r.book));
}

/** The months an asset posted on `book`, by their calendar index from its start of service. */
export function postedMonthsOf(
  rows: readonly PostedRow[] | undefined,
  book: string,
  serviceStart: Date
): PostedMonth[] {
  return (rows ?? [])
    .filter((r) => r.book === book)
    .map((r) => ({ index: indiceDeCalendario(serviceStart, medianocheLocal(r.start)), expense: r.expense }));
}

/**
 * THE LOCK: an asset that already posted rows under one basis does not switch.
 *
 * Not configurable (owner, #322). The run counts months from the in-service
 * date and the asset card sums posted rows with no cap, so posting the first
 * months on the book life and the next ones on the 35 % rate depreciates more
 * than 100 % of the cost. A prospective recalculation (NIF B-1) belongs to an
 * explicit command, not to a panel answer. Returns the reason, or null.
 */
export function basisLock(
  posted: ReadonlySet<string> | undefined,
  book: 'book' | 'tax'
): KeyedText | null {
  const other = [...(posted ?? [])].find((t) => t !== book);
  if (other === undefined) return null;
  return { key: 'assets.depreciation.skip.basis_locked', params: { posted: other, book } };
}

/** What the instalment of any asset of the entity is worked out from: read once per run, per plan and per box. */
export interface DepreciationFacts {
  criteria: CriteriosDeCorrida;
  taxYearStart: number;
  posted: ReadonlyMap<string, PostedRow[]>;
  startedBases: ReadonlyMap<string, InvestmentBase>;
}

export async function depreciationFacts(
  tenantId: string,
  entityId: string,
  fiscalPeriodId: string,
  client?: pg.PoolClient
): Promise<DepreciationFacts> {
  return {
    criteria: await criteriosDeLaCorrida(tenantId, entityId, client),
    taxYearStart: await taxYearStartMonth(entityId, fiscalPeriodId, client),
    posted: await postedRows(entityId, client),
    startedBases: await taxBasesStarted(entityId, client),
  };
}

/** Why a month takes no instalment of an asset, in the words of the plan. The month does not owe any of the three. */
export type NoInstalment = 'aun_no_en_servicio' | 'vida_terminada' | 'importe_cero';

/** The month of an asset on the book the panel posts: its row, or why there is none. */
export type MonthInstalment = { input: DepreciationInput; calendar: DepreciationResult[]; index: number } & (
  | { row: RowToPost; none: null }
  | { row: null; none: NoInstalment }
);

/**
 * CONTRACT (MNE-001-1433): THE ONE RULE OF WHAT A MONTH POSTS FOR AN ASSET.
 *
 * The run and its plan take their row from here, and whoever asks whether a
 * month is missing (the close box, its explanation, `asset dispose`, `asset
 * restore`, `asset retire --undo`) asks here too. Those readers had a rule of
 * their own, written in SQL over dates: they went on asking for a month whose
 * share rounds to 0.00, which the run never posts, and under `bloquear` that
 * month could not close.
 *
 * Throws what the calendar throws: an asset with its data incomplete, or by
 * units of production.
 */
export function monthInstalment(asset: FixedAsset, facts: DepreciationFacts, monthStart: Date): MonthInstalment {
  const { criteria, taxYearStart, posted, startedBases } = facts;
  // MNE-001-916: a car's capped tax base among it.
  const input = inputOnBase(asset, criteria.base, criteria, taxYearStart, startedBases.get(asset.id));
  const calendar = calculateDepreciation(input);
  // The index counts CALENDAR MONTHS from the month the asset entered service.
  // Negative, it was not in service yet; past the array, its life is over.
  const index = indiceDeCalendario(input.depreciation_start_date, monthStart);
  if (index < 0) return { input, calendar, index, row: null, none: 'aun_no_en_servicio' };
  // MNE-001-862 part 2c · what the month posts is read against the ledger.
  const row = rowToPost({
    cost: asset.acquisition_cost,
    base: baseDeLaVida(input),
    calendar,
    index,
    posted: postedMonthsOf(posted.get(asset.id), TIPO_DE_CALENDARIO[criteria.base], input.depreciation_start_date),
    opening: asset.opening_accumulated_depreciation,
  });
  if (!row) return { input, calendar, index, row: null, none: 'vida_terminada' };
  // A row of zero is not posted: an entry of no amount says nothing. It happens
  // at the tail of a spent asset, and in the months of a base of a few cents.
  if (esImporteCero(row.depreciation_expense)) return { input, calendar, index, row: null, none: 'importe_cero' };
  return { input, calendar, index, row, none: null };
}

/** The facts, or null when the panel holds an answer the run stops on: nothing can be told apart, and every month stays owed. */
const factsIfItRuns = (...of: Parameters<typeof depreciationFacts>): Promise<DepreciationFacts | null> =>
  depreciationFacts(...of).catch((err: unknown) => {
    if (err instanceof ValidationError) return null;
    throw err;
  });

/**
 * Whether the month owes the asset a row. False: the run posts nothing for it
 * there, and never will. Null: the run cannot do it and its rule cannot say (the
 * other book posted before, units of production, a calendar that cannot be
 * built); the plan counts those as owed (`MOTIVOS_PENDIENTES`).
 */
function owesRow(asset: FixedAsset, facts: DepreciationFacts, monthStart: Date): boolean | null {
  const { base } = facts.criteria;
  const starts = medianocheLocal((base === 'tasa_lisr' ? taxStartOf(asset) : null) ?? asset.depreciation_start_date);
  if (indiceDeCalendario(starts, monthStart) < 0) return false;
  if (basisLock(booksOf(facts.posted.get(asset.id)), TIPO_DE_CALENDARIO[base]) !== null) return null;
  if (metodoDeLaBase(asset, base) === DepreciationMethod.UNITS_OF_PRODUCTION) return null;
  try {
    return monthInstalment(asset, facts, monthStart).none === null;
  } catch {
    return null;
  }
}

/** The assets of a month that it does not owe a run, for the close box and its explanation. */
export interface MonthOfAssets {
  /** In use, with nothing charged in the month and nothing to post in it. */
  owingNothing: string[];
  /** What a later date settled, or what cannot be told, by asset. */
  settled: Map<string, SettledLater>;
}

/**
 * MNE-001-1433 · What the month `fiscalPeriodId` stands for asks of the assets
 * in use, both from the rule of the run: what became of the month's entry
 * (`instalmentsOfMonth`) and what it would post (`owesRow`). In the adjustment
 * period the month is the one it closes.
 */
export async function monthOfTheAssets(
  tenantId: string,
  entityId: string,
  fiscalPeriodId: string,
  client?: pg.PoolClient
): Promise<MonthOfAssets> {
  const { rows } = await reading(client)<FixedAsset & { month_start: Date }>(
    `SELECT fa.*, owes.start_date AS month_start
       FROM fixed_assets fa
       JOIN fiscal_periods fp ON fp.id = $2 AND fp.entity_id = fa.entity_id
       JOIN fiscal_periods owes ON owes.id = COALESCE(${monthIdSql('fp')}, fp.id) AND owes.entity_id = fp.entity_id
      WHERE fa.entity_id = $1 AND fa.status = 'active' AND NOT fa.non_depreciable`,
    [entityId, fiscalPeriodId]
  );
  const said: MonthOfAssets = { owingNothing: [], settled: new Map() };
  if (rows.length === 0) return said;
  const instalments = await instalmentsOfMonth('depreciation', entityId, fiscalPeriodId, { client });
  const open = rows.filter((a) => instalments.get(a.id)?.state !== 'charged');
  const facts = open.length === 0 ? null : await factsIfItRuns(tenantId, entityId, fiscalPeriodId, client);
  const nothing = new Set(facts ? open.filter((a) => owesRow(a, facts, medianocheLocal(a.month_start)) === false).map((a) => a.id) : []);
  for (const { id } of rows) {
    const instalment = instalments.get(id);
    // A month returned later was owed once, whatever is left of the asset now.
    if (instalment?.settled && (instalment.state !== 'unproven' || !nothing.has(id))) said.settled.set(id, instalment.settled);
    else if (nothing.has(id)) said.owingNothing.push(id);
  }
  return said;
}

/**
 * MNE-001-1433 · Whether a month `fp` starts within the useful life of the asset
 * `fa`, whose calendar starts on `starts`. It is only what is left to ask when
 * the rule of the run cannot say (`monthsOwed`): the book the panel posts may
 * last longer, as the tax one does at the maximum rate, or less.
 */
export const inUsefulLifeSql = (starts: string): string =>
  `(fp.start_date < ${starts} + make_interval(months => fa.useful_life_months))`;

/**
 * MNE-001-1433 · Of the months of an asset with no live row, the ones a run would post, oldest first as given. Not
 * one whose charge a later date returned: no run posts it, and what is accumulated is without it.
 */
export async function monthsOwed<M extends { id: string; start: string; in_useful_life: boolean }>(
  tenantId: string,
  entityId: string,
  assetId: string,
  months: readonly M[],
  client: pg.PoolClient
): Promise<M[]> {
  if (months.length === 0) return [];
  const { rows } = await client.query<FixedAsset>('SELECT * FROM fixed_assets WHERE id = $1 AND entity_id = $2', [assetId, entityId]);
  const facts = await factsIfItRuns(tenantId, entityId, months[months.length - 1].id, client);
  const owed: M[] = [];
  for (const m of months) {
    if (!((facts && owesRow(rows[0], facts, medianocheLocal(m.start))) ?? m.in_useful_life)) continue;
    const instalment = (await instalmentsOfMonth('depreciation', entityId, m.id, { client, subject: assetId })).get(assetId);
    if (instalment?.state !== 'returned') owed.push(m);
  }
  return owed;
}

/**
 * MNE-001-847 · One error of the run: the asset and why, in one language. A
 * reason written by key renders in the language of this frame; one with no
 * key (a database error) keeps the text it has.
 */
function assetFailed(
  asset: string,
  reason: string | KeyedText,
  key: 'assets.depreciation.asset_failed' | 'assets.depreciation.asset_locked' = 'assets.depreciation.asset_failed'
): KeyedText {
  return typeof reason === 'string'
    ? { key, params: { asset, reason } }
    : { key, params: { asset }, lists: { reason: { join: '', items: [reason] } } };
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
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.depreciation.tenant_unknown', params: { entityId } });
  }
  return tenantId;
}

/**
 * MNE-001-881 · An asset the run leaves out ON PURPOSE, with its reason. It is
 * not an error: nothing is broken in the asset, the run cannot depreciate it.
 * Nothing is posted and no figure is computed for it; the month it owes is
 * counted by the close box, with the weight the panel gives it.
 */
export interface SkippedAsset {
  asset_number: string;
  asset_name: string;
  /** The same word the plan uses for this omission. */
  reason: 'unidades_de_produccion';
}

/** How many skipped assets a note names before it says «+N more». */
export const NAMED_IN_NOTE = 5;

/**
 * What the close says about assets by units of production, in one place: the
 * `depreciate-assets` step and the `depreciation-posted` box print the same
 * sentence. It names the assets and what a person can do today.
 */
export function unitsOfProductionNote(
  assets: ReadonlyArray<Pick<SkippedAsset, 'asset_number' | 'asset_name'>>
): string {
  const named = assets.slice(0, NAMED_IN_NOTE).map((a) => `${a.asset_number} ${a.asset_name}`).join(', ');
  const more = assets.length > NAMED_IN_NOTE ? ` (+${assets.length - NAMED_IN_NOTE} more)` : '';
  return (
    `${assets.length} asset(s) skipped by units of production (unidades_de_produccion), nothing posted for them: ` +
    `${named}${more}. The period's production cannot be captured yet: book the month's charge by hand (entry create), or give the asset another method (asset edit --method)`
  );
}

/** The columns the card refresh writes: the only ones a posting run moves. */
const CARD_COLUMNS = new Set(['accumulated_depreciation', 'current_book_value', 'last_depreciation_date', 'updated_at']);

/**
 * MNE-001-880 · The asset without its card columns, to tell whether the row
 * a run computed from is still the row in the register. Every other column
 * counts, so one added later is compared without touching this.
 */
const asTheRunReadIt = (asset: FixedAsset): string =>
  JSON.stringify(Object.entries(asset).filter(([column]) => !CARD_COLUMNS.has(column)));

/** What the close box says of each state that takes an asset out of the run, in this order. */
const OUT_OF_USE: ReadonlyArray<readonly [status: string, said: string]> = [
  ['inactive', 'retired (inactive), not depreciated'],
  ['fully_depreciated', 'fully depreciated'],
  ['disposed', 'disposed'],
];

/**
 * MNE-001-880 · The assets of the register that are not in use, named by
 * state: they owe nothing, and an asset held out of depreciation is seen at
 * every close. Null when every asset is in use.
 */
export function assetsOutOfUseNote(
  assets: ReadonlyArray<{ asset_number: string; status: string }>
): string | null {
  const parts = OUT_OF_USE.flatMap(([status, said]) => {
    const numbers = assets.filter((a) => a.status === status).map((a) => a.asset_number);
    if (numbers.length === 0) return [];
    const more = numbers.length > NAMED_IN_NOTE ? ` (+${numbers.length - NAMED_IN_NOTE} more)` : '';
    return [`${numbers.length} asset(s) ${said}: ${numbers.slice(0, NAMED_IN_NOTE).join(', ')}${more}`];
  });
  return parts.length > 0 ? parts.join('; ') : null;
}

/** MNE-001-885 · What the run wrote on the book that does not govern. */
export interface UnpostedBook {
  /** Rows inserted or rewritten: a row already holding the same figures is not counted. */
  written: number;
  /** Assets whose other schedule could not be computed. Not run errors: nothing posted depends on them. Render with `textIn`. */
  errors: Array<string | KeyedText>;
}

/**
 * MNE-001-885 · THE OTHER BOOK, WRITTEN AND NEVER POSTED.
 *
 * NIF C-6 depreciates on the useful life and LISR arts. 31-35 deduct at a
 * maximum rate: two figures on the same asset, and the difference between
 * them is a temporary difference (NIF D-4). The panel decides which one is
 * posted (`base_depreciacion`); the other was computed by nobody, so the
 * difference was kept nowhere. Each run now writes the other base's row with
 * `is_posted = false` and no entry: every reader of the ledger, the card, the
 * close box and the plan counts LIVE rows only, so nothing posted moves.
 *
 * The months it writes: the period run, for each asset in use that the run
 * considered, and every month the governing book has a live row on, whatever
 * the asset's state now. That second set is the backfill: the months run
 * before this change get their row on the next run, without a command; the
 * row of a month whose governing row was reversed stays until it runs again.
 * A row holding the same figures is left alone, so a run that finds them all
 * is a no-op.
 *
 * MNE-001-1433 · ONE ROW A MONTH. December can be held by the adjustment
 * period, by itself, or by both when an earlier version booked it twice: the
 * row goes to December when December holds it, and the one the other of the two
 * was left with goes. It never had an entry, so no history of the ledger goes
 * with it.
 *
 * One statement for the whole entity, scoped by entity in its joins. Its
 * UPDATE only touches a row that is still unposted: a posted row of the
 * other book is never rewritten.
 */
async function writeUnpostedBook(
  entityId: string,
  period: PeriodoDeCorrida,
  criteria: CriteriosDeCorrida,
  taxYearStart: number,
  startedBases: ReadonlyMap<string, InvestmentBase>,
  postedBefore: ReadonlyMap<string, PostedRow[]>,
  /** The month takes no entry (`monthRefusal`): it gets no new row either (MNE-001-1433). */
  monthRefused: boolean
): Promise<UnpostedBook> {
  const governing = TIPO_DE_CALENDARIO[criteria.base];
  const other = OTHER_BASE[criteria.base];
  const errors: KeyedText[] = [];

  // MNE-001-887 · Land has no schedule on either book.
  const assets = await query<FixedAsset>('SELECT * FROM fixed_assets WHERE entity_id = $1 AND NOT non_depreciable', [entityId]);
  // DISTINCT ON: of the periods that hold one month, the month itself before the one that closes it.
  const months = await query<{ asset_id: string; period_id: string; start: string; of_the_run: boolean }>(
    `SELECT DISTINCT ON (ds.asset_id, COALESCE(${monthIdSql('fp')}, fp.id))
            ds.asset_id, fp.id AS period_id, fp.start_date::text AS start,
            ${holdsMonthSql('fp.id', '$3')} AS of_the_run
       FROM depreciation_schedules ds
       JOIN fixed_assets fa ON fa.id = ds.asset_id
       JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id AND fp.entity_id = fa.entity_id
      WHERE fa.entity_id = $1 AND ds.schedule_type = $2 AND ${LIVE_ROW}
      ORDER BY ds.asset_id, COALESCE(${monthIdSql('fp')}, fp.id), fp.period_number`,
    [entityId, governing, period.id]
  );
  // MNE-001-1433 · the month run may be held by the adjustment period: its other-book row goes there, once.
  const held = new Set(months.rows.filter((m) => m.of_the_run).map((m) => m.asset_id));
  const monthsOf = new Map<string, Map<string, Date>>();
  for (const m of months.rows) {
    monthsOf.set(m.asset_id, (monthsOf.get(m.asset_id) ?? new Map<string, Date>()).set(m.period_id, medianocheLocal(m.start)));
  }

  const ids: string[] = [];
  const assetIds: string[] = [];
  const periodIds: string[] = [];
  const figures: Array<[string, string, string]> = [];
  const metas: string[] = [];
  for (const asset of assets.rows) {
    const toWrite = new Map(monthsOf.get(asset.id) ?? []);
    if (asset.status === AssetStatus.ACTIVE && !monthRefused && !held.has(asset.id)) toWrite.set(period.id, period.inicio);
    if (toWrite.size === 0) continue;
    // Not for an asset the run refuses or skips: locked on the other book, or
    // by units of production on either one (nothing captures its production).
    if (basisLock(booksOf(postedBefore.get(asset.id)), governing) !== null) continue;
    const methods = [metodoDeLaBase(asset, criteria.base), metodoDeLaBase(asset, other)];
    if (methods.includes(DepreciationMethod.UNITS_OF_PRODUCTION)) continue;
    try {
      const input = inputOnBase(asset, other, criteria, taxYearStart, startedBases.get(asset.id));
      const calendar = calculateDepreciation(input);
      for (const [periodId, start] of toWrite) {
        const index = indiceDeCalendario(input.depreciation_start_date, start);
        const row = index >= 0 ? calendar[index] : undefined;
        // Like the posting side: no row past the schedule, and none of zero.
        if (!row || esImporteCero(row.depreciation_expense)) continue;
        ids.push(uuidv4());
        assetIds.push(asset.id);
        periodIds.push(periodId);
        figures.push([row.depreciation_expense, row.accumulated_depreciation, row.ending_book_value]);
        metas.push(
          JSON.stringify({
            ...metadatosDeCalculo({
              metodo: input.method,
              base: other,
              convencion: input.convencion ?? criteria.convencion,
              indice: index,
              periodos: calendar.length,
              vidaUtilMeses: input.useful_life_months,
              baseDepreciable: baseDeLaVida(input),
              investmentBase: effectiveInvestmentBase(input),
              baseDefinida: criteria.baseDefinida,
              convencionDefinida: criteria.convencionDefinida,
            }),
            // What the panel said, not the base of this row: it is unposted
            // BECAUSE the panel chose the other one.
            politicas: {
              base_depreciacion: { valor: criteria.base, definida: criteria.baseDefinida },
              convencion_primer_mes: { valor: criteria.convencion, definida: criteria.convencionDefinida },
            },
            governing_book: governing,
          })
        );
      }
    } catch (err) {
      errors.push(assetFailed(asset.asset_number, reasonOf(err)));
    }
  }
  if (ids.length === 0) return { written: 0, errors };

  // The row is the schedule's own: its theoretical figures, dated at the end
  // of its period like a posted row. The figures of the month the ledger
  // holds are the posted book's; these are the other book's, from day one.
  const r = await query(
    `WITH elsewhere AS (
       DELETE FROM depreciation_schedules ds
        USING unnest($4::text[], $5::text[]) AS w(asset_id, period_id), fixed_assets fa
        WHERE ds.asset_id = w.asset_id::uuid AND fa.id = ds.asset_id AND fa.entity_id = $1
          AND ds.schedule_type = $2 AND ds.is_posted = false AND ds.journal_entry_id IS NULL
          AND ds.fiscal_period_id <> w.period_id::uuid AND ${holdsMonthSql('ds.fiscal_period_id', 'w.period_id::uuid')}
     )
     INSERT INTO depreciation_schedules (
       id, asset_id, fiscal_period_id, depreciation_date,
       depreciation_expense, accumulated_depreciation, book_value,
       schedule_type, is_posted, journal_entry_id, calculation_metadata
     )
     SELECT v.id::uuid, fa.id, fp.id, fp.end_date,
            v.expense::numeric, v.accumulated::numeric, v.book_value::numeric,
            $2, false, NULL, v.meta::jsonb
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[])
            AS v(id, asset_id, period_id, expense, accumulated, book_value, meta)
       JOIN fixed_assets fa ON fa.id = v.asset_id::uuid AND fa.entity_id = $1
       JOIN fiscal_periods fp ON fp.id = v.period_id::uuid AND fp.entity_id = $1
     ON CONFLICT (asset_id, fiscal_period_id, schedule_type) DO UPDATE SET
       depreciation_date = EXCLUDED.depreciation_date,
       depreciation_expense = EXCLUDED.depreciation_expense,
       accumulated_depreciation = EXCLUDED.accumulated_depreciation,
       book_value = EXCLUDED.book_value,
       calculation_metadata = EXCLUDED.calculation_metadata
     WHERE depreciation_schedules.is_posted = false
       AND (depreciation_schedules.depreciation_date, depreciation_schedules.depreciation_expense,
            depreciation_schedules.accumulated_depreciation, depreciation_schedules.book_value,
            depreciation_schedules.calculation_metadata)
           IS DISTINCT FROM
           (EXCLUDED.depreciation_date, EXCLUDED.depreciation_expense, EXCLUDED.accumulated_depreciation,
            EXCLUDED.book_value, EXCLUDED.calculation_metadata)`,
    [
      entityId,
      TIPO_DE_CALENDARIO[other],
      ids,
      assetIds,
      periodIds,
      figures.map((x) => x[0]),
      figures.map((x) => x[1]),
      figures.map((x) => x[2]),
      metas,
    ]
  );
  return { written: r.rowCount ?? 0, errors };
}

/**
 * La corrida mensual: un renglón de calendario y un asiento por activo activo.
 *
 * Devuelve lo procesado y los errores por activo en vez de abortar entera: un
 * activo con datos incompletos no debe impedir que los otros veinte se
 * deprecien, y el mes que le falta se ve en la casilla del cierre.
 *
 * MNE-001-847 · Each error is a key: the surface renders it with `textIn` in
 * its reader's language, and the close stores it in English.
 */
export async function runMonthlyDepreciation(
  entityId: string,
  fiscalPeriodId: string,
  userId: string
): Promise<{ processed: number; errors: Array<string | KeyedText>; skipped: SkippedAsset[]; unposted: UnpostedBook }> {
  let processed = 0;
  const errors: KeyedText[] = [];
  const skipped: SkippedAsset[] = [];

  const periodo = await periodoDeLaEntidad(entityId, fiscalPeriodId);
  const tenantId = await inquilinoDeLaEntidad(entityId);
  const facts = await depreciationFacts(tenantId, entityId, periodo.id);
  const { criteria: criterios, taxYearStart, posted, startedBases } = facts;
  const tipoDeCalendario = TIPO_DE_CALENDARIO[criterios.base];
  const refused = await depreciationMonthRefusal(tenantId, entityId, periodo);
  const instalments = await instalmentsOfMonth('depreciation', entityId, periodo.id);

  // MNE-001-887 · Land is not depreciated (IAS 16; 401): not an error, not a
  // skip to report every month, simply not an asset this run reads.
  const assets = await query<FixedAsset>(
    `SELECT * FROM fixed_assets WHERE entity_id = $1 AND status = 'active' AND NOT non_depreciable`,
    [entityId]
  );

  for (const asset of assets.rows) {
    try {
      // YA CORRIDO, Y LA PREGUNTA NO ES POR LIBRO SINO POR MAYOR.
      //
      // La UNIQUE del esquema es (asset_id, fiscal_period_id, schedule_type),
      // así que el libro contable y el fiscal del mismo mes son dos filas
      // legítimas EN LA TABLA. Pero el gasto que llega al mayor es UNO: la
      // corrida carga `depreciation_expense_account_id` sin mirar de qué libro
      // salió el número. Preguntar sólo por el tipo dejaba abierta la puerta
      // más fácil de empujar que tiene este módulo: correr marzo con la base
      // contable, contestar `base_depreciacion` con `tasa_lisr` —que es
      // exactamente lo que el mensaje de error de `criteriosDeLaCorrida`
      // invita a hacer— y volver a correr marzo. El tipo pasaba de 'book' a
      // 'tax', la fila no existía, y el mes se cargaba DOS VECES. Con el mayor
      // inmutable (041) eso no se edita: son N reversas.
      //
      // Por eso el freno tiene dos mitades. `is_posted` de CUALQUIER libro
      // cierra el mayor —el gasto de este mes ya está reconocido—; el tipo
      // igual cierra la UNIQUE, para que un renglón proyectado no reviente el
      // INSERT con un mensaje de Postgres en vez de un motivo. El JOIN contra
      // fixed_assets es lo que acota por entidad: esta tabla no tiene
      // entity_id propio.
      //
      // MNE-001-646 · ONLY A ROW THAT STANDS STOPS THE RUN: a live one. A
      // posted row whose entry was reversed is a month the ledger no longer
      // has, and it is owed again.
      //
      // MNE-001-885 · Nor does an unposted row of this book: it is the one a
      // run wrote while the panel said the other base, and it charged
      // nothing. It is replaced by the posted row, like a dead one.
      //
      // CONTRACT (MNE-001-1433): a live row in the adjustment period that
      // closes this month stops it too. Only this period's own rows are
      // replaced.
      //
      // MNE-001-1433 · What stops it is read here for all the assets, and
      // again under the lock of each: a reversal the run waited for may have
      // put the month back. A month returned by a later date is not posted
      // either: it still holds its charge.
      const instalment = instalments.get(asset.id);
      if (instalment && instalment.state !== 'unproven' && !mayBePosted(instalment)) continue;

      const lock = basisLock(booksOf(posted.get(asset.id)), tipoDeCalendario);
      if (lock !== null) {
        errors.push(assetFailed(asset.asset_number, lock, 'assets.depreciation.asset_locked'));
        continue;
      }

      const metodo = metodoDeLaBase(asset, criterios.base);
      if (metodo === DepreciationMethod.UNITS_OF_PRODUCTION) {
        // MNE-001-881 · SKIPPED, NOT AN ERROR. Nothing captures the period's
        // production, so the run cannot compute this row; reporting it as an
        // error made the step `failed` and ended `closing run` every month.
        skipped.push({
          asset_number: asset.asset_number,
          asset_name: asset.asset_name,
          reason: 'unidades_de_produccion',
        });
        continue;
      }

      // Not in service yet, its life over, or a share of zero: nothing to post.
      if (monthInstalment(asset, facts, periodo.inicio).row === null) continue;
      // MNE-001-1433 · it owes the month, and what was charged for it cannot be told, or the month takes no entry.
      mayBePosted(instalment);
      if (refused !== null) throw refused;

      const entryId = await withTransaction(async (client) => {
        // CONTRACT (MNE-001-1433): the reversal that would put an earlier entry of this month back waits for this, or
        // this for it. What it left is read once the lock is held: whether the month is posted, and how much of it.
        await lockMonthOf(client, 'depreciation', asset.id, entityId);
        // MNE-001-880 · THE ASSET IS LOCKED, AND IT IS STILL THE ONE THIS RUN
        // COMPUTED FROM. `asset edit` holds this same lock while it checks
        // that no live row exists: without it, an edit committed between the
        // read above and this write would leave a month posted from the old
        // figures.
        const current = await client.query<FixedAsset>('SELECT * FROM fixed_assets WHERE id = $1 AND entity_id = $2', [asset.id, entityId]);
        if (current.rows.length !== 1 || asTheRunReadIt(current.rows[0]) !== asTheRunReadIt(asset)) {
          throw new ValidationError({ key: 'error.VALIDATION_ERROR.depreciation.asset_changed' });
        }
        const now = await instalmentsOfMonth('depreciation', entityId, periodo.id, { client, subject: asset.id });
        if (!mayBePosted(now.get(asset.id))) return null;
        const { input: entrada, calendar: calendario, index: indice, row: fila } = monthInstalment(asset, {
          ...facts,
          posted: await postedRows(entityId, client, asset.id),
          startedBases: await taxBasesStarted(entityId, client, asset.id),
        }, periodo.inicio);
        if (fila === null) return null;
        const metadatos = metadatosDeCalculo({
          metodo,
          base: criterios.base,
          convencion: entrada.convencion ?? criterios.convencion,
          panelConvention: criterios.convencion,
          indice,
          periodos: calendario.length,
          vidaUtilMeses: entrada.useful_life_months,
          baseDepreciable: baseDeLaVida(entrada),
          investmentBase: effectiveInvestmentBase(entrada),
          baseDefinida: criterios.baseDefinida,
          convencionDefinida: criterios.convencionDefinida,
        });
        const existente = await client.query<{ id: string; stands: boolean; is_posted: boolean; own: boolean }>(
          `SELECT ds.id, NOT (${DEAD_ROW}) AS stands, ds.is_posted, ds.fiscal_period_id = $2 AS own
             FROM depreciation_schedules ds
             JOIN fixed_assets fa ON fa.id = ds.asset_id
            WHERE ds.asset_id = $1 AND ${holdsMonthSql('ds.fiscal_period_id', '$2')}
              AND fa.entity_id = $4
              AND (ds.is_posted = true OR ds.schedule_type = $3)`,
          [asset.id, periodo.id, tipoDeCalendario, entityId]
        );
        if (existente.rows.some((r) => r.stands && r.is_posted)) return null;
        const replacesRow = existente.rows.some((r) => r.own);
        // El asiento PRIMERO, y la fila después con su id: es el orden que
        // impone el CHECK `depreciacion_posteada_con_asiento` de la 056, y es
        // el correcto —una fila que dice estar posteada sin poder decir dónde
        // es indistinguible de una marcada a mano—.
        const je = await createJournalEntry(
          entityId,
          fechaDelAsiento(periodo),
          JournalEntryType.AUTO_DEPRECIATION,
          `Monthly depreciation ${periodo.nombre} - ${asset.asset_name}`,
          [
            {
              account_id: asset.depreciation_expense_account_id,
              debit_amount: fila.depreciation_expense,
              credit_amount: null,
              description: `Depreciation - ${asset.asset_name}`,
            },
            {
              account_id: asset.accumulated_depreciation_account_id,
              debit_amount: null,
              credit_amount: fila.depreciation_expense,
              description: `Accumulated Depreciation - ${asset.asset_name}`,
            },
          ],
          userId,
          // Mismo client: la fila del calendario, el asiento y el activo
          // confirman (o abortan) juntos y no en conexiones distintas.
          // CONTRACT (MNE-001-1433): the month run, never another period that shares its last day.
          { sourceType: 'depreciation', sourceId: asset.id, autoPost: true, client, fiscalPeriodId: periodo.id }
        );

        // MNE-001-646 · THE DEAD ROW GOES BEFORE THE NEW ONE IS WRITTEN, of
        // either book: UNIQUE(asset, period, book) says a month is one row,
        // and the one there documents a charge the ledger reversed. Nothing
        // is lost: the entry, its mirror and their link stay in the ledger
        // (041). The scope and the dead predicate are INSIDE the statement,
        // so a live row is never touched; zero rows means another run already
        // replaced it, and this one must not post the month a second time.
        // MNE-001-885 · so does an unposted row of THIS book; the other
        // book's stays, and the pass after the loop rewrites it.
        if (replacesRow) {
          const removed = await client.query(
            `DELETE FROM depreciation_schedules ds
              USING fixed_assets fa
              WHERE ds.asset_id = $1 AND ds.fiscal_period_id = $2
                AND fa.id = ds.asset_id AND fa.entity_id = $3
                AND (${DEAD_ROW} OR (ds.is_posted = false AND ds.schedule_type = $4))`,
            [asset.id, periodo.id, entityId, tipoDeCalendario]
          );
          if ((removed.rowCount ?? 0) < 1) {
            throw new ValidationError({
              key: 'error.VALIDATION_ERROR.depreciation.row_replaced',
              params: { period: periodo.nombre },
            });
          }
        }

        // DEFECTO D · el asiento y los metadatos, atados a la fila. Y el
        // alcance por entidad DENTRO del SQL: el asset_id no entra crudo al
        // INSERT «porque la foránea ya lo validaba» —esa frase es la de la
        // cuarta fuga—, sino que la fila sólo nace si el activo es de esta
        // entidad.
        const insercion = await client.query(
          `INSERT INTO depreciation_schedules (
             id, asset_id, fiscal_period_id, depreciation_date,
             depreciation_expense, accumulated_depreciation, book_value,
             schedule_type, is_posted, journal_entry_id, calculation_metadata
           )
           SELECT $1, fa.id, $3, $4::date, $5, $6, $7, $8, true, $9, $10::jsonb
             FROM fixed_assets fa
            WHERE fa.id = $2 AND fa.entity_id = $11`,
          [
            uuidv4(),
            asset.id,
            periodo.id,
            fechaDelAsiento(periodo),
            fila.depreciation_expense,
            fila.accumulated_depreciation,
            fila.ending_book_value,
            tipoDeCalendario,
            je.id,
            JSON.stringify(metadatos),
            entityId,
          ]
        );
        if (insercion.rowCount !== 1) {
          throw new ValidationError({
            key: 'error.VALIDATION_ERROR.depreciation.row_not_written',
            params: { asset: asset.asset_number },
          });
        }

        // The card follows the live rows (see `refreshAssetCard`), in this
        // same transaction and scoped by entity inside its SQL.
        if ((await refreshAssetCard(client, entityId, asset.id)) !== 1) {
          throw new ValidationError({
            key: 'error.VALIDATION_ERROR.depreciation.card_not_updated',
            params: { asset: asset.asset_number },
          });
        }

        return je.id;
      });
      if (entryId === null) continue;

      // Client del llamador significa atestiguación del llamador, DESPUÉS del
      // commit: la cadena tiene que ver datos confirmados.
      attestEntryAsync(tenantId, entityId, entryId);

      processed++;
    } catch (err) {
      errors.push(assetFailed(asset.asset_number, reasonOf(err)));
    }
  }

  // MNE-001-885 · After the loop, so a month posted here is a live row the
  // pass sees. Its failure posts or unposts nothing: it is reported apart.
  let unposted: UnpostedBook;
  try {
    unposted = await writeUnpostedBook(entityId, periodo, criterios, taxYearStart, startedBases, posted, refused !== null);
  } catch (err) {
    unposted = { written: 0, errors: [reasonOf(err)] };
  }

  return { processed, errors, skipped, unposted };
}
