import type pg from 'pg';
import Decimal from 'decimal.js';
import { query, withTransaction } from '../../../database/connection.js';
import type { TranslationKey } from '../../../i18n/index.js';
import { ConflictError, ValidationError, type ErrorMessageKey } from '../../../utils/errors.js';
import type { Queryable } from '../../../utils/sequence.js';
import { getPolicy } from '../../policy/policy-service.js';
import { monthsThatDoNotAddUp, planQuotaRows, type MonthOutOfTie, type PlannedRow, type QuotaRow, type QuotaTax, type RunQuota } from './quota-liability-plan.js';
import { splitByContributionMonth } from '../tax-engine/tax-tables.js';
import { CONTRIBUTIONS_ELSEWHERE_DETAIL } from '../mx/employment-subsidy.js';
import { PTU_EARNING } from '../mx/isr-exemption.js';
import {
  QUOTA_DAYS_DETAIL, addsTo, chargedNothingIn, chargedQuotasColumns, leaningPaychecks, movesOutOf, quotaInMonth, type ChargedQuotas,
} from '../mx/quota-days.js';
import {
  basesIsnDeCorrida,
  calcularIsn,
  hallazgosQueBloquean,
  type CriterioEstadoIsn,
  type HallazgoNomina,
} from '../mx/isn-calculator.js';
import { isnDueDate, isnStateRulesAt, type IsnStateRules } from '../mx/isn-state-rules.js';
import { accrueUsLiabilities } from '../usa/us-employer-liability.js';
import type { UsDepositSchedule } from '../usa/us-deposit-schedule.js';

// ============================================================
// EL PASIVO PATRONAL, APUNTADO
//
// `employer_tax_liabilities` nació en la migración 008 y hasta hoy se LEÍA y
// nadie la escribía: las formas 940 y 941 la suman, el doctor la clasifica
// como huérfana con nivel 'fail', y el tablero lleva un tramo con el criterio
// de E4.1 en rojo honesto diciéndolo. Una tabla vacía no rompe nada visible;
// hace que la forma declare CERO impuesto patronal, que es un dato falso ante
// la autoridad, no una función que falta.
//
// Aquí se escribe lo que el patrón debe por una corrida ya aprobada: el IMSS
// patronal, el INFONAVIT patronal y el ISN de cada estado, cada uno con su
// fecha límite.
//
// UN PASIVO POR ESTADO, NO UNO AGREGADO. Cada estado audita el suyo y cobra el
// suyo; un renglón «ISN nacional» de tres estados sumados no se puede pagar en
// ninguna ventanilla ni conciliar contra ninguna declaración.
//
// ONE PANEL KEY GOVERNS THIS, and it is not asked here:
// `provision_cuotas_patronales` says whether the employer IMSS and INFONAVIT are
// booked with EACH RUN (the default) or ONCE A MONTH, which is how they are paid.
// The month of the ISN is no longer a key: the law causes it at the payment
// (MNE-001-1351).
//
// CORRER EL CIERRE DOS VECES NO DUPLICA NADA, y no por una guarda de servicio:
//  · Los renglones por corrida se apoyan en `employer_tax_liab_una_por_corrida`
//    —el índice único parcial de la migración 067— con ON CONFLICT. El índice
//    es parcial porque `pay_run_id` es nulable por diseño y en SQL dos NULL no
//    son iguales: una UNIQUE normal dejaría pasar los repetidos sin avisar.
//  · El renglón MENSUAL sí tiene pay_run_id NULL, así que ese índice no lo
//    cubre. It is idempotent otherwise: its amount says which approved runs it
//    holds, and a run already in it is not added again. El candado contra dos
//    cierres simultáneos es un pg_advisory_xact_lock, que es de la base y no
//    del proceso: dos instancias de la app comparten la base, no la memoria.
//  · Neither is enough when the ANSWER OF THE PANEL changes between two closings,
//    which is what a panel is for: `provision_cuotas_patronales` moves the
//    liability between the row of the run and the row of the month. So each
//    month and tax keeps ONE rule, whatever the order of the answers: the row
//    of the month holds the quotas of the approved runs that have no row of
//    their own in it, and the two kinds add up to its paychecks (MNE-001-1434).
//    Provisioning by month absorbs the pending rows of EVERY run in the month,
//    not only those of the run being closed, and says it in a finding; one no
//    longer pending stays, and its run is left out of the row of the month.
//    What is approved after the row of the month was deposited is owed in a row
//    of its run. Provisioning by run leaves the row of the month as it is, with
//    the runs it already held, and a run it holds gets no row of its own when it
//    is accrued again, whether the row of the month was deposited or not.
//    WHAT GOES IS REPLACED BY THE SAME MONEY, by run, month and tax, and a row
//    the paychecks do not explain stays: `quota-liability-plan.ts` decides it, and
//    `writeQuotaRows` checks what the table holds before the transaction ends.
//    And every month of a run is added up: one that is not what its approved
//    paychecks charged is named (`quota_month_does_not_add_up`).
//
// NO SE PISA LO YA DEPOSITADO. Un renglón con status distinto de 'pending' ya
// se pagó o se dispensó; reescribirle el importe borraría la evidencia de lo
// que se pagó. Se deja intacto y se dice.
//
// NOR IS AN ISN ROW ALREADY STORED (MNE-001-1350). An earlier version wrote it
// with the 17th, in the month the period closed and on a wider base, and its
// entry may be posted: it is named with what the rule gives today, never moved.
// ============================================================

/** Los importes se escriben en una columna NUMERIC(14,2): se redondea aquí, a la vista. */
const ESCALA_COLUMNA = 2;

export type CriterioProvision = 'por_corrida' | 'mensual_al_cierre';

/** 'conservado': an unpaid ISN row an earlier version wrote, left as it was (MNE-001-1350). */
export type AccionPasivo = 'creado' | 'actualizado' | 'intacto' | 'conservado';

// ------------------------------------------------------------
// THE POLICY IS READ CLOSED, LIKE THE SUBSIDY'S
//
// `pending define` takes a free-form answer on purpose («A free-form value is
// accepted», policy-service.ts), so the firm may answer `mensual` and the row
// is 'resolved' with that value. A ternary folded it into the DEFAULT while the
// result still said `provisionDefinida: true`: the system applied its default
// and signed it as the firm's criterion.
//
// Se lanza en vez de avisar, y no contradice el «NO LANZA» de
// `acumularPasivoPatronal`: eso vale para lo que falta de CAPTURAR —una tasa
// que no está—, no para una decisión escrita que nadie está aplicando. Es la
// misma puerta que `leerRegistroDelSubsidio` en este mismo tramo.
// ------------------------------------------------------------

const PROVISIONES_CONOCIDAS: Record<string, CriterioProvision> = {
  por_corrida: 'por_corrida',
  mensual_al_cierre: 'mensual_al_cierre',
};

function exigirCriterio<T extends string>(
  conocidos: Record<string, T>,
  clave: string,
  valor: string,
  /** The refusal names the policy and says what hangs on its answer (MNE-001-730). */
  key: TranslationKey
): T {
  const criterio = conocidos[valor];
  if (!criterio) {
    const admitidos = Object.keys(conocidos);
    throw new ValidationError(
      { key, params: { value: valor, known: admitidos.join(', '), choices: admitidos.join('|') } },
      clave
    );
  }
  return criterio;
}

export function criterioProvisionDe(valor: string): CriterioProvision {
  return exigirCriterio(
    PROVISIONES_CONOCIDAS,
    'provision_cuotas_patronales',
    valor,
    'error.VALIDATION_ERROR.payroll.policy.provision_cuotas_patronales'
  );
}

export interface RenglonPasivo {
  taxType: string;
  jurisdiction: string;
  /** 'YYYY-MM-DD'. */
  periodStart: string;
  periodEnd: string;
  /** Importe tal como quedó en la tabla, dos decimales. */
  importe: string;
  /** null: a US state row (MNE-001-979), or an ISN of a state whose text was not read (MNE-001-1350). */
  fechaLimite: string | null;
  frecuencia: string | null;
  /** null en el renglón mensual, que no pertenece a una corrida sola. */
  payRunId: string | null;
  accion: AccionPasivo;
}

