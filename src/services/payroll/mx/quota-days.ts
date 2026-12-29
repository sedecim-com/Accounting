import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { daysBetween } from '../../../utils/calendar-date.js';
import { splitByContributionMonth } from '../tax-engine/tax-tables.js';
import { CERTIFIED_LEAVE_DETAIL, imssShareInMonth, type CertifiedLeaveDetail } from './disability-leave.js';
import { IMSS_WORKER_QUOTA_ABSORBED } from './employment-subsidy.js';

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
// ISR and the subsidy do not read these days. The paycheck stores them when
// they are fewer than the period's, or with `months` below; the liability and
// the quota sheet split a paycheck by month through `quotaRangeColumns`, so
// both count the days its calculation charged. A paycheck stored without them
// charged them all.
//
// A SECOND PAYCHECK OF THE PERIOD OVER OTHER DAYS (a termination date was
// corrected between the two) charges only what the first did not, and that is
// not spread over all its days: of a week whose last three days were added, the
// difference is theirs. So it stores what it charged in each month (`months`),
// and both readers take that before any split. The certified leave of
// `disability-leave.ts` cannot say it: its months weigh the whole period's
// IMSS, and here they are amounts of one paycheck, INFONAVIT and credit too.
// ============================================================

/** Its key in `paychecks.calculation_details`. Persisted: never rename it or its fields. */
export const QUOTA_DAYS_DETAIL = 'quota_days';

/** First and last day of the period inside the employment, both inclusive; null and 0 when it has none. */
export interface QuotaDays {
  start: string | null;
  end: string | null;
  days: number;
  /** Only when the person left before the period: whether another paycheck charged quotas for that day. */
  last_day_charged?: boolean;
  /** Only when another paycheck of the period charged quotas over other days: what this one charged, by month. */
  months?: QuotaMonth[];
}

/**
 * The amounts of a paycheck, each as its column holds it, but for `imss_absorbed`:
 * the part of `imss_employer` that is the worker's quota the employer paid (LSS art. 36).
 */
const QUOTA_PARTS = ['imss_employee', 'imss_employer', 'imss_absorbed', 'infonavit_employer', 'infonavit_credit'] as const;
type QuotaPart = (typeof QUOTA_PARTS)[number];

/** What one paycheck charged in one month ('YYYY-MM'), to the cent. The months add up to its columns. */
export type QuotaMonth = { month: string } & Record<QuotaPart, string>;

/** A paycheck's quotas with all that says which month they are of. */
export interface ChargedQuotas extends Record<QuotaPart, Decimal.Value> {
  period_start: string;
  period_end: string;
  certified_leave: CertifiedLeaveDetail | null;
  quota_months: QuotaMonth[] | null;
}

/** What the reader has to look at of the days counted. Every amount is the period's, in currency units. */
export type QuotaDaysNotice =
  /** `terminated` is the last day counted. `last_day` is 'unpaid' when no paycheck charged that day. */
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
 * Whether a paycheck of another run charged quotas for `lastDay`: it is one of
 * the days that paycheck stored, not only of its pay period. Without one, the
 * last days of the employment owe quotas nobody charged.
 * Scope: tenant and entity in the SQL; the employee, resolved by the caller. One statement.
 */
export async function lastDayWasCharged(ctx: {
  tenantId: string; entityId: string; employeeId: string; payRunId: string; lastDay: string;
}): Promise<boolean> {
  const r = await query(
    `SELECT 1
       FROM (SELECT ${quotaRangeColumns('p', 'pp.period_start', 'pp.period_end')}
               FROM paychecks p
               JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
               JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
               JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
              WHERE p.tenant_id = $1 AND ps.entity_id = $5 AND p.employee_id = $2 AND pr.id <> $3
                AND pr.status IN ('calculated', 'approved', 'paid') AND p.imss_employer > 0) charged
      WHERE $4::date BETWEEN charged.period_start::date AND charged.period_end::date
      LIMIT 1`,
    [ctx.tenantId, ctx.employeeId, ctx.payRunId, ctx.lastDay, ctx.entityId]
  );
  return r.rows.length > 0;
}

/** What a paycheck stored it charged in `month`, or null when it stored no months: then its days split it. */
export function storedQuotaInMonth(months: QuotaMonth[] | null | undefined, part: QuotaPart, month: string): Decimal | null {
  return months ? new Decimal(months.find((m) => m.month === month)?.[part] ?? 0) : null;
}

/** Whether stored months say the paycheck charged nothing in `month`, to either side. */
export function chargedNothingIn(months: QuotaMonth[], month: string): boolean {
  return QUOTA_PARTS.every((part) => storedQuotaInMonth(months, part, month)?.isZero());
}

