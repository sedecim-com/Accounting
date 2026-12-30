import { query } from '../../database/connection.js';
import { ValidationError } from '../../utils/errors.js';
import { FiscalPeriodStatus } from '../../types/index.js';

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
 *
 * Each step of the chain has one entry, and `LIMIT 1` tells the planner so: it
 * expects ten, and it priced a list of a few schedules so high that compiling
 * the statement took seconds.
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
                     FROM (SELECT * FROM chain LIMIT 1) chain JOIN journal_entries m ON m.id = chain.id AND m.entity_id = ${entity}
                    WHERE m.reversed_by_entry_id IS NOT NULL
                 ) SELECT COALESCE(SUM(chain.sign), 0) > 0
                     FROM chain JOIN journal_entries je ON je.id = chain.id AND ${inCut}) END)`;
}

/** The table where a run keeps one row per schedule and period, and how its rows name their entries. */
interface RunRows {
  table: string;
  /** The alias the row has in the caller's statement. */
  alias: string;
  /** The column of what the row belongs to, which the run writes as the entry's `source_id`. */
  owner: string;
  /** The column of the entry's date: the last day of the period run. */
  day: string;
  entity: string;
  sources: readonly string[];
}

/**
 * MNE-001-852 · SQL: the entry that backs the row's month in the ledger at a
 * cut, or NULL. It is the one the row names, or one the run posted for the same
 * month before it: a month reversed and run again keeps one row, which names the
 * last entry, and reversing the first mirror puts the FIRST one back. Read by
 * the row alone, that month was in the ledger and owed at once, and the run
 * posted it again.
 *
 * One entry for each row, so two of them standing count once, and the ledger is
 * apart from its schedules by the other. An entry no row names belongs to one row
 * only, even where December and period 13, which end the same day, have one each.
 */
function monthEntrySql(r: RunRows, inCut?: string): string {
  const s = r.alias;
  return `(SELECT run.id FROM journal_entries run
         WHERE run.entity_id = ${r.entity} AND (run.id = ${s}.journal_entry_id OR (
                 run.source_id = ${s}.${r.owner} AND run.entry_date = ${s}.${r.day}
                 AND run.source_type IN (${r.sources.map((x) => `'${x}'`).join(', ')})
                 AND NOT EXISTS (SELECT 1 FROM ${r.table} named WHERE named.${r.owner} = run.source_id AND named.journal_entry_id = run.id)
                 AND ${s}.id = (SELECT n.id FROM ${r.table} n
                                 WHERE n.${r.owner} = run.source_id AND n.${r.day} = run.entry_date AND n.is_posted
                                 ORDER BY (n.fiscal_period_id = run.fiscal_period_id) DESC, n.id LIMIT 1)))
           AND ${ledgerHoldsEntrySql('run.id', r.entity, inCut)}
         ORDER BY (run.id = ${s}.journal_entry_id) DESC, run.created_at DESC, run.id LIMIT 1)`;
}

/** The entry of a row `s` of `prepaid_amortization_schedules` (`monthEntrySql`). */
export function amortizationEntrySql(inCut?: string): string {
  return monthEntrySql({
    table: 'prepaid_amortization_schedules', alias: 's', owner: 'prepaid_expense_id', day: 'amortization_date', entity: 's.entity_id',
    sources: ['prepaid_amortization', 'deferred_revenue_recognition'],
  }, inCut);
}

/** The entry of a row `ds` of `depreciation_schedules`, which has no entity of its own (`monthEntrySql`). */
export function depreciationEntrySql(entity: string, inCut?: string): string {
  return monthEntrySql({
    table: 'depreciation_schedules', alias: 'ds', owner: 'asset_id', day: 'depreciation_date', entity, sources: ['depreciation'],
  }, inCut);
}
