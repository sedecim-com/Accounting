import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { daysBetween } from '../../../utils/calendar-date.js';
import type { Queryable } from '../../../utils/sequence.js';
import { splitByContributionMonth } from '../tax-engine/tax-tables.js';
import { CERTIFIED_LEAVE_DETAIL, imssShareInMonth, type CertifiedLeaveDetail } from './disability-leave.js';
import { CONTRIBUTIONS_ELSEWHERE_DETAIL, IMSS_WORKER_QUOTA_ABSORBED } from './employment-subsidy.js';
import { PTU_EARNING } from './isr-exemption.js';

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
//
// A PAYCHECK THAT CHARGED LESS BECAUSE ANOTHER HAD CHARGED leans on a run that
// can still be calculated again without that worker. What each calculation
// found is therefore asked again when either run is approved
// (`leaningPaychecks`), and never read from what it stored.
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
  /** The days they were charged for: null when it charged none. */
  period_start: string | null;
  period_end: string | null;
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
 * Whether a paycheck of another run charged quotas for `day`: it is one of the
 * days that paycheck stored, not only of its pay period. Every argument is SQL.
 */
function dayChargedSql(of: { tenant: string; entity: string; employee: string; run: string; day: string }): string {
  return `EXISTS (
    SELECT 1
      FROM (SELECT ${quotaRangeColumns('q', 'qpp.period_start', 'qpp.period_end')}
              FROM paychecks q
              JOIN pay_runs qr ON qr.id = q.pay_run_id AND qr.tenant_id = q.tenant_id
              JOIN pay_periods qpp ON qpp.id = qr.pay_period_id AND qpp.tenant_id = qr.tenant_id
              JOIN pay_schedules qps ON qps.id = qpp.pay_schedule_id AND qps.tenant_id = qpp.tenant_id
             WHERE q.tenant_id = ${of.tenant} AND qps.entity_id = ${of.entity} AND q.employee_id = ${of.employee} AND qr.id <> ${of.run}
               AND qr.status IN ('calculated', 'approved', 'paid') AND q.imss_employer > 0) charged
     WHERE ${of.day}::date BETWEEN charged.period_start::date AND charged.period_end::date)`;
}

/**
 * Whether a paycheck of another run charged the last day of an employment.
 * Without one, its last days owe quotas nobody charged.
 * Scope: tenant and entity in the SQL; the employee, resolved by the caller. One statement.
 */
export async function lastDayWasCharged(ctx: {
  tenantId: string; entityId: string; employeeId: string; payRunId: string; lastDay: string;
}): Promise<boolean> {
  const r = await query<{ charged: boolean }>(
    `SELECT ${dayChargedSql({ tenant: '$1', entity: '$5', employee: '$2', run: '$3', day: '$4' })} AS charged`,
    [ctx.tenantId, ctx.employeeId, ctx.payRunId, ctx.lastDay, ctx.entityId]
  );
  return r.rows[0].charged;
}

/** A paycheck that charged no quota, or less, because of another one. */
export interface LeaningPaycheck {
  employee: string;
  /** What it leaned on: another paycheck of its `period`, or whichever charged the `last_day` of the employment. */
  on: 'period' | 'last_day';
  /** Its pay period and, when it leaned on that day, the termination date recorded now. */
  period_start: string;
  period_end: string;
  terminated: string | null;
  /** It is of the run being approved, and not of one approved before. */
  own: boolean;
  /** Its calculation found the other paycheck. */
  found: boolean;
  /** The other paycheck still charges. */
  covered: boolean;
}

/**
 * The paychecks of a run that lean on another run's, and those of the runs
 * approved before it that may lean on this one: it pays their period, or the
 * days their worker left on. Each with whether it is still covered, asked now.
 *
 * Of its period, the cover is gone when fewer paychecks than it found charge
 * less than it found: only less is a corrected SBC or date, whose run charged
 * what the period owes, and only fewer is one that charged nothing. A paycheck
 * of PTU alone charges no quota of its own, so it leans on nobody.
 * Scope: tenant and entity in the SQL. One statement, on the approval's transaction.
 */
