import type pg from 'pg';
import Decimal from 'decimal.js';
import { query, withTransaction } from '../../../database/connection.js';
import type { TranslationKey } from '../../../i18n/index.js';
import { ConflictError, ValidationError, type ErrorMessageKey } from '../../../utils/errors.js';
import { getPolicy } from '../../policy/policy-service.js';
import { splitByContributionMonth } from '../tax-engine/tax-tables.js';
import { CONTRIBUTIONS_ELSEWHERE_DETAIL } from '../mx/employment-subsidy.js';
import { CERTIFIED_LEAVE_DETAIL, imssShareInMonth, type CertifiedLeaveDetail } from '../mx/disability-leave.js';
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
//    cubre. Su idempotencia es de otra clase: el importe se RECALCULA desde
//    todos los recibos del mes y se sobreescribe, en vez de sumarse; and where
//    the payslips of today do not say whom the row counted, it is what it was
//    plus what enters (`bookQuotasOfMonth`, MNE-001-1099). El candado contra dos
//    cierres simultáneos es un pg_advisory_xact_lock, que es de la base y no
//    del proceso: dos instancias de la app comparten la base, no la memoria.
//  · Ninguna de las dos cosas basta cuando entre los dos cierres CAMBIA LA
//    RESPUESTA DEL PANEL, que es lo que un panel existe para permitir:
//    `provision_cuotas_patronales` mueve el pasivo entre el renglón de la
//    corrida y el del mes. Por eso, al
//    escribir, se barre el apunte que este mismo cierre acaba de dejar
//    obsoleto — sólo si el reemplazo ya está escrito, sólo dentro de la misma
//    corrida y sólo si el viejo sigue en 'pending'—, y se dice en un hallazgo.
//    La dirección que NO se puede barrer —el renglón mensual, que agrega
//    varias corridas— sale como hallazgo bloqueante en vez de callarse.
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
// `pending define` used to take any answer, so a firm could answer `mensual` and
// the row was 'resolved' with that value. A ternary folded it into the DEFAULT
// while the result still said `provisionDefinida: true`: the system applied its
// default and signed it as the firm's criterion. `getPolicy` stops at such a row
// since MNE-001-1276; this is the reader's own guard for the same thing.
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
  /**
   * Only the approval says so, in the transaction that approves the run: none
   * of its quotas is booked yet. Without it the run is BOOKED AGAIN, and what is
   * not seen booked may be inside a row that does not say whom it counted.
   */
  first?: boolean;
}

/**
 * A run is not booked again, because what was booked of its quotas cannot be
 * told (MNE-001-1099). Whoever holds the transaction rolls it back.
 */
export class QuotasUndetermined extends ConflictError {
  readonly finding: HallazgoNomina;
  constructor(run: string, rows: string[]) {
    const mensaje = { key: 'payroll.finding.run_quotas_undetermined', params: { run, rows: rows.join('; ') } } as const;
    super(mensaje);
    this.finding = { codigo: 'run_quotas_undetermined', severidad: 'bloqueante', mensaje };
  }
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
  keepStarts: string[] = [f.periodStart]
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
  // `keepStarts` names the sibling rows THIS closing writes for the same tax: a
  // period straddling two months books one row per month (#231), and sweeping
  // by "any other period_start" would delete the other month's share.
  const viejos = await client.query(
    `DELETE FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3
        AND tax_type = $4 AND jurisdiction = $5
        AND period_start <> ALL($6::date[]) AND status = 'pending'`,
    [f.tenantId, f.entityId, f.payRunId, f.taxType, f.jurisdiction, keepStarts]
  );

  return {
    accion: r.rows[0].insertado ? 'creado' : 'actualizado',
    reubicados: viejos.rowCount ?? 0,
  };
}

/**
 * El renglón MENSUAL, que no pertenece a una corrida y por eso el índice
 * parcial no lo cubre. Se recalcula y se sobreescribe; el candado contra dos
 * cierres a la vez es un lock consultivo de la transacción, que vive en la
 * base y por tanto lo comparten todas las instancias de la app.
 *
 * The caller holds that lock and the row (`holdQuotasOfMonth`). A pending row that becomes
 * zero is deleted ('retirado'): no run of the month owes it any more
 * (MNE-001-1099). `create` false writes no new row.
 */
