import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../../database/connection.js';
import { getPolicy } from '../../policy/policy-service.js';
import { AccountingError } from '../../../utils/errors.js';
import { legalParameterAt } from '../../jurisdiction/legal-parameters.js';
import type { PayFrequency } from '../tax-engine/tax-engine.interface.js';
import { payrollDataGap } from '../tax-engine/tax-tables.js';
import { CERTIFIED_LEAVE_DETAIL } from './disability-leave.js';
import {
  EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL, SUBSIDY_MONTH_COLUMNS, subsidyMonthOf, type SubsidyMonth, type SubsidyMonthRow,
} from './employment-subsidy-month.js';
// Types only: minimum-wage-worker.ts imports this module, and a type import
// leaves no import cycle at run time.
import type { MINIMUM_WAGE_ISR_DETAIL, MinimumWageIsr } from './minimum-wage-worker.js';

// ============================================================
// MX · THE EMPLOYMENT SUBSIDY: A SHARE OF THE UMA, ROUNDED BY POLICY
//
// Since the decree of 1 May 2024 the subsidy is no longer a bracket table: it
// is ONE monthly amount, a percentage of the monthly UMA, for whoever earns
// no more than a monthly cap. Migration 009 seeded the repealed table and the
// calculator kept reading it (#298). For 2026 (DOF 31-12-2025) the amount is
// 15.59 % of the 2025 UMA in January — the 2026 UMA only takes effect on
// February 1st — and 15.02 % of the 2026 UMA from then on. For 2027 (DOF
// 28-12-2026) it is 17.82 % of the 2026 UMA in January and 17.13 % of the UMA
// in force from February 1st, with a cap of 12,699.39. A pay period shorter
// than a month receives the monthly amount / 30.4 × its days.
//
// The law is read from `legal_parameters` by the calculator; this module holds
// the arithmetic and the one thing the decree leaves open, which is how to
// round. That is not chosen here: it is the policy `subsidio_al_empleo_redondeo`
// (AGENTS.md invariant 6), decided by the owner on 2026-09-26 (MNE-001-004).
//
//   · producto_al_centavo (default): one rounding to the cent, half up, of
//     the monthly product; the period is the ROUNDED monthly × days / 30.4,
//     rounded again to the cent. 535.65 / 264.30 / 123.34 from February,
//     536.21 / 264.58 / 123.47 in January; 635.50 / 313.57 / 146.33 in
//     January 2027.
//   · diario_al_centavo: the daily amount (rounded monthly / 30.4) is rounded
//     to the cent before multiplying by the days. In 2026 only January changes:
//     the quincena is 264.60. In January 2027 it is 313.50.
//
// Both derive the period from the ALREADY-ROUNDED monthly amount, so the
// figure a worker sees for the month and the one the quincena is cut from
// are the same number. Rejected (#298): 536.22, which no rounding produces
// from the UMA in force, and truncation, which has no source.
// ============================================================

/** The policy that decides the rounding. Its values are persisted: never rename them. */
export const EMPLOYMENT_SUBSIDY_ROUNDING_POLICY = 'subsidio_al_empleo_redondeo';

export type EmploymentSubsidyRounding = 'producto_al_centavo' | 'diario_al_centavo';

const KNOWN_ROUNDINGS: readonly EmploymentSubsidyRounding[] = ['producto_al_centavo', 'diario_al_centavo'];

/** The decree's divisor: a month is 30.4 days, the same one the Anexo 8 uses. */
export const DAYS_PER_MONTH = new Decimal('30.4');

