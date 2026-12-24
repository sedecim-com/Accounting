import Decimal from 'decimal.js';
import { computeNextPeriod, type PayScheduleInput } from '../common/pay-period-service.js';
import type { PayFrequency } from '../tax-engine/tax-engine.interface.js';

// ============================================================
// MX · THE MONTH DECIDES THE EMPLOYMENT SUBSIDY, AND ITS LAST PAYCHECK SETTLES
// IT: IT TAKES BACK WHAT WAS NOT DUE AND GIVES WHAT WAS MISSING
// (#1776, MNE-001-1315)
//
// WHAT THE NORM SETTLES. Decree DOF 01-05-2024 as reformed on DOF 31-12-2025,
// second article, first paragraph: the subsidy is for whoever's monthly
// income, the ISR base of the CALENDAR MONTH, does not exceed the cap, and it
// is applied against the ISR of that month; seniority premiums, retirement,
// indemnities and other separation payments do not count. LISR art. 96: the
// withholding is on all the income of the calendar month. The SAT's payroll
// guide, appendix 7: when the month says the subsidy given was not due, the
// employer must adjust it, and must do so in the last CFDI of the month. All
// of them are quoted in src/ai/docs/payroll.md. So none of this is a key of
// the panel.
//
// WHAT FOLLOWS FROM IT:
//   · from the paycheck that takes the month over the cap, no paycheck of the
//     month causes a subsidy: the income only grows;
//   · what the earlier ones gave is taken back in the LAST paycheck of the
//     month, not in the one that crosses the cap, by the guide's own words.
//     «Last» is `laterPayDateInMonth` below;
//   · only what the worker got is taken back: the ISR the subsidy left without
//     withholding, and the cash handed over by a paycheck stored before #600.
//     From 1 May 2024 the subsidy above the ISR is neither paid nor credited,
//     so it is not the worker's to return. The appendix was written when the
//     two parts always added up to the subsidy caused and does not say this;
//   · a month under the cap is due the subsidy of each of its pay periods, up
//     to the monthly amount (third and fourth paragraphs), also when each
//     paycheck alone looked over it: two fortnights of 5,700.00. The last one
//     causes what is missing. Before that day the income of the month is an
//     estimate, the panel's `employment_subsidy_eligibility_base`. The
//     appendix describes only the taking back; the giving is the decree's own
//     monthly measure. It is given only when the month is on file from its
//     first pay date, or from the worker's first day: a firm that starts
//     mid-month does not know the income of the month (`monthOnFile`);
//   · what is given is credited against the ISR of the last paycheck, like any
//     subsidy, and what is above it is not paid.
//
// HOW IT IS STORED. The last paycheck has the amount taken back as a NEGATIVE
// subsidy, in the column of `paychecks` every subsidy has. The ISR withheld is
// the tariff's less that column everywhere (the entry, the CFDI, the year to
// date), so each of them owes the SAT the ISR recovered with no formula of its
// own, and the subsidy of the month adds up to what the worker kept. The two
// parts are in `calculation_details` under EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL.
//
// An approved or stamped paycheck is never changed: the adjustment lives in
// the last one. A month that never has another paycheck (the worker is on
// unpaid leave the last fortnight) recovers nothing. Only pay periods shorter
// than a month: the appendix is about them.
//
// MNE-001-1241 (the PTU that takes the month over the cap) is this mechanism:
// the PTU is part of the month's ISR base like any other wage.
// ============================================================

/** The key of `paychecks.calculation_details` with the two parts. Persisted: never rename it. */
export const EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL = 'employment_subsidy_recovery';
/** The `tax_type` of its row of `paycheck_taxes`, and its name in a refusal. Persisted: never rename it. */
export const EMPLOYMENT_SUBSIDY_RECOVERED = 'employment_subsidy_recovered';

/** The separation payments of c_TipoPercepcion (22 seniority premium, 23 separation, 25 indemnity): told by their key, not by the run. */
const SEPARATION_KEYS: readonly string[] = ['022', '023', '025'];

