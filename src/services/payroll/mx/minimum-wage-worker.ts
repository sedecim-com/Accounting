import Decimal from 'decimal.js';
import type pg from 'pg';
import { MINIMUM_WAGE_ZONES } from '../../../database/enums.js';
import { AccountingError } from '../../../utils/errors.js';
import { getPolicy } from '../../policy/policy-service.js';
import type { PayFrequency } from '../tax-engine/tax-engine.interface.js';
import { findTaxParameters, getTaxParameters } from '../tax-engine/tax-tables.js';
import { DAYS_PER_MONTH, subsidyDaysInPeriod } from './employment-subsidy.js';
import { salarioDiarioDesdeSueldoAnual } from './finiquito-math.js';
import { dailyMinimumWageFor, minimumWageZoneOf, type MinimumWageZone, type ZoneOf } from './minimum-wage-zone.js';

// ============================================================
// MX · THE WORKER WHO EARNS THE MINIMUM WAGE OF THEIR AREA
// (#196, MNE-001-633 · #1076, MNE-001-923)
//
// ONE TEST, SEVERAL READERS. Who earns the minimum wage is asked by the
// overtime exemption (LISR art. 93 fr. I, isr-exemption.ts), by the ISR
// withholding below and by the worker's IMSS quota at the end of this file
// (LSS art. 36, MNE-001-924). They share `earnsTheMinimumWage`, so they
// cannot disagree.
//
// LISR ART. 96, FIRST PARAGRAPH: no withholding is made from the persons who
// in the month earn only one general minimum wage of their geographic area.
// Text read on 2026-11-27 in the LISR published by the Chamber of Deputies
// (last reform DOF 01-04-2024); the manual src/ai/docs/payroll.md carries the
// paragraph verbatim, with its source. The tariff used to be applied to every
// base: in 2026 a fortnight of 4 725.60 in the general zone had 72.75
// withheld, and one of 6 613.05 at the border 562.70.
//
// HOW A PAY PERIOD READS IT.
//   · WHO: the contractual daily wage is at most the daily minimum of the
//     worker's zone on the payment date (`earnsTheMinimumWage`).
//   · ONLY: the ISR base of the worker's paychecks of the period is at
//     most the minimum wage of the period. Exempt earnings are outside the
//     base, so this worker's overtime (fr. I) does not break it.
//   · THE MINIMUM OF THE PERIOD: the daily minimum × its days, the calendar
//     days of the period and never fewer than the days the tariff applied to
//     it is built on (7, 15, a month of 30.4). A fixed fortnight of 15 days is
//     not taxed because February is short (16 to 28: 15 days), and a worker
//     paid by the day is not taxed because July is long (16 to 31: 16 days).
//   · THE DATE is the payment date, the date of the act for ISR (#242): the
//     minimum in force that day measures the whole period.
//   · ANOTHER TAXED EARNING (the base is over the minimum) is an
//     accounting-treatment fork, the policy `minimum_wage_isr_exemption`
//     (AGENTS.md invariant 6, ADR-0006): `only_minimum_wage_paid` (default)
//     applies the tariff to the whole base, the reading that can only
//     withhold more; `minimum_wage_part_never_taxed` applies it to the excess.
// ============================================================

/** What the test needs to know of one worker on one payment date. */
export interface MinimumWageContext {
  tenantId: string;
  entityId: string;
  employeeId: string;
  /** 'YYYY-MM-DD': the payment date. */
  payDate: string;
  /** Calendar days of the pay period, inclusive. */
  periodDays: number;
  /** `employees.annual_salary`, the contractual wage. Absent = unknown. */
  annualSalary?: string | null;
}

/** The minimum wage a worker earns: its zone, who declared it and the daily figure. */
export interface MinimumWageEarned {
  zone: MinimumWageZone;
  declaredBy: ZoneOf['declaredBy'];
  daily: string;
}

// One answer per context object: the overtime exemption and the ISR
// withholding of the same paycheck ask with the same context, and the zone is
// read once.
const answered = new WeakMap<object, Promise<MinimumWageEarned | null>>();

/**
 * Whether the worker earns the minimum wage of their zone on the payment date,
 * and which minimum: the contractual daily wage (`annual_salary` / 365, as the
 * settlement reads it) is at most the daily minimum of the employee's zone,
 * else the entity's, else the general one undeclared (MNE-001-376). Each
 * unknown answers null, and null is the treatment of everyone else, which
 * over-withholds and never under-withholds: no annual salary, or a zone whose
 * minimum is not loaded for the year.
 *
 * The zone is read only when the wage is at most some zone's minimum, so a
 * worker above every minimum costs no statement.
 *
 * @param params the `tax_parameters` in force on `who.payDate`.
 */
