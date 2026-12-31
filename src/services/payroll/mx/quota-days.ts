import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { addCalendarDays, daysBetween } from '../../../utils/calendar-date.js';
import { ConflictError } from '../../../utils/errors.js';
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
// with the days those amounts are of, and both readers take that before any
// split: approved without the first, its month shows its own days and no other's
// (`daysChargedInMonth`). The certified leave of
// `disability-leave.ts` cannot say it: its months weigh the whole period's
// IMSS, and here they are amounts of one paycheck, INFONAVIT and credit too.
//
// A MONTH CHARGED IN PLACE OF ANOTHER. The date is put back after the second
// run was approved: the period is charged whole, in the wrong month. A charge of
// October does not pay September, so what is owed is asked of each month
// (`monthsLacking`) and never of the total alone. The paycheck being calculated
// moves it: its months are signed, September what it lacks and October as much
// less, and still add up to its own columns, zero included. It takes only from
// an approved run, which nobody calculates again (from another, the month would
// go below zero when that one is), and never from a month whose quotas are no
// longer pending: what was paid to the IMSS for October is a refund to claim,
// not a payment of September. There the month stays not covered, and it is said.
//
// A PAYCHECK THAT CHARGED LESS BECAUSE ANOTHER HAD CHARGED leans on a run that
// can still be calculated again without that worker. What each calculation
// found is therefore asked again when either run is approved
// (`leaningPaychecks`), and never read from what it stored.
//
// A MOVE COUNTS ONCE ITS RUN IS APPROVED. Until then it can be undone, so a
// paycheck that has something to charge is split against what was charged and
// not against what may be moved (`othersCounted`): otherwise it would charge
// October because the move takes October away, and with the move undone October
// would be charged twice. Each paycheck with a move at stake stores which ones
// it counted (`counted`). Whichever of two that did not count each other is
// approved second is refused and calculated again (`refuseMonthsChargedMeanwhile`).
//
// AND ONE THAT CAN NO LONGER BE APPROVED MOVES NOTHING. Its run is refused until
// it is calculated again, so whoever asks what is charged, or calculates another
// paycheck, reads what it charges itself and not the month it meant to cover
// (`standingPaychecks`). A run is approved whole: when the paycheck of ONE worker
// refuses it, no move of the others counts either (`refusedRunsSql`, which reads
// the same rule the approval does).
// ============================================================

/** Its key in `paychecks.calculation_details`. Persisted: never rename it or its fields. */
export const QUOTA_DAYS_DETAIL = 'quota_days';

/** First and last day of the period inside the employment, both inclusive; null and 0 when it has none. */
export interface QuotaDays {
  start: string | null;
  end: string | null;
  days: number;
  /** Only when the person left before the period: their last day, as recorded when this was calculated. */
  left?: string;
  /** Only when the person left before the period: whether another paycheck charged quotas for that day. */
  last_day_charged?: boolean;
  /** Only when another paycheck of the period charged quotas over other days: what this one charged, by month. */
  months?: QuotaMonth[];
  /** Only beside `months`, when they move quotas or another paycheck does: the ids of the paychecks they count as they are. */
  counted?: string[];
}

/**
 * The amounts of a paycheck, each as its column holds it, but for `imss_absorbed`:
 * the part of `imss_employer` that is the worker's quota the employer paid (LSS art. 36).
 */
const QUOTA_PARTS = ['imss_employee', 'imss_employer', 'imss_absorbed', 'infonavit_employer', 'infonavit_credit'] as const;
type QuotaPart = (typeof QUOTA_PARTS)[number];

/**
 * What one paycheck charged in one month ('YYYY-MM'), to the cent: the months add up to its columns. `days` are
 * the contribution days it charged there, those the others had not, and `dates` which ones. Below zero, days and
 * amounts are what it moves to another month, and `dates` the ones it takes off.
 */
export type QuotaMonth = { month: string; days: number; dates?: string[] } & Record<QuotaPart, string>;

/** A paycheck's quotas with all that says which month they are of. */
export interface ChargedQuotas extends Record<QuotaPart, Decimal.Value> {
  /** The days they were charged for: null when it charged none. */
  period_start: string | null;
  period_end: string | null;
  certified_leave: CertifiedLeaveDetail | null;
  quota_months: QuotaMonth[] | null;
  /** Its run is approved or paid: nobody calculates it again. */
  sealed?: boolean;
  /** The months of its period with an IMSS or INFONAVIT liability of the entity that is no longer pending. */
  settled_months?: string[];
  /** Its run would be refused today, whichever of its workers is the reason (`refusedRunsSql`). */
  refused?: boolean;
}

/** A paycheck of another run of the period, as the one being calculated reads it. */
export interface OtherQuotas extends ChargedQuotas {
  paycheck_id?: string;
}

/** What a month owes and nobody charged for it, by side, in currency units. */
export type QuotaGap = { month: string } & Record<QuotaSide, string>;

type SideAmounts = Record<`amount_${QuotaSide}`, string>;

/** What the reader has to look at of the days counted. Every amount is the period's, in currency units. */
export type QuotaDaysNotice =
  /** `terminated` is the last day counted. `last_day` is 'unpaid' when no paycheck charged that day. */
  | { reason: 'employment_ended'; employee: string; terminated: string; days: number; last_day: 'counted' | 'paid' | 'unpaid' }
  | { reason: 'hired_after_period'; employee: string; hired: string }
  /** The IMSS certified days on leave after the termination date (LSS art. 21). */
  | { reason: 'leave_past_termination'; employee: string; terminated: string; to: string }
  /** The period's other paychecks charged more than these days owe: a paycheck never charges less than zero. */
  | ({ reason: 'quota_days_overcharged'; employee: string; days: number } & Record<`${'charged' | 'due'}_${QuotaSide}`, string>)
  /** An approved run charged in the months `from` what the months `to` owe: this paycheck moves it. */
  | ({ reason: 'quota_month_moved'; employee: string; from: string; to: string } & SideAmounts)
  /** The same, not moved: `charged_in` is already settled, or is of a run nobody approved. */
  | ({ reason: 'quota_month_not_charged'; employee: string; month: string; charged_in: string; because: 'settled' | 'not_approved' } & SideAmounts);