export interface ResultadoAcumulacion {
  entityId: string;
  criterioProvision: CriterioProvision;
  /** false = nadie contestó la política; se está usando su omisión. */
  provisionDefinida: boolean;
  criterioEstadoIsn: CriterioEstadoIsn;
  estadoIsnDefinido: boolean;
  /** `us_federal_deposit_schedule`, when the run has US paychecks of the entity (MNE-001-979). */
  usDepositSchedule?: { value: UsDepositSchedule; defined: boolean };
  renglones: RenglonPasivo[];
  hallazgos: HallazgoNomina[];
}

export interface EntradaAcumulacion {
  tenantId: string;
  payRunId: string;
  /** The run is approved in this transaction, so no row holds its quotas yet. Without it, one that has no row is looked for in the row of the month. */
  approving?: boolean;
}

// ------------------------------------------------------------
// FECHAS LÍMITE
//
// Las del IMSS y el INFONAVIT salen de la misma regla legal —día 17 del mes
// siguiente— y NO se ajustan a día hábil: el ajuste del art. 12 del CFF
// necesita un calendario de días inhábiles que este sistema no tiene, y
// moverla «al lunes» a ojo produciría una fecha que parece cierta.
//
// The ISN's is the day of each state, a dated fact read in
// ../mx/isn-state-rules.ts (MNE-001-1350).
// ------------------------------------------------------------

function partesDeFecha(fecha: string): { anio: number; mes: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(fecha);
  if (!m) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.date_unreadable', params: { date: fecha } }, 'fecha');
  }
  return { anio: Number(m[1]), mes: Number(m[2]) };
}

/** Date.UTC normaliza el desbordamiento: mes 13 es enero del año siguiente. */
function isoUtc(anio: number, mes: number, dia: number): string {
  return new Date(Date.UTC(anio, mes - 1, dia)).toISOString().slice(0, 10);
}

export function inicioDeMes(fecha: string): string {
  const { anio, mes } = partesDeFecha(fecha);
  return isoUtc(anio, mes, 1);
}

/** The first day of the month before, or after, that of the date. */
function monthBeside(date: string, by: -1 | 1): string {
  const { anio, mes } = partesDeFecha(date);
  return isoUtc(anio, mes + by, 1);
}

export function finDeMes(fecha: string): string {
  const { anio, mes } = partesDeFecha(fecha);
  // Día 0 del mes siguiente = último día de éste, sin tabla de meses ni bisiestos.
  return isoUtc(anio, mes + 1, 0);
}

/** IMSS: día 17 del mes siguiente al que cierra el periodo (LSS art. 39). */
export function fechaLimiteDia17(finPeriodo: string): string {
  const { anio, mes } = partesDeFecha(finPeriodo);
  return isoUtc(anio, mes + 1, 17);
}

/**
 * INFONAVIT (y el RCV que viaja con él): BIMESTRAL. Los bimestres son
 * ene-feb, mar-abr, … y se pagan el 17 del mes siguiente al que cierra el
 * bimestre — una nómina de enero no vence en febrero, vence el 17 de marzo.
 */
export function fechaLimiteBimestral(finPeriodo: string): string {
  const { anio, mes } = partesDeFecha(finPeriodo);
  const cierreDelBimestre = mes % 2 === 0 ? mes : mes + 1;
  return isoUtc(anio, cierreDelBimestre + 1, 17);
}

/** The two taxes this accrues of a paycheck: its column, how often it is paid and by when. */
const QUOTA_TAXES = [
  ['imss_employer', 'imss', 'monthly', fechaLimiteDia17],
  ['infonavit_employer', 'infonavit', 'bimestral', fechaLimiteBimestral],
] as const;

// ------------------------------------------------------------
// ESCRITURA
// ------------------------------------------------------------

export interface FilaPasivo {
  tenantId: string;
  entityId: string;
  payRunId: string | null;
  taxType: string;
  jurisdiction: string;
  periodStart: string;
  periodEnd: string;
  /** Ya redondeado a dos decimales. */
  importe: string;
  fechaLimite: string | null;
  frecuencia: string | null;
}

/**
 * El renglón de UNA corrida, apoyado en el índice único parcial de la 067.
 *
 * `xmax = 0` distingue la fila insertada de la actualizada en el RETURNING de
 * un ON CONFLICT: es sólo para el reporte —el llamador quiere saber si esto
 * creó o refrescó—, nunca para decidir nada.
 */
async function apuntarPorCorrida(
  client: pg.PoolClient,
  f: FilaPasivo,
  sweep = true
): Promise<{ accion: AccionPasivo | null; reubicados: number }> {
  const r = await client.query<{ insertado: boolean }>(
    `INSERT INTO employer_tax_liabilities (
       tenant_id, entity_id, pay_run_id, tax_type, jurisdiction,
       period_start, period_end, amount, due_date, deposit_frequency, status
     ) VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8, $9::date, $10, 'pending')
     ON CONFLICT (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction, period_start)
       WHERE pay_run_id IS NOT NULL
     DO UPDATE SET amount = EXCLUDED.amount,
                   period_end = EXCLUDED.period_end,
                   due_date = EXCLUDED.due_date,
                   deposit_frequency = EXCLUDED.deposit_frequency
       WHERE employer_tax_liabilities.status = 'pending'
     RETURNING (xmax = 0) AS insertado`,
    [
      f.tenantId, f.entityId, f.payRunId, f.taxType, f.jurisdiction,
      f.periodStart, f.periodEnd, f.importe, f.fechaLimite, f.frecuencia,
    ]
  );
  if (r.rowCount === 0) return { accion: 'intacto', reubicados: 0 };

  // EL MISMO IMPUESTO DE LA MISMA CORRIDA NO SE DEBE DOS VECES, NI AUNQUE
  // CAMBIE DE MES.
  //
  // El índice único de la 067 lleva `period_start` en la llave, y hace bien:
  // es lo que distingue el pasivo de enero del de febrero. Pero un renglón que
  // una versión anterior apuntó entero en el mes en que cierra el periodo ya no
  // es la llave de hoy: el ON CONFLICT no encuentra a quién pisar e inserta un
  // SEGUNDO renglón por la misma nómina. The ISN never gets here with an old
  // row: `acumular` keeps the stored one.
  //
  // Se barre sólo cuando acaba de escribirse el reemplazo, sólo dentro de la
  // MISMA corrida y el mismo impuesto y jurisdicción, y sólo si el viejo
  // sigue en 'pending': un renglón ya depositado es evidencia de un pago y no
  // se toca ni para reubicarlo.
  //
  // The IMSS and the INFONAVIT are not swept here (`sweep` false): a period
  // straddling two months books one row per month (#231), and which of its rows
  // go is decided by the money they hold (`quota-liability-plan.ts`).
  if (!sweep) return { accion: r.rows[0].insertado ? 'creado' : 'actualizado', reubicados: 0 };
  const viejos = await client.query(
    `DELETE FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3
        AND tax_type = $4 AND jurisdiction = $5
        AND period_start <> $6::date AND status = 'pending'`,
    [f.tenantId, f.entityId, f.payRunId, f.taxType, f.jurisdiction, f.periodStart]
  );

  return {
    accion: r.rows[0].insertado ? 'creado' : 'actualizado',
    reubicados: viejos.rowCount ?? 0,
  };
}

/**
 * El renglón MENSUAL, que no pertenece a una corrida y por eso el índice
 * parcial no lo cubre. Se sobreescribe con lo que dice el plan; el candado contra dos
 * cierres a la vez es un lock consultivo de la transacción, que vive en la
 * base y por tanto lo comparten todas las instancias de la app.
 */