export function earnsTheMinimumWage(
  who: Pick<MinimumWageContext, 'tenantId' | 'entityId' | 'employeeId' | 'annualSalary'>,
  params: Record<string, unknown>
): Promise<MinimumWageEarned | null> {
  let answer = answered.get(who);
  if (!answer) {
    answer = minimumWageEarnedBy(who, params);
    answered.set(who, answer);
  }
  return answer;
}

async function minimumWageEarnedBy(
  who: Pick<MinimumWageContext, 'tenantId' | 'entityId' | 'employeeId' | 'annualSalary'>,
  params: Record<string, unknown>
): Promise<MinimumWageEarned | null> {
  if (!who.annualSalary) return null;
  const daily = new Decimal(salarioDiarioDesdeSueldoAnual(who.annualSalary));
  const minimumIfEarned = (zone: MinimumWageZone): string | null => {
    const minimum = dailyMinimumWageFor(params, zone);
    return minimum !== undefined && daily.lte(minimum) ? minimum : null;
  };
  if (!MINIMUM_WAGE_ZONES.some(minimumIfEarned)) return null;
  const { zone, declaredBy } = await minimumWageZoneOf({ tenantId: who.tenantId, entityId: who.entityId }, who.employeeId);
  const minimum = minimumIfEarned(zone);
  return minimum === null ? null : { zone, declaredBy, daily: minimum };
}

/**
 * `earnsTheMinimumWage` on the payment date of the context, whose parameters
 * are read here (cached by date). With no annual salary nothing is read.
 */
export async function minimumWageEarnedOn(who: MinimumWageContext): Promise<MinimumWageEarned | null> {
  if (!who.annualSalary) return null;
  return earnsTheMinimumWage(who, await getTaxParameters('MX', Number(who.payDate.slice(0, 4)), who.payDate));
}

/**
 * The minimum wage of a pay period: the daily minimum × the calendar days of
 * the period, never fewer than the days of the tariff applied to it. To the
 * cent, down: a cent over the product is over the minimum.
 */
export function minimumWageOfPeriod(
  daily: Decimal.Value,
  frequency: PayFrequency,
  calendarDays: number
): { days: Decimal; amount: Decimal } {
  const days = Decimal.max(calendarDays, subsidyDaysInPeriod(frequency) ?? DAYS_PER_MONTH);
  return { days, amount: new Decimal(daily).times(days).toDecimalPlaces(2, Decimal.ROUND_DOWN) };
}

/** The policy. Its values are persisted: never rename them. */
export const MINIMUM_WAGE_ISR_POLICY = 'minimum_wage_isr_exemption';
export const MINIMUM_WAGE_ISR_POLICIES = ['only_minimum_wage_paid', 'minimum_wage_part_never_taxed'] as const;

/**
 * The key of `paychecks.calculation_details` under which the paycheck of a
 * minimum-wage worker records how art. 96 was read. `payslip show` reads it.
 * Persisted, like the treatments: never rename them.
 */
export const MINIMUM_WAGE_ISR_DETAIL = 'minimum_wage_isr_exemption';
export const MINIMUM_WAGE_ISR_TREATMENTS = ['not_withheld', 'tariff_on_whole_base', 'tariff_on_excess'] as const;

/** How the ISR of a minimum-wage worker's paycheck is withheld, and the measure behind it. */
export interface MinimumWageIsr {
  treatment: (typeof MINIMUM_WAGE_ISR_TREATMENTS)[number];
  /** The panel's answer; null when it was not read (the base is within the minimum). */
  policy: (typeof MINIMUM_WAGE_ISR_POLICIES)[number] | null;
  earned: MinimumWageEarned;
  days: Decimal;
  /** The minimum wage of the period. */
  minimum: Decimal;
  /** The ISR base of the worker's paychecks of the period, this one included. */
  taxableOfPeriod: Decimal;
}

/**
 * LISR art. 96, first paragraph, for one paycheck. Null for whoever does not
 * earn the minimum wage of their zone (or cannot be told to): the tariff
 * applies as it always did, and nothing is recorded.
 *
 * The panel key is read only when the base is over the minimum: within it
 * both answers withhold nothing.
 */