type QuotaSide = 'employee' | 'employer' | 'infonavit' | 'credit';

interface Employment {
  hired: string;
  terminated: string | null;
}

export function quotaDaysOf(period: { start: string; end: string }, { hired, terminated }: Employment): QuotaDays {
  const start = hired > period.start ? hired : period.start;
  const end = terminated && terminated < period.end ? terminated : period.end;
  if (start > end) return { start: null, end: null, days: 0, ...(terminated && terminated < period.start ? { left: terminated } : {}) };
  return { start, end, days: daysBetween(start, end) + 1 };
}

/** A paycheck as the cover of its period reads it, with what the whole period owed when it was calculated. */
export interface PeriodPaycheck extends ChargedQuotas {
  paycheck_id: string;
  employee_id: string;
  pay_period_id: string;
  /** Its worker's termination date, as recorded now. */
  terminated: string | null;
  /** What it stored of the period's other paychecks; one stored before MNE-001-1434 has no `owed`. */
  elsewhere: ({ [part in Exclude<QuotaPart, 'imss_absorbed'>]: string } & { owed?: Record<QuotaSide, string> }) | null;
  /** It pays PTU alone: it owes no quota, so it says nothing of what the period owes. */
  only_ptu: boolean;
}

const QUOTA_SIDES = ['employee', 'employer', 'infonavit', 'credit'] as const;
type Sides = Record<QuotaSide, Decimal>;

/** The worker's quota counts as theirs, whoever paid it. */
const sidesBy = (of: (part: QuotaPart) => Decimal.Value): Sides => ({
  employee: new Decimal(of('imss_employee')).plus(of('imss_absorbed')),
  employer: new Decimal(of('imss_employer')).minus(of('imss_absorbed')),
  infonavit: new Decimal(of('infonavit_employer')),
  credit: new Decimal(of('infonavit_credit')),
});
const sidesOf = (p: ChargedQuotas): Sides => sidesBy((part) => p[part]);
const sidesIn = (p: ChargedQuotas, month: string): Sides => sidesBy((part) => quotaInMonth(p, part, month));
const total = (sides: readonly Sides[], side: QuotaSide): Decimal => Decimal.sum(0, ...sides.map((s) => s[side]));

/**
 * Up to here a month's difference is rounding and stays where it was charged:
 * the branches of the IMSS may reach the cent one by one (MNE-001-945), in the
 * paycheck that charged them and in the period it is measured against.
 */
const MONTH_ROUNDING = new Decimal('0.15');

/** The calendar days of a paycheck's range, in order. */
function datesOf({ period_start: start, period_end: end }: Pick<ChargedQuotas, 'period_start' | 'period_end'>): string[] {
  return start && end ? Array.from({ length: daysBetween(start, end) + 1 }, (_, i) => addCalendarDays(start, i)) : [];
}

/** Every month these paychecks charged or name, in order. */
function monthsOf(paychecks: readonly ChargedQuotas[]): string[] {
  return [...new Set(paychecks.flatMap((p) => [...datesOf(p).map((d) => d.slice(0, 7)), ...(p.quota_months ?? []).map((m) => m.month)]))].sort();
}

/**
 * What each month of `due` owes that `paychecks` did not charge in it. `due` is
 * the period as one paycheck would charge it, split by its days. What another
 * month was charged in excess covers nothing here.
 */
export function monthsLacking(
  due: ChargedQuotas, paychecks: readonly ChargedQuotas[], rounding: (side: QuotaSide) => Decimal = () => MONTH_ROUNDING
): QuotaGap[] {
  return monthsOf([due]).flatMap((month) => {
    const [owed, charged] = [sidesIn(due, month), paychecks.map((p) => sidesIn(p, month))];
    const lacks = (side: QuotaSide) => {
      const left = owed[side].minus(total(charged, side));
      return left.greaterThan(rounding(side)) ? left.toFixed(2) : '0.00';
    };
    const gap = { month, employee: lacks('employee'), employer: lacks('employer'), infonavit: lacks('infonavit'), credit: lacks('credit') };
    return QUOTA_SIDES.some((side) => gap[side] !== '0.00') ? [gap] : [];
  });
}

/** What the period owed at the calculation of this paycheck: with no other charging, what it charged itself. */
function owedAt(p: PeriodPaycheck): Sides {
  const own = sidesOf(p);
  if (!p.elsewhere) return own;
  const { elsewhere: { owed, ...found } } = p;
  return {
    employee: new Decimal(owed?.employee ?? own.employee.plus(found.imss_employee)),
    employer: new Decimal(owed?.employer ?? own.employer.plus(found.imss_employer)),
    infonavit: new Decimal(owed?.infonavit ?? own.infonavit.plus(found.infonavit_employer)),
    credit: new Decimal(owed?.credit ?? own.credit.plus(found.infonavit_credit)),
  };
}

/** The same as one paycheck of the period would hold it: its months are those of the days it was calculated for. */
function periodOwedAt(p: PeriodPaycheck): ChargedQuotas {
  const owed = owedAt(p);
  const absorbed = new Decimal(p.imss_absorbed).greaterThan(0) ? owed.employee : new Decimal(0);
  return {
    ...p, quota_months: null,
    imss_employee: owed.employee.minus(absorbed), imss_absorbed: absorbed, imss_employer: owed.employer.plus(absorbed),
    infonavit_employer: owed.infonavit, infonavit_credit: owed.credit,
  };
}

/** Whether its months take from one what they give to another. */
const movesQuotas = (p: Pick<ChargedQuotas, 'quota_months'>): boolean =>
  (p.quota_months ?? []).some((m) => QUOTA_PARTS.some((part) => new Decimal(m[part]).lt(0)));

