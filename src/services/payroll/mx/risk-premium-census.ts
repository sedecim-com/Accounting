import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { toCalendarDate } from '../../../utils/calendar-date.js';

// ============================================================
// THE CENSUS OF RECEIPTS THAT PAID THE SEEDED CLASS IV RISK PREMIUM
// (#1076, MNE-001-926)
//
// LSS art. 73 sets the mean work-risk premium of class IV at 4.65325 %.
// Migration 009 seeded 4.6325 %, and the employer quota read it for every
// employee in class '04' until a later migration corrected the value (the
// file whose name ends in CORRECTION_FILE_SUFFIX): each such receipt paid
// 0.02075 % of its contribution base too little. This names those receipts by
// approved or paid run. It reads, and writes nothing: how the premium left
// unpaid reaches the IMSS is a person's decision.
//
// A RECEIPT IS IN THE CENSUS BY FACTS, never by the text of a note:
//   · its run is approved or paid, in the entity asked for;
//   · its employee is in class '04'. A paycheck does not store the class it
//     was calculated with, so this is the class the employee carries TODAY;
//   · it contributed on a base (`taxable_wages_imss` above zero);
//   · it was written before the correction was applied
//     (`paychecks.created_at` against `public.migrations.executed_at`). A run
//     calculated again rewrites its paychecks, so a receipt recalculated after
//     the correction is not in it. With the correction not applied yet, every
//     such receipt is in it.
//
// HOW MUCH: the base × (the premium in force today for the start of the pay
// period − the seeded one), to the cent per receipt. The premium in force is
// read from `tax_parameters`; the seeded value is the identity of the defect,
// the number the correction looks for, and is charged to nobody. While the
// value in force is still the seeded one there is no difference to state, and
// the amount is null, not zero.
// ============================================================

/** What migration 009 seeded for class IV. Not a rate anything is charged with. */
export const SEEDED_CLASS_IV_PREMIUM = '0.046325';

/** The class whose seeded premium was wrong, as the employee's work-risk class column writes it. */
export const CLASS_IV = '04';

/** The file of the correction, whatever number it took in `public.migrations`. */
export const CORRECTION_FILE_SUFFIX = '_the_class_iv_risk_premium_is_what_the_law_says.sql';

/** The app pool, or any client of a database with the same schema. */
export interface CensusDatabase {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
}

/** One receipt that paid the seeded premium. */
export interface ClassFourReceipt {
  paycheckId: string;
  employeeNumber: string;
  /** The contribution base the receipt paid on (`paychecks.taxable_wages_imss`). */
  base: string;
  /** The premium left unpaid, to the cent; null while the value in force is still the seeded one. */
  unpaid: string | null;
}

/** The receipts of one run. */
export interface ClassFourRun {
  runId: string;
  status: string;
  /** YYYY-MM-DD. */
  periodStart: string;
  periodEnd: string;
  payDate: string;
  /** The premium `tax_parameters` holds today for the start of the period; null with no window. */
  premiumInForce: string | null;
  receipts: ClassFourReceipt[];
  base: string;
  unpaid: string | null;
}

/** The census of one entity. */
export interface ClassFourPremiumCensus {
  entityId: string;
  /** When the correction was applied to this database (ISO); null if it has not been. */
  correctedAt: string | null;
  runs: ClassFourRun[];
  base: string;
  /** Null when no run could state a difference. */
  unpaid: string | null;
}

interface Row {
  run_id: string;
  status: string;
  period_start: string | Date;
  period_end: string | Date;
  pay_date: string | Date;
  /** Null on the one row of an entity with no receipt to name: it carries only the correction. */
  paycheck_id: string | null;
  employee_number: string;
  base: string;
  premium_in_force: string | null;
  corrected_at: string | Date | null;
}

const sumOrNull = (amounts: Array<string | null>): string | null => {
  const stated = amounts.filter((a): a is string => a !== null);
  return stated.length === 0 ? null : Decimal.sum(0, ...stated).toFixed(2);
};

/**
 * The census of one entity, in one statement, bounded by tenant and entity.
 * Runs come oldest first, receipts by employee number.
 */
export async function censusClassFourRiskPremium(
  scope: { tenantId: string; entityId: string },
  db: CensusDatabase = { query }
): Promise<ClassFourPremiumCensus> {
  const { rows } = (await db.query(
    `WITH correction AS (
       SELECT min(executed_at) AS at FROM public.migrations WHERE filename LIKE '%' || $4
     )
     SELECT pr.id AS run_id, pr.status, pp.period_start, pp.period_end, pp.pay_date,
            p.id AS paycheck_id, e.employee_number, p.taxable_wages_imss::text AS base,
            (SELECT (tp.params #>> '{imss_employer,riesgo_trabajo_clase_4}')::numeric::text
               FROM tax_parameters tp
              WHERE tp.jurisdiction = 'MX'
                AND tp.effective_from <= pp.period_start
                AND (tp.effective_to IS NULL OR tp.effective_to >= pp.period_start)
              ORDER BY tp.effective_from DESC LIMIT 1) AS premium_in_force,
            correction.at AS corrected_at
       FROM correction
       LEFT JOIN (paychecks p
            JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
            JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = p.tenant_id
            JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = p.tenant_id
            JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id)
         ON p.tenant_id = $1
        AND ps.entity_id = $2
        AND e.entity_id = $2
        AND e.country_code = 'MX'
        AND e.riesgo_puesto = $3
        AND pr.status IN ('approved', 'paid')
        AND p.taxable_wages_imss > 0
        AND (correction.at IS NULL OR p.created_at < correction.at)
      ORDER BY pp.period_start, pr.created_at, pr.id, e.employee_number COLLATE "C", p.id`,
    [scope.tenantId, scope.entityId, CLASS_IV, CORRECTION_FILE_SUFFIX]
  )) as { rows: Row[] };

  const correctedAt = rows[0]?.corrected_at ?? null;
  const runs: ClassFourRun[] = [];
  for (const r of rows) {
    if (r.paycheck_id === null) continue;
    const difference =
      r.premium_in_force === null ? null : new Decimal(r.premium_in_force).minus(SEEDED_CLASS_IV_PREMIUM);
    const unpaid =
      difference === null || difference.isZero()
        ? null
        : new Decimal(r.base).times(difference).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    let run = runs.at(-1);
    if (run?.runId !== r.run_id) {
      run = {
        runId: r.run_id, status: r.status, periodStart: toCalendarDate(r.period_start),
        periodEnd: toCalendarDate(r.period_end), payDate: toCalendarDate(r.pay_date),
        premiumInForce: r.premium_in_force, receipts: [], base: '0.00', unpaid: null,
      };
      runs.push(run);
    }
    run.receipts.push({ paycheckId: r.paycheck_id, employeeNumber: r.employee_number, base: new Decimal(r.base).toFixed(2), unpaid });
  }
  for (const run of runs) {
    run.base = Decimal.sum(0, ...run.receipts.map((x) => x.base)).toFixed(2);
    run.unpaid = sumOrNull(run.receipts.map((x) => x.unpaid));
  }
  return {
    entityId: scope.entityId,
    correctedAt: correctedAt === null ? null : new Date(correctedAt).toISOString(),
    runs,
    base: Decimal.sum(0, ...runs.map((x) => x.base)).toFixed(2),
    unpaid: sumOrNull(runs.map((x) => x.unpaid)),
  };
}