export async function minimumWageIsr(args: {
  who: MinimumWageContext;
  frequency: PayFrequency;
  taxableOfPeriod: Decimal;
  client?: pg.PoolClient;
}): Promise<MinimumWageIsr | null> {
  const { who, taxableOfPeriod } = args;
  if (!taxableOfPeriod.greaterThan(0)) return null;
  const earned = await minimumWageEarnedOn(who);
  if (!earned) return null;
  const { days, amount: minimum } = minimumWageOfPeriod(earned.daily, args.frequency, who.periodDays);
  const measure = { earned, days, minimum, taxableOfPeriod };
  if (taxableOfPeriod.lte(minimum)) return { ...measure, treatment: 'not_withheld', policy: null };
  const answer = await getPolicy({ tenantId: who.tenantId, entityId: who.entityId }, MINIMUM_WAGE_ISR_POLICY, args.client);
  const policy = MINIMUM_WAGE_ISR_POLICIES.find((p) => p === answer.value);
  if (!policy) {
    throw new AccountingError('MINIMUM_WAGE_ISR_EXEMPTION_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.payroll_reader',
      params: { policy: MINIMUM_WAGE_ISR_POLICY, value: answer.value, known: MINIMUM_WAGE_ISR_POLICIES.join(', ') },
    });
  }
  return { ...measure, policy, treatment: policy === 'only_minimum_wage_paid' ? 'tariff_on_whole_base' : 'tariff_on_excess' };
}

/**
 * The part of an ISR base the tariff is applied to. Only `tariff_on_excess`
 * changes it: the minimum wage of the period is taken out once, so what other
 * paychecks of the period already counted of it (`countedElsewhere`, their
 * base) is not taken out again.
 */
export function baseForTariff(m: MinimumWageIsr | null, base: Decimal.Value, countedElsewhere: Decimal.Value = 0): number {
  if (m?.treatment !== 'tariff_on_excess') return new Decimal(base).toNumber();
  const minimumLeft = Decimal.max(0, m.minimum.minus(countedElsewhere));
  return Decimal.max(0, new Decimal(base).minus(minimumLeft)).toNumber();
}

// ============================================================
// A LATER RUN OF THE PERIOD CREDITS THE SUBSIDY ART. 96 LEFT UNCREDITED
// (#1076, MNE-001-1009)
//
// A paycheck art. 96 spares withholds nothing, so the subsidy it causes is
// credited against nothing (above, and paycheck-service.ts). When a bonus or
// an off-cycle payment of the same period follows, the worker no longer earns
// only the minimum wage in it, and a later paycheck withholds the tariff of
// the period's base; it used to withhold all of it, without the subsidy the
// spared paycheck caused. A fortnight of 4 725.60 and a bonus of 500.00 paid
// apart withheld 391.45 where one paycheck of 5 225.60 withholds 127.15.
//
// The decree of the subsidy (DOF 01-05-2024, second article, first
// paragraph, quoted in src/ai/docs/payroll.md) applies it against the ISR
// of the calendar month, not of each paycheck. So a later
// paycheck of the period credits that subsidy against its ISR, within what
// the period is still due of it under `employment_subsidy_separate_run`
// (#430): `recompute_on_combined_income` measures it on the period's
// combined income, so over the cap nothing is credited (5 825.60 still
// withholds 456.73); `none_on_separate_paycheck` lets the regular paycheck
// keep its own. It is credited only up to this paycheck's ISR after its own
// subsidy, and what is credited is recorded, so a third run takes only what
// is left. The period then withholds what one paycheck would, whichever run
// is calculated first. Only under `period_accumulated_base`, the treatment
// of `separate_payment_isr` that measures the period as a whole.
// ============================================================

/**
 * The subsidy caused by the period's paychecks that art. 96 spared, which
 * this paycheck credits against its ISR.
 *
 * @param isr this paycheck's ISR before any subsidy.
 * @param ownSubsidy the subsidy this paycheck causes, credited first.
 * @param notWithheld what the spared paychecks caused, and what later
 *   paychecks of the period already credited of it.
 * @param causedByOthers the subsidy every other paycheck of the period caused.
 * @param dueInPeriod the subsidy the period is due on its combined income
 *   (`recompute_on_combined_income`); null when the paychecks keep their own
 *   (`none_on_separate_paycheck`).
 */
export function subsidyOfSparedPaychecksCredited(args: {
  isr: Decimal.Value;
  ownSubsidy: Decimal.Value;
  notWithheld: { caused: Decimal.Value; credited: Decimal.Value };
  causedByOthers: Decimal.Value;
  dueInPeriod: Decimal.Value | null;
}): Decimal {
  const left = new Decimal(args.notWithheld.caused).minus(args.notWithheld.credited);
  // Of what the period is due: the other paychecks that withheld already
  // took theirs, and so did earlier credits and this paycheck's own subsidy.
  const due =
    args.dueInPeriod === null
      ? left
      : new Decimal(args.dueInPeriod)
          .minus(new Decimal(args.causedByOthers).minus(args.notWithheld.caused))
          .minus(args.notWithheld.credited)
          .minus(args.ownSubsidy);
  const isrLeft = new Decimal(args.isr).minus(args.ownSubsidy);
  return Decimal.max(0, Decimal.min(left, due, isrLeft));
}