/**
 * The paycheck without the move of a run nobody approved: what it charges
 * itself, each amount in its month. A paycheck charges its months in order and
 * then moves (`quotaMonthsLeft`), so what was moved is taken off the last ones.
 */
function withoutPendingMove<T extends ChargedQuotas>(p: T): T {
  if (p.sealed || !p.quota_months || !movesQuotas(p)) return p;
  const months = p.quota_months.map((m) => ({ ...m }));
  const takeOff = (of: (m: QuotaMonth) => Decimal, set: (m: QuotaMonth, left: Decimal) => void) => {
    let moved = Decimal.sum(0, ...months.map((m) => Decimal.max(0, of(m).negated())));
    for (const m of [...months].reverse()) {
      const off = Decimal.min(moved, Decimal.max(0, of(m)));
      set(m, Decimal.max(0, of(m)).minus(off));
      moved = moved.minus(off);
    }
  };
  // `imss_employer` holds the worker's quota it absorbed: its own part first, and the sum after both.
  const own = new Map(months.map((m) => [m, new Decimal(m.imss_employer).minus(m.imss_absorbed)]));
  takeOff((m) => own.get(m)!, (m, left) => own.set(m, left));
  for (const part of ['imss_employee', 'imss_absorbed', 'infonavit_employer', 'infonavit_credit'] as const) {
    takeOff((m) => new Decimal(m[part]), (m, left) => { m[part] = left.toFixed(2); });
  }
  takeOff((m) => new Decimal(m.days), (m, left) => {
    m.days = left.toNumber();
    m.dates = m.dates?.slice(0, m.days);
  });
  for (const m of months) m.imss_employer = own.get(m)!.plus(m.imss_absorbed).toFixed(2);
  return { ...p, quota_months: months };
}

const chargesQuotas = (amounts: Record<QuotaPart, Decimal.Value>): boolean => QUOTA_PARTS.some((part) => new Decimal(amounts[part]).greaterThan(0));

/**
 * The paychecks, each without its move when the approval of its run would be
 * refused today. What it charges itself stays.
 */
function standingPaychecks<T extends ChargedQuotas>(paychecks: readonly T[]): T[] {
  return paychecks.map((p) => (p.refused ? withoutPendingMove(p) : p));
}

/**
 * The other paychecks of the period as a paycheck that charges `own` counts
 * them. With something to charge, a move of a run not approved is not counted:
 * the months it charges would hang from it. With nothing to charge a move that
 * can still be approved is counted, and is not made twice.
 */
export function othersCounted(others: readonly OtherQuotas[], own: Record<QuotaPart, Decimal.Value>): OtherQuotas[] {
  return chargesQuotas(own) ? others.map(withoutPendingMove) : standingPaychecks(others);
}

/** Which paychecks the `months` of one count as they are, when a move is at stake, or undefined when none is. */
export function countedPaychecks(all: readonly OtherQuotas[], counted: readonly OtherQuotas[], months: QuotaMonth[]): string[] | undefined {
  if (!movesQuotas({ quota_months: months }) && !all.some(movesQuotas)) return undefined;
  return all.filter((o) => counted.includes(o)).flatMap((o) => o.paycheck_id ?? []);
}

const owesNothing = (owed: Sides) => QUOTA_SIDES.every((side) => owed[side].isZero());

/**
 * What the paychecks of a period do not charge of what it owes, by month, or
 * null when no paycheck measures it; with `day`, of the period that charges
 * that day. By amounts, never by how many paychecks there are or which days
 * they name: one may have charged nothing, or only the part another left. And
 * by month: what one was charged in excess does not cover another.
 *
 * The measure is the last one calculated: it read the SBC and the dates of
 * then, and charged what the others had not. After it a paycheck can only go
 * away. An amount it found in excess is not owed, so losing it uncovers nothing.
 * `all`: the paychecks of one worker and one period, the last calculated first.
 */
export function quotaGaps(all: readonly PeriodPaycheck[], day?: string): QuotaGap[] | null {
  const paychecks = standingPaychecks(all);
  const last = paychecks.find((p) => !p.only_ptu && (!day || (p.period_start && p.period_end && p.period_start <= day && day <= p.period_end)));
  if (!last) return null;
  const owed = owedAt(last);
  if (day && owesNothing(owed)) return null;
  // A move of a run not approved may be approved or undone: what is charged in either case is charged.
  const asCharged = paychecks.map(withoutPendingMove);
  if (asCharged.some((p, i) => p !== paychecks[i]) && gapsOf(last, owed, asCharged).length === 0) return [];
  return gapsOf(last, owed, paychecks);
}

/** What `paychecks` do not charge of what `last` measured. */
function gapsOf(last: PeriodPaycheck, owed: Sides, paychecks: readonly PeriodPaycheck[]): QuotaGap[] {
  const charged = paychecks.map(sidesOf);
  // A side short in its total is short by the cent: only what another month holds may be rounding.
  const short = (side: QuotaSide) => total(charged, side).toDecimalPlaces(2).lt(owed[side].toDecimalPlaces(2));
  return monthsLacking(periodOwedAt(last), paychecks, (side) => (short(side) ? new Decimal(0) : MONTH_ROUNDING));
}

/** Whether they charge, in each month, all that is owed. */
export function quotasStillCharged(paychecks: readonly PeriodPaycheck[], day?: string): boolean {
  return quotaGaps(paychecks, day)?.length === 0;
}

/**
 * The calculated paychecks of these workers in these pay periods, and in the
 * one of their last day, the last calculated first.
 * Scope: tenant and entity in the SQL. One statement.
 */