function toCent(d: Decimal): Decimal {
  return d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * How many days of subsidy a pay period carries, or `null` for a whole month.
 *
 * Seven and fifteen are the days the Anexo 8 tariffs of the same periods are
 * built on, so the subsidy and the ISR it is credited against speak of the
 * same period. A fortnight of 14 days, a US `semimonthly` or an annual
 * payment has no ISR tariff (`tarifaDelPeriodo`) and gets no guessed subsidy.
 */
export function subsidyDaysInPeriod(freq: PayFrequency): number | null {
  switch (freq) {
    case 'weekly': return 7;
    case 'quincenal': return 15;
    case 'monthly': return null;
    default:
      const text = { key: 'error.EMPLOYMENT_SUBSIDY_PERIOD_UNSUPPORTED', params: { frequency: freq } } as const;
      throw payrollDataGap('EMPLOYMENT_SUBSIDY_PERIOD_UNSUPPORTED', text);
  }
}

export interface EmploymentSubsidyFigures {
  /** The monthly amount, rounded to the cent. */
  monthly: Decimal;
  /** What this pay period receives, derived from `monthly`. */
  period: Decimal;
}

/**
 * The subsidy of one pay period, from the monthly UMA and the rate in force.
 *
 * @param days the period's days, or `null` for a monthly payment.
 */
export function employmentSubsidyForPeriod(args: {
  umaMonthly: Decimal.Value;
  rate: Decimal.Value;
  days: number | null;
  rounding: EmploymentSubsidyRounding;
}): EmploymentSubsidyFigures {
  const monthly = toCent(new Decimal(args.umaMonthly).times(args.rate));
  if (args.days === null) return { monthly, period: monthly };
  const period =
    args.rounding === 'diario_al_centavo'
      ? toCent(monthly.dividedBy(DAYS_PER_MONTH)).times(args.days)
      : toCent(monthly.times(args.days).dividedBy(DAYS_PER_MONTH));
  return { monthly, period };
}

/**
 * Reads the rounding policy of the entity.
 *
 * CLOSED ON DECLARING, like `leerRegistroDelSubsidio`: a value this reader
 * does not know is named instead of falling back to the first option — a
 * third value in the catalog has to reach this function on purpose.
 */
export async function readEmploymentSubsidyRounding(
  ctx: { tenantId: string; entityId?: string },
  client?: pg.PoolClient
): Promise<EmploymentSubsidyRounding> {
  const policy = await getPolicy(ctx, EMPLOYMENT_SUBSIDY_ROUNDING_POLICY, client);
  const value = KNOWN_ROUNDINGS.find((r) => r === policy.value);
  if (!value) {
    throw new AccountingError(
      'EMPLOYMENT_SUBSIDY_ROUNDING_UNKNOWN',
      {
        key: 'error.POLICY_VALUE_UNKNOWN.payroll_reader',
        params: { policy: EMPLOYMENT_SUBSIDY_ROUNDING_POLICY, value: policy.value, known: KNOWN_ROUNDINGS.join(', ') },
      }
    );
  }
  return value;
}

// ============================================================
// ONE SUBSIDY PER PAY PERIOD, WHATEVER THE NUMBER OF RUNS (#430, MNE-001-398)
//
// The subsidy was computed per paycheck from that paycheck's own income, so
// an aguinaldo paid in its own run of a period whose regular fortnight had
// already credited it received it again, and the part over its ISR went out
// as cash. What a paycheck gets when its period has more than one is the
// policy `employment_subsidy_separate_run` (AGENTS.md invariant 6), decided
// by the owner in MNE-001-397:
//
//   · recompute_on_combined_income (default): the subsidy is computed once on
//     the income of every paycheck of the period together, and the later
//     paycheck causes only what the earlier ones did not, never less than
//     zero. What was given and was not due, or was due and not given, is the
//     month's question, not the period's: the last paycheck of the month
//     settles it under either value (./employment-subsidy-month.ts).
//   · none_on_separate_paycheck: the SEPARATE paycheck carries no subsidy and
//     the regular one keeps its own. Separate means what the paycheck is, not
//     when it was calculated: a paycheck of a run that is not `regular`, or
//     one that pays only aguinaldo.
//
// Every other run of the same pay period counts (regular, bonus, off_cycle,
// correction, final), with the statuses the overtime and aguinaldo caps read:
// the subsidy is per period, not per kind of payment.
// ============================================================

/** The policy that decides the subsidy of a later paycheck of the period. Its values are persisted. */
export const EMPLOYMENT_SUBSIDY_SEPARATE_RUN_POLICY = 'employment_subsidy_separate_run';

export type EmploymentSubsidySeparateRun = 'recompute_on_combined_income' | 'none_on_separate_paycheck';

const KNOWN_SEPARATE_RUN_TREATMENTS: readonly EmploymentSubsidySeparateRun[] = [
  'recompute_on_combined_income',
  'none_on_separate_paycheck',
];

/** Closed on declaring, like `readEmploymentSubsidyRounding`. */
export async function readEmploymentSubsidySeparateRun(
  ctx: { tenantId: string; entityId?: string },
  client?: pg.PoolClient
): Promise<EmploymentSubsidySeparateRun> {
  const policy = await getPolicy(ctx, EMPLOYMENT_SUBSIDY_SEPARATE_RUN_POLICY, client);
  const value = KNOWN_SEPARATE_RUN_TREATMENTS.find((t) => t === policy.value);
  if (!value) {
    throw new AccountingError(
      'EMPLOYMENT_SUBSIDY_SEPARATE_RUN_UNKNOWN',
      {
        key: 'error.POLICY_VALUE_UNKNOWN.payroll_reader',
        params: { policy: EMPLOYMENT_SUBSIDY_SEPARATE_RUN_POLICY, value: policy.value, known: KNOWN_SEPARATE_RUN_TREATMENTS.join(', ') },
      }
    );
  }
  return value;
}

/**
 * What the employee's OTHER paychecks of the same pay period already carry:
 * the subsidy they caused, since MNE-001-658 the IMSS and INFONAVIT they
 * charged, and since MNE-001-739 the ISR they caused. One read answers all
 * of them, so a paycheck asks once.
 */
export interface OtherPaychecksInPeriod {
  paychecks: number;
  /** Their ISR base (`paychecks.taxable_wages_isr`). */
  taxableIsr: Decimal;
  /**
   * The tariff ISR they caused, before the subsidy (`paychecks.isr_withheld`).
   * A paycheck that credited the subsidy of paychecks art. 96 spared stores
   * its ISR net of that credit (`subsidyNotWithheldCredited`, MNE-001-1009).
   */
  isr: Decimal;
  /** The subsidy they caused: credited against their ISR plus delivered in cash. What one of them took back is the month's. */
  subsidy: Decimal;
  /**
   * The worker's and the employer's IMSS quota they charged. A worker's quota
   * the employer paid (LSS art. 36, MNE-001-924) is stored on the employer's
   * side and counted here on the worker's: it is the worker's quota of the
   * period, already charged.
   */
  imssEmployee: Decimal;
  imssEmployer: Decimal;
  /** The employer's INFONAVIT contribution and the worker's credit discount they charged. */
  infonavitEmployer: Decimal;
  infonavitCredit: Decimal;
  /** The SBC base those quotas were charged on (`paychecks.taxable_wages_imss`). */
  contributionBase: Decimal;
  /** The certified days their own lines state (`CERTIFIED_LEAVE_DETAIL`, MNE-001-1258): the period's quotas leave them out in every run. */
  certifiedLeaveDates: string[];
  /**
   * The subsidy caused by the worker's other paychecks paid in the same
   * calendar month, those of this period included (MNE-001-942): what the
   * monthly ceiling has already spent.
   */
  subsidyInMonth: Decimal;
  /**
   * The subsidy caused by those of them that LISR art. 96 spared from
   * withholding (MNE-001-923): nothing of it was credited there, since
   * nothing was withheld (MNE-001-1009).
   */
  subsidyNotWithheld: Decimal;
  /** What later paychecks of the period already credited of that subsidy against their ISR (MNE-001-1009). */
  subsidyNotWithheldCredited: Decimal;
  /** The calendar month: its income, the subsidy given in it and its later pay dates (MNE-001-1315). */
  month: SubsidyMonth;
}

/**
 * The key of `paychecks.calculation_details` under which a paycheck records
 * the IMSS and INFONAVIT its period's other paychecks already charged. The
 * employer liability reads it. It is persisted: never rename it.
 */
export const CONTRIBUTIONS_ELSEWHERE_DETAIL = 'contributions_charged_by_other_paychecks_of_period';

/**
 * The worker's IMSS quota the employer paid (LSS art. 36, MNE-001-924; see
 * minimum-wage-worker.ts): the `tax_type` of its row of `paycheck_taxes`, on
 * the employer side, and the key of `paychecks.calculation_details` that
 * holds its amount, which `otherPaychecksInPeriod` reads. Persisted: never
 * rename it.
 */
export const IMSS_WORKER_QUOTA_ABSORBED = 'imss_worker_quota_absorbed';

/**
 * Where a paycheck of a minimum-wage worker records what it credited of the
 * subsidy caused by the paychecks of its period that LISR art. 96 spared
 * (MNE-001-1009, minimum-wage-worker.ts): a field of its
 * `calculation_details.minimum_wage_isr_exemption`. `otherPaychecksInPeriod`
 * reads it so that a third run does not credit it again. Persisted: never
 * rename it.
 */
export const SUBSIDY_CREDITED_FROM_PAYCHECKS_NOT_WITHHELD = 'subsidy_credited_from_paychecks_not_withheld';
// The keys minimum-wage-worker.ts writes, spelled here and checked against its
// types, so that a rename there fails to compile.
const ART_96_DETAIL: typeof MINIMUM_WAGE_ISR_DETAIL = 'minimum_wage_isr_exemption';
const ART_96_NOT_WITHHELD: MinimumWageIsr['treatment'] = 'not_withheld';

/**
 * Reads the employee's paychecks of the other runs of the same pay period,
 * and the subsidy of those paid in the calendar month of `payDate`. The run
 * being calculated is left out, and only runs that count are read. One
 * statement.
 *
 * Scope: tenant and employee in the SQL; the period is the run's own, which
 * the caller resolved inside the tenant and the entity.
 */
export async function otherPaychecksInPeriod(ctx: {
  tenantId: string;
  employeeId: string;
  payRunId: string;
  payPeriodId: string;
  /** The period's payment date: its calendar month is the subsidy's (MNE-001-942). */
  payDate: string;
}): Promise<OtherPaychecksInPeriod> {
  const r = await query<SubsidyMonthRow & {
    paychecks: number;
    taxable: string;
    isr: string;
    subsidy: string;
    imss_employee: string;
    imss_employer: string;
    imss_quota_absorbed: string;
    infonavit_employer: string;
    infonavit_credit: string;
    contribution_base: string;
    certified_leave_dates: string[] | null;
    subsidy_in_month: string;
    subsidy_not_withheld: string;
    subsidy_not_withheld_credited: string;
  }>(
    `SELECT COUNT(*)::int AS paychecks,
            COALESCE(SUM(p.taxable_wages_isr), 0) AS taxable,
            COALESCE(SUM(p.isr_withheld), 0) AS isr,
            COALESCE(SUM(GREATEST(p.subsidio_empleo, 0)), 0) AS subsidy,
            COALESCE(SUM(p.imss_employee), 0) AS imss_employee,
            COALESCE(SUM(p.imss_employer), 0) AS imss_employer,
            COALESCE(SUM((p.calculation_details ->> $5)::numeric), 0) AS imss_quota_absorbed,
            COALESCE(SUM(p.infonavit_employer), 0) AS infonavit_employer,
            COALESCE(SUM(p.infonavit_withheld), 0) AS infonavit_credit,
            COALESCE(SUM(p.taxable_wages_imss), 0) AS contribution_base,
            jsonb_path_query_array(
              COALESCE(jsonb_agg(p.calculation_details -> $10 -> 'own_dates'), '[]'::jsonb), '$[*][*]'
            ) AS certified_leave_dates,
            COALESCE(SUM(p.subsidio_empleo) FILTER (WHERE p.calculation_details -> $7 ->> 'treatment' = $8), 0)
              AS subsidy_not_withheld,
            COALESCE(SUM((p.calculation_details -> $7 ->> $9)::numeric), 0) AS subsidy_not_withheld_credited,
            COALESCE((SELECT SUM(m.subsidio_empleo)
                        FROM paychecks m
                        JOIN pay_runs mr ON mr.id = m.pay_run_id AND mr.tenant_id = m.tenant_id
                        JOIN pay_periods mp ON mp.id = mr.pay_period_id AND mp.tenant_id = mr.tenant_id
                       WHERE m.tenant_id = $1
                         AND m.employee_id = $2
                         AND mr.id <> $4
                         AND mr.status IN ('calculated', 'approved', 'paid')
                         AND mp.pay_date >= date_trunc('month', $6::date)
                         AND mp.pay_date < date_trunc('month', $6::date) + interval '1 month'), 0) AS subsidy_in_month,${SUBSIDY_MONTH_COLUMNS}
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1
        AND p.employee_id = $2
        AND pr.pay_period_id = $3
        AND pr.id <> $4
        AND pr.status IN ('calculated', 'approved', 'paid')`,
    [
      ctx.tenantId, ctx.employeeId, ctx.payPeriodId, ctx.payRunId, IMSS_WORKER_QUOTA_ABSORBED, ctx.payDate,
      ART_96_DETAIL, ART_96_NOT_WITHHELD, SUBSIDY_CREDITED_FROM_PAYCHECKS_NOT_WITHHELD, CERTIFIED_LEAVE_DETAIL,
      EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL,
    ]
  );
  const row = r.rows[0];
  const absorbed = new Decimal(row?.imss_quota_absorbed ?? 0);
  return {
    paychecks: row?.paychecks ?? 0,
    taxableIsr: new Decimal(row?.taxable ?? 0),
    isr: new Decimal(row?.isr ?? 0),
    subsidy: new Decimal(row?.subsidy ?? 0),
    imssEmployee: absorbed.plus(row?.imss_employee ?? 0),
    imssEmployer: new Decimal(row?.imss_employer ?? 0).minus(absorbed),
    infonavitEmployer: new Decimal(row?.infonavit_employer ?? 0),
    infonavitCredit: new Decimal(row?.infonavit_credit ?? 0),
    contributionBase: new Decimal(row?.contribution_base ?? 0),
    certifiedLeaveDates: (row?.certified_leave_dates ?? []).filter((d) => d !== null),
    subsidyInMonth: new Decimal(row?.subsidy_in_month ?? 0),
    subsidyNotWithheld: new Decimal(row?.subsidy_not_withheld ?? 0),
    subsidyNotWithheldCredited: new Decimal(row?.subsidy_not_withheld_credited ?? 0),
    month: subsidyMonthOf(row),
  };
}

/** The earning type of the aguinaldo (LFT art. 87) as payroll captures it. */
const YEAR_END_BONUS_EARNING = 'aguinaldo';

/**
 * Whether a paycheck is the "separate" one of its period: its run is not the
 * regular one, or everything it pays is aguinaldo. It is read from what the
 * paycheck is, so the answer does not depend on which run was calculated first.
 */
export function isSeparatePaycheck(runType: string, earnings: readonly { earning_type: string }[]): boolean {
  if (runType !== 'regular') return true;
  return earnings.length > 0 && earnings.every((e) => e.earning_type === YEAR_END_BONUS_EARNING);
}

/**
 * The subsidy a paycheck causes, given what the other paychecks of its period
 * already caused.
 *
 * @param own the subsidy on this paycheck's own income.
 * @param onCombinedIncome the subsidy of the period computed on the income of
 *   all its paychecks together; used only by `recompute_on_combined_income`.
 */
export function subsidyOfPaycheckInPeriod(args: {
  treatment: EmploymentSubsidySeparateRun;
  separate: boolean;
  own: Decimal.Value;
  onCombinedIncome: Decimal.Value;
  alreadyCaused: Decimal.Value;
}): Decimal {
  const recompute = args.treatment === 'recompute_on_combined_income';
  if (!recompute && args.separate) return new Decimal(0);
  // Under "none" the regular paycheck keeps its own subsidy; the separate
  // paychecks carry none, so `alreadyCaused` only stops a second REGULAR
  // paycheck of the period from getting it twice.
  const difference = new Decimal(recompute ? args.onCombinedIncome : args.own).minus(args.alreadyCaused);
  return difference.greaterThan(0) ? difference : new Decimal(0);
}

// ============================================================
// ONE MONTHLY AMOUNT A CALENDAR MONTH, HOWEVER MANY PAY DATES IT HAS
// (#1076, MNE-001-942)
//
// Decree DOF 01-05-2024, second article, fourth paragraph as reformed on DOF
// 31-12-2025 (quoted in src/ai/docs/payroll.md): with pay periods shorter
// than a month, what the worker receives may not exceed the monthly maximum.
// The subsidy is applied against the ISR of the calendar month (first
// paragraph), and a paycheck belongs to the month of its payment date, as for
// the tariff (#242). Each weekly paycheck used to cause 123.34 with no look at
// the month, so a month with five pay dates caused 616.70 against 535.65. The
// law fixes the ceiling, so it is not a panel key. It is applied after the
// rule of the period (#430) as a minimum, never subtracted twice.
// ============================================================

/**
 * The key of `paychecks.calculation_details` under which a paycheck records
 * that the monthly ceiling cut its subsidy. Persisted: never rename it.
 */
export const EMPLOYMENT_SUBSIDY_MONTHLY_CEILING_DETAIL = 'employment_subsidy_monthly_ceiling';

/**
 * The subsidy a paycheck of a period shorter than a month may still cause:
 * at most the monthly amount less what the worker's other paychecks paid in
 * the same calendar month already caused, and never less than zero.
 */
export function subsidyWithinMonthlyCeiling(args: {
  subsidy: Decimal.Value;
  monthly: Decimal.Value;
  causedInMonth: Decimal.Value;
}): Decimal {
  const room = new Decimal(args.monthly).minus(args.causedInMonth);
  return Decimal.max(0, Decimal.min(args.subsidy, room));
}

// ============================================================
// THE MONTHLY INCOME OF A PERIOD SHORTER THAN A MONTH (#1076, MNE-001-942)
//
// The decree grants the subsidy to whoever's monthly income, the ISR base of
// the calendar month, does not exceed the cap (11,492.66 in 2026, 12,699.39
// in 2027). It says how to prorate the AMOUNT of a shorter period (÷ 30.4 ×
// its days), not how a weekly or fortnightly wage becomes a monthly income before the month
// ends, and no official text read on 2026-12-09 settles it. So it is the
// policy `employment_subsidy_eligibility_base` (AGENTS.md invariant 6, the
// owner's rule of 17 Nov 2026):
//
//   · period_wage_over_days_times_30_4 (default): the wage ÷ the period's
//     days (7, 15) × 30.4, the divisor the decree prorates the amount with.
//     It is always the larger income, so it credits less and withholds more:
//     5,700.00 a fortnight is 11,552.00, over the cap.
//   · period_wage_times_periods_per_month: the wage × periods per year ÷ 12,
//     the figure before this key: 11,400.00, under it (264.30 of subsidy).
//
// The engine asks it only when the two answers fall on different sides of
// the cap (`MexicoSubsidioEmpleoCalculator`), so most paychecks never read it.
// ============================================================

/** The policy that decides the monthly income of a shorter period. Its values are persisted. */
export const EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY = 'employment_subsidy_eligibility_base';

export const EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASES = [
  'period_wage_over_days_times_30_4',
  'period_wage_times_periods_per_month',
] as const;

export type EmploymentSubsidyEligibilityBase = (typeof EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASES)[number];

/** Closed on declaring, like `readEmploymentSubsidyRounding`. */
export async function readEmploymentSubsidyEligibilityBase(
  ctx: { tenantId: string; entityId?: string },
  client?: pg.PoolClient
): Promise<EmploymentSubsidyEligibilityBase> {
  const policy = await getPolicy(ctx, EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY, client);
  const value = EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASES.find((b) => b === policy.value);
  if (!value) {
    throw new AccountingError('EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.payroll_reader',
      params: {
        policy: EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY,
        value: policy.value,
        known: EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASES.join(', '),
      },
    });
  }
  return value;
}