/** The note of the ISR row of a paycheck that credited it: a stored value, in English. */
export function sparedSubsidyCreditedNote(credited: Decimal.Value): string {
  return (
    `credited subsidy ${new Decimal(credited).toFixed(2)} caused by paychecks of the period not withheld (LISR art. 96, ` +
    'first paragraph): the decree applies it against the ISR of the month'
  );
}

/** What the paycheck stores under MINIMUM_WAGE_ISR_DETAIL. `tariffIsr`: what the tariff gives on this paycheck. */
export function minimumWageIsrDetail(m: MinimumWageIsr, tariffIsr: Decimal.Value): Record<string, string | number | null> {
  return {
    treatment: m.treatment,
    policy: m.policy,
    zone: m.earned.zone,
    zone_declared_by: m.earned.declaredBy,
    daily_minimum: new Decimal(m.earned.daily).toFixed(2),
    days: m.days.toNumber(),
    minimum_of_period: m.minimum.toFixed(2),
    taxable_of_period: m.taxableOfPeriod.toFixed(2),
    ...(m.treatment === 'not_withheld' ? { tariff_isr_not_withheld: new Decimal(tariffIsr).toFixed(2) } : {}),
  };
}

/** The note of the ISR row of `paycheck_taxes`: a stored value, in English. */
export function minimumWageIsrNote(m: MinimumWageIsr, tariffIsr: Decimal.Value): string {
  const measure =
    `ISR base of the period ${m.taxableOfPeriod.toFixed(2)}, minimum wage of the period ${m.minimum.toFixed(2)} ` +
    `(${m.days.toString()} days at ${new Decimal(m.earned.daily).toFixed(2)}, zone ${m.earned.zone})`;
  if (m.treatment === 'not_withheld') {
    return (
      'not withheld, LISR art. 96, first paragraph: the worker earns only the minimum wage of the area · ' +
      `${measure} · the tariff gives ${new Decimal(tariffIsr).toFixed(2)}`
    );
  }
  const reading =
    m.treatment === 'tariff_on_excess'
      ? 'the minimum wage of the worker is not taxed and the tariff applies to the excess'
      : 'the worker earns the minimum wage and another taxed earning, so the tariff applies to the whole base';
  return `LISR art. 96, first paragraph: ${reading} · ${measure} [${m.policy}]`;
}

// ============================================================
// WITHOUT THE CONTRACTUAL WAGE, ART. 96 IS NOT MEASURED, AND THE RECEIPT
// SAYS SO (#1076, MNE-001-1008)
//
// `earnsTheMinimumWage` answers no when `annual_salary` is not recorded:
// unknown is no, which withholds the tariff and never under-withholds. The
// paycheck said nothing of it, so a worker who only earns the minimum wage
// and has no annual salary recorded had the tariff withheld with nothing
// naming why: a fortnight of 4 725.60 in 2026, 337.05 less 264.30 of subsidy.
//
// When the ISR base of the period is within the minimum wage of the period of
// the worker's zone (the measure of `minimumWageIsr`), the paycheck now
// records that the exemption was not measured, why, and where the wage is
// recorded. The figure withheld does not change. Over that minimum nothing is
// recorded: the default answer of `minimum_wage_isr_exemption` applies the
// tariff to the whole base whatever the wage. The zone is read only when the
// base is within some zone's minimum of the period.
// ============================================================

/** The key of `paychecks.calculation_details` that records it. Persisted, like its reason: never rename them. */
export const MINIMUM_WAGE_ISR_NOT_MEASURED_DETAIL = 'minimum_wage_isr_not_measured';
export const MINIMUM_WAGE_ISR_NOT_MEASURED_REASONS = ['annual_salary_missing'] as const;

/**
 * Where an existing employee's annual salary is recorded today: the REST
 * route of `updateSalary`, with the compensation history. The terminal has no
 * leaf for it until MNE-001-939 (`compensation apply`).
 */
export function annualSalaryWriter(employeeId: string): string {
  return `POST /v1/payroll/employees/${employeeId}/compensation`;
}

/** The measure art. 96 would have been read with, had the wage been recorded. */
export interface MinimumWageIsrNotMeasured extends MinimumWageEarned {
  days: Decimal;
  minimum: Decimal;
  taxableOfPeriod: Decimal;
}