async function periodPaychecks(client: Queryable, ctx: { tenantId: string; entityId: string; employeeIds: string[]; payPeriodIds: string[] }): Promise<PeriodPaycheck[]> {
  const r = await client.query<PeriodPaycheck>(
    `SELECT ${chargedQuotasColumns('p', 'pp.period_start', 'pp.period_end')}, p.id AS paycheck_id, p.employee_id, pr.pay_period_id, ${approvalColumns('pr', 'pp', '$1', '$2')},
            e.termination_date::text AS terminated, p.calculation_details -> $5::text AS elsewhere,
            NOT EXISTS (SELECT 1 FROM paycheck_earnings pe WHERE pe.paycheck_id = p.id AND pe.earning_type <> $6) AS only_ptu
       FROM paychecks p
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
      WHERE p.tenant_id = $1 AND ps.entity_id = $2 AND p.employee_id = ANY($3::uuid[])
        AND (pp.id = ANY($4::uuid[]) OR e.termination_date BETWEEN pp.period_start AND pp.period_end)
        AND pr.status IN ('calculated', 'approved', 'paid')
      ORDER BY pr.calculated_at DESC NULLS LAST, pr.id`,
    [ctx.tenantId, ctx.entityId, ctx.employeeIds, ctx.payPeriodIds, CONTRIBUTIONS_ELSEWHERE_DETAIL, PTU_EARNING]
  );
  return r.rows;
}

/**
 * What is not charged of the quotas up to the last day of the employment, as
 * recorded now, in the period that holds it: null when nobody charged any of
 * them, and none when some period charges them all. `paychecks`: of one worker.
 */
function lastDayGaps(paychecks: readonly PeriodPaycheck[]): QuotaGap[] | null {
  const terminated = paychecks[0]?.terminated;
  if (!terminated) return null;
  const gaps = [...new Set(paychecks.map((p) => p.pay_period_id))].flatMap((id) => {
    const found = quotaGaps(paychecks.filter((p) => p.pay_period_id === id), terminated);
    return found ? [found] : [];
  });
  return gaps.find((g) => g.length === 0) ?? gaps[0] ?? null;
}

/**
 * Whether the paychecks of an earlier period charged the last day of an
 * employment: the month of that day, and those before it in the period, since a
 * charge of another month is not theirs. If not, its last days owe quotas.
 * Scope: tenant and entity in the SQL; the employee, resolved by the caller. One statement.
 */
export async function lastDayWasCharged(ctx: { tenantId: string; entityId: string; employeeId: string }): Promise<boolean> {
  return lastDayGaps(await periodPaychecks({ query }, { ...ctx, employeeIds: [ctx.employeeId], payPeriodIds: [] }))?.length === 0;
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
  /** The paychecks left still charge what is owed, in each month. */
  covered: boolean;
  /** What each month lacks; none when nobody charged anything there is to measure by. */
  gaps: QuotaGap[];
}

/**
 * The paychecks of a run that lean on another run's, and those of the runs
 * approved before it that may lean on this one: it pays their period, or the
 * days their worker left on. Each with whether it is still covered, asked now
 * (`quotaGaps`).
 *
 * A paycheck whose period owed nothing leans on no other of it, whatever that
 * one charged: its worker had left before, and what covers it is the last day.
 * Nor does one of PTU alone, which charges no quota of its own.
 * Scope: tenant and entity in the SQL. Two statements, on the approval's transaction.
 */