export async function leaningPaychecks(client: Queryable, ctx: { tenantId: string; entityId: string; payRunId: string }): Promise<LeaningPaycheck[]> {
  const amounts = ['imss_employee', 'imss_employer', 'infonavit_employer', 'infonavit_credit'];
  const r = await client.query<LeaningPaycheck>(
    `WITH leaning AS (
       SELECT p.employee_id, e.employee_number AS employee, e.termination_date, pr.id AS run_id, pr.pay_period_id,
              pp.period_start, pp.period_end, pr.id = $3 AS own,
              p.calculation_details -> $4::text AS elsewhere,
              (p.calculation_details #>> '{${QUOTA_DAYS_DETAIL},last_day_charged}')::boolean AS last_day_found
         FROM pay_runs this
         JOIN pay_periods tp ON tp.id = this.pay_period_id AND tp.tenant_id = this.tenant_id
         JOIN pay_runs pr ON pr.tenant_id = this.tenant_id AND (pr.id = this.id OR pr.status IN ('approved', 'paid'))
         JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
         JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
         JOIN paychecks p ON p.pay_run_id = pr.id AND p.tenant_id = pr.tenant_id
         JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
        WHERE this.id = $3 AND this.tenant_id = $1 AND ps.entity_id = $2 AND e.entity_id = $2 AND e.country_code = 'MX'
          AND (pr.id = this.id OR pr.pay_period_id = this.pay_period_id OR e.termination_date BETWEEN tp.period_start AND tp.period_end)
          AND (p.calculation_details ? $4::text OR p.calculation_details #> '{${QUOTA_DAYS_DETAIL},last_day_charged}' IS NOT NULL)
          AND EXISTS (SELECT 1 FROM paycheck_earnings pe WHERE pe.paycheck_id = p.id AND pe.earning_type <> $5)
     )
     SELECT * FROM (
     SELECT l.employee, 'last_day' AS "on", l.period_start::text, l.period_end::text, l.termination_date::text AS terminated,
            l.own, l.last_day_found AS found,
            ${dayChargedSql({ tenant: '$1', entity: '$2', employee: 'l.employee_id', run: 'l.run_id', day: 'l.termination_date' })} AS covered
       FROM leaning l
      WHERE l.last_day_found IS NOT NULL
     UNION ALL
     SELECT l.employee, 'period', l.period_start::text, l.period_end::text, NULL, l.own, true,
            now.paychecks >= (l.elsewhere ->> 'paychecks')::int
              OR now.amount >= ${amounts.map((a) => `(l.elsewhere ->> '${a}')::numeric`).join(' + ')}
       FROM leaning l
       CROSS JOIN LATERAL (
         SELECT COUNT(*) AS paychecks,
                COALESCE(SUM(q.imss_employee + q.imss_employer + q.infonavit_employer + q.infonavit_withheld), 0) AS amount
           FROM paychecks q
           JOIN pay_runs qr ON qr.id = q.pay_run_id AND qr.tenant_id = q.tenant_id
          WHERE q.tenant_id = $1 AND q.employee_id = l.employee_id AND qr.pay_period_id = l.pay_period_id
            AND qr.id <> l.run_id AND qr.status IN ('calculated', 'approved', 'paid')
       ) now
      WHERE l.elsewhere IS NOT NULL) found_then
      ORDER BY employee COLLATE "C", period_start COLLATE "C", "on" COLLATE "C"`,
    [ctx.tenantId, ctx.entityId, ctx.payRunId, CONTRIBUTIONS_ELSEWHERE_DETAIL, PTU_EARNING]
  );
  return r.rows;
}

/** What a paycheck stored it charged in `month`, or null when it stored no months: then its days split it. */
export function storedQuotaInMonth(months: QuotaMonth[] | null | undefined, part: QuotaPart, month: string): Decimal | null {
  return months ? new Decimal(months.find((m) => m.month === month)?.[part] ?? 0) : null;
}