// ============================================================
// THE SUBSIDY IN EXCESS OF THE ISR FOLLOWS THE LAW OF THE PAYMENT DATE
// (#600, MNE-001-440)
//
// When the subsidy of a paycheck is larger than its ISR, the law of the
// payment date says what happens to the difference: until 30 April 2024 the
// employer hands it to the worker in cash and credits it against ISR (Decreto
// DOF 11-12-2013, Artículo Décimo); from 1 May 2024 nothing is handed over
// (Decreto DOF 01-05-2024, Artículo Segundo). One treatment per date, fixed by
// law, so it is a dated row of `legal_parameters` and not a key of the panel
// (ADR-0006). No default lives here: without a row in force the read fails.
// ============================================================

/** The `legal_parameters` key: the share of the excess over the ISR paid to the worker, 0 or 1. */
export const EMPLOYMENT_SUBSIDY_EXCESS_LAW = 'employment_subsidy.excess_over_isr_paid_share';

/** The rule in force on a payment date, with the row it was read from. */
export interface EmploymentSubsidyExcessRule {
  /** 1: the excess is paid to the worker in cash. 0: nothing is paid. */
  paidShare: 0 | 1;
  effectiveFrom: string;
  sourceUrl: string;
  sourceNote: string | null;
}

/**
 * Reads the rule on the payment date. The table's own error passes through
 * when no row is in force; a share other than 0 or 1 is named, not rounded.
 */
