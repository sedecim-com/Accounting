import { query } from '../../database/connection.js';
import { AccountingError, ErrorCodes, ValidationError, type AppError } from '../../utils/errors.js';
import { FiscalPeriodStatus, type JournalEntry } from '../../types/index.js';
import { readSoftClosePosting, softCloseRefusal, softCloseVerdict } from './soft-close-posting.js';

// ============================================================
// EL PERIODO QUE SE ESTÁ CORRIENDO, ACOTADO POR ENTIDAD (D1)
//
// Este archivo no es un refactor de conveniencia: lo pidió por escrito el
// código que sustituye. `amortization-run.ts:86-93` dice, sobre su propia
// copia de esta consulta:
//
//   «La sustancia es idéntica y no puede divergir —una consulta de dos
//    columnas contra una tabla—; si aparece un TERCER motor periódico, lo que
//    toca es subir este ayudante a un módulo común con el nombre del llamador
//    como parámetro, no una tercera copia.»
//
// El motor de provisiones de prestaciones ES el tercer motor periódico. Así
// que sube aquí, con el nombre del motor como parámetro, que es lo único que
// separaba a las dos copias: un operador que corre el devengo de nómina no
// puede leer que le habla la depreciación.
//
// LO QUE LA CONSULTA DEFIENDE, y por lo que no se puede simplificar a
// `WHERE id = $1`: con el id de un periodo de OTRA entidad, la corrida fecharía
// y numeraría los asientos de ésta contra el calendario de aquélla. Que la
// corrida ya filtre sus propias filas por entidad no cubre esto — el periodo es
// el otro extremo del par, y la frontera de entidad va DENTRO del SQL.
// ============================================================

export interface PeriodoDeCorrida {
  id: string;
  inicio: Date;
  fin: Date;
  nombre: string;
  /** 1..13. El 13 es el de ajustes anuales, no un mes de operación. */
  numero: number;
  /** 'regular' | 'adjustment' | 'closing' (CHECK de la 001). */
  tipo: string;
  /**
   * El estado del periodo, tal cual lo guarda `fiscal_periods.status`.
   *
   * Un «periodo de la corrida» que no sabe si está cerrado está a medio
   * describir: el motor tiene que poder negarse ANTES de calcular, en vez de
   * dejar que la negativa aparezca al postear —donde el ensayo ya no la ve—.
   *
   * Va tipado con el enum y no como `string` a propósito: comparar una cadena
   * contra `FiscalPeriodStatus` compila, pasa el lint como advertencia y se
   * equivoca en silencio el día que alguien teclee 'hardclose'.
   */
  estado: FiscalPeriodStatus;
}

/**
 * MEDIANOCHE LOCAL, NUNCA UTC.
 *
 * `new Date('2026-12-01T00:00:00Z')` es medianoche UTC, que en México es el 30
 * de noviembre a las 18:00: el asiento se fecharía en el mes anterior —y
 * colgaría del periodo fiscal anterior— cuadrando igual de bien.
 *
 * Es la misma función que `depreciation.ts` y `prepaid-service.ts` exportan
 * para sus propios usos, y se repite aquí a propósito en vez de importarse:
 * un módulo de `accounting/` que importara de `assets/` invertiría la
 * dependencia, y traerse las ochocientas líneas de `prepaid-service` por dos
 * líneas de fecha ataría este ayudante al tramo equivocado. Lo que sí queda en
 * un solo sitio es lo que importaba —la consulta acotada por entidad—; una
 * normalización de fecha de dos líneas no es donde reaparecen los defectos de
 * este proyecto, y la de la consulta sí.
 */
function medianocheLocal(valor: Date | string): Date {
  if (typeof valor === 'string') return new Date(`${valor.slice(0, 10)}T00:00:00`);
  return new Date(valor.getFullYear(), valor.getMonth(), valor.getDate());
}

/** The runs that ask for their period here, as their refusal names them. */
export type PeriodRun = 'depreciation' | 'prepaid_amortization' | 'deferred_revenue' | 'benefit_accruals';

/**
 * @param run Cómo se llama la corrida EN EL MENSAJE DE ERROR. Es todo lo que
 *   distinguía a las dos copias anteriores, y no es cosmético: el mensaje lo
 *   lee un operador que está corriendo un cierre, y decirle que «la corrida de
 *   depreciación no cruza entidades» cuando está devengando la nómina lo manda
 *   a buscar el defecto al módulo equivocado.
 */