/** What the worker's other paychecks of the calendar month carry, and which pay dates it still has. */
export interface SubsidyMonth {
  /** The other pay periods with income, by id: their frequency. */
  periods: Record<string, PayFrequency>;
  /** The first day of the earliest of them. */
  firstDay: string | null;
  /** Their ISR base, less the separation payments. */
  taxable: Decimal;
  /** The ISR their subsidy left without withholding, less what one of them already took back. */
  notWithheldIsr: Decimal;
  /** The subsidy they handed over in cash, less what one of them already took back. */
  inCash: Decimal;
  payDates: SubsidyMonthPayDates;
}

export interface SubsidyMonthPayDates {
  /** The worker left on or before the last day of the period being paid. */
  left: boolean;
  /** A later pay date of the month whose regular run is not approved yet. */
  open: boolean;
  /** The day the worker was hired, and the period being paid. */
  hired?: string;
  period?: { start: string; end: string };
  /** The last period written for the worker's schedule up to the end of the month: the next one may not exist yet. */
  latest: { end: string; pay: string; frequency: PayScheduleInput['frequency'] } | null;
}

/**
 * Two columns of the statement of `otherPaychecksInPeriod`, with its
 * parameters: $1 tenant, $2 employee, $3 period, $4 run, $6 pay date, $7 and
 * $9 the art. 96 detail and its credit, $11 EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL.
 *
 * It counts the paychecks paid up to this pay date, and the later ones only
 * once approved: a later run still open is calculated again and counts this
 * one, so the first fortnight recalculated after the second does not move.
 */
export const SUBSIDY_MONTH_COLUMNS = `
            (SELECT jsonb_build_object(
                      'periods', COALESCE(jsonb_object_agg(mp.id::text, ms.frequency) FILTER (WHERE m.taxable_wages_isr > 0), '{}'),
                      'first_day', MIN(mp.period_start)::text,
                      'taxable', COALESCE(SUM(m.taxable_wages_isr - s.separation), 0)::text,
                      'not_withheld_isr', COALESCE(SUM(
                        CASE WHEN m.subsidio_empleo < 0 THEN m.subsidio_empleo + s.cash_taken_back
                             ELSE LEAST(m.subsidio_empleo, m.isr_withheld) END
                        + COALESCE((m.calculation_details -> $7 ->> $9)::numeric, 0)), 0)::text,
                      'in_cash', COALESCE(SUM(ROUND(m.subsidio_entregado_efectivo, 2) - s.cash_taken_back), 0)::text)
               FROM paychecks m
               JOIN pay_runs mr ON mr.id = m.pay_run_id AND mr.tenant_id = m.tenant_id
               JOIN pay_periods mp ON mp.id = mr.pay_period_id AND mp.tenant_id = mr.tenant_id
               JOIN pay_schedules ms ON ms.id = mp.pay_schedule_id
              CROSS JOIN LATERAL (
                     SELECT COALESCE((m.calculation_details -> $11 ->> 'in_cash')::numeric, 0) AS cash_taken_back,
                            COALESCE((SELECT SUM(COALESCE(pe.isr_taxable_amount, CASE WHEN pe.is_taxable_isr THEN pe.amount ELSE 0 END))
                                        FROM paycheck_earnings pe
                                       WHERE pe.paycheck_id = m.id AND pe.cfdi_clave_sat IN ('${SEPARATION_KEYS.join("', '")}')), 0) AS separation) s
              WHERE m.tenant_id = $1 AND m.employee_id = $2 AND mr.id <> $4
                AND mr.status IN ('calculated', 'approved', 'paid')
                AND (mp.pay_date <= $6::date OR mr.status IN ('approved', 'paid'))
                AND mp.pay_date >= date_trunc('month', $6::date)
                AND mp.pay_date < date_trunc('month', $6::date) + interval '1 month') AS subsidy_month,
            (SELECT jsonb_build_object(
                      'left', COALESCE(e.termination_date <= tp.period_end, false),
                      'hired', e.hire_date::text,
                      'period', jsonb_build_object('start', tp.period_start::text, 'end', tp.period_end::text),
                      'open', EXISTS (
                        SELECT 1 FROM pay_periods np
                         WHERE np.tenant_id = $1 AND np.pay_schedule_id IN (tp.pay_schedule_id, e.pay_schedule_id)
                           AND np.pay_date > $6::date
                           AND np.pay_date < date_trunc('month', $6::date) + interval '1 month'
                           AND NOT EXISTS (SELECT 1 FROM pay_runs nr
                                            WHERE nr.pay_period_id = np.id AND nr.tenant_id = $1
                                              AND nr.run_type = 'regular' AND nr.status IN ('approved', 'paid'))),
                      'latest', (SELECT jsonb_build_object('end', lp.period_end::text, 'pay', lp.pay_date::text, 'frequency', ls.frequency)
                                   FROM pay_periods lp JOIN pay_schedules ls ON ls.id = lp.pay_schedule_id
                                  WHERE lp.tenant_id = $1 AND lp.pay_schedule_id = COALESCE(e.pay_schedule_id, tp.pay_schedule_id)
                                    AND lp.pay_date < date_trunc('month', $6::date) + interval '1 month'
                                  ORDER BY lp.period_end DESC LIMIT 1))
               FROM pay_periods tp JOIN employees e ON e.id = $2 AND e.tenant_id = tp.tenant_id
              WHERE tp.id = $3 AND tp.tenant_id = $1) AS subsidy_month_dates`;