export async function readEmploymentSubsidyExcessRule(
  payDate: string,
  client?: pg.PoolClient
): Promise<EmploymentSubsidyExcessRule> {
  const row = await legalParameterAt('MX', EMPLOYMENT_SUBSIDY_EXCESS_LAW, payDate, client);
  const share = new Decimal(row.value);
  if (!share.equals(0) && !share.equals(1)) {
    throw new AccountingError('EMPLOYMENT_SUBSIDY_EXCESS_RULE_UNKNOWN', {
      key: 'payroll.employment_subsidy.excess_rule_unknown',
      params: { key: EMPLOYMENT_SUBSIDY_EXCESS_LAW, payDate, value: row.value, effectiveFrom: row.effectiveFrom },
    });
  }
  return {
    paidShare: share.equals(1) ? 1 : 0,
    effectiveFrom: row.effectiveFrom,
    sourceUrl: row.sourceUrl,
    sourceNote: row.sourceNote,
  };
}

/** What a paycheck does with its subsidy. Amounts are strings with four decimals. */
export interface EmploymentSubsidyApplied {
  /** ISR withheld from the worker, net of the subsidy. Never negative. */
  isrWithheld: string;
  /** The part of the subsidy the ISR absorbed. */
  subsidyCredited: string;
  /** The excess over the ISR the employer pays to the worker in cash. */
  paidInCash: string;
  /** The excess over the ISR that is neither paid nor carried forward. */
  excessNotPaid: string;
}

/**
 * Splits the subsidy of a paycheck by the rule of its payment date. A negative
 * ISR or subsidy counts as zero, as in `aplicarSubsidioAlEmpleo`, which stays
 * as the arithmetic of the rule before May 2024.
 */
export function applyEmploymentSubsidy(
  isr: Decimal.Value,
  subsidy: Decimal.Value,
  rule: Pick<EmploymentSubsidyExcessRule, 'paidShare'>
): EmploymentSubsidyApplied {
  const tax = Decimal.max(isr, 0);
  const caused = Decimal.max(subsidy, 0);
  const credited = Decimal.min(tax, caused);
  const excess = caused.minus(credited);
  const paid = rule.paidShare === 1 ? excess : new Decimal(0);
  return {
    isrWithheld: tax.minus(credited).toFixed(4),
    subsidyCredited: credited.toFixed(4),
    paidInCash: paid.toFixed(4),
    excessNotPaid: excess.minus(paid).toFixed(4),
  };
}