/**
 * Null when the annual salary is recorded (`minimumWageIsr` answers), when
 * there is no taxed base, or when the base is over the minimum wage of the
 * period of the worker's zone, or that minimum is not loaded. With no
 * `tax_parameters` row in force on the payment date it is null as well, not
 * a refusal: this only explains a figure, and the tariff does not read it.
 */
export async function minimumWageIsrNotMeasured(args: {
  who: MinimumWageContext;
  frequency: PayFrequency;
  taxableOfPeriod: Decimal;
}): Promise<MinimumWageIsrNotMeasured | null> {
  const { who, taxableOfPeriod } = args;
  if (who.annualSalary || !taxableOfPeriod.greaterThan(0)) return null;
  const { params } = await findTaxParameters('MX', Number(who.payDate.slice(0, 4)), who.payDate);
  if (!params) return null;
  const within = (zone: MinimumWageZone): (ReturnType<typeof minimumWageOfPeriod> & { daily: string }) | null => {
    const daily = dailyMinimumWageFor(params, zone);
    if (daily === undefined) return null;
    const ofPeriod = minimumWageOfPeriod(daily, args.frequency, who.periodDays);
    return taxableOfPeriod.lte(ofPeriod.amount) ? { ...ofPeriod, daily } : null;
  };
  if (!MINIMUM_WAGE_ZONES.some(within)) return null;
  const { zone, declaredBy } = await minimumWageZoneOf({ tenantId: who.tenantId, entityId: who.entityId }, who.employeeId);
  const measure = within(zone);
  return measure && { zone, declaredBy, daily: measure.daily, days: measure.days, minimum: measure.amount, taxableOfPeriod };
}

/** What the paycheck stores under MINIMUM_WAGE_ISR_NOT_MEASURED_DETAIL. */
export function minimumWageIsrNotMeasuredDetail(m: MinimumWageIsrNotMeasured): Record<string, string | number | null> {
  return {
    reason: MINIMUM_WAGE_ISR_NOT_MEASURED_REASONS[0],
    zone: m.zone,
    zone_declared_by: m.declaredBy,
    daily_minimum: new Decimal(m.daily).toFixed(2),
    days: m.days.toNumber(),
    minimum_of_period: m.minimum.toFixed(2),
    taxable_of_period: m.taxableOfPeriod.toFixed(2),
  };
}

/** The note of the ISR row of `paycheck_taxes`: a stored value, in English. */
export function minimumWageIsrNotMeasuredNote(m: MinimumWageIsrNotMeasured, employeeId: string): string {
  return (
    'LISR art. 96, first paragraph, not measured: the employee has no annual_salary recorded, so whether they earn ' +
    'only the minimum wage of the area cannot be told and the tariff applies · ' +
    `ISR base of the period ${m.taxableOfPeriod.toFixed(2)}, minimum wage of the period ${m.minimum.toFixed(2)} ` +
    `(${m.days.toString()} days at ${new Decimal(m.daily).toFixed(2)}, zone ${m.zone}) · ` +
    `record it with ${annualSalaryWriter(employeeId)}`
  );
}

// ============================================================
// LSS ART. 36 · THE EMPLOYER PAYS THE WORKER'S IMSS QUOTA (#1076, MNE-001-924)
//
// The employer pays in full the quota set for the workers who earn the
// minimum wage as their daily quota. Text read on 2026-11-27 in the LSS
// published by the Chamber of Deputies (last reform DOF 15-01-2026); the
// manual src/ai/docs/payroll.md carries the article verbatim. The quota was
// withheld from every worker: 117.77 a fortnight for an SBC of 330.57.
//
// THE DAILY QUOTA IS THE DAILY WAGE, NOT THE SBC. Art. 27 of the same law
// lists it as one of the payments the SBC is made of, next to bonuses, premiums
// and benefits: a worker at the minimum wage has an SBC above it and is still
// covered. So the test is `earnsTheMinimumWage`, the contractual daily wage,
// with no panel key: the law settles it (ADR-0006).
//
// The paycheck (calculatePaycheck) moves the worker's quota of the period to
// the employer's side: nothing is deducted, the employer's quota grows by it,
// and the IMSS is owed the same total. Each unknown answers no, and no is the
// quota withheld as before.
// ============================================================

/** The note of the two rows the absorbed quota leaves: a stored value, in English. */
export function absorbedQuotaNote(earned: MinimumWageEarned, quota: Decimal.Value): string {
  return (
    `worker's quota ${new Decimal(quota).toFixed(2)} paid in full by the employer, LSS art. 36: the worker earns ` +
    `the minimum wage as daily quota (zone ${earned.zone}, ${new Decimal(earned.daily).toFixed(2)} a day)`
  );
}