export async function periodoDeLaCorrida(
  entityId: string,
  fiscalPeriodId: string,
  run: PeriodRun
): Promise<PeriodoDeCorrida> {
  const r = await query<{
    id: string;
    start_date: Date;
    end_date: Date;
    period_name: string;
    period_number: number;
    period_type: string;
    status: FiscalPeriodStatus;
  }>(
    `SELECT id, start_date, end_date, period_name, period_number, period_type, status
       FROM fiscal_periods
      WHERE id = $1 AND entity_id = $2`,
    [fiscalPeriodId, entityId]
  );
  const fila = r.rows[0];
  if (!fila) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.run_period_not_of_entity',
      params: { period: fiscalPeriodId, run },
    });
  }
  return {
    id: fila.id,
    inicio: medianocheLocal(fila.start_date),
    fin: medianocheLocal(fila.end_date),
    nombre: fila.period_name,
    numero: fila.period_number,
    tipo: fila.period_type,
    estado: fila.status,
  };
}

/**
 * MNE-001-1433 · SQL: the id of the month that `fp`, a row of `fiscal_periods`,
 * stands for. A regular period is its own month; the year-end adjustment
 * period (13) spans the last day of the year's last month, so that month is
 * the one that owes its depreciation and its accruals: December in a calendar
 * year, June in one that starts in July.
 */
export const monthIdSql = (fp: string): string =>
  `(SELECT m.id FROM fiscal_periods m
     WHERE m.entity_id = ${fp}.entity_id AND m.fiscal_year_id = ${fp}.fiscal_year_id AND m.period_type = 'regular'
       AND (m.id = ${fp}.id OR (${fp}.period_type <> 'regular' AND ${fp}.end_date BETWEEN m.start_date AND m.end_date))
     ORDER BY m.period_number DESC LIMIT 1)`;

/**
 * MNE-001-1433 · SQL: `stored`, the period of a schedule row, holds the month
 * that `asked` stands for. It is that period, its month, or an adjustment
 * period of the same year that closes the same month: an earlier version
 * booked December in period 13, and that December is run whichever of the two
 * is asked about. The boxes, the plan and the brakes of the runs share it.
 */
export const holdsMonthSql = (stored: string, asked: string): string =>
  `${stored} IN (SELECT held.id FROM fiscal_periods held
     JOIN fiscal_periods asked ON asked.id = ${asked}
      AND asked.entity_id = held.entity_id AND asked.fiscal_year_id = held.fiscal_year_id
    WHERE held.id = asked.id OR ${monthIdSql('held')} = ${monthIdSql('asked')})`;

/**
 * MNE-001-1433 · SQL: whether the ledger, read at a cut, holds what the entry
 * `id` posted. A posted entry is only ever undone by its mirror, and a mirror
 * can be mirrored too, so the entries of the chain are counted with the sign
 * each one has in the ledger, and only those inside the cut: recognized in
 * December and reversed in period 13, December still holds it. The sign and
 * not the number of mirrors, because a mirror can be dated before the one it
 * undoes, and it must hold once at least: held twice at a cut, the second time
 * is a charge no schedule explains, and the close is the one to say so.
 *
 * `inCut` is a condition over the alias `je`; without it, the whole ledger, where
 * it says the same as `entryStands` (accruals/prepaid-service.ts). It is here and
 * a function because modules of `assets/` build constants with it while they load,
 * before that file has run when the cycle of imports starts there. `id` and
 * `entity` are read outside the alias `je`.
 */
export function ledgerHoldsEntrySql(id: string, entity: string, inCut = 'true'): string {
  return `EXISTS (
        SELECT 1 FROM journal_entries je
         WHERE je.id = ${id} AND je.entity_id = ${entity} AND je.status = 'posted'
           AND CASE WHEN je.reversed_by_entry_id IS NULL THEN ${inCut} ELSE (
                 WITH RECURSIVE chain AS (
                   SELECT je.id, 1 AS sign
                   UNION ALL
                   SELECT m.reversed_by_entry_id, -chain.sign
                     FROM chain JOIN journal_entries m ON m.id = chain.id AND m.entity_id = ${entity}
                    WHERE m.reversed_by_entry_id IS NOT NULL
                 ) SELECT COALESCE(SUM(chain.sign), 0) > 0
                     FROM chain JOIN journal_entries je ON je.id = chain.id AND ${inCut}) END)`;
}

/**
 * MNE-001-1433 · SQL: the ledger of the month that ends on `end` holds what the
 * entry `id` posted. By date: the adjustment period shares the last day, and what
 * it holds of its month counts for both. What the month owes is asked of its own
 * ledger; whether a run may post it, of the ledger as it stands (`entryStands`).
 */