async function apuntarMensual(
  client: pg.PoolClient,
  f: FilaPasivo,
  importeEsCero: boolean
): Promise<AccionPasivo | null> {
  const llave = [f.tenantId, f.entityId, f.taxType, f.jurisdiction, f.periodStart].join('|');
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [llave]);

  const upd = await client.query(
    `UPDATE employer_tax_liabilities
        SET amount = $6, period_end = $7::date, due_date = $8::date, deposit_frequency = $9
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id IS NULL
        AND tax_type = $3 AND jurisdiction = $4 AND period_start = $5::date
        AND status = 'pending'`,
    [
      f.tenantId, f.entityId, f.taxType, f.jurisdiction, f.periodStart,
      f.importe, f.periodEnd, f.fechaLimite, f.frecuencia,
    ]
  );
  if ((upd.rowCount ?? 0) > 0) return 'actualizado';

  // No se actualizó: o no existe, o existe y ya está depositado.
  const ya = await client.query(
    `SELECT status FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id IS NULL
        AND tax_type = $3 AND jurisdiction = $4 AND period_start = $5::date`,
    [f.tenantId, f.entityId, f.taxType, f.jurisdiction, f.periodStart]
  );
  if ((ya.rowCount ?? 0) > 0) return 'intacto';
  if (importeEsCero) return null;

  await client.query(
    `INSERT INTO employer_tax_liabilities (
       tenant_id, entity_id, pay_run_id, tax_type, jurisdiction,
       period_start, period_end, amount, due_date, deposit_frequency, status
     ) VALUES ($1, $2, NULL, $3, $4, $5::date, $6::date, $7, $8::date, $9, 'pending')`,
    [
      f.tenantId, f.entityId, f.taxType, f.jurisdiction,
      f.periodStart, f.periodEnd, f.importe, f.fechaLimite, f.frecuencia,
    ]
  );
  return 'creado';
}

/** An ISN row a run already has, and whether it is still unpaid. */
type StoredIsn = Omit<RenglonPasivo, 'accion'> & { pending: boolean };

async function storedIsnOf(
  client: pg.PoolClient, tenantId: string, entityId: string, payRunId: string
): Promise<StoredIsn[]> {
  const r = await client.query<StoredIsn>(
    `SELECT tax_type AS "taxType", jurisdiction, period_start::text AS "periodStart", period_end::text AS "periodEnd",
            amount::text AS importe, due_date::text AS "fechaLimite", deposit_frequency AS frecuencia,
            pay_run_id AS "payRunId", status = 'pending' AS pending
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3 AND tax_type = 'isn'
      ORDER BY period_start`,
    [tenantId, entityId, payRunId]
  );
  return r.rows;
}

/** Whether a stored ISN row is what the accrual writes today. */
function sameRow(stored: StoredIsn, row: FilaPasivo): boolean {
  return stored.periodStart === row.periodStart && stored.fechaLimite === row.fechaLimite
    && new Decimal(stored.importe).equals(row.importe);
}

/** «MX-JAL 2026-05 300.00, due 2026-06-17; today it would be 2026-05, due 2026-06-12». */
function keptIsnText(
  stored: Pick<StoredIsn, 'jurisdiction' | 'periodStart' | 'importe' | 'fechaLimite'>,
  monthStart: string,
  due: string | null,
  amount: string = stored.importe
): ErrorMessageKey {
  return {
    key: 'payroll.finding.isn_stored_liability_kept.row',
    params: {
      jurisdiction: stored.jurisdiction, storedMonth: stored.periodStart.slice(0, 7),
      storedAmount: stored.importe, storedDue: stored.fechaLimite ?? 'none',
      month: monthStart.slice(0, 7), due: due ?? 'none',
      amount: new Decimal(amount).equals(stored.importe) ? 'same' : amount,
    },
  };
}

function keptIsnFinding(rows: ErrorMessageKey[]): HallazgoNomina {
  return {
    codigo: 'isn_stored_liability_kept',
    severidad: 'aviso',
    mensaje: { key: 'payroll.finding.isn_stored_liability_kept', params: { count: rows.length } },
    lists: { rows },
  };
}

/**
 * The unpaid ISN rows among `ids` whose month or due date is not the one of
 * their payment and their state, for whoever reads the list. It writes nothing:
 * what was stored stays (MNE-001-1350).
 */
export async function storedIsnOutOfRule(tenantId: string, ids: readonly string[]): Promise<HallazgoNomina | null> {
  const { rows } = await query<{
    jurisdiction: string; periodStart: string; importe: string; fechaLimite: string | null; payDate: string;
  }>(
    `SELECT l.jurisdiction, l.period_start::text AS "periodStart", l.amount::text AS importe,
            l.due_date::text AS "fechaLimite", pp.pay_date::text AS "payDate"
       FROM employer_tax_liabilities l
       JOIN pay_runs pr ON pr.id = l.pay_run_id AND pr.tenant_id = l.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
      WHERE l.tenant_id = $1 AND l.id = ANY($2::uuid[]) AND l.tax_type = 'isn' AND l.status = 'pending'
      ORDER BY l.period_start, l.jurisdiction`,
    [tenantId, [...ids]]
  );
  const rules = new Map<string, IsnStateRules>();
  const kept: ErrorMessageKey[] = [];
  for (const row of rows) {
    if (!rules.has(row.payDate)) rules.set(row.payDate, await isnStateRulesAt(row.payDate));
    const rule = rules.get(row.payDate)!.get(row.jurisdiction.replace(/^MX-/, ''));
    const due = rule ? isnDueDate(rule, row.payDate) : null;
    const month = inicioDeMes(row.payDate);
    if (row.periodStart !== month || row.fechaLimite !== due) kept.push(keptIsnText(row, month, due));
  }
  return kept.length > 0 ? keptIsnFinding(kept) : null;
}

/**
 * What a set of payslips owes for the month starting on `monthStart`: each
 * payslip split by contribution days on its own, then added (#231). The SUA
 * file adds the same per-payslip shares, so the two tie out to the cent.
 */
function shareInMonth(payslips: ChargedQuotas[], column: 'imss' | 'infonavit', monthStart: string): Decimal {
  return payslips.reduce((sum, p) => sum.plus(quotaInMonth(p, `${column}_employer`, monthStart.slice(0, 7))), new Decimal(0));
}

/** Those rows, which the caller holds locked (`lockLiabilitiesOfRun`): no deposit changes one until the accrual ends. */
async function quotaRowsOf(
  client: pg.PoolClient, ctx: { tenantId: string; entityId: string }, from: string, to: string
): Promise<QuotaRow[]> {
  const { rows } = await client.query<QuotaRow>(
    `SELECT id, pay_run_id AS run, tax_type AS "taxType", period_start::text AS start, period_end::text AS "end",
            amount::text AS amount, status = 'pending' AS pending
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND tax_type IN ('imss_employer', 'infonavit_employer')
        AND period_start <= $4::date AND period_end >= $3::date
      ORDER BY period_start, tax_type COLLATE "C", id`,
    [ctx.tenantId, ctx.entityId, from, to]
  );
  return rows;
}

/**
 * What each approved run charged for each of these months, by tax: every
 * paycheck split on its own (`quotaInMonth`), and apart those of workers who are
 * of another entity today. A run is calculated only with workers of the entity
 * of its schedule, so theirs were charged here and they were moved since. In the
 * order the runs were approved, which is that in which a row of the month took them.
 */
async function quotasOfRuns(
  client: pg.PoolClient, ctx: { tenantId: string; entityId: string }, months: readonly string[]
): Promise<RunQuota[]> {
  const { rows } = await client.query<ChargedQuotas & { run: string; of_entity: boolean; first: string; last: string }>(
    `SELECT ${chargedQuotasColumns('p', 'pp.period_start', 'pp.period_end')}, pr.id AS run,
            pp.period_start::text AS first, pp.period_end::text AS last,
            e.entity_id = $2 AND e.country_code = 'MX' AS of_entity
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1 AND ps.entity_id = $2
        AND pr.status IN ('approved', 'paid')
        AND pp.period_start <= $4::date AND pp.period_end >= $3::date
      ORDER BY pr.approved_at NULLS LAST, pp.pay_date, pr.id`,
    [ctx.tenantId, ctx.entityId, months[0], finDeMes(months[months.length - 1])]
  );
  const crosses = (run: string) => rows.some((r) => r.run === run && inicioDeMes(r.first) !== inicioDeMes(r.last));
  return [...new Set(rows.map((r) => r.run))].flatMap((run) => {
    const [own, elsewhere] = [true, false].map((ofEntity) => rows.filter((r) => r.run === run && r.of_entity === ofEntity));
    return months.flatMap((month) => (['imss', 'infonavit'] as const).map((column): RunQuota => {
      const by = (split: (payslips: typeof rows) => Decimal) => ({ own: aColumna(split(own).toFixed(2)), elsewhere: aColumna(split(elsewhere).toFixed(2)) });
      const today = by((payslips) => shareInMonth(payslips, column, month));
      return {
        run, month: month.slice(0, 7), taxType: `${column}_employer`, ...today,
        moved: elsewhere.some((r) => !new Decimal(shareInMonth([r], column, month)).isZero()),
        ...(crosses(run) ? { earlier: SPLITS_OF_BEFORE.map((split) => by((payslips) => split(payslips, column, month))) } : {}),
      };
    }));
  });
}