/** The part of a paycheck that is of `month`, by the rule the liability and the quota sheet read it with. */
function quotaInMonth(paycheck: ChargedQuotas, part: QuotaPart, month: string): Decimal {
  const stored = storedQuotaInMonth(paycheck.quota_months, part, month);
  if (stored) return stored;
  const amount = new Decimal(paycheck[part]);
  if (part !== 'infonavit_employer' && part !== 'infonavit_credit') {
    const onLeave = imssShareInMonth(paycheck.certified_leave, part === 'imss_employer' ? 'employer' : 'employee', amount.toString(), month);
    if (onLeave) return onLeave;
  }
  const share = splitByContributionMonth(paycheck.period_start, paycheck.period_end, amount).find((s) => s.start.slice(0, 7) === month);
  return share?.amount ?? new Decimal(0);
}

/**
 * What a paycheck charged in each month of its period when the others charged
 * over other days, or null when its days split it: the period is of one month,
 * it charged nothing, or every other paycheck charged the same days.
 *
 * Of each side, a month takes what the whole period owes in it (`due`, split as
 * one paycheck of the period would be) less what the others charged for it. A
 * month they charged beyond that takes nothing, never less than zero, and what
 * they charged in excess comes out of the last months: `own` is always the sum.
 */
export function quotaMonthsLeft(due: ChargedQuotas, others: readonly ChargedQuotas[], own: Record<QuotaPart, Decimal.Value>): QuotaMonth[] | null {
  // The worker's quota is compared as one, whoever bears it in each paycheck.
  const worker = (of: (part: QuotaPart) => Decimal.Value) => new Decimal(of('imss_employee')).plus(of('imss_absorbed'));
  const employer = (of: (part: QuotaPart) => Decimal.Value) => new Decimal(of('imss_employer')).minus(of('imss_absorbed'));
  const housing = (of: (part: QuotaPart) => Decimal.Value) => new Decimal(of('infonavit_employer'));
  const credit = (of: (part: QuotaPart) => Decimal.Value) => new Decimal(of('infonavit_credit'));

  const sameDays = (o: ChargedQuotas) => o.period_start === due.period_start && o.period_end === due.period_end;
  const months = splitByContributionMonth(due.period_start, due.period_end, 0).map((s) => s.start.slice(0, 7));
  if (months.length < 2 || others.every(sameDays)) return null;

  const left = (side: typeof worker): Decimal[] => {
    let rest = side((part) => own[part]);
    return months.map((month) => {
      const charged = Decimal.sum(0, ...others.map((o) => side((part) => quotaInMonth(o, part, month))));
      const owed = side((part) => quotaInMonth(due, part, month)).minus(charged);
      const taken = Decimal.min(rest, Decimal.max(0, owed));
      rest = rest.minus(taken);
      return taken;
    });
  };
  const [ofWorker, ofEmployer, ofHousing, ofCredit] = [left(worker), left(employer), left(housing), left(credit)];
  const absorbs = new Decimal(own.imss_absorbed).greaterThan(0);
  return months.map((month, i) => ({
    month,
    imss_employee: (absorbs ? new Decimal(0) : ofWorker[i]).toFixed(2),
    imss_employer: (absorbs ? ofEmployer[i].plus(ofWorker[i]) : ofEmployer[i]).toFixed(2),
    imss_absorbed: (absorbs ? ofWorker[i] : new Decimal(0)).toFixed(2),
    infonavit_employer: ofHousing[i].toFixed(2),
    infonavit_credit: ofCredit[i].toFixed(2),
  }));
}

/**
 * The paychecks of the period's other runs that charged quotas, each with its
 * days and months. Scope: tenant and entity in the SQL; the employee and the
 * period, resolved by the caller. One statement.
 */
export async function otherQuotasOfPeriod(ctx: {
  tenantId: string; entityId: string; employeeId: string; payRunId: string; payPeriodId: string;
}): Promise<ChargedQuotas[]> {
  const r = await query<ChargedQuotas>(
    `SELECT p.imss_employee, p.imss_employer, COALESCE(p.calculation_details ->> $6::text, '0') AS imss_absorbed,
            p.infonavit_employer, p.infonavit_withheld AS infonavit_credit,
            p.calculation_details -> $7::text AS certified_leave, ${quotaMonthsColumn('p')},
            ${quotaRangeColumns('p', 'pp.period_start', 'pp.period_end')}
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
      WHERE p.tenant_id = $1 AND ps.entity_id = $2 AND p.employee_id = $3 AND pr.id <> $4 AND pp.id = $5
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND (p.imss_employee > 0 OR p.imss_employer > 0 OR p.infonavit_employer > 0 OR p.infonavit_withheld > 0)`,
    [ctx.tenantId, ctx.entityId, ctx.employeeId, ctx.payRunId, ctx.payPeriodId, IMSS_WORKER_QUOTA_ABSORBED, CERTIFIED_LEAVE_DETAIL]
  );
  return r.rows;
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

/** The column `quota_months` of a paycheck: null when it stored none. */
export function quotaMonthsColumn(paycheck: string): string {
  return `${paycheck}.calculation_details #> '{${QUOTA_DAYS_DETAIL},months}' AS quota_months`;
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