export const heldByEndSql = (id: string, entity: string, end: string): string =>
  ledgerHoldsEntrySql(id, entity, `je.entry_date <= ${end}::date`);

/** MNE-001-1433 · SQL: number and date (`entry`, `entry_date`) of the last reversal of the entry `id`, or its own. */
export const lastOfChainSql = (id: string, entity: string): string =>
  `(WITH RECURSIVE last AS (
      SELECT f.id, f.reversed_by_entry_id FROM journal_entries f WHERE f.id = ${id} AND f.entity_id = ${entity}
      UNION ALL
      SELECT m.id, m.reversed_by_entry_id FROM last JOIN journal_entries m ON m.id = last.reversed_by_entry_id AND m.entity_id = ${entity}
    ) SELECT m.entry_number AS entry, to_char(m.entry_date, 'YYYY-MM-DD') AS entry_date
        FROM last JOIN journal_entries m ON m.id = last.id WHERE last.reversed_by_entry_id IS NULL)`;

/**
 * MNE-001-1433 · Why the ledger of a month and the ledger of today disagree about it: its entry was
 * `put_back` by a later date, or its schedule `cancelled` by one, and the month does not have it; or it
 * was `reversed` by a later date, and the month still has it. Or, `unproven`, the entries and the rows
 * do not tell what was charged. In none of the four is it run again (accruals/instalment-state.ts).
 */
export interface SettledLater {
  after: 'put_back' | 'cancelled' | 'reversed' | 'unproven';
  entry: string;
  entry_date: string;
  /** The day to date the reversal of `entry` with; none of a cancellation, which has its own way back. */
  reverse_on?: string;
}

/**
 * CONTRACT (MNE-001-1433): THE PERIOD OF A RUN THAT POSTS A MONTH, OR ITS REFUSAL.
 *
 * Depreciation, prepaid amortization and deferred revenue index their calendar
 * by month, and period 13 ends on the last day of December: run there, each
 * posts December's figure again, and the brake against a second run asks about
 * the period and not about the month, so nothing stops it. Refused before
 * anything is read or written, as the benefit accrual and the revaluation do,
 * and in the dry run too.
 */
export async function monthOfTheRun(
  entityId: string,
  fiscalPeriodId: string,
  run: Exclude<PeriodRun, 'benefit_accruals'>
): Promise<PeriodoDeCorrida> {
  const period = await periodoDeLaCorrida(entityId, fiscalPeriodId, run);
  if (period.tipo === 'regular') return period;
  const r = await query<{ period_name: string; status: FiscalPeriodStatus }>(
    `SELECT owes.period_name, owes.status
       FROM fiscal_periods fp
       JOIN fiscal_periods owes ON owes.id = ${monthIdSql('fp')} AND owes.entity_id = fp.entity_id
      WHERE fp.id = $1 AND fp.entity_id = $2`,
    [fiscalPeriodId, entityId]
  );
  const month = r.rows[0];
  throw new ValidationError({
    key: 'error.VALIDATION_ERROR.run_period_not_a_month',
    params: { period: period.nombre, run, month: month?.period_name ?? '', state: month?.status ?? 'none' },
  });
}

/**
 * CONTRACT (MNE-001-1433): WHY THE MONTH OF A RUN TAKES NO ENTRY, OR NULL.
 *
 * The entry of a run is booked into the month the run names, by its id. Its
 * date alone does not say so: on December 31 it takes the first period that
 * is not closed, and with December closed that is period 13. The preview and
 * the run ask here, with the period each one has just read, so a month that
 * closes between the two is refused in the same words. They ask only when
 * there is something to post: a closed month that owes nothing is not an error.
 */
export async function monthRefusal(
  scope: { tenantId: string; entityId: string },
  month: PeriodoDeCorrida,
  run: Exclude<PeriodRun, 'benefit_accruals'>,
  entry: Pick<JournalEntry, 'entry_type' | 'source_type'>
): Promise<AppError | null> {
  if (month.estado === FiscalPeriodStatus.HARD_CLOSE || month.estado === FiscalPeriodStatus.LOCKED) {
    return new ValidationError({
      key: 'error.VALIDATION_ERROR.run_month_closed',
      params: { month: month.nombre, run, state: month.estado },
    });
  }
  if (month.estado !== FiscalPeriodStatus.SOFT_CLOSE) return null;
  const answer = await readSoftClosePosting(scope);
  const posted = { ...entry, is_reversal: false };
  return softCloseVerdict(answer, posted) === 'refuse'
    ? new AccountingError(ErrorCodes.PERIOD_CLOSED, softCloseRefusal(month.nombre, answer, posted))
    : null;
}