/**
 * How versions before this one gave a month its part of a paycheck, which a row
 * of the month they wrote may still hold: by all the days of the pay period,
 * without the days it stored (MNE-001-1434), and whole in the month the period
 * ends in (#231). A period inside one month is alike in all of them.
 */
const SPLITS_OF_BEFORE: ((payslips: (ChargedQuotas & { first: string; last: string })[], column: 'imss' | 'infonavit', monthStart: string) => Decimal)[] = [
  (payslips, column, month) => shareInMonth(payslips.map((p) => ({ ...p, quota_months: null, period_start: p.first, period_end: p.last })), column, month),
  (payslips, column, month) => payslips.filter((p) => inicioDeMes(p.last) === month).reduce((sum, p) => sum.plus(p[`${column}_employer`]), new Decimal(0)),
];

/**
 * Writes what the plan says, and then reads the rows again: each planned one
 * holds its amount and every other is as it was, the deposited ones first of
 * all. If not, the transaction is refused and nothing of it stays. `after`: those rows.
 */
async function writeQuotaRows(
  client: pg.PoolClient, run: { tenantId: string; entityId: string; payRunId: string }, stretches: readonly { start: string; end: string }[],
  booked: readonly QuotaRow[], plan: ReturnType<typeof planQuotaRows>
): Promise<{ written: RenglonPasivo[]; after: QuotaRow[] }> {
  const { tenantId, entityId, payRunId } = run;
  const filaOf = (row: { taxType: QuotaTax; start: string; end: string; amount: Decimal.Value }, owner: string | null): FilaPasivo => {
    const [, , frecuencia, dueDateOf] = QUOTA_TAXES.find(([taxType]) => taxType === row.taxType)!;
    return {
      tenantId, entityId, payRunId: owner, taxType: row.taxType, jurisdiction: 'MX', periodStart: row.start, periodEnd: row.end,
      importe: aColumna(new Decimal(row.amount).toFixed()), fechaLimite: dueDateOf(row.end), frecuencia,
    };
  };
  const out: RenglonPasivo[] = [];
  if (plan.remove.length > 0) {
    await client.query(
      `DELETE FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND entity_id = $2 AND id = ANY($3::uuid[]) AND pay_run_id IS NOT NULL AND status = 'pending'`,
      [tenantId, entityId, plan.remove.map((x) => x.id)]
    );
  }
  for (const row of plan.ofMonth) {
    const fila = filaOf({ ...row, end: finDeMes(row.start) }, null);
    const accion = await apuntarMensual(client, fila, row.amount.isZero());
    if (accion) out.push({ ...fila, accion });
  }
  for (const row of plan.ofRun) {
    const fila = filaOf({ ...row, end: stretches.find((s) => s.start === row.start)!.end }, payRunId);
    const { accion } = await apuntarPorCorrida(client, fila, false);
    if (accion) out.push({ ...fila, accion });
  }
  for (const row of plan.settled) out.push({ ...filaOf(row, row.run), accion: 'intacto' });

  const monthsOfRun = stretches.map((s) => inicioDeMes(s.start));
  const after = await quotaRowsOf(client, run, monthsOfRun[0], finDeMes(monthsOfRun[monthsOfRun.length - 1]));
  const same = (x: QuotaRow, row: PlannedRow, owner: string | null) => x.taxType === row.taxType && x.run === owner && x.start === row.start;
  const planned = [...plan.ofMonth.map((row) => ({ row, owner: null })), ...plan.ofRun.map((row) => ({ row, owner: payRunId }))];
  const others = booked.filter((x) => !plan.remove.includes(x) && !planned.some(({ row, owner }) => same(x, row, owner)));
  const written = planned.filter(({ row, owner }) => !row.amount.isZero() || booked.some((x) => same(x, row, owner)));
  const holds = after.length === others.length + written.length
    && others.every((x) => after.some((y) => y.id === x.id && y.amount === x.amount && y.end === x.end && y.pending === x.pending))
    && written.every(({ row, owner }) => after.some((y) => same(y, row, owner) && y.pending && row.amount.equals(y.amount)));
  if (!holds) throw new ConflictError({ key: 'payrun.approve.quota_rows_not_as_planned', params: { id: payRunId } });
  return { written: out, after };
}

function aColumna(importe: string): string {
  return new Decimal(importe).toDecimalPlaces(ESCALA_COLUMNA, Decimal.ROUND_HALF_UP).toFixed(
    ESCALA_COLUMNA
  );
}

// ------------------------------------------------------------
// ACUMULACIÓN
// ------------------------------------------------------------

/**
 * Acumula el pasivo patronal de una corrida ya aprobada.
 *
 * NO LANZA por lo que falta de capturar: devuelve los hallazgos y deja que el
 * llamador decida. La razón es la misma que en el motor de la DIOT: con gente
 * en cinco estados, lanzar al primero que no tiene tasa obliga a capturar una,
 * volver a correr y descubrir la siguiente. Sí lanza por lo que es un error de
 * uso —corrida inexistente, o en un estado que todavía no debe nada—, porque
 * eso no es un dato que falte sino una llamada equivocada.
 *
 * `client` permite acumular DENTRO de la transacción que aprueba la corrida:
 * el pasivo y el cambio de estado entran juntos o no entra ninguno.
 */
export async function acumularPasivoPatronal(
  entrada: EntradaAcumulacion,
  client?: pg.PoolClient
): Promise<ResultadoAcumulacion> {
  if (client) return acumular(client, entrada);
  return withTransaction((c) => acumular(c, entrada));
}

/**
 * ONE ACCRUAL OF AN ENTITY AT A TIME (MNE-001-1434). What a run owes is
 * written after reading what the others wrote: the row of the month changes
 * from the amount it has, the due date of a US deposit from
 * what the other pay dates accumulated, and an approval refuses a move of
 * quotas that another one changed. Two at once would not see each other: the
 * second would overwrite the row of the month without the first.
 *
 * And it holds every IMSS and INFONAVIT row of the months of the run, those of
 * the other runs too: provisioning by month absorbs them, and a move of quotas
 * takes from them. A deposit under way is waited for and read as it was left;
 * one that comes later waits and reads what the approval wrote.
 *
 * Order of the locks, so that nobody waits in a circle: the run's row, the year
 * of the PTU, this one, and then the rows of the liability, by id. A deposit locks
 * only rows of the liability. They are of the transaction, and may be taken twice in it.
 */