export interface SubsidyMonthRow {
  subsidy_month?: {
    periods?: Record<string, PayFrequency>; first_day?: string | null; taxable: string; not_withheld_isr: string; in_cash: string;
  } | null;
  subsidy_month_dates?: SubsidyMonthPayDates | null;
}

export function subsidyMonthOf(row: SubsidyMonthRow | undefined): SubsidyMonth {
  return {
    periods: row?.subsidy_month?.periods ?? {},
    firstDay: row?.subsidy_month?.first_day ?? null,
    taxable: new Decimal(row?.subsidy_month?.taxable ?? 0),
    notWithheldIsr: new Decimal(row?.subsidy_month?.not_withheld_isr ?? 0),
    inCash: new Decimal(row?.subsidy_month?.in_cash ?? 0),
    payDates: row?.subsidy_month_dates ?? { left: false, open: false, latest: null },
  };
}

/**
 * Whether the worker still has a pay date in the month of `payDate` after it:
 * one already written whose regular run is open, or the next one of the
 * schedule, which may not be written yet (periods are generated in batches of
 * any size). A final run, or a worker who left within the period, has none.
 */
export function laterPayDateInMonth(payDate: string, dates: SubsidyMonthPayDates, runType: string): boolean {
  if (runType === 'final' || dates.left) return false;
  if (dates.open) return true;
  if (!dates.latest) return false;
  const end = new Date(`${dates.latest.end}T00:00:00Z`);
  const offset = Math.round((Date.parse(`${dates.latest.pay}T00:00:00Z`) - end.getTime()) / 86_400_000);
  const next = computeNextPeriod(dates.latest.frequency, end, offset).pay_date;
  return next > payDate && next.slice(0, 7) === payDate.slice(0, 7);
}

/**
 * Whether the paychecks of the month are all on file: the earliest one is of
 * the first pay date of the month, or the worker had not been hired before it.
 */
export function monthOnFile(payDate: string, month: Pick<SubsidyMonth, 'firstDay' | 'payDates'>): boolean {
  const { hired, period } = month.payDates;
  if (!hired || !period) return false;
  const firstDay = month.firstDay && month.firstDay < period.start ? month.firstDay : period.start;
  if (hired >= firstDay) return true;
  const offset = Date.parse(payDate) - Date.parse(period.end);
  // The pay date of the period before: it ended on the eve of the first day.
  const before = new Date(Date.parse(firstDay) - 86_400_000 + offset).toISOString();
  return before.slice(0, 7) < payDate.slice(0, 7);
}