export async function leaningPaychecks(client: Queryable, ctx: { tenantId: string; entityId: string; payRunId: string }): Promise<LeaningPaycheck[]> {
  const { rows } = await client.query<Omit<LeaningPaycheck, 'on' | 'found' | 'covered' | 'gaps'> & {
    paycheck_id: string; employee_id: string; pay_period_id: string; leans_on_period: boolean; last_day_found: boolean | null;
  }>(
    `SELECT p.id AS paycheck_id, p.employee_id, e.employee_number AS employee, e.termination_date::text AS terminated, pr.pay_period_id,
            pp.period_start::text, pp.period_end::text, pr.id = $3 AS own,
            p.calculation_details ? $4::text AS leans_on_period,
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
      ORDER BY e.employee_number COLLATE "C", pp.period_start, pr.id`,
    [ctx.tenantId, ctx.entityId, ctx.payRunId, CONTRIBUTIONS_ELSEWHERE_DETAIL, PTU_EARNING]
  );
  if (rows.length === 0) return [];
  const all = await periodPaychecks(client, {
    ...ctx, employeeIds: [...new Set(rows.map((r) => r.employee_id))], payPeriodIds: [...new Set(rows.map((r) => r.pay_period_id))],
  });
  const byEmployee = new Map<string, PeriodPaycheck[]>();
  for (const p of all) byEmployee.set(p.employee_id, [...(byEmployee.get(p.employee_id) ?? []), p]);
  return rows.flatMap(({ paycheck_id, employee_id, pay_period_id, leans_on_period, last_day_found, ...row }): LeaningPaycheck[] => {
    const paychecks = byEmployee.get(employee_id) ?? [];
    const ofPeriod = paychecks.filter((p) => p.pay_period_id === pay_period_id);
    const leaning: LeaningPaycheck[] = [];
    const leansOn = (on: LeaningPaycheck['on'], found: boolean, gaps: QuotaGap[] | null) =>
      leaning.push({ ...row, ...(on === 'period' ? { terminated: null } : {}), on, found, covered: gaps?.length === 0, gaps: gaps ?? [] });
    if (last_day_found !== null) leansOn('last_day', last_day_found, lastDayGaps(paychecks));
    const own = ofPeriod.find((p) => p.paycheck_id === paycheck_id);
    if (leans_on_period && own && !owesNothing(owedAt(own))) leansOn('period', true, quotaGaps(ofPeriod));
    return leaning;
  });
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

/** Whether a paycheck adds quotas to `month`, of either side. */
export function addsTo(paycheck: ChargedQuotas, month: string): boolean {
  return QUOTA_PARTS.some((part) => quotaInMonth(paycheck, part, month).gt(0));
}

/** Whether a paycheck takes from `month` what it moves to another. */
export function movesOutOf(paycheck: ChargedQuotas, month: string): boolean {
  return QUOTA_PARTS.some((part) => quotaInMonth(paycheck, part, month).lt(0));
}

type PaycheckDays = Pick<ChargedQuotas, 'imss_employer' | 'infonavit_employer' | 'period_start' | 'period_end' | 'certified_leave' | 'quota_months'> & {
  /** It charged nothing because the period's other paychecks had, or it pays PTU alone. */
  leans?: boolean;
};

/**
 * The contribution days of `month` that these paychecks of one worker and one
 * period charged, and how many of them the IMSS certified.
 *
 * Paychecks over the same days hold them once (MNE-001-658), so those that
 * stored no months count the days any of them charged. One that stored them adds
 * the days it charged beside the others, none where it charged none, and takes
 * off those it moved. When none charged, the days are of whoever was calculated
 * alone (a worker with no SBC), and never of a paycheck that leaned on one that
 * is not here.
 *
 * A certified date counts once, among the days charged and not moved, whichever
 * paychecks state it: also one that charged nothing. Each states it of the days
 * of its own range alone: past the termination it was calculated for, a leave
 * turns no day another paycheck charged into one on leave (LSS art. 21). One
 * stored without the dates it knew of the others' leave says how many days were
 * on leave, and never fewer count.
 */
export function daysChargedInMonth(paychecks: readonly PaycheckDays[], month: string): { days: number; leave: number } {
  const { days, leave } = daysAndDatesIn(paychecks, month);
  return { days, leave };
}

/** The certified dates a paycheck states among the days of its range. */
function certifiedDatesOf(p: Pick<ChargedQuotas, 'period_start' | 'period_end' | 'certified_leave'>): string[] {
  const { period_start: from, period_end: to, certified_leave: leave } = p;
  return from && to ? (leave?.dates ?? leave?.own_dates ?? []).filter((d) => d >= from && d <= to) : [];
}

function daysAndDatesIn(paychecks: readonly PaycheckDays[], month: string): { days: number; dates: string[]; onLeave: string[]; leave: number } {
  const inMonth = (p: PaycheckDays) => datesOf(p).filter((d) => d.startsWith(month));
  const plain = paychecks.filter((p) => !p.quota_months);
  const charged = plain.filter((p) => new Decimal(p.imss_employer ?? 0).plus(p.infonavit_employer ?? 0).greaterThan(0));
  const counted = charged.length > 0 || plain.length < paychecks.length ? charged : plain.filter((p) => !p.leans);
  const whole = new Set(counted.flatMap(inMonth));
  /** How many times each date was charged, less those it was moved: charged, moved and charged again, it is here once. */
  const times = new Map([...whole].map((d): [string, number] => [d, 1]));
  let days = whole.size;
  for (const p of paychecks) {
    for (const m of p.quota_months?.filter((x) => x.month === month) ?? []) {
      days += m.days;
      // Stored before its dates were: the last ones, as a termination corrected to a later day adds them.
      const own = m.dates ?? (m.days > 0 ? inMonth(p).slice(-m.days) : []);
      own.forEach((d) => times.set(d, (times.get(d) ?? 0) + Math.sign(m.days)));
    }
  }
  const dates = [...times].filter(([, n]) => n > 0).map(([d]) => d).sort();
  const certified = new Set(paychecks.flatMap(certifiedDatesOf));
  const onLeave = dates.filter((d) => certified.has(d));
  const stated = paychecks.map((p) => {
    const quoted = p.certified_leave?.dates ? undefined : p.certified_leave?.months.find((m) => m.month === month)?.days;
    return quoted === undefined ? 0 : inMonth(p).length - quoted;
  });
  return { days, dates, onLeave, leave: Math.max(0, Math.min(days, Math.max(onLeave.length, ...stated))) };
}

/** The parts that hold each side; the employer's own is `imss_employer` less what it absorbed. */
const PARTS_OF_SIDE: Record<QuotaSide, readonly QuotaPart[]> = {
  employee: ['imss_employee', 'imss_absorbed'], employer: ['imss_employer'], infonavit: ['infonavit_employer'], credit: ['infonavit_credit'],
};
const partBy = (of: (part: QuotaPart) => Decimal.Value, part: QuotaPart): Decimal =>
  part === 'imss_employer' ? sidesBy(of).employer : new Decimal(of(part));

/**
 * What a paycheck charged in each month of its period when the others charged
 * over other days, or null when its days split it: every other paycheck charged
 * the same days by them and that split leaves no month short, or it charged and
 * moved nothing.
 *
 * Of each side, a month takes what the whole period owes in it (`due`, split as
 * one paycheck of the period would be) less what the others charged for it, and
 * a month they charged beyond that takes nothing. If a month is still short, all
 * was charged already, in another: what that one holds in excess is moved, as
 * far as approved runs charged it and its liability is pending, and whoever paid
 * the worker's quota there pays it here. A cent of rounding is not moved, nor an
 * excess no month lacks. `own` is always the sum.
 */
export function quotaMonthsLeft(
  due: ChargedQuotas & { period_start: string; period_end: string }, others: readonly OtherQuotas[], own: Record<QuotaPart, Decimal.Value>
): QuotaMonth[] | null {
  const splitAlike = (o: ChargedQuotas) => !o.quota_months && o.period_start === due.period_start && o.period_end === due.period_end;
  if (others.every(splitAlike) && monthsLacking(due, [...others, { ...due, ...own }]).length === 0) return null;

  const settled = new Set(others.flatMap((o) => o.settled_months ?? []));
  const sealed = others.filter((o) => o.sealed);
  const months = monthsOf([due, ...others]).map((month) => {
    const [owed, had] = [sidesIn(due, month), others.map((o) => sidesIn(o, month))];
    const left = (side: QuotaSide) => owed[side].minus(total(had, side));
    return {
      month,
      /** What the month still owes, and below zero what it holds in excess. */
      left: { employee: left('employee'), employer: left('employer'), infonavit: left('infonavit'), credit: left('credit') },
      took: Object.fromEntries(QUOTA_PARTS.map((part) => [part, new Decimal(0)])) as Record<QuotaPart, Decimal>,
    };
  });
  type Month = (typeof months)[number];
  const take = (m: Month, side: QuotaSide, part: QuotaPart, amount: Decimal) => {
    m.took[part] = m.took[part].plus(amount);
    m.left[side] = m.left[side].minus(amount);
  };
  for (const side of QUOTA_SIDES) {
    let rest = sidesBy((part) => own[part])[side];
    const part = PARTS_OF_SIDE[side].find((x) => partBy((y) => own[y], x).greaterThan(0));
    for (const m of months) {
      const amount = Decimal.min(rest, Decimal.max(0, m.left[side]));
      if (part) take(m, side, part, amount);
      rest = rest.minus(amount);
    }
    if (!months.some((m) => m.left[side].greaterThan(MONTH_ROUNDING))) continue;
    const holders = months.filter((m) => m.left[side].lt(0) && !settled.has(m.month)).reverse();
    for (const [to, from, x] of months.flatMap((m) => holders.flatMap((h) => PARTS_OF_SIDE[side].map((y) => [m, h, y] as const)))) {
      const held = Decimal.sum(from.took[x], ...sealed.map((o) => partBy((y) => quotaInMonth(o, y, from.month), x)));
      const amount = Decimal.min(to.left[side], from.left[side].negated(), held);
      if (!amount.greaterThan(0)) continue;
      take(to, side, x, amount);
      take(from, side, x, amount.negated());
    }
  }
  if (QUOTA_PARTS.every((part) => new Decimal(own[part]).isZero() && months.every((m) => m.took[part].isZero()))) return null;

  // The days go with the amounts: a month left even holds the days it owes, and one still short, or still in excess, as many as it can.
  const dueDates = datesOf(due);
  const counted = months.map((m) => {
    const had = daysAndDatesIn(others, m.month);
    const dates = dueDates.filter((d) => d.startsWith(m.month));
    const amounts = QUOTA_PARTS.map((part) => m.took[part]);
    return {
      lacks: dates.length - had.days, dates: dates.filter((d) => !had.dates.includes(d)), had,
      charges: amounts.some((x) => x.greaterThan(0)), moves: amounts.some((x) => x.lt(0)),
      even: QUOTA_SIDES.every((side) => m.left[side].abs().lte(MONTH_ROUNDING)),
    };
  });
  const added = counted.reduce((sum, c) => sum + (c.charges ? Math.max(0, c.lacks) : 0), 0);
  // Which dates are taken off, and first the ones not owed: what stays charged says what stays. A certified day costs
  // the worker nothing (LSS art. 31 fr. IV), so the worker's side left in the month is of so many quoted days.
  const quotedDue = dueDates.length - certifiedDatesOf(due).length;
  const quotedDay = quotedDue > 0 ? sidesOf(due).employee.dividedBy(quotedDue) : new Decimal(0);
  const takenOff = ({ month, left }: Month, had: ReturnType<typeof daysAndDatesIn>, days: number): string[] => {
    const inOrder = [...had.dates.filter((d) => !dueDates.includes(d)), ...had.dates.filter((d) => dueDates.includes(d))];
    const [leave, quoted] = [inOrder.filter((d) => had.onLeave.includes(d)), inOrder.filter((d) => !had.onLeave.includes(d))];
    const held = sidesIn(due, month).employee.minus(left.employee);
    const quotedLeft = quotedDay.greaterThan(0) ? held.dividedBy(quotedDay).round().toNumber() : 0;
    const off = Math.max(0, leave.length - Math.max(0, had.days - days - quotedLeft));
    return [...leave.slice(0, off), ...quoted, ...leave.slice(off)].slice(0, days).sort();
  };
  return months.map((m, i) => {
    const { month, took } = m;
    const { lacks, dates, had, charges, moves, even } = counted[i];
    const days = !charges && !moves ? 0 : even ? lacks : charges ? Math.max(0, lacks) : Math.max(Math.min(0, lacks), -added);
    return {
      month, days, dates: days > 0 ? dates : takenOff(m, had, -days),
      imss_employee: took.imss_employee.toFixed(2),
      imss_employer: took.imss_employer.plus(took.imss_absorbed).toFixed(2),
      imss_absorbed: took.imss_absorbed.toFixed(2),
      infonavit_employer: took.infonavit_employer.toFixed(2),
      infonavit_credit: took.infonavit_credit.toFixed(2),
    };
  });
}

/**
 * What a calculation says of the months: what it moved, and each month the
 * paychecks of the period leave short though another holds as much in excess.
 * `months` are its own (`quotaMonthsLeft`), or null when its days split it.
 */
export function quotaMonthsNotices(
  employee: string, due: ChargedQuotas & { period_start: string; period_end: string }, others: readonly OtherQuotas[],
  own: Record<QuotaPart, Decimal.Value>, months: QuotaMonth[] | null
): QuotaDaysNotice[] {
  const paychecks: ChargedQuotas[] = [...others, { ...due, ...own, quota_months: months }];
  const amounts = (of: Record<QuotaSide, Decimal.Value>): SideAmounts => ({
    amount_employee: new Decimal(of.employee).toFixed(2), amount_employer: new Decimal(of.employer).toFixed(2),
    amount_infonavit: new Decimal(of.infonavit).toFixed(2), amount_credit: new Decimal(of.credit).toFixed(2),
  });
  const notices: QuotaDaysNotice[] = [];
  const moved = (months ?? []).map((m) => ({ month: m.month, sides: sidesBy((part) => m[part]) }));
  const named = (sign: 1 | -1) => moved.filter((m) => QUOTA_SIDES.some((side) => m.sides[side].times(sign).greaterThan(0))).map((m) => m.month).join(', ');
  if (named(-1)) {
    const out = (side: QuotaSide) => Decimal.sum(0, ...moved.map((m) => Decimal.max(0, m.sides[side].negated())));
    notices.push({
      reason: 'quota_month_moved', employee, from: named(-1), to: named(1),
      ...amounts({ employee: out('employee'), employer: out('employer'), infonavit: out('infonavit'), credit: out('credit') }),
    });
  }
  const settled = new Set(others.flatMap((o) => o.settled_months ?? []));
  const inExcess = monthsOf(paychecks).filter((month) => {
    const [owed, charged] = [sidesIn(due, month), paychecks.map((p) => sidesIn(p, month))];
    return QUOTA_SIDES.some((side) => total(charged, side).minus(owed[side]).greaterThan(MONTH_ROUNDING));
  });
  for (const { month, ...lacks } of monthsLacking(due, paychecks)) {
    notices.push({
      reason: 'quota_month_not_charged', employee, month, charged_in: inExcess.join(', '),
      because: inExcess.some((m) => settled.has(m)) ? 'settled' : 'not_approved', ...amounts(lacks),
    });
  }
  return notices;
}

/**
 * Whether the months hold each column of the paycheck. They do not when the
 * other paychecks changed between the sum the paycheck was calculated against
 * and the detail its months were taken from.
 */
export function monthsHold(months: readonly QuotaMonth[], own: Record<QuotaPart, Decimal.Value>): boolean {
  return QUOTA_PARTS.every((part) => Decimal.sum(0, ...months.map((m) => m[part])).equals(new Decimal(own[part]).toDecimalPlaces(2)));
}

/**
 * The months ('YYYY-MM') of a period in which the entity has an IMSS or
 * INFONAVIT liability that is no longer pending. SQL of one column; every
 * argument is the SQL of a value.
 */
const settledMonthsSql = (tenant: string, entity: string, from: string, to: string): string =>
  `SELECT DISTINCT to_char(l.period_end, 'YYYY-MM') FROM employer_tax_liabilities l
    WHERE l.tenant_id = ${tenant} AND l.entity_id = ${entity} AND l.tax_type IN ('imss_employer', 'infonavit_employer')
      AND l.status <> 'pending' AND l.period_end >= date_trunc('month', ${from}) AND l.period_end < date_trunc('month', ${to}) + interval '1 month'`;

/** SQL: whether the months a paycheck stored take quotas from one of them. */
const movesSql = (paycheck: string): string =>
  `EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(${paycheck}.calculation_details #> '{${QUOTA_DAYS_DETAIL},months}', '[]'::jsonb)) m
            WHERE ${takesSql('m')})`;
const takesSql = (month: string): string => QUOTA_PARTS.map((part) => `(${month} ->> '${part}')::numeric < 0`).join(' OR ');

const chargesSql = (p: string) => `(${p}.imss_employee > 0 OR ${p}.imss_employer > 0 OR ${p}.infonavit_employer > 0 OR ${p}.infonavit_withheld > 0 OR ${movesSql(p)})`;
const countsSql = (p: string, other: string) => `COALESCE(${p}.calculation_details #> '{${QUOTA_DAYS_DETAIL},counted}' ? ${other}.id::text, false)`;

/**
 * SQL, FROM and WHERE: each paycheck `mp` of a run `mr` beside one, `ap`, of a
 * run `ar` of the period approved already, when one of them moves quotas and
 * neither counted the other. `refuseMonthsChargedMeanwhile` asks it of the run
 * being approved, and `refusedRunsSql` of those nobody approved yet.
 */
const CHARGED_MEANWHILE = `
       FROM pay_runs mr
       JOIN paychecks mp ON mp.pay_run_id = mr.id AND mp.tenant_id = mr.tenant_id
       JOIN pay_runs ar ON ar.pay_period_id = mr.pay_period_id AND ar.tenant_id = mr.tenant_id
                       AND ar.id <> mr.id AND ar.status IN ('approved', 'paid')
       JOIN paychecks ap ON ap.pay_run_id = ar.id AND ap.tenant_id = ar.tenant_id AND ap.employee_id = mp.employee_id
      WHERE (${movesSql('mp')} OR ${movesSql('ap')})
        AND ${chargesSql('mp')} AND ${chargesSql('ap')}
        AND NOT ${countsSql('mp', 'ap')} AND NOT ${countsSql('ap', 'mp')}`;

/**
 * SQL of one column: the calculated runs of the entity whose approval would be
 * refused today because of what they move, for any of their workers: out of a
 * month settled since (`refuseMoveOutOfSettledMonth`), or beside an approved run
 * (`refuseMonthsChargedMeanwhile`). It reads nothing of the paycheck it is asked
 * for, so a statement works it out once.
 */
const refusedRunsSql = (tenant: string, entity: string): string =>
  `SELECT mr.id ${CHARGED_MEANWHILE} AND mr.tenant_id = ${tenant} AND mr.status = 'calculated'
    UNION
   SELECT mr.id
     FROM pay_runs mr
     JOIN pay_periods mpp ON mpp.id = mr.pay_period_id AND mpp.tenant_id = mr.tenant_id
     JOIN pay_schedules mps ON mps.id = mpp.pay_schedule_id AND mps.tenant_id = mpp.tenant_id
     JOIN paychecks mp ON mp.pay_run_id = mr.id AND mp.tenant_id = mr.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(mp.calculation_details #> '{${QUOTA_DAYS_DETAIL},months}') m
    WHERE mr.tenant_id = ${tenant} AND mr.status = 'calculated' AND mps.entity_id = ${entity} AND (${takesSql('m')})
      AND EXISTS (SELECT 1 FROM employer_tax_liabilities l
                   WHERE l.tenant_id = mr.tenant_id AND l.entity_id = mps.entity_id AND l.tax_type IN ('imss_employer', 'infonavit_employer')
                     AND l.status <> 'pending' AND to_char(l.period_end, 'YYYY-MM') = m ->> 'month')`;

/** The columns that say whether a paycheck's run is approved, and whether the approval of one that is not would be refused. */
const approvalColumns = (run: string, period: string, tenant: string, entity: string): string =>
  `${run}.status IN ('approved', 'paid') AS sealed, ${run}.id IN (${refusedRunsSql(tenant, entity)}) AS refused,
            ARRAY(${settledMonthsSql(tenant, entity, `${period}.period_start`, `${period}.period_end`)}) AS settled_months`;

/**
 * The paychecks of the period's other runs that charged quotas or moved them,
 * by worker, each with its days and months. The caller holds the period's lock,
 * so a run reads them once for all its workers. Scope: tenant and entity in the
 * SQL; the period, resolved by the caller. One statement.
 */
export async function otherQuotasOfPeriod(ctx: {
  tenantId: string; entityId: string; payRunId: string; payPeriodId: string;
}): Promise<Map<string, OtherQuotas[]>> {
  const r = await query<OtherQuotas & { employee_id: string }>(
    `SELECT p.id AS paycheck_id, p.employee_id, ${chargedQuotasColumns('p', 'pp.period_start', 'pp.period_end')}, ${approvalColumns('pr', 'pp', '$1', '$2')}
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
      WHERE p.tenant_id = $1 AND ps.entity_id = $2 AND pr.id <> $3 AND pp.id = $4
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND (p.imss_employee > 0 OR p.imss_employer > 0 OR p.infonavit_employer > 0 OR p.infonavit_withheld > 0
             OR p.calculation_details #> '{${QUOTA_DAYS_DETAIL},months}' IS NOT NULL)`,
    [ctx.tenantId, ctx.entityId, ctx.payRunId, ctx.payPeriodId]
  );
  const byEmployee = new Map<string, OtherQuotas[]>();
  for (const { employee_id, ...p } of r.rows) byEmployee.set(employee_id, [...(byEmployee.get(employee_id) ?? []), p]);
  return byEmployee;
}

/**
 * Refuses to approve a run that moves quotas out of a month settled since it
 * was calculated: what was paid for that month would pay another one's in the
 * books and not at the IMSS. Calculated again, the run says the month lacks them.
 *
 * The liability rows of those months stay LOCKED until the approval ends, so a
 * remittance goes before or after it and never between this check and what the
 * approval writes: one under way is waited for and read as it was left, and
 * one that comes later waits and reads the balance the approval left. Whoever
 * remits a month adds up its rows AFTER locking them, those of every run: the
 * row that takes from it is another one. No approval adds a row to the month
 * meanwhile, for the caller holds the entity's lock (`lockLiabilitiesOfRun`).
 * Scope: the run, already locked by the caller inside its tenant. One statement.
 */
export async function refuseMoveOutOfSettledMonth(client: Queryable, ctx: { tenantId: string; payRunId: string }): Promise<void> {
  // By id, the order in which every approval takes them. PostgreSQL gives the status a row has once the wait is over.
  const { rows } = await client.query<{ month: string; pending: boolean }>(
    `SELECT to_char(l.period_end, 'YYYY-MM') AS month, l.status = 'pending' AS pending
       FROM employer_tax_liabilities l
      WHERE l.tenant_id = $1 AND l.tax_type IN ('imss_employer', 'infonavit_employer')
        AND (l.entity_id, to_char(l.period_end, 'YYYY-MM')) IN (
              SELECT ps.entity_id, m ->> 'month'
                FROM paychecks p
                JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
                JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
                JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = pp.tenant_id
               CROSS JOIN LATERAL jsonb_array_elements(p.calculation_details #> '{${QUOTA_DAYS_DETAIL},months}') m
               WHERE p.tenant_id = $1 AND p.pay_run_id = $2 AND (${takesSql('m')}))
      ORDER BY l.id
        FOR UPDATE OF l`,
    [ctx.tenantId, ctx.payRunId]
  );
  const settled = [...new Set(rows.filter((r) => !r.pending).map((r) => r.month))].sort();
  if (settled.length > 0) {
    throw new ConflictError({ key: 'payrun.approve.month_settled_meanwhile', params: { id: ctx.payRunId, months: settled.join(', ') } });
  }
}

/**
 * Refuses to approve a run whose months no longer add up with those of the
 * runs approved since: of two paychecks of one worker and period that charge
 * or move quotas, one moves them and neither counted the other. Approved both,
 * a month would be charged twice, or lose what it holds; calculated again, the
 * second takes what the first left. By the id of the paycheck, which is another
 * one after each calculation.
 * CONTRACT: 409 `payrun.approve.months_charged_meanwhile` (MNE-001-1434).
 * Scope: the run, already locked by the caller inside its tenant, with the
 * lock of `lockLiabilitiesOfRun`: two approvals never miss each other. One statement.
 */
export async function refuseMonthsChargedMeanwhile(client: Queryable, ctx: { tenantId: string; payRunId: string }): Promise<void> {
  const { rows } = await client.query<{ run: string; employee: string }>(
    `SELECT DISTINCT ar.id::text COLLATE "C" AS run,
            (SELECT e.employee_number FROM employees e WHERE e.id = mp.employee_id AND e.tenant_id = mp.tenant_id) COLLATE "C" AS employee
       ${CHARGED_MEANWHILE} AND mr.id = $2 AND mr.tenant_id = $1
      ORDER BY 1, 2`,
    [ctx.tenantId, ctx.payRunId]
  );
  if (rows.length === 0) return;
  const named = (column: 'run' | 'employee') => [...new Set(rows.map((r) => r[column]))].join(', ');
  throw new ConflictError({
    key: 'payrun.approve.months_charged_meanwhile', params: { id: ctx.payRunId, runs: named('run'), employees: named('employee') },
  });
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