export async function lockLiabilitiesOfRun(client: Queryable, run: EntradaAcumulacion): Promise<void> {
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('employer_liability:' || ps.entity_id::text, 0))
       FROM pay_runs pr
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
      WHERE pr.id = $1 AND pr.tenant_id = $2`,
    [run.payRunId, run.tenantId]
  );
  await client.query(
    `SELECT l.id
       FROM pay_runs pr
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
       JOIN employer_tax_liabilities l ON l.tenant_id = pr.tenant_id AND l.entity_id = ps.entity_id
      WHERE pr.id = $1 AND pr.tenant_id = $2 AND l.tax_type IN ('imss_employer', 'infonavit_employer')
        AND l.period_start < date_trunc('month', pp.period_end) + interval '1 month' AND l.period_end >= date_trunc('month', pp.period_start)
      ORDER BY l.id
        FOR UPDATE OF l`,
    [run.payRunId, run.tenantId]
  );
}

/** The months whose rows are not what their approved paychecks charged, with both amounts. */
function outOfTieFinding(months: readonly MonthOutOfTie[], periodo: string): HallazgoNomina {
  return {
    codigo: 'quota_month_does_not_add_up', severidad: 'aviso', periodo,
    mensaje: { key: 'payroll.finding.quota_month_does_not_add_up', params: { count: months.length } },
    lists: {
      rows: months.map((x) => ({
        key: 'payroll.finding.quota_month_does_not_add_up.row' as const,
        params: { taxType: x.taxType, month: x.month, booked: x.booked.toFixed(2), charged: x.charged.toFixed(2) },
      })),
    },
  };
}

async function acumular(
  client: pg.PoolClient,
  entrada: EntradaAcumulacion
): Promise<ResultadoAcumulacion> {
  const { tenantId } = entrada;

  // La corrida se BLOQUEA mientras se acumula: dos cierres simultáneos de la
  // misma corrida se ponen en fila, y el segundo ve lo que escribió el
  // primero en vez de competir con él por el índice único.
  //
  // La entidad NO viene del llamador: sale de la corrida por su calendario
  // (pay_runs no tiene entity_id; pay_schedules sí). Un entity_id de
  // parámetro es un entity_id que se puede equivocar, y employer_tax_liabilities
  // lo lleva como NOT NULL con llave foránea.
  //
  // Las fechas salen como texto: sin setTypeParser el driver devuelve un Date
  // a medianoche local y el mes de causación se corre en cuanto la máquina no
  // está en UTC.
  const corrida = await client.query<{
    id: string;
    status: string;
    entity_id: string;
    period_start: string;
    period_end: string;
    pay_date: string;
  }>(
    `SELECT pr.id,
            pr.status,
            ps.entity_id,
            pp.period_start::text AS period_start,
            pp.period_end::text AS period_end,
            pp.pay_date::text AS pay_date
       FROM pay_runs pr
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
      WHERE pr.id = $1 AND pr.tenant_id = $2
      FOR UPDATE OF pr`,
    [entrada.payRunId, tenantId]
  );
  if (corrida.rowCount === 0) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.pay_run_not_found', params: { payRunId: entrada.payRunId } }, 'pay_run_id');
  }
  const c = corrida.rows[0];
  // From here on, the id as the database writes it: PostgreSQL reads a UUID in capitals or
  // without hyphens, and the plan compares it with those of the rows (MNE-001-1434).
  const payRunId = c.id;
  if (c.status !== 'approved' && c.status !== 'paid') {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.payroll.pay_run_not_closed', params: { payRunId, status: c.status } },
      'status'
    );
  }
  const entityId = c.entity_id;
  await lockLiabilitiesOfRun(client, entrada);
  const ctxPolitica = { tenantId, entityId };

  const pProvision = await getPolicy(ctxPolitica, 'provision_cuotas_patronales', client);
  const criterioProvision = criterioProvisionDe(pProvision.value);

  const renglones: RenglonPasivo[] = [];
  const hallazgos: HallazgoNomina[] = [];
  /** Renglones de esta corrida que este cierre movió de mes. Ver apuntarPorCorrida. */
  let reubicados = 0;

  // ---- IMSS e INFONAVIT patronales, de los recibos de ESTA corrida ----
  //
  // El FILTER por entidad y el conteo de los AJENOS van en la misma consulta a
  // propósito: la entidad sale del calendario de la corrida, y si algún recibo
  // pertenece a un trabajador de OTRA entidad, acotar por entidad —que hay que
  // hacerlo, porque el pasivo es de una— lo dejaría fuera sin que nada lo diga.
  // Un recibo que no acumula pasivo es la misma omisión que esta pieza repara,
  // en pequeño; se cuenta y se avisa.
  const propios = await client.query<{
    imss: string;
    recibos: number;
    of_ptu: number;
    ajenos: number;
  }>(
    `SELECT COALESCE(SUM(p.imss_employer) FILTER (WHERE e.entity_id = $3), 0)::text AS imss,
            COUNT(*) FILTER (WHERE e.entity_id = $3)::int AS recibos,
            COUNT(*) FILTER (WHERE e.entity_id = $3
                               AND p.calculation_details -> $4::text IS NOT NULL
                               AND NOT EXISTS (SELECT 1 FROM paycheck_earnings pe
                                                WHERE pe.paycheck_id = p.id AND pe.earning_type <> $5))::int AS of_ptu,
            COUNT(*) FILTER (WHERE e.entity_id <> $3)::int AS ajenos
       FROM paychecks p
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1 AND p.pay_run_id = $2
        AND e.country_code = 'MX'`,
    [tenantId, payRunId, entityId, CONTRIBUTIONS_ELSEWHERE_DETAIL, PTU_EARNING]
  );
  const recibosMx = propios.rows[0]?.recibos ?? 0;
  const recibosAjenos = propios.rows[0]?.ajenos ?? 0;
  if (recibosAjenos > 0) {
    hallazgos.push({
      codigo: 'recibos_de_otra_entidad_en_la_corrida',
      severidad: 'aviso',
      periodo: `${c.period_start} a ${c.period_end}`,
      mensaje: { key: 'payroll.finding.recibos_de_otra_entidad_en_la_corrida', params: { count: recibosAjenos, entityId } },
    });
  }
  const imssPropio = new Decimal(propios.rows[0]?.imss ?? '0');

  // Recibos mexicanos sin un peso de cuota patronal es un síntoma, no un
  // resultado: casi siempre significa que el SBC del trabajador no está
  // capturado, y entonces el costo laboral de la corrida está incompleto.
  //
  // Except a paycheck whose days another paycheck of the period already
  // contributed (MNE-001-658): a year-end bonus paid in its own run owes no
  // quota, and its zero says nothing about the SBC. Nor does the zero of a
  // settlement paid in a period after the termination, once the days of that
  // one were charged (MNE-001-1434): without them, or with a hire date after
  // the period, the zero is said, whatever another run charged of the period.
  // Whether they still are is asked here: the other run may have been
  // calculated again without the worker. A paycheck of PTU owes none.
  const leaning = await leaningPaychecks(client, { tenantId, entityId, payRunId });
  // Each paycheck leans on one thing at most, so it is taken off once.
  const paychecksThatContribute = recibosMx - (propios.rows[0]?.of_ptu ?? 0) - leaning.filter((l) => l.own && l.covered).length;
  if (paychecksThatContribute > 0 && imssPropio.isZero()) {
    hallazgos.push({
      codigo: 'imss_patronal_en_cero',
      severidad: 'aviso',
      periodo: `${c.period_start} a ${c.period_end}`,
      mensaje: { key: 'payroll.finding.imss_patronal_en_cero', params: { count: paychecksThatContribute } },
    });
  }

  // A paycheck that charged less because another one had, when that one no
  // longer does: of this run, or of one approved before it that leaned on it.
  // CONTRACT: the finding `quotas_no_paycheck_charges` (MNE-001-1434).
  const uncovered = leaning.filter((l) => l.found && !l.covered);
  if (uncovered.length > 0) {
    hallazgos.push({
      codigo: 'quotas_no_paycheck_charges',
      severidad: 'aviso',
      periodo: `${c.period_start} a ${c.period_end}`,
      mensaje: { key: 'payroll.finding.quotas_no_paycheck_charges', params: { count: uncovered.length } },
      lists: {
        rows: uncovered.map((l) => ({
          key: `payroll.finding.quotas_no_paycheck_charges.${l.on}` as const,
          params: { employee: l.employee, start: l.period_start, end: l.period_end, terminated: l.terminated ?? '' },
          lists: {
            months: {
              join: '',
              items: l.gaps.map((gap) => ({ key: 'payroll.finding.quotas_no_paycheck_charges.month' as const, params: { ...gap } })),
            },
          },
        })),
      },
    });
  }

  // ONE STRETCH PER MONTH THE PERIOD TOUCHES (#231, owner decision
  // MNE-001-131). IMSS and INFONAVIT are split by the contribution days of
  // each month —the law fixes it, so it is not a panel key—, payslip by
  // payslip, through the same `splitByContributionMonth` the quota sheet reads.
  // Before, the whole period went to the month of its `period_end`, and a
  // week from February 25th to March 3rd was March's in the books and no
  // month's in the file. A period inside one month is a single stretch, the
  // row it always was.
  const stretches = splitByContributionMonth(c.period_start, c.period_end, 0);
  const months = stretches.map((s) => inicioDeMes(s.start));

  // This run's payslips of this entity, each split by month on its own so
  // that the rows add up to exactly what the quota sheet carries.
  const payslips = await client.query<ChargedQuotas>(
    `SELECT ${chargedQuotasColumns('p', '$4', '$5')}
       FROM paychecks p
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1 AND p.pay_run_id = $2
        AND e.entity_id = $3 AND e.country_code = 'MX'`,
    [tenantId, payRunId, entityId, c.period_start, c.period_end]
  );

  // WHICH ROWS GO AND WHICH ARE WRITTEN is decided in `quota-liability-plan.ts`,
  // with the answer of the panel: what goes is replaced by the same money, and
  // what was deposited is not stated again, whichever way each run was booked.
  const byMonth = criterioProvision === 'mensual_al_cierre';
  // The months beside those of the run are read too: how a run across two of them was split is in both.
  const last = finDeMes(months[months.length - 1]);
  const read = [monthBeside(months[0], -1), ...months, monthBeside(last, 1)];
  const rows = await quotaRowsOf(client, { tenantId, entityId }, read[0], finDeMes(read[read.length - 1]));
  const around = await quotasOfRuns(client, { tenantId, entityId }, read);
  const plan = planQuotaRows({ run: payRunId, approving: entrada.approving === true, byMonth, starts: stretches.map((s) => s.start), rows, quotas: around });
  const booked = rows.filter((r) => r.start <= last && r.end >= months[0]);
  const quotas = around.filter((q) => months.some((m) => m.startsWith(q.month)));
  const { written, after } = await writeQuotaRows(client, { tenantId, entityId, payRunId }, stretches, booked, plan);
  renglones.push(...written);
  const periodo = `${c.period_start} a ${c.period_end}`;
  if (byMonth && plan.remove.length > 0) {
    hallazgos.push({
      codigo: 'pasivo_por_corrida_absorbido_por_el_mensual', severidad: 'aviso', periodo,
      mensaje: { key: 'payroll.finding.pasivo_por_corrida_absorbido_por_el_mensual', params: { count: plan.remove.length } },
    });
  } else {
    reubicados += plan.remove.length;
  }
  // CONTRACT: the finding `quota_rows_left_as_they_were` (MNE-001-1434).
  if (plan.unproven.length > 0) {
    hallazgos.push({
      codigo: 'quota_rows_left_as_they_were', severidad: 'aviso', periodo,
      mensaje: { key: 'payroll.finding.quota_rows_left_as_they_were', params: { count: plan.unproven.length } },
      lists: {
        rows: plan.unproven.map((x) => ({
          key: `payroll.finding.quota_rows_left_as_they_were.${x.run ? 'run' : 'month'}` as const,
          params: { taxType: x.taxType, amount: x.amount, start: x.start, end: x.end, run: x.run ?? '' },
        })),
      },
    });
  }
  // THE OTHER DIRECTION: a row of the month that holds quotas booked by run too,
  // as a version before MNE-001-1434 left it when the answer of the panel
  // changed. It is a false figure, and it is said as blocking.
  if (plan.twice.length > 0) {
    hallazgos.push({
      codigo: 'pasivo_mensual_y_por_corrida_a_la_vez',
      severidad: 'bloqueante',
      periodo: `${months[0]} a ${finDeMes(months[months.length - 1])}`,
      mensaje: { key: 'payroll.finding.pasivo_mensual_y_por_corrida_a_la_vez', params: { count: plan.twice.length } },
      lists: {
        rows: plan.twice.map((x) => ({
          key: 'payroll.finding.pasivo_mensual_y_por_corrida_a_la_vez.row' as const,
          params: { taxType: x.taxType, amount: x.amount, monthStart: x.start },
        })),
      },
    });
  }

  // AND EVERY MONTH OF THE RUN IS ADDED UP, whatever the plan said: its rows as they are now against what its
  // approved paychecks charged. One that differs is named, and never passes for clean. One said to be counted
  // twice just above is not said again.
  // CONTRACT: the finding `quota_month_does_not_add_up` (MNE-001-1434).
  const outOfTie = monthsThatDoNotAddUp(quotas, after)
    .filter((x) => !plan.twice.some((row) => row.taxType === x.taxType && x.month === row.start.slice(0, 7)));
  if (outOfTie.length > 0) {
    hallazgos.push(outOfTieFinding(outOfTie, periodo));
  }

  // A SHARE THAT LANDS IN A MONTH ALREADY CLOSED IS SAID OUT LOUD (#231).
  //
  // The split writes into the months BEFORE the one holding `period_end`,
  // which the old whole-period rule never did. When such a month's IMSS or
  // INFONAVIT is already deposited, or its quota sheet already generated, this
  // share arrives after the month was settled: the deposited row is left
  // intact, the share is owed in a row of this run, and a SUA already produced
  // for that month is short by it. That one is not fixed here —a settled month
  // is evidence—, so it is a finding that asks for the complementary filing. A run whose payslips charged nothing in the
  // month adds nothing there and is not named: their days are of the next one
  // (someone hired in it), or another run had charged that month. The month of
  // `period_end` is named only when the run takes from it what it moves to
  // another (MNE-001-1434): its sheet then says more than the month has.
  const endMonth = inicioDeMes(c.period_end);
  for (const s of stretches) {
    const monthStart = inicioDeMes(s.start);
    const month = monthStart.slice(0, 7);
    if (monthStart === endMonth && !payslips.rows.some((p) => movesOutOf(p, month))) continue;
    if (payslips.rows.every((p) => chargedNothingIn(p, month))) continue;
    const settled = await client.query<{ closed_rows: number; sua_filings: number }>(
      `SELECT (SELECT COUNT(*) FROM employer_tax_liabilities
                WHERE tenant_id = $1 AND entity_id = $2
                  AND tax_type IN ('imss_employer', 'infonavit_employer')
                  AND period_end >= $3::date AND period_end <= $4::date
                  AND status <> 'pending')::int AS closed_rows,
              (SELECT COUNT(*) FROM tax_form_filings
                WHERE tenant_id = $1 AND entity_id = $2 AND form_type = 'sua'
                  AND tax_year = $5 AND period = $6)::int AS sua_filings`,
      [tenantId, entityId, monthStart, finDeMes(monthStart), Number(monthStart.slice(0, 4)), monthStart.slice(5, 7)]
    );
    const { closed_rows: closedRows, sua_filings: suaFilings } = settled.rows[0];
    if (closedRows === 0 && suaFilings === 0) continue;
    // WHAT IS SAID IS WHAT THE PAYSLIPS DO, each by its own sign: some may add to the month while others take from it. How
    // many days of the period the month has says neither, so no count of days is given.
    // CONTRACT: the texts of the finding `share_in_already_settled_month` (MNE-001-1434).
    const adding = payslips.rows.filter((p) => addsTo(p, month)).length;
    const moving = payslips.rows.filter((p) => movesOutOf(p, month)).length;
    hallazgos.push({
      codigo: 'share_in_already_settled_month',
      severidad: 'aviso',
      periodo: `${s.start} a ${s.end}`,
      mensaje: {
        key: moving === 0 ? 'payroll.finding.share_in_already_settled_month'
          : adding === 0 ? 'payroll.finding.share_in_already_settled_month.moved_out' : 'payroll.finding.share_in_already_settled_month.both',
        params: {
          adding, moving, monthStart, closedRows,
          settled: closedRows === 0 ? 'sua' : suaFilings === 0 ? 'rows' : 'both',
        },
      },
    });
  }

  // ---- ISN, uno por estado ----
  //
  // El ISN no lo gobierna `provision_cuotas_patronales`: esa política habla de
  // las cuotas de seguridad social. El ISN se apunta siempre con su corrida, in
  // the month of the PAYMENT and with its rate: the state laws read tax the
  // payment and cause it when it is made (Mexico City, art. 159). A fortnight of
  // December paid on 5 January is January's (MNE-001-1351).
  const { criterio: criterioEstadoIsn, criterioDefinido, bases, rules } = await basesIsnDeCorrida({
    tenantId, entityId, payRunId, payDate: c.pay_date, client,
  });
  const isn = await calcularIsn({
    bases,
    periodoInicio: c.period_start,
    periodoFin: c.period_end,
    fechaCausacion: c.pay_date,
    rules,
    client,
  });
  hallazgos.push(...isn.hallazgos);

  const stored = await storedIsnOf(client, tenantId, entityId, payRunId);
  const keptRows: ErrorMessageKey[] = [];
  for (const r of isn.porEstado) {
    const fila: FilaPasivo = {
      tenantId, entityId, payRunId,
      taxType: 'isn',
      // La jurisdicción lleva el estado, como 'US-CA' en el lado americano:
      // es lo que hace que dos estados sean dos renglones y no una suma.
      jurisdiction: `MX-${r.estado}`,
      periodStart: inicioDeMes(c.pay_date), periodEnd: finDeMes(c.pay_date), importe: aColumna(r.importe),
      fechaLimite: r.dueDate, frecuencia: r.depositFrequency,
    };
    const old = stored.find((x) => x.jurisdiction === fila.jurisdiction && !sameRow(x, fila));
    if (old) {
      renglones.push({ ...old, accion: old.pending ? 'conservado' : 'intacto' });
      if (old.pending) {
        keptRows.push(keptIsnText(old, fila.periodStart, fila.fechaLimite, fila.importe));
      }
      continue;
    }
    if (new Decimal(fila.importe).isZero()) continue;
    const r2 = await apuntarPorCorrida(client, fila);
    if (r2.accion) renglones.push({ ...fila, accion: r2.accion });
  }
  if (keptRows.length > 0) hallazgos.push({ ...keptIsnFinding(keptRows), periodo: `${c.period_start} a ${c.period_end}` });

  // ---- The United States: the 941, FUTA and each state (MNE-001-979) ----
  const us = await accrueUsLiabilities({
    client, tenantId, entityId, payRunId, payDate: c.pay_date,
    write: async (row) => {
      const written = await apuntarPorCorrida(client, row);
      return { action: written.accion, relocated: written.reubicados };
    },
    round: aColumna,
  });
  renglones.push(...us.rows);
  hallazgos.push(...us.findings);
  reubicados += us.relocated;

  // Un renglón que cambió de mes no es una duplicación evitada en silencio:
  // el pasivo del mes viejo baja y el del nuevo sube, y quien ya hubiera
  // mirado el calendario de vencimientos tiene que volver a mirarlo.
  if (reubicados > 0) {
    hallazgos.push({
      codigo: 'pasivo_reubicado_de_mes',
      severidad: 'aviso',
      periodo: `${c.period_start} a ${c.period_end}`,
      mensaje: { key: 'payroll.finding.pasivo_reubicado_de_mes', params: { count: reubicados } },
    });
  }

  const intactos = renglones.filter((r) => r.accion === 'intacto');
  if (intactos.length > 0) {
    hallazgos.push({
      codigo: 'pasivo_ya_depositado_no_se_toca',
      severidad: 'aviso',
      mensaje: {
        key: 'payroll.finding.pasivo_ya_depositado_no_se_toca',
        params: { count: intactos.length, rows: intactos.map((r) => `${r.taxType}/${r.jurisdiction}`).join(', ') },
      },
    });
  }

  return {
    entityId,
    criterioProvision,
    provisionDefinida: pProvision.defined,
    criterioEstadoIsn,
    estadoIsnDefinido: criterioDefinido,
    ...(us.schedule ? { usDepositSchedule: us.schedule } : {}),
    renglones,
    hallazgos,
  };
}

// ------------------------------------------------------------
// LEGACY ROWS OF A STRADDLING RUN (#231 review)
//
// Before the split, a run whose period crossed a month booked each employer
// contribution WHOLE, by `period_end`. Nothing re-closes an approved run
// —`approvePayRun` only takes a calculated one—, so after the split those
// rows would stay whole forever and the SUA cross-check, which reads by
// month, would block both months. This re-accrues such runs with the SAME
// `acumular` an approval runs, so there is one rule and not a second one
// written for the repair.
//
// Run by run, each in its own transaction and rehearsed first: the entity's
// liability rows are read before and after the re-accrual, and a run whose
// rows do not change is left out, so running it twice finds nothing the
// second time. Without `apply` every transaction is rolled back and the
// result is the census of what `apply` would write.
//
// A legacy whole-period row that is no longer 'pending' is evidence of a
// payment and is never rewritten; re-accruing around it would book the other
// month's share a second time on top of it. That run is reported, not
// touched.
//
// It moves quotas between rows and adds none that a row already holds
// (MNE-001-1434): a run that is in the row of the month, paid or not, gets no
// row of its own, whatever the panel says now. A month whose row holds quotas
// booked by run too is reported and not written: with
// `provision_cuotas_patronales` at «mensual_al_cierre» the repair leaves each
// run in it once. So is a row whose amount the paychecks do not explain. A run
// with no quotas, as those of the United States, has nothing to split.
//
// AND EACH MONTH IS RECONCILED WHOLE. A run approved after the row of its month
// was deposited, that a version before this one left in no row, is owed in one
// of its own, however many they are and also when its period is inside the
// month. A month that still does not add up to its paychecks is named
// (`quota_month_does_not_add_up`), by the first repair that leaves it so and
// also when no run explains it (`month_out_of_tie`): an empty answer means that
// all of them do.
// ------------------------------------------------------------

export interface StraddleResplit {
  /** Null for a month out of tie that no run explains: `periodStart` and `periodEnd` are its days. CONTRACT: `month_out_of_tie` (MNE-001-1434). */
  payRunId: string | null;
  entityId: string;
  periodStart: string;
  periodEnd: string;
  outcome: 'resplit' | 'skipped_settled' | 'skipped_counted_twice' | 'skipped_unproven' | 'month_out_of_tie';
  /** Liability rows of the entity that the re-accrual removes and adds. */
  removed: string[];
  added: string[];
  findings: HallazgoNomina[];
}

/** Thrown inside a re-accrual to undo it. */
class ResplitUndone extends Error {}

/** Runs one piece of the repair, that stays or is undone whole. */
type RepairStep = <T>(work: (client: pg.PoolClient) => Promise<T>) => Promise<T>;

/** The pieces of a rehearsal, in one transaction that its caller undoes: each reads what the ones before it left. */
const stepsOf = (client: pg.PoolClient): RepairStep => async (work) => {
  await client.query('SAVEPOINT resplit_step');
  try {
    return await work(client);
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT resplit_step');
    throw err;
  } finally {
    await client.query('RELEASE SAVEPOINT resplit_step');
  }
};

async function liabilitySnapshot(client: pg.PoolClient, tenantId: string, entityId: string): Promise<string[]> {
  const r = await client.query<{ row: string }>(
    `SELECT concat_ws(' ', tax_type, jurisdiction, COALESCE(pay_run_id::text, 'month'),
                      period_start::text, period_end::text, amount::text, status) AS row
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2
      ORDER BY 1`,
    [tenantId, entityId]
  );
  return r.rows.map((x) => x.row);
}

/** SQL: whether a whole-period row of the run, the kind booked before the split, is no longer pending. */
const WHOLE_ROW_SETTLED =
  `EXISTS (SELECT 1 FROM employer_tax_liabilities l
            WHERE l.tenant_id = pr.tenant_id AND l.pay_run_id = pr.id
              AND l.tax_type IN ('imss_employer', 'infonavit_employer')
              AND date_trunc('month', l.period_start) <> date_trunc('month', l.period_end)
              AND l.status <> 'pending')`;

/** An approved run to accrue again. `settled`: a whole-period row of it is no longer pending. */
interface RunToRepair { id: string; entity_id: string; period_start: string; period_end: string; settled: boolean }

/** The approved runs of the tenant that charged quotas: those whose period crosses a month or, with `ids`, those of them inside one. */
async function runsToRepair(client: pg.PoolClient, tenantId: string, ids: readonly string[] | null): Promise<RunToRepair[]> {
  const { rows } = await client.query<RunToRepair>(
    `SELECT pr.id, ps.entity_id, pp.period_start::text AS period_start, pp.period_end::text AS period_end,
            ${WHOLE_ROW_SETTLED} AS settled
       FROM pay_runs pr
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
      WHERE pr.tenant_id = $1 AND pr.status IN ('approved', 'paid')
        AND EXISTS (SELECT 1 FROM paychecks p
                     WHERE p.pay_run_id = pr.id AND p.tenant_id = pr.tenant_id
                       AND (p.imss_employer <> 0 OR p.infonavit_employer <> 0 OR p.calculation_details #> '{${QUOTA_DAYS_DETAIL},months}' IS NOT NULL))
        AND CASE WHEN $2::uuid[] IS NULL THEN date_trunc('month', pp.period_start) <> date_trunc('month', pp.period_end)
                 ELSE pr.id = ANY($2::uuid[]) AND date_trunc('month', pp.period_start) = date_trunc('month', pp.period_end) END
      ORDER BY pp.period_start, pr.id`,
    [tenantId, ids]
  );
  return rows;
}

/** Months of an entity, one or those a row joins, that do not add up, and the approved runs that charged something in them. */
interface EntityOutOfTie { entityId: string; months: string[]; gaps: MonthOutOfTie[]; runs: string[] }

/** The months of the tenant with approved runs, or with IMSS or INFONAVIT rows, where the rows are not what those runs charged. */
async function monthsOutOfTie(client: pg.PoolClient, tenantId: string): Promise<EntityOutOfTie[]> {
  const { rows } = await client.query<{ entity_id: string; months: string[] }>(
    `SELECT entity_id, array_agg(DISTINCT m::date::text COLLATE "C" ORDER BY m::date::text COLLATE "C") AS months
       FROM (SELECT ps.entity_id, pp.period_start, pp.period_end
               FROM pay_runs pr
               JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
               JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
              WHERE pr.tenant_id = $1 AND pr.status IN ('approved', 'paid')
              UNION ALL
             SELECT l.entity_id, l.period_start, l.period_end
               FROM employer_tax_liabilities l
              WHERE l.tenant_id = $1 AND l.tax_type IN ('imss_employer', 'infonavit_employer')) x
      CROSS JOIN LATERAL generate_series(date_trunc('month', x.period_start::timestamp), x.period_end::timestamp, interval '1 month') m
      GROUP BY entity_id ORDER BY entity_id`,
    [tenantId]
  );
  const found: EntityOutOfTie[] = [];
  for (const { entity_id: entityId, months } of rows) {
    const booked = await quotaRowsOf(client, { tenantId, entityId }, months[0], finDeMes(months[months.length - 1]));
    const joined: string[][] = [];
    for (const month of months) {
      const last = joined[joined.length - 1];
      if (last && booked.some((r) => r.start < month && r.end >= month)) last.push(month);
      else joined.push([month]);
    }
    for (const group of joined) {
      const quotas = await quotasOfRuns(client, { tenantId, entityId }, group);
      const its = booked.filter((r) => r.start <= finDeMes(group[group.length - 1]) && r.end >= group[0]);
      const gaps = monthsThatDoNotAddUp(quotas, its, group.map((m) => m.slice(0, 7)));
      if (gaps.length === 0) continue;
      const charging = quotas.filter((q) => gaps.some((g) => g.taxType === q.taxType) && !(new Decimal(q.own).isZero() && !q.moved));
      found.push({ entityId, months: group, gaps, runs: [...new Set(charging.map((q) => q.run))] });
    }
  }
  return found;
}

/** The months a result says are out of tie, as its finding has them. */
const gapsSaidBy = (x: StraddleResplit): { taxType: string; month: string; booked: string; charged: string }[] =>
  x.findings.filter((h) => h.codigo === 'quota_month_does_not_add_up').flatMap((h) => h.lists?.rows ?? [])
    .flatMap((r) => (typeof r === 'object' && r.params ? [r.params as { taxType: string; month: string; booked: string; charged: string }] : []));

/** Accrues one run again, and says what changed, or why nothing did; null when it had nothing to change and its months add up. */
async function accrueAgain(tenantId: string, run: RunToRepair, step: RepairStep): Promise<StraddleResplit | null> {
  const base = { payRunId: run.id, entityId: run.entity_id, periodStart: run.period_start, periodEnd: run.period_end };
  const untouched = (outcome: StraddleResplit['outcome'], findings: HallazgoNomina[] = []): StraddleResplit =>
    ({ ...base, outcome, removed: [], added: [], findings });
  if (run.settled) return untouched('skipped_settled');
  let found: StraddleResplit | null = null;
  const undo = (result: StraddleResplit | null) => {
    found = result;
    throw new ResplitUndone();
  };
  try {
    await step(async (client) => {
      const before = await liabilitySnapshot(client, tenantId, run.entity_id);
      const accrual = await acumular(client, { tenantId, payRunId: run.id });
      // Asked again: the row may have been deposited after the list was read. The accrual
      // waited for that deposit, or holds the row until the end (MNE-001-1434).
      const { rows: [now] } = await client.query<{ settled: boolean }>(
        `SELECT ${WHOLE_ROW_SETTLED} AS settled FROM pay_runs pr WHERE pr.id = $1 AND pr.tenant_id = $2`,
        [run.id, tenantId]
      );
      if (now.settled) undo(untouched('skipped_settled'));
      const said = (code: string) => accrual.hallazgos.some((h) => h.codigo === code);
      if (said('pasivo_mensual_y_por_corrida_a_la_vez')) undo(untouched('skipped_counted_twice', accrual.hallazgos));
      const after = await liabilitySnapshot(client, tenantId, run.entity_id);
      const removed = before.filter((x) => !after.includes(x));
      const added = after.filter((x) => !before.includes(x));
      if (removed.length === 0 && added.length === 0) {
        undo(said('quota_rows_left_as_they_were') || said('quota_month_does_not_add_up') ? untouched('skipped_unproven', accrual.hallazgos) : null);
      }
      found = { ...base, outcome: 'resplit', removed, added, findings: accrual.hallazgos };
    });
  } catch (err) {
    if (!(err instanceof ResplitUndone)) throw err;
  }
  return found;
}

/**
 * The repair, or what it would do. The rehearsal walks the same way, in one transaction that is undone at the end: two runs of
 * one month are read one after the other, as when they are written, and not each against the rows of today. Meanwhile it holds
 * the locks of the entities it went through.
 */

export async function resplitStraddlingLiabilities(
  tenantId: string,
  options: { apply: boolean }
): Promise<StraddleResplit[]> {
  if (options.apply) return resplitBy(tenantId, withTransaction);
  let found: StraddleResplit[] = [];
  try {
    await withTransaction(async (client) => {
      found = await resplitBy(tenantId, stepsOf(client));
      throw new ResplitUndone();
    });
  } catch (err) {
    if (!(err instanceof ResplitUndone)) throw err;
  }
  return found;
}

async function resplitBy(tenantId: string, step: RepairStep): Promise<StraddleResplit[]> {
  const results: StraddleResplit[] = [];
  /** Changed nothing, and its month does not add up: another run may be what it lacks, so it is said at the end and once. */
  const waiting: StraddleResplit[] = [];
  const again = async (runs: RunToRepair[]) => {
    for (const run of runs) {
      const result = await accrueAgain(tenantId, run, step);
      if (!result) continue;
      const named = result.findings.some((h) => h.codigo === 'quota_rows_left_as_they_were' || h.codigo === 'pasivo_mensual_y_por_corrida_a_la_vez');
      const crosses = run.period_start.slice(0, 7) !== run.period_end.slice(0, 7);
      (result.outcome === 'skipped_unproven' && !(named && crosses) ? waiting : results).push(result);
    }
  };
  await again(await step((client) => runsToRepair(client, tenantId, null)));

  // The months that still do not add up: a run inside one of them may be in no row either.
  const out = await step((client) => monthsOutOfTie(client, tenantId));
  await again(await step((client) => runsToRepair(client, tenantId, [...new Set(out.flatMap((x) => x.runs))])));

  // And what is left is never silent, whether a run explains it or not.
  const touches = (x: StraddleResplit, out: EntityOutOfTie) =>
    x.entityId === out.entityId && x.periodStart <= finDeMes(out.months[out.months.length - 1]) && x.periodEnd >= out.months[0];
  const names = (x: StraddleResplit, gap: MonthOutOfTie) => gapsSaidBy(x).some((g) =>
    g.taxType === gap.taxType && g.month === gap.month && gap.booked.equals(g.booked) && gap.charged.equals(g.charged));
  for (const month of await step((client) => monthsOutOfTie(client, tenantId))) {
    const near = results.filter((x) => touches(x, month));
    const untold = month.gaps.filter((gap) => !near.some((x) => x.outcome === 'skipped_counted_twice' || (x.outcome !== 'resplit' && names(x, gap))));
    if (untold.length === 0) continue;
    const said = waiting.find((x) => touches(x, month) && untold.every((gap) => names(x, gap)));
    const [periodStart, periodEnd] = [month.months[0], finDeMes(month.months[month.months.length - 1])];
    results.push(said ?? {
      payRunId: null, entityId: month.entityId, periodStart, periodEnd, outcome: 'month_out_of_tie', removed: [], added: [],
      findings: [outOfTieFinding(untold, `${periodStart}..${periodEnd}`)],
    });
  }
  return results;
}

export { hallazgosQueBloquean };
export type { HallazgoNomina, CriterioEstadoIsn };