/** The worker's income of the month with this paycheck, less the separation payments. */
export function incomeOfMonth(
  month: Pick<SubsidyMonth, 'taxable'>,
  taxableIsr: Decimal.Value,
  earnings: readonly { cfdi_clave_sat?: string | null; taxable: Decimal }[]
): Decimal {
  const separation = earnings.filter((e) => SEPARATION_KEYS.includes(e.cfdi_clave_sat ?? '')).map((e) => e.taxable);
  return month.taxable.plus(taxableIsr).minus(Decimal.sum(0, ...separation));
}

/** What the last paycheck of the month takes back, in its two parts. */
export interface SubsidyRecovered {
  notWithheldIsr: Decimal;
  inCash: Decimal;
  total: Decimal;
}

export interface SubsidyOverCap {
  /** The worker's income of the month, this paycheck included. */
  income: Decimal;
  cap: Decimal;
  /** The subsidy this paycheck causes. */
  subsidy: Decimal;
  recovered: SubsidyRecovered | null;
}

/**
 * The subsidy of a paycheck whose month is over the cap, or null when the
 * month is not and nothing changes.
 *
 * It causes none, with one exception: when another paycheck already took back
 * more than the rest gave (this one was calculated before, and is calculated
 * again), it causes that much and no more, so the month still adds up to zero.
 */
export function subsidyOverCap(p: {
  ownSubsidy: Decimal.Value;
  /** The worker's income of the month, this paycheck included (`incomeOfMonth`). */
  income: Decimal;
  month: Pick<SubsidyMonth, 'notWithheldIsr' | 'inCash'>;
  cap: Decimal.Value;
  last: boolean;
}): SubsidyOverCap | null {
  const { income } = p;
  const cap = new Decimal(p.cap);
  if (!income.greaterThan(cap)) return null;
  const given = p.month.notWithheldIsr.plus(p.month.inCash);
  const nothing = new Decimal(0);
  if (given.lessThan(0)) return { income, cap, subsidy: Decimal.min(p.ownSubsidy, given.negated()), recovered: null };
  if (!p.last || given.isZero()) return { income, cap, subsidy: nothing, recovered: null };
  return {
    income, cap, subsidy: nothing,
    recovered: { notWithheldIsr: p.month.notWithheldIsr, inCash: p.month.inCash, total: given },
  };
}

/** The subsidy of a whole month and of one pay period of a frequency, at the figures in force on the pay date. */
export type SubsidyFigures = (frequency: PayFrequency) => Promise<{ monthly: Decimal; period: Decimal }>;

/**
 * What a month UNDER the cap is due: the subsidy of each of its pay periods,
 * up to the monthly amount (decree, second article, third and fourth
 * paragraphs).
 */
export async function subsidyDueInMonth(
  frequencies: readonly PayFrequency[],
  own: PayFrequency,
  figures: SubsidyFigures
): Promise<Decimal> {
  let due = new Decimal(0);
  for (const frequency of frequencies) due = due.plus((await figures(frequency)).period);
  return Decimal.min(due, (await figures(own)).monthly);
}

/** What the paycheck records of it, under EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL. */
export function subsidyRecoveryDetail(payDate: string, over: SubsidyOverCap, recovered: SubsidyRecovered): Record<string, string> {
  return {
    month: payDate.slice(0, 7),
    income_of_month: over.income.toFixed(2),
    monthly_income_cap: over.cap.toFixed(2),
    not_withheld_isr: recovered.notWithheldIsr.toFixed(2),
    in_cash: recovered.inCash.toFixed(2),
    total: recovered.total.toFixed(2),
  };
}

/** The key of `paychecks.calculation_details` of a last paycheck that gives what the month was missing. Persisted: never rename it. */
export const EMPLOYMENT_SUBSIDY_SETTLEMENT_DETAIL = 'employment_subsidy_month_settlement';
