import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { daysBetween } from '../../../utils/calendar-date.js';

// ============================================================
// MX · THE DAYS OF A PERIOD THAT OWE IMSS AND INFONAVIT (#329, MNE-001-1434)
//
// The quotas are owed for the days a person is a worker, not for the pay
// period: the RACERF, art. 57, makes the notice of a termination effective on
// the date it states and counts that date as a quoted day; the INFONAVIT law,
// art. 29 fr. II, sends its base to the Social Security Law. So someone hired
// on the 10th owes six days of the fortnight of the 1st to the 15th.
//
// LSS art. 37: until the employer files the notice, its obligation to pay the
// quotas goes on. The program does not know when the notice was filed, so it
// counts to the termination date and the run says it (`quotaDaysNotices`). The
// INFONAVIT law, art. 29 fr. II, says the same of its own contribution.
//
// ISR and the subsidy do not read these days. The paycheck stores them only
// when they are fewer than the period's; the liability and the quota sheet
// split a paycheck by month through `quotaRangeColumns`, so both count the
// days its calculation charged. A paycheck stored without them charged them all.
// ============================================================

/** Its key in `paychecks.calculation_details`. Persisted: never rename it or its fields. */
export const QUOTA_DAYS_DETAIL = 'quota_days';

/** First and last day of the period inside the employment, both inclusive; null and 0 when it has none. */
export interface QuotaDays {
  start: string | null;
  end: string | null;
  days: number;
  /** Only when the person left before the period: whether another paycheck charged quotas for the period of that day. */
  last_day_charged?: boolean;
}

/** What the reader has to look at of the days counted. Every amount is the period's, in currency units. */
export type QuotaDaysNotice =
  /** `terminated` is the last day counted. `last_day` is 'unpaid' when no paycheck charged the period of that day. */
  | { reason: 'employment_ended'; employee: string; terminated: string; days: number; last_day: 'counted' | 'paid' | 'unpaid' }
  | { reason: 'hired_after_period'; employee: string; hired: string }
  /** The IMSS certified days on leave after the termination date (LSS art. 21). */
  | { reason: 'leave_past_termination'; employee: string; terminated: string; to: string }
  /** The period's other paychecks charged more than these days owe: a paycheck never charges less than zero. */
  | ({ reason: 'quota_days_overcharged'; employee: string; days: number } & Record<`${'charged' | 'due'}_${QuotaSide}`, string>);

type QuotaSide = 'employee' | 'employer' | 'infonavit' | 'credit';

interface Employment {
  hired: string;
  terminated: string | null;
}

export function quotaDaysOf(period: { start: string; end: string }, { hired, terminated }: Employment): QuotaDays {
  const start = hired > period.start ? hired : period.start;
  const end = terminated && terminated < period.end ? terminated : period.end;
  return start > end ? { start: null, end: null, days: 0 } : { start, end, days: daysBetween(start, end) + 1 };
}

/**
 * Whether a paycheck of another run charged quotas for the period `lastDay` is
 * in. Without one, the last days of the employment owe quotas nobody charged.
 * Scope: tenant and employee, resolved by the caller. One statement.
 */
export async function lastDayWasCharged(ctx: {
  tenantId: string; employeeId: string; payRunId: string; lastDay: string;
}): Promise<boolean> {
  const r = await query(
    `SELECT 1
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
      WHERE p.tenant_id = $1 AND p.employee_id = $2 AND pr.id <> $3
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND $4::date BETWEEN pp.period_start AND pp.period_end AND p.imss_employer > 0
      LIMIT 1`,
    [ctx.tenantId, ctx.employeeId, ctx.payRunId, ctx.lastDay]
  );
  return r.rows.length > 0;
}

export function quotaDaysNotices(args: {
  employee: string;
  period: { start: string; end: string };
  employment: Employment;
  quota: QuotaDays;
  /** The days the IMSS certified, of any paycheck of the period, in order. */
  leaveDates: readonly string[];
  /** Per side: what the period's other paychecks charged and what its days owe. */
  amounts: Record<QuotaSide, { charged: Decimal; due: Decimal.Value }>;
}): QuotaDaysNotice[] {
  const { employee, period, quota, amounts } = args;
  const { hired, terminated } = args.employment;
  const notices: QuotaDaysNotice[] = [];
  if (hired > period.end) notices.push({ reason: 'hired_after_period', employee, hired });
  if (terminated && terminated < period.end) {
    const last_day = quota.last_day_charged === undefined ? 'counted' : quota.last_day_charged ? 'paid' : 'unpaid';
    notices.push({ reason: 'employment_ended', employee, terminated, days: quota.days, last_day });
    const to = args.leaveDates[args.leaveDates.length - 1];
    if (to > terminated) notices.push({ reason: 'leave_past_termination', employee, terminated, to });
  }
  const sides = Object.keys(amounts) as QuotaSide[];
  if (quota.days < daysBetween(period.start, period.end) + 1 && sides.some((s) => amounts[s].charged.greaterThan(amounts[s].due))) {
    const figure = (of: 'charged' | 'due', side: QuotaSide) => new Decimal(amounts[side][of]).toFixed(2);
    notices.push({
      reason: 'quota_days_overcharged', employee, days: quota.days,
      charged_employee: figure('charged', 'employee'), due_employee: figure('due', 'employee'),
      charged_employer: figure('charged', 'employer'), due_employer: figure('due', 'employer'),
      charged_infonavit: figure('charged', 'infonavit'), due_infonavit: figure('due', 'infonavit'),
      charged_credit: figure('charged', 'credit'), due_credit: figure('due', 'credit'),
    });
  }
  return notices;
}

/**
 * The columns `period_start` and `period_end` of a paycheck, as text, holding
 * the days its quotas were charged for: null when it charged none.
 */
export function quotaRangeColumns(paycheck: string, periodStart: string, periodEnd: string): string {
  const column = (field: 'start' | 'end', whole: string): string =>
    `CASE WHEN ${paycheck}.calculation_details ? '${QUOTA_DAYS_DETAIL}'
          THEN ${paycheck}.calculation_details #>> '{${QUOTA_DAYS_DETAIL},${field}}'
          ELSE ${whole}::text END AS period_${field}`;
  return `${column('start', periodStart)}, ${column('end', periodEnd)}`;
}