async function apuntarMensual(
  client: pg.PoolClient,
  f: FilaPasivo,
  importeEsCero: boolean,
  create: boolean
): Promise<AccionPasivo | 'retirado' | null> {
  if (importeEsCero) {
    const gone = await client.query(
      `DELETE FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id IS NULL
          AND tax_type = $3 AND jurisdiction = $4 AND period_start = $5::date
          AND status = 'pending'`,
      [f.tenantId, f.entityId, f.taxType, f.jurisdiction, f.periodStart]
    );
    if ((gone.rowCount ?? 0) > 0) return 'retirado';
  }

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
  if (importeEsCero || !create) return null;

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

/** One payslip's employer contributions with the period they were earned in. */
interface PayslipAmounts {
  imss: string | null;
  infonavit: string | null;
  /** The certified leave of its period, when it has one (MNE-001-1258). */
  certified_leave: CertifiedLeaveDetail | null;
  period_start: string;
  period_end: string;
}

/**
 * What a set of payslips owes for the month starting on `monthStart`: each
 * payslip split by contribution days on its own, then added (#231). The SUA
 * file adds the same per-payslip shares, so the two tie out to the cent.
 * The IMSS of a period with a certified leave is split by what each month owes
 * (`imssShareInMonth`), since those days cost only retirement; INFONAVIT keeps them.
 */
function shareInMonth(
  payslips: PayslipAmounts[],
  column: 'imss' | 'infonavit',
  monthStart: string
): Decimal {
  const month = monthStart.slice(0, 7);
  return payslips.reduce((sum, p) => {
    const onLeave = column === 'imss' ? imssShareInMonth(p.certified_leave, 'employer', p.imss, month) : null;
    if (onLeave) return sum.plus(onLeave);
    const share = splitByContributionMonth(p.period_start, p.period_end, p[column] ?? '0').find(
      (s) => s.start.slice(0, 7) === month
    );
    return share ? sum.plus(share.amount) : sum;
  }, new Decimal(0));
}

function aColumna(importe: string): string {
  return new Decimal(importe).toDecimalPlaces(ESCALA_COLUMNA, Decimal.ROUND_HALF_UP).toFixed(
    ESCALA_COLUMNA
  );
}

const MONTHLY_QUOTAS = ['imss_employer', 'infonavit_employer'] as const;

/**
 * The month-end rows of one month, held by this transaction, and what they say
 * once held. Taking them twice waits for nobody.
 *
 * TWO LOCKS, EACH FOR A DIFFERENT NEIGHBOUR. The advisory one puts in line the
 * approvals, the voids and the backfill of the month, also when it has no row
 * yet. Whoever records a payment does not take it: they change the row. So the
 * rows are held as well, and whether they are pending is read AFTER that and
 * does not change until the end.
 *
 * POSTGRES WRITES THE IDS OF THE KEY, here and nowhere else. The key is text,
 * and the tenant of the backfill comes as somebody typed it: in capitals, in
 * braces or without hyphens it is the same company for every query and another
 * lock, so a void went past a month the backfill was adding again.
 */
async function holdQuotasOfMonth(
  client: pg.PoolClient, scope: { tenantId: string; entityId: string }, monthStart: string
): Promise<Array<{ tax_type: string; amount: string; pending: boolean }>> {
  for (const taxType of MONTHLY_QUOTAS) {
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext(concat_ws('|', $1::uuid, $2::uuid, $3::text, 'MX', $4::text))::bigint)`,
      [scope.tenantId, scope.entityId, taxType, monthStart]
    );
  }
  const { rows } = await client.query<{ tax_type: string; amount: string; pending: boolean }>(
    `SELECT tax_type, amount::text, status = 'pending' AS pending FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id IS NULL AND jurisdiction = 'MX'
        AND tax_type = ANY($3::text[]) AND period_start = $4::date
      ORDER BY tax_type COLLATE "C" FOR UPDATE`,
    [scope.tenantId, scope.entityId, MONTHLY_QUOTAS, monthStart]
  );
  return rows;
}

type PayslipAmountsHere = PayslipAmounts & { here: boolean };

const QUOTA_COLUMNS = [
  ['imss_employer', 'imss', 'monthly', fechaLimiteDia17],
  ['infonavit_employer', 'infonavit', 'bimestral', fechaLimiteBimestral],
] as const;
type QuotaColumn = (typeof QUOTA_COLUMNS)[number][1];

/** A row of employer quotas a run holds by itself. */
export interface OwnQuotaRow { tax_type: string; period_start: string; period_end: string; amount: string }

/**
 * A payslip of the month, with its run, its worker, the rows that run holds by
 * itself, whether the run is the one asked about (`asked`), and whether its
 * worker is of the entity, and of Mexico, today (`here`). Postgres compares the ids: the one a
 * person typed may be written in capitals, in braces or with no hyphens.
 */
type PayslipOfMonth = PayslipAmounts & { run_id: string; employee_id: string; asked: boolean; here: boolean; own: Array<OwnQuotaRow & { id: string }> };

/** Whether a row of a run is of this month too: its dates touch it. */
const ofMonth = (row: OwnQuotaRow, monthStart: string): boolean =>
  row.period_start <= finDeMes(monthStart) && row.period_end >= monthStart;

/**
 * The payslips of the entity's runs whose period touches the month: those of
 * the approved and paid runs, and of `alsoRun` whatever its status. `here` false
 * is a worker who is of another entity TODAY; who counts it is the caller's.
 */
async function payslipsOfMonth(
  client: pg.PoolClient,
  { tenantId, entityId }: { tenantId: string; entityId: string },
  monthStart: string,
  alsoRun: string | null = null
): Promise<PayslipOfMonth[]> {
  const { rows } = await client.query<PayslipOfMonth>(
    `SELECT pr.id AS run_id, e.id AS employee_id, (pr.id = $6::uuid) IS TRUE AS asked, (e.entity_id = $2 AND e.country_code = 'MX') AS here,
            p.imss_employer::text AS imss, p.infonavit_employer::text AS infonavit,
            p.calculation_details -> $5::text AS certified_leave,
            pp.period_start::text AS period_start, pp.period_end::text AS period_end,
            own.held AS own
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
      CROSS JOIN LATERAL (
             SELECT COALESCE(json_agg(json_build_object('id', l.id, 'tax_type', l.tax_type, 'amount', l.amount::text,
                      'period_start', l.period_start::text, 'period_end', l.period_end::text)), '[]'::json) AS held
               FROM employer_tax_liabilities l
              WHERE l.tenant_id = $1 AND l.entity_id = $2 AND l.pay_run_id = pr.id AND l.tax_type = ANY($7::text[])) own
      WHERE p.tenant_id = $1 AND ps.entity_id = $2
        AND (pr.status IN ('approved', 'paid') OR pr.id = $6::uuid)
        AND pp.period_start <= $4::date AND pp.period_end >= $3::date`,
    [tenantId, entityId, monthStart, finDeMes(monthStart), CERTIFIED_LEAVE_DETAIL, alsoRun, MONTHLY_QUOTAS]
  );
  return rows;
}

/**
 * What the month owes for a tax beside the rows the runs hold by themselves: a
 * run approved while the panel said `por_corrida` keeps its own, and adding it
 * to the month too counts it twice.
 *
 * BY MONTH, NOT BY RUN. A run across two months has a row in each, and once one
 * of them is deposited the other can still pass to the month: it is out only of
 * the months the DATES of its rows touch. A row an earlier version booked whole
 * runs from one month into the other, so it keeps the run out of both. The
 * amounts say nothing here: a row added the workers of the entity on its day,
 * and the payslips read now are those of today's.
 */
const holdsItself = (p: PayslipOfMonth, taxType: string, monthStart: string): boolean =>
  p.own.some((r) => r.tax_type === taxType && ofMonth(r, monthStart));

function owedByMonth(payslips: PayslipOfMonth[], taxType: string, column: QuotaColumn, monthStart: string): Decimal {
  return shareInMonth(payslips.filter((p) => !holdsItself(p, taxType, monthStart)), column, monthStart);
}

/** How many sums are followed before it is said that the row cannot be told apart. */
const MOST_SUMS = 5000;

/**
 * What the runs that stay owe, for EVERY choice of workers whose quotas add up
 * to the row: one answer when the row can only be read one way, several when
 * two choices leave different amounts, none when nothing adds up. Null when
 * there are too many choices to follow, which is as good as several. `goes` is
 * what the row may have of a worker that is not to stay in it.
 */
export function restsThatAddUp(
  workers: Array<{ goes: Decimal; stays: Decimal }>, row: string, holds: (sum: Decimal) => boolean
): Decimal[] | null {
  const zero = new Decimal(0);
  let sums = new Map<string, [Decimal, Decimal]>([['0 0', [zero, zero]]]);
  for (const worker of workers) {
    const next = new Map(sums);
    for (const [goes, stays] of sums.values()) {
      const sum: [Decimal, Decimal] = [goes.plus(worker.goes), stays.plus(worker.stays)];
      if (!sum[1].greaterThan(row)) next.set(sum.join(' '), sum);
    }
    if (next.size > MOST_SUMS) return null;
    sums = next;
  }
  const rests = new Map([...sums.values()].filter(([goes, stays]) => holds(goes.plus(stays))).map(([, stays]) => [stays.toFixed(), stays]));
  return [...rests.values()];
}

type MonthRow = FilaPasivo & { accion: AccionPasivo | 'retirado' };

/** Writes what one month owes for one tax, by the rules of `apuntarMensual`. */
async function writeQuotaOfMonth(
  client: pg.PoolClient,
  { tenantId, entityId }: { tenantId: string; entityId: string },
  monthStart: string,
  [taxType, , frecuencia, dueDateOf]: (typeof QUOTA_COLUMNS)[number],
  owed: Decimal,
  create: boolean
): Promise<MonthRow | null> {
  const periodEnd = finDeMes(monthStart);
  const importe = aColumna(owed.toFixed(2));
  const fila: FilaPasivo = {
    tenantId, entityId, payRunId: null, taxType, jurisdiction: 'MX',
    periodStart: monthStart, periodEnd, importe,
    fechaLimite: dueDateOf(periodEnd), frecuencia,
  };
  const accion = await apuntarMensual(client, fila, new Decimal(importe).isZero(), create);
  return accion && { ...fila, accion };
}

/**
 * The month-end rows, as `tax month`, that the payslips of today cannot correct:
 * the ones no longer pending, and those of a month some worker of it has left.
 */
async function fixedMonthsOf(client: pg.PoolClient, { tenantId, entityId }: { tenantId: string; entityId: string }): Promise<Set<string>> {
  const { rows } = await client.query<{ row: string }>(
    `SELECT concat_ws(' ', l.tax_type, l.period_start::text) AS row FROM employer_tax_liabilities l
      WHERE l.tenant_id = $1 AND l.entity_id = $2 AND l.pay_run_id IS NULL AND l.tax_type = ANY($3::text[])
        AND (l.status <> 'pending' OR EXISTS (
              SELECT 1 FROM paychecks p
                JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id AND pr.status IN ('approved', 'paid')
                JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
                JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
                JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
               WHERE p.tenant_id = $1 AND ps.entity_id = $2 AND pp.period_start <= l.period_end AND pp.period_end >= l.period_start
                 AND NOT (e.entity_id = $2 AND e.country_code = 'MX')
                 AND COALESCE(CASE l.tax_type WHEN 'imss_employer' THEN p.imss_employer ELSE p.infonavit_employer END, 0) <> 0))`,
    [tenantId, entityId, MONTHLY_QUOTAS]
  );
  return new Set(rows.map((r) => r.row));
}

/** The months ('YYYY-MM-01') a period touches. */
const monthsOf = (p: { period_start: string; period_end: string }): string[] =>
  splitByContributionMonth(p.period_start, p.period_end, 0).map((s) => inicioDeMes(s.start));

/** What a month-end row is written with. */
interface MonthToBook {
  monthStart: string;
  /** Every payslip of the month, with the rows its run keeps by itself. */
  payslips: PayslipOfMonth[];
  /** The rows of the month, as they were held. */
  stored: Array<{ tax_type: string; amount: string; pending: boolean }>;
  /** What the run being booked brings to the row, by tax: all it owes the first time, and later what passes from its own rows. */
  enters: (taxType: string, column: QuotaColumn) => Decimal;
}

/**
 * The month-end rows of one month, in the mode `mensual_al_cierre`.
 *
 * THE ROW IS WHAT IT WAS PLUS WHAT ENTERS (MNE-001-1099): booking a run moves
 * its quotas and changes nobody else's. The payslips of the month, added again
 * with the workers of today, are the second reading, and not the rule: they
 * leave out a worker who is of another entity since, whose quota is in the row
 * and in no other place, so a run booked twice lost it. When both readings agree
 * there is nothing to choose, and booking twice gives the same row.
 *
 * WHEN THEY DO NOT, the payslips correct the row (an earlier version counted a
 * run twice, or booked it whole in one month) only if they can be trusted: no
 * worker of the month has left, and no run in it touches a month whose row
 * cannot be corrected (`fixedMonthsOf`), where its quota may be whole. Otherwise the approval
 * keeps the sum, and a run booked again keeps it if the quotas of those who left
 * explain the difference to the cent; if not, the month is `undetermined`.
 *
 * THE LOCK COMES BEFORE THE READ, and both are the caller's. Two approvals, or
 * an approval and a void, of the same month take turns, and the second one
 * reads the payslips after the first one committed.
 */
async function bookQuotasOfMonth(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  { monthStart, payslips, stored, enters }: MonthToBook,
  { first, fixed }: { first: boolean; fixed: () => Promise<Set<string>> }
): Promise<{ rows: MonthRow[]; undetermined: string[] }> {
  // LAS DOS ENTIDADES, la del calendario de la corrida y la del trabajador, y
  // por la misma razón que en el camino por corrida: si sólo se acotara por el
  // calendario, el recibo de un trabajador de la entidad hermana entraría en
  // ESTE pasivo mensual, y el aviso de recibos_de_otra_entidad_en_la_corrida
  // estaría diciendo que quedó fuera mientras el renglón del mes lo lleva dentro.
  const rows: MonthRow[] = [];
  const undetermined: string[] = [];
  for (const quota of QUOTA_COLUMNS) {
    const [taxType, column] = quota;
    const row = stored.find((r) => r.tax_type === taxType);
    const today = owedByMonth(payslips.filter((p) => p.here), taxType, column, monthStart);
    let owed = today;
    // A settled row is not written, whatever is owed.
    if (row?.pending !== false) {
      const sum = enters(taxType, column).plus(row?.amount ?? 0);
      const inRow = payslips.filter((p) => !holdsItself(p, taxType, monthStart) && !shareInMonth([p], column, monthStart).isZero());
      const left = inRow.filter((p) => !p.here);
      const same = (x: Decimal) => aColumna(x.toFixed(2)) === aColumna(sum.toFixed(2));
      const wholeElsewhere = async () => {
        const rowsFixed = await fixed();
        return inRow.some((p) => monthsOf(p).some((m) => m !== monthStart && rowsFixed.has(`${taxType} ${m}`) && !holdsItself(p, taxType, m)));
      };
      if (!same(today) && ((row && left.length > 0) || await wholeElsewhere())) {
        const explained = first || restsThatAddUp(
          left.map((p) => ({ goes: new Decimal(0), stays: shareInMonth([p], column, monthStart) })), sum.toFixed(2), (x) => same(today.plus(x))
        )?.length;
        if (!explained) {
          undetermined.push(`${taxType} MX ${monthStart.slice(0, 7)}`);
          continue;
        }
        owed = sum;
      }
    }
    const written = await writeQuotaOfMonth(client, scope, monthStart, quota, owed, true);
    if (written) rows.push(written);
  }
  return { rows, undetermined };
}

/** What a run that is booked again, `por_corrida`, has to leave written for one tax. */
type OwnToBook = Array<{ start: string; end: string; amount: string }>;

/**
 * The rows of its own that a run booked again is left with, for one tax
 * (MNE-001-1099): what is pending and what was deposited, added, stays the same.
 * Null when that cannot be told.
 *  · A month one of its settled rows touches is not written again.
 *  · A month with no row of the run, when the run or a month it touches has
 *    another that may have it: the row of a month does not say which runs it
 *    counted, so writing it here could owe again what was paid.
 *  · A pending row stays as it is when a worker of the run is of another entity
 *    today: only that row has their quota. One an earlier version booked whole
 *    is split by the payslips that add up to it, all of them or those of today.
 */
function ownRowsToBook(
  stretches: Array<{ start: string; end: string }>, payslips: PayslipAmountsHere[], column: QuotaColumn,
  own: Array<OwnQuotaRow & { pending: boolean }>, monthHasRow: boolean
): OwnToBook | null {
  const touches = (r: OwnQuotaRow, s: { start: string }) => ofMonth(r, inicioDeMes(s.start));
  const settled = own.filter((r) => !r.pending);
  const pending = own.filter((r) => r.pending);
  const free = stretches.filter((s) => !settled.some((r) => touches(r, s)));
  if (pending.some((r) => stretches.some((s) => touches(r, s) && !free.includes(s)))) return null;
  const share = (of: PayslipAmountsHere[], s: { start: string }) => new Decimal(aColumna(shareInMonth(of, column, s.start).toFixed(2)));
  const today = payslips.filter((p) => p.here);
  const uncovered = free.filter((s) => !share(today, s).isZero() && !pending.some((r) => touches(r, s)));
  if (uncovered.length > 0 && (monthHasRow || settled.length > 0)) return null;
  const written = (amountOf: (s: { start: string }) => Decimal): OwnToBook =>
    free.map((s) => ({ ...s, amount: amountOf(s).toFixed(2) })).filter((s) => !new Decimal(s.amount).isZero());
  const someoneLeft = payslips.some((p) => !p.here && !new Decimal(p[column] ?? 0).isZero());
  if (!someoneLeft || pending.length === 0) return written((s) => share(today, s));
  if (pending.every((r) => stretches.filter((s) => touches(r, s)).length === 1)) {
    return written((s) => {
      const row = pending.find((r) => touches(r, s));
      return row ? new Decimal(row.amount) : share(today, s);
    });
  }
  const whole = pending.reduce((sum, r) => sum.plus(r.amount), new Decimal(0));
  const counted = [payslips, today].find((of) => free.reduce((sum, s) => sum.plus(share(of, s)), new Decimal(0)).equals(whole));
  return counted ? written((s) => share(counted, s)) : null;
}

/** A month-end row the void of a run changed: `now` null when no run of the month owes it any more. */
export interface QuotaOfMonth { taxType: string; month: string; was: string; now: string | null }

type StoredQuota = { taxType: string; month: string; amount: string };

/**
 * Takes a run that was approved out of the month-end rows of the employer's
 * quotas (MNE-001-1099). They have no `pay_run_id` and add every approved run
 * of the month, so deleting the rows of the run leaves its quotas in them. The
 * caller has already set the run `voided` in the same transaction, and passes
 * the rows of its own it deleted: each month its period touches is left with the
 * runs that stay. No row is created.
 *
 * `settled` names the rows no longer pending of a tax the run has a share of,
 * WHATEVER THEIR AMOUNT. Such a row keeps an amount, a status and at most the
 * day of the payment: not its runs, nor when it was recorded. That what is left
 * adds up to what was paid proves nothing: of two runs with the same quota, the
 * second approved after the first was deposited, it holds for either one. So
 * the row may have the run in it, it is not rewritten, and the caller refuses
 * the void. A run with a row of its own is refused too: an earlier version
 * added it to the month as well.
 *
 * `undetermined`: A WORKER CAN BE OF ANOTHER ENTITY TODAY, and the row does not
 * say whom it counted. An approval counts the workers of the entity on its day,
 * and today's say nothing of that day: one may have left since and another come
 * back, with the same quota. So who is here now is not used. When no other run
 * owes anything of the month, nothing stays. When the row adds up with every
 * worker, all were in it. Otherwise every choice of workers that adds up to the
 * row is followed (`restsThatAddUp`), and what stays is written when all of them
 * leave the same amount; if not, or if nothing adds up, the caller refuses the
 * void. So it does when what stays is more than the row held, which a void
 * cannot cause.
 *
 * WHICH VERSION WROTE THE ROW is not known either. An earlier one added to it
 * the runs that hold a row of their own, and this one does not. When there is
 * such a run the row is read both ways, and what stays is written only when the
 * two readings leave the same amount.
 */
export async function takeOutOfMonthlyQuotas(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  payRunId: string,
  removed: OwnQuotaRow[]
): Promise<{ changed: QuotaOfMonth[]; settled: StoredQuota[]; undetermined: StoredQuota[] }> {
  const { tenantId } = scope;
  const { rows: [period] } = await client.query<{ period_start: string; period_end: string }>(
    `SELECT pp.period_start::text AS period_start, pp.period_end::text AS period_end
       FROM pay_runs pr JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
      WHERE pr.id = $1 AND pr.tenant_id = $2`,
    [payRunId, tenantId]
  );
  const changed: QuotaOfMonth[] = [];
  const settled: StoredQuota[] = [];
  const undetermined: StoredQuota[] = [];
  for (const s of splitByContributionMonth(period.period_start, period.period_end, 0)) {
    const monthStart = inicioDeMes(s.start);
    // Only a month that has these rows: in the mode `por_corrida` there is none.
    const stored = await holdQuotasOfMonth(client, scope, monthStart);
    if (stored.length === 0) continue;
    const month = monthStart.slice(0, 7);
    const payslips = await payslipsOfMonth(client, scope, monthStart, payRunId);
    for (const row of stored) {
      const quota = QUOTA_COLUMNS.find(([taxType]) => taxType === row.tax_type)!;
      const [taxType, column] = quota;
      const said = { taxType, month, amount: row.amount };
      const holds = (sum: Decimal) => new Decimal(aColumna(sum.toFixed(2))).equals(row.amount);
      const share = (of: PayslipOfMonth[]) => shareInMonth(of, column, monthStart);
      const asked = payslips.filter((p) => p.asked);
      const others = payslips.filter((p) => !p.asked);
      if (!row.pending) {
        if (!share(asked).isZero()) settled.push(said);
        continue;
      }
      const stay = others.filter((p) => !holdsItself(p, taxType, monthStart));
      let left: Decimal[] | null = [share(stay.filter((p) => p.here))];
      if (share(stay).isZero()) left = [share(stay)];
      else if (!share(payslips.filter((p) => !p.here)).isZero()) {
        const apart = removed.some((r) => r.tax_type === taxType && ofMonth(r, monthStart));
        const beside = others.filter((p) => holdsItself(p, taxType, monthStart));
        // Beside the runs that stay, the row has: this version, the run asked about unless it held its own row;
        // an earlier one, that run and every other with a row of its own.
        const readings = apart || beside.length > 0 ? [apart ? [] : asked, [...asked, ...beside]] : [asked];
        left = readings.reduce<Decimal[] | null>((found, goes) => {
          const rests = holds(share(goes).plus(share(stay)))
            ? [share(stay)]
            : restsThatAddUp([...new Set(payslips.map((p) => p.employee_id))].map((id) => ({
                goes: share(goes.filter((p) => p.employee_id === id)), stays: share(stay.filter((p) => p.employee_id === id)),
              })), row.amount, holds);
          return found && rests && [...found, ...rests];
        }, []);
      }
      if (!left?.length || !left.every((x) => x.equals(left[0])) || left[0].greaterThan(row.amount)) {
        undetermined.push(said);
        continue;
      }
      const written = await writeQuotaOfMonth(client, scope, monthStart, quota, left[0], false);
      if (written?.accion === 'retirado') changed.push({ taxType, month, was: row.amount, now: null });
      else if (written && !left[0].equals(row.amount)) changed.push({ taxType, month, was: row.amount, now: written.importe });
    }
  }
  return { changed, settled, undetermined };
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

async function acumular(
  client: pg.PoolClient,
  entrada: EntradaAcumulacion
): Promise<ResultadoAcumulacion> {
  const { tenantId, payRunId, first = false } = entrada;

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
    status: string;
    entity_id: string;
    period_start: string;
    period_end: string;
    pay_date: string;
  }>(
    `SELECT pr.status,
            ps.entity_id,
            pp.period_start::text AS period_start,
            pp.period_end::text AS period_end,
            pp.pay_date::text AS pay_date
       FROM pay_runs pr
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
      WHERE pr.id = $1 AND pr.tenant_id = $2
      FOR UPDATE OF pr`,
    [payRunId, tenantId]
  );
  if (corrida.rowCount === 0) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.pay_run_not_found', params: { payRunId } }, 'pay_run_id');
  }
  const c = corrida.rows[0];
  if (c.status !== 'approved' && c.status !== 'paid') {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.payroll.pay_run_not_closed', params: { payRunId, status: c.status } },
      'status'
    );
  }
  const entityId = c.entity_id;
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
    contributed_elsewhere: number;
    ajenos: number;
  }>(
    `SELECT COALESCE(SUM(p.imss_employer) FILTER (WHERE e.entity_id = $3), 0)::text AS imss,
            COUNT(*) FILTER (WHERE e.entity_id = $3)::int AS recibos,
            COUNT(*) FILTER (WHERE e.entity_id = $3
                               AND p.calculation_details -> $4::text IS NOT NULL)::int AS contributed_elsewhere,
            COUNT(*) FILTER (WHERE e.entity_id <> $3)::int AS ajenos
       FROM paychecks p
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1 AND p.pay_run_id = $2
        AND e.country_code = 'MX'`,
    [tenantId, payRunId, entityId, CONTRIBUTIONS_ELSEWHERE_DETAIL]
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
  // quota, and its zero says nothing about the SBC.
  const paychecksThatContribute = recibosMx - (propios.rows[0]?.contributed_elsewhere ?? 0);
  if (paychecksThatContribute > 0 && imssPropio.isZero()) {
    hallazgos.push({
      codigo: 'imss_patronal_en_cero',
      severidad: 'aviso',
      periodo: `${c.period_start} a ${c.period_end}`,
      mensaje: { key: 'payroll.finding.imss_patronal_en_cero', params: { count: paychecksThatContribute } },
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

  // BOOKING A RUN AGAIN CHANGES NO TOTAL (MNE-001-1099): of each month, what is
  // deposited and what is pending add up to the same after it, and doing it
  // twice is doing it once. What cannot be told is said, and nothing is written.
  const undetermined: string[] = [];
  const refuse = () => { if (undetermined.length > 0) throw new QuotasUndetermined(payRunId, undetermined); };

  if (criterioProvision === 'mensual_al_cierre') {
    // EL MISMO MES NO SE PROVISIONA POR LAS DOS VÍAS.
    //
    // `provision_cuotas_patronales` es una respuesta del panel, y una respuesta
    // se puede dar DESPUÉS del primer cierre. Cuando esta corrida ya dejó sus
    // renglones por corrida y ahora el criterio dice «mensual», el renglón del
    // mes se escribe unas líneas más abajo recalculado desde TODOS los recibos
    // del mes —incluidos los de esta corrida—, así que dejar los por corrida
    // en pie cuenta el IMSS patronal dos veces: una en su renglón y otra
    // dentro del agregado. Se barren aquí, antes de escribir el reemplazo, y
    // sólo los que siguen en 'pending'.
    //
    // A row whose month is already settled stays: that month is not written
    // again, so nothing would replace it (MNE-001-1099). So does a row that is
    // not what the month would add for the run, when a worker of it is of
    // another entity today: the month would leave their quota out.
    //
    // EACH MONTH IS READ ONCE, and that reading both decides which rows pass and
    // writes the month. A worker can change entity between two readings: with
    // one for each, the row was taken out counting them and the month was
    // written without them.
    //
    // THE MONTH IS HELD BEFORE ANY OF THAT, its rows too. With the rows left
    // free, one deposited after `own` was chosen kept what it had paid while
    // the row of the run, with a quota that was not in it, was already deleted.
    const scope = { tenantId, entityId };
    const stored = new Map<string, MonthToBook['stored']>();
    for (const monthStart of months) stored.set(monthStart, await holdQuotasOfMonth(client, scope, monthStart));
    const { rows: own } = await client.query<OwnQuotaRow & { id: string }>(
      `SELECT l.id, l.tax_type, l.amount::text, l.period_start::text, l.period_end::text
         FROM employer_tax_liabilities l
        WHERE l.tenant_id = $1 AND l.entity_id = $2 AND l.pay_run_id = $3
          AND l.tax_type IN ('imss_employer', 'infonavit_employer')
          AND l.status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM employer_tax_liabilities m
                           WHERE m.tenant_id = l.tenant_id AND m.entity_id = l.entity_id AND m.pay_run_id IS NULL
                             AND m.tax_type = l.tax_type AND m.jurisdiction = l.jurisdiction AND m.status <> 'pending'
                             AND m.period_start <= l.period_end AND m.period_end >= l.period_start)
        FOR UPDATE`,
      [tenantId, entityId, payRunId]
    );
    const read: Array<{ monthStart: string; payslips: PayslipOfMonth[] }> = [];
    for (const monthStart of months) {
      read.push({ monthStart, payslips: await payslipsOfMonth(client, scope, monthStart, payRunId) });
    }
    const passes = own.filter((r) => {
      const column = QUOTA_COLUMNS.find(([taxType]) => taxType === r.tax_type)![1];
      const added = (here: boolean) => read.filter((m) => ofMonth(r, m.monthStart)).reduce(
        (sum, m) => sum.plus(shareInMonth(m.payslips.filter((p) => p.asked && p.here === here), column, m.monthStart)), new Decimal(0)
      );
      const today = aColumna(added(true).toFixed(2));
      return new Decimal(r.amount).equals(today) || (added(false).isZero() && new Decimal(r.amount).lessThan(today));
    });
    if (passes.length < own.length) {
      hallazgos.push({
        codigo: 'run_quotas_kept_beside_the_month',
        severidad: 'aviso',
        periodo: `${c.period_start} a ${c.period_end}`,
        mensaje: { key: 'payroll.finding.run_quotas_kept_beside_the_month', params: { count: own.length - passes.length } },
      });
    }
    const barridos = await client.query(
      `DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND entity_id = $2 AND id = ANY($3::uuid[])`,
      [tenantId, entityId, passes.map((r) => r.id)]
    );
    if ((barridos.rowCount ?? 0) > 0) {
      hallazgos.push({
        codigo: 'pasivo_por_corrida_absorbido_por_el_mensual',
        severidad: 'aviso',
        periodo: `${c.period_start} a ${c.period_end}`,
        mensaje: {
          key: 'payroll.finding.pasivo_por_corrida_absorbido_por_el_mensual',
          params: { count: barridos.rowCount ?? 0 },
        },
      });
    }

    const passed = new Set(passes.map((r) => r.id));
    let fixedRows: Promise<Set<string>> | undefined;
    const fixed = () => (fixedRows ??= fixedMonthsOf(client, scope));
    for (const { monthStart, payslips } of read) {
      const left = payslips.map((p) => ({ ...p, own: p.own.filter((r) => !passed.has(r.id)) }));
      const enters = (taxType: string, column: QuotaColumn): Decimal =>
        first || passes.some((r) => r.tax_type === taxType && ofMonth(r, monthStart))
          ? owedByMonth(left.filter((p) => p.asked && p.here), taxType, column, monthStart)
          : new Decimal(0);
      const month = { monthStart, payslips: left, stored: stored.get(monthStart)!, enters };
      const booked = await bookQuotasOfMonth(client, scope, month, { first, fixed });
      undetermined.push(...booked.undetermined);
      for (const { accion, ...fila } of booked.rows) {
        if (accion !== 'retirado') renglones.push({ ...fila, accion });
      }
    }
    refuse();
  } else {
    // LA DIRECCIÓN CONTRARIA NO SE PUEDE BARRER, Y POR ESO SE DICE EN VOZ ALTA.
    //
    // Si el criterio era «mensual_al_cierre» y ahora es «por_corrida», existe
    // un renglón del mes con pay_run_id NULL que agrega VARIAS corridas —no
    // sólo ésta—, así que borrarlo se llevaría por delante el pasivo de las
    // demás. Escribir los renglones por corrida encima de él cuenta este mes
    // dos veces, y eso es una cifra falsa: se declara bloqueante para que
    // nadie presente el pasivo del mes sin resolver antes el solape a mano.
    //
    // A run BOOKED AGAIN writes nothing on top of it, nor of one already paid:
    // the row may have the run in it (`ownRowsToBook`).
    const { rows: monthRows } = await client.query<{ tax_type: string; amount: string; period_start: string; pending: boolean }>(
      `SELECT tax_type, amount::text, period_start::text, status = 'pending' AS pending FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id IS NULL
          AND tax_type IN ('imss_employer', 'infonavit_employer')
          AND period_start = ANY($3::date[])
        ORDER BY period_start, tax_type`,
      [tenantId, entityId, months]
    );
    const mensualVivo = monthRows.filter((r) => r.pending);
    if (mensualVivo.length > 0) {
      hallazgos.push({
        codigo: 'pasivo_mensual_y_por_corrida_a_la_vez',
        severidad: 'bloqueante',
        periodo: `${months[0]} a ${finDeMes(months[months.length - 1])}`,
        mensaje: {
          key: 'payroll.finding.pasivo_mensual_y_por_corrida_a_la_vez',
          params: { count: mensualVivo.length },
        },
        lists: {
          rows: mensualVivo.map((x) => ({
            key: 'payroll.finding.pasivo_mensual_y_por_corrida_a_la_vez.row' as const,
            params: { taxType: x.tax_type, amount: x.amount, monthStart: x.period_start },
          })),
        },
      });
    }

    // This run's payslips of this entity, each split by month on its own so
    // that the rows add up to exactly what the quota sheet carries.
    const { rows: payslips } = await client.query<PayslipAmountsHere>(
      `SELECT p.imss_employer::text AS imss, p.infonavit_employer::text AS infonavit,
              p.calculation_details -> $6::text AS certified_leave,
              $4::text AS period_start, $5::text AS period_end,
              (e.entity_id = $3 AND e.country_code = 'MX') AS here
         FROM paychecks p
         JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
        WHERE p.tenant_id = $1 AND p.pay_run_id = $2`,
      [tenantId, payRunId, entityId, c.period_start, c.period_end, CERTIFIED_LEAVE_DETAIL]
    );
    const { rows: own } = await client.query<OwnQuotaRow & { pending: boolean; due_date: string | null; deposit_frequency: string | null }>(
      `SELECT tax_type, amount::text, period_start::text, period_end::text, due_date::text, deposit_frequency, status = 'pending' AS pending
         FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3 AND tax_type = ANY($4::text[])
        ORDER BY period_start, tax_type FOR UPDATE`,
      [tenantId, entityId, payRunId, MONTHLY_QUOTAS]
    );
    for (const [taxType, column, frecuencia, dueDateOf] of QUOTA_COLUMNS) {
      const ownOfTax = own.filter((r) => r.tax_type === taxType);
      // The first time there is no row of the run, and none of the month can have it.
      const rows = ownRowsToBook(stretches, payslips, column, ownOfTax, !first && monthRows.some((r) => r.tax_type === taxType));
      if (!rows) {
        undetermined.push(`${taxType} MX ${months.map((m) => m.slice(0, 7)).join(', ')}`);
        continue;
      }
      for (const r of ownOfTax.filter((x) => !x.pending)) {
        renglones.push({
          taxType, jurisdiction: 'MX', periodStart: r.period_start, periodEnd: r.period_end, importe: r.amount,
          fechaLimite: r.due_date, frecuencia: r.deposit_frequency, payRunId, accion: 'intacto',
        });
      }
      const keepStarts = rows.map((x) => x.start);
      for (const { start, end, amount } of rows) {
        const fila: FilaPasivo = {
          tenantId, entityId, payRunId, taxType, jurisdiction: 'MX',
          periodStart: start, periodEnd: end, importe: amount,
          fechaLimite: dueDateOf(end), frecuencia,
        };
        const r = await apuntarPorCorrida(client, fila, keepStarts);
        reubicados += r.reubicados;
        if (r.accion) renglones.push({ ...fila, accion: r.accion });
      }
    }
    refuse();
  }

  // A SHARE THAT LANDS IN A MONTH ALREADY CLOSED IS SAID OUT LOUD (#231).
  //
  // The split writes into the months BEFORE the one holding `period_end`,
  // which the old whole-period rule never did. When such a month's IMSS or
  // INFONAVIT is already deposited, or its quota sheet already generated, this
  // share arrives after the month was settled: in month-end mode the
  // deposited row is left intact and the share stays out of the books, and in
  // either mode a SUA already produced for that month is short by it. Neither
  // is fixed here —a settled month is evidence—, so it is a finding that asks
  // for the complementary filing.
  const endMonth = inicioDeMes(c.period_end);
  for (const s of stretches) {
    const monthStart = inicioDeMes(s.start);
    if (recibosMx === 0 || monthStart === endMonth) continue;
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
    hallazgos.push({
      codigo: 'share_in_already_settled_month',
      severidad: 'aviso',
      periodo: `${s.start} a ${s.end}`,
      mensaje: {
        key: 'payroll.finding.share_in_already_settled_month',
        params: {
          days: s.days, start: s.start, end: s.end, monthStart, closedRows,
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
// second time; except a run that keeps rows of its own beside the month
// (MNE-001-1099), which is named every time, as `kept`, with nothing removed or
// added: somebody has to settle it. Without `apply` every transaction is rolled back and the
// result is the census of what `apply` would write.
//
// A legacy whole-period row that is no longer 'pending' is evidence of a
// payment and is never rewritten; re-accruing around it would book the other
// month's share a second time on top of it. That run is reported, not
// touched. So is a run whose quotas may be in the row of a month, or were
// booked for a worker who has left (MNE-001-1099): `undetermined`, the same in
// the census and with `apply`. The list of runs is read before any of them is held, so each one is
// asked again once it is: a row deposited meanwhile is reported too, and a run
// voided meanwhile is no longer of this list.
// ------------------------------------------------------------

export interface StraddleResplit {
  payRunId: string;
  entityId: string;
  periodStart: string;
  periodEnd: string;
  /**
   * `kept`: nothing changes, and the run holds rows that no month can take.
   * `undetermined`: what was booked of the run cannot be told, so nothing is written.
   */
  outcome: 'resplit' | 'skipped_settled' | 'kept' | 'undetermined';
  /** Liability rows of the entity that the re-accrual removes and adds. */
  removed: string[];
  added: string[];
  findings: HallazgoNomina[];
}

/** Thrown inside a re-accrual transaction to roll it back. */
class ResplitRehearsal extends Error {}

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

export async function resplitStraddlingLiabilities(
  tenantId: string,
  options: { apply: boolean }
): Promise<StraddleResplit[]> {
  const runs = await withTransaction((client) =>
    client.query<{ id: string; entity_id: string; period_start: string; period_end: string }>(
      `SELECT pr.id, ps.entity_id, pp.period_start::text AS period_start, pp.period_end::text AS period_end
         FROM pay_runs pr
         JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
         JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
        WHERE pr.tenant_id = $1 AND pr.status IN ('approved', 'paid')
          AND date_trunc('month', pp.period_start) <> date_trunc('month', pp.period_end)
        ORDER BY pp.period_start, pr.id`,
      [tenantId]
    )
  );

  const results: StraddleResplit[] = [];
  for (const run of runs.rows) {
    const base = {
      payRunId: run.id, entityId: run.entity_id,
      periodStart: run.period_start, periodEnd: run.period_end,
    };
    let found: StraddleResplit | null = null;
    try {
      await withTransaction(async (client) => {
        const { rowCount: stands } = await client.query(
          `SELECT 1 FROM pay_runs WHERE id = $1 AND tenant_id = $2 AND status IN ('approved', 'paid') FOR UPDATE`, [run.id, tenantId]);
        if (stands !== 1) throw new ResplitRehearsal();
        const { rows: whole } = await client.query<{ pending: boolean }>(
          `SELECT status = 'pending' AS pending FROM employer_tax_liabilities
            WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3 AND tax_type = ANY($4::text[])
              AND date_trunc('month', period_start) <> date_trunc('month', period_end)
            ORDER BY id FOR UPDATE`, [tenantId, run.entity_id, run.id, MONTHLY_QUOTAS]);
        if (whole.some((r) => !r.pending)) {
          found = { ...base, outcome: 'skipped_settled', removed: [], added: [], findings: [] };
          throw new ResplitRehearsal();
        }
        const before = await liabilitySnapshot(client, tenantId, run.entity_id);
        const accrual = await acumular(client, { tenantId, payRunId: run.id });
        const after = await liabilitySnapshot(client, tenantId, run.entity_id);
        const removed = before.filter((x) => !after.includes(x));
        const added = after.filter((x) => !before.includes(x));
        if (removed.length === 0 && added.length === 0) {
          const findings = accrual.hallazgos.filter((h) => h.codigo === 'run_quotas_kept_beside_the_month');
          if (findings.length > 0) found = { ...base, outcome: 'kept', removed, added, findings };
          throw new ResplitRehearsal();
        }
        found = { ...base, outcome: 'resplit', removed, added, findings: accrual.hallazgos };
        if (!options.apply) throw new ResplitRehearsal();
      });
    } catch (err) {
      if (err instanceof QuotasUndetermined) found = { ...base, outcome: 'undetermined', removed: [], added: [], findings: [err.finding] };
      else if (!(err instanceof ResplitRehearsal)) throw err;
    }
    if (found) results.push(found);
  }
  return results;
}

export { hallazgosQueBloquean };
export type { HallazgoNomina, CriterioEstadoIsn };