/**
 * The part of a paycheck that is of `month`: its own days split it, unless it
 * stored its months. The IMSS of a certified leave is split by what each month
 * owes, since those days cost only retirement; INFONAVIT keeps them. The quota
 * sheet reads the same rule, so the two tie out to the cent (#231).
 */
export function quotaInMonth(paycheck: ChargedQuotas, part: QuotaPart, month: string): Decimal {
  if (!paycheck.period_start || !paycheck.period_end) return new Decimal(0);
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

/** Whether a paycheck charged nothing in `month`, to either side. */
export function chargedNothingIn(paycheck: ChargedQuotas, month: string): boolean {
  return QUOTA_PARTS.every((part) => quotaInMonth(paycheck, part, month).isZero());
}

/**
 * What a paycheck charged in each month of its period when the others charged
 * over other days, or null when its days split it: the period is of one month,
 * it charged nothing, or every other paycheck charged the same days by them. One
 * over the same days that stored its months did not: it charged what a third
 * left, and what remains is the rest of each month.
 *
 * Of each side, a month takes what the whole period owes in it (`due`, split as
 * one paycheck of the period would be) less what the others charged for it. A
 * month they charged beyond that takes nothing, never less than zero, and what
 * they charged in excess comes out of the last months: `own` is always the sum.
 */
export function quotaMonthsLeft(due: ChargedQuotas & { period_start: string; period_end: string }, others: readonly ChargedQuotas[], own: Record<QuotaPart, Decimal.Value>): QuotaMonth[] | null {
  // The worker's quota is compared as one, whoever bears it in each paycheck.
  const worker = (of: (part: QuotaPart) => Decimal.Value) => new Decimal(of('imss_employee')).plus(of('imss_absorbed'));
  const employer = (of: (part: QuotaPart) => Decimal.Value) => new Decimal(of('imss_employer')).minus(of('imss_absorbed'));
  const housing = (of: (part: QuotaPart) => Decimal.Value) => new Decimal(of('infonavit_employer'));
  const credit = (of: (part: QuotaPart) => Decimal.Value) => new Decimal(of('infonavit_credit'));

  const splitAlike = (o: ChargedQuotas) => !o.quota_months && o.period_start === due.period_start && o.period_end === due.period_end;
  const months = splitByContributionMonth(due.period_start, due.period_end, 0).map((s) => s.start.slice(0, 7));
  if (months.length < 2 || others.every(splitAlike)) return null;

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
    `SELECT ${chargedQuotasColumns('p', 'pp.period_start', 'pp.period_end')}
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
      WHERE p.tenant_id = $1 AND ps.entity_id = $2 AND p.employee_id = $3 AND pr.id <> $4 AND pp.id = $5
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND (p.imss_employee > 0 OR p.imss_employer > 0 OR p.infonavit_employer > 0 OR p.infonavit_withheld > 0)`,
    [ctx.tenantId, ctx.entityId, ctx.employeeId, ctx.payRunId, ctx.payPeriodId]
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

/** The columns of a paycheck as `ChargedQuotas`. Null amounts are zero. */
export function chargedQuotasColumns(paycheck: string, periodStart: string, periodEnd: string): string {
  const amount = (column: string, as = column) => `COALESCE(${paycheck}.${column}, 0)::text AS ${as}`;
  return [
    amount('imss_employee'), amount('imss_employer'), amount('infonavit_employer'), amount('infonavit_withheld', 'infonavit_credit'),
    `COALESCE(${paycheck}.calculation_details ->> '${IMSS_WORKER_QUOTA_ABSORBED}', '0') AS imss_absorbed`,
    `${paycheck}.calculation_details -> '${CERTIFIED_LEAVE_DETAIL}' AS certified_leave`,
    quotaMonthsColumn(paycheck), quotaRangeColumns(paycheck, periodStart, periodEnd),
  ].join(', ');
}
