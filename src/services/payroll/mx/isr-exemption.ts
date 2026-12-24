import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { AccountingError, ValidationError } from '../../../utils/errors.js';
import { legalParameterAt } from '../../jurisdiction/legal-parameters.js';
import { getPolicy } from '../../policy/policy-service.js';
import { getTaxParameters, requiredParameter } from '../tax-engine/tax-tables.js';
import { exemptionOfMinimumWage, FRACTION_ONE_DETAIL, legalMinimumBenefit } from './minimum-wage-benefits.js';
import { earnsTheMinimumWage } from './minimum-wage-worker.js';
import { SOCIAL_WELFARE_EARNING, socialWelfareRoom } from './social-welfare-exemption.js';

// ============================================================
// THE EXEMPT PART OF AN EARNING (LISR art. 93 · #297, MNE-001-062)
//
// `taxableIsr` used to treat each earning as all or nothing: taxable unless
// flagged `is_taxable_isr: false`. The aguinaldo is neither. Art. 93 fr. XIV
// exempts the year-end bonus up to 30 daily UMA per calendar year and taxes
// the rest, so a December aguinaldo was over-withheld on the one payslip the
// worker reads most closely.
//
// Each earning now carries both parts. The same fraction exempts the vacation
// premium up to 15 UMA a year, a cap of its own (MNE-001-063). Overtime
// (fr. I, MNE-001-110) has a cap of another shape, per week of the period and
// not per year: see `overtimeParts` below. The rest day worked shares it
// (MNE-001-937).
//
// Who earns the minimum wage has the legal minimum of those benefits exempt
// whole (fr. I, MNE-001-1316): see minimum-wage-benefits.ts.
//
// WHERE EACH NUMBER COMES FROM.
//   · The cap, in UMA, is law with a validity date: `legal_parameters`, keys
//     YEAR_END_BONUS_EXEMPT_CAP_KEY (migration 094) and
//     VACATION_PREMIUM_EXEMPT_CAP_KEY (migration 106). No constant here.
//   · The DAILY UMA comes from `tax_parameters` (`uma_daily`) on the PAYMENT
//     date, the date the law fixes for ISR (#242): the same row the IMSS
//     engine reads. The employment subsidy (#298) reads the MONTHLY UMA from
//     `legal_parameters` (`uma.monthly`, migration 095), so a payslip reads
//     the UMA from two tables that hold the same published figures.
//     `legal_parameters` has no migrated `uma.daily`, only the demo seed's.
// Both fail closed: a missing cap or UMA throws, never exempts nothing or
// everything in silence.
// ============================================================

/** The art. 93 fr. XIV cap for the aguinaldo, in daily UMA per calendar year. */
export const YEAR_END_BONUS_EXEMPT_CAP_KEY = 'income_tax.exempt_cap.aguinaldo_uma';

/** The art. 93 fr. XIV cap for the vacation premium, in daily UMA per calendar year. */
export const VACATION_PREMIUM_EXEMPT_CAP_KEY = 'income_tax.exempt_cap.vacation_premium_uma';
/**
 * The art. 93 fr. XIV cap for the PTU, in daily UMA per calendar year
 * (migration 375). The earning type `ptu` is named here first: the PTU run of
 * MNE-001-943 (#1419) must write its lines with this same type.
 */
export const PTU_EXEMPT_CAP_KEY = 'income_tax.exempt_cap.ptu_uma';
export const PTU_EARNING = 'ptu';

/** The art. 93 fr. XIV cap for the Sunday premium, in daily UMA per Sunday worked (migration 375). */
export const SUNDAY_PREMIUM_EXEMPT_CAP_KEY = 'income_tax.exempt_cap.sunday_premium_uma_per_sunday';
export const SUNDAY_PREMIUM_EARNING = 'sunday_premium';

/**
 * The earning types with a cap of their own (see migration 008), and the key
 * of that cap. Each type has its own room: "por cada uno de los conceptos".
 */
const EXEMPT_CAP_BY_EARNING_TYPE: Readonly<Record<string, string>> = {
  aguinaldo: YEAR_END_BONUS_EXEMPT_CAP_KEY,
  prima_vacacional: VACATION_PREMIUM_EXEMPT_CAP_KEY,
  [PTU_EARNING]: PTU_EXEMPT_CAP_KEY,
};

/** The two parts of one earning for ISR. They always add up to its amount. */
export interface IsrParts {
  exempt: Decimal;
  taxable: Decimal;
  /** Of `exempt`, what fr. I exempts as the legal minimum of a minimum-wage worker (MNE-001-1316). */
  fractionOne?: Decimal;
}

/** What `isrPartsOf` needs to read of an earning. */
export interface IsrEarning {
  earning_type: string;
  amount: number;
  /** Hours paid; for overtime, required and checked against the LFT weekly limit. */
  hours?: number;
  is_taxable_isr?: boolean;
  /** A leave line that states it is an indemnity of fr. III; checked by `disabilityLeavesOf` (MNE-001-1273). */
  disability_indemnity_due_by?: string;
}

/** Who is paid and when: the calendar year and the prior use of the cap hang from it. */
export interface IsrExemptionContext {
  tenantId: string;
  employeeId: string;
  /** The run being calculated: its own earlier paychecks do not count as used. */
  payRunId: string;
  /** 'YYYY-MM-DD': the payment date, the date of the act for ISR. */
  payDate: string;
  /** The run's entity: the overtime policy is answered per entity. */
  entityId: string;
  /** Calendar days of the pay period, inclusive: the weeks of service of fr. I. */
  periodDays: number;
  /** 'YYYY-MM-DD', the first day of the pay period: the Sundays of fr. XIV are counted from it. */
  periodStart?: string;
  /**
   * `employees.annual_salary`, the contractual wage: whether the worker earns
   * the minimum wage of their zone (fr. I, first sentence). Absent = unknown,
   * and the worker gets the 50 % of everyone else.
   */
  annualSalary?: string | null;
  /** 'YYYY-MM-DD', the employment: a legal minimum is in proportion to it. Without `hireDate`, no minimum is measured. */
  hireDate?: string;
  terminationDate?: string | null;
  /** The wages this paycheck's leaves discount (006): not part of the year's income (MNE-001-1273). */
  leaveDiscount?: Decimal.Value;
}

/** LISR art. 93 fr. I: the exempt share of overtime pay (0.5). */
export const OVERTIME_EXEMPT_SHARE_KEY = 'income_tax.exempt_share.overtime';
/** LISR art. 93 fr. I: the overtime cap, in daily UMA per week of service. */
export const OVERTIME_EXEMPT_CAP_KEY = 'income_tax.exempt_cap.overtime_uma_per_week';
/** LFT art. 66: the double-paid overtime hours a week; dated by the reform of DOF 01-05-2026. */
export const OVERTIME_WEEKLY_HOURS_KEY = 'labor.overtime.double_hours_per_week';
/**
 * LISR art. 93 fr. I: the pay for work on a rest day with no other day in its
 * place. Fr. I exempts it with the overtime's 50 % and under the same 5 UMA
 * a week, so it reads the overtime's law and shares its room (MNE-001-937).
 */
export const REST_DAY_WORKED_EARNING = 'rest_day_worked';
/** The panel key: whether the firm applies the fr. I exemption at all. */
export const OVERTIME_POLICY_KEY = 'overtime_isr_exemption';
export const OVERTIME_POLICIES = ['exempt_by_law', 'taxed_in_full'] as const;
/** The panel key: how a pay period counts the weeks of service of fr. I. */
export const OVERTIME_WEEKS_POLICY_KEY = 'overtime_exempt_weeks';
export const OVERTIME_WEEKS_POLICIES = ['calendar_days_over_seven', 'whole_weeks_of_period'] as const;

/**
 * Splits an amount against the exemption room still available.
 *
 * The exempt part is never negative: a negative line (a correction) is all
 * taxable, and a room already used up exempts nothing.
 */
export function splitAgainstCap(amount: Decimal.Value, room: Decimal.Value): IsrParts {
  const a = new Decimal(amount);
  const exempt = Decimal.max(0, Decimal.min(a, room));
  return { exempt, taxable: a.minus(exempt) };
}

/**
 * The exempt and taxable part of each earning, in the same order.
 *
 * @param mx the Mexican context, or null outside Mexico: then only the
 *   all-or-nothing flag applies, as before.
 *
 * The law is read ONLY when an earning with a cap is present: a regular
 * payslip costs no query and cannot fail on a cap it does not use.
 */
export async function isrPartsOf(
  earnings: readonly IsrEarning[],
  mx: IsrExemptionContext | null
): Promise<IsrParts[]> {
  const rooms = new Map<string, Decimal>();
  const fractionOneLeft = new Map<string, Decimal>();
  /** What the taxable-by-law lines of a type add up to: a benefit is measured whole, not line by line. */
  const paidOf = (type: string): Decimal =>
    earnings.reduce((s, e) => (e.earning_type === type && e.is_taxable_isr !== false ? s.plus(e.amount) : s), new Decimal(0));
  const parts: IsrParts[] = [];
  let overtime: OvertimeLaw | null = null;
  let sundays: SundayLaw | null = null;
  for (const e of earnings) {
    const capKey = Object.hasOwn(EXEMPT_CAP_BY_EARNING_TYPE, e.earning_type)
      ? EXEMPT_CAP_BY_EARNING_TYPE[e.earning_type]
      : null;
    if (e.is_taxable_isr === false) {
      parts.push({ exempt: new Decimal(e.amount), taxable: new Decimal(0) });
    } else if (mx && e.disability_indemnity_due_by) {
      // LISR art. 93 fr. III: an indemnity for a work risk or an illness is
      // exempt whole, and the paragraph after the limit keeps it out of it.
      parts.push({ exempt: new Decimal(e.amount), taxable: new Decimal(0) });
    } else if (mx && capKey) {
      if (!rooms.has(e.earning_type)) {
        const found = await exemptRoom(mx, e.earning_type, capKey, paidOf(e.earning_type));
        rooms.set(e.earning_type, found.room);
        fractionOneLeft.set(e.earning_type, found.fractionOne);
      }
      const room = rooms.get(e.earning_type) as Decimal;
      const p = splitAgainstCap(e.amount, room);
      const ofFractionOne = fractionOneLeft.get(e.earning_type) as Decimal;
      p.fractionOne = Decimal.min(p.exempt, ofFractionOne);
      rooms.set(e.earning_type, room.minus(p.exempt));
      fractionOneLeft.set(e.earning_type, ofFractionOne.minus(p.fractionOne));
      parts.push(p);
    } else if (mx && e.earning_type === 'overtime') {
      overtime ??= await overtimeLaw(mx);
      const p = overtimeParts(e, overtime);
      overtime.room = overtime.room.minus(p.exempt);
      parts.push(p);
    } else if (mx && e.earning_type === REST_DAY_WORKED_EARNING) {
      overtime ??= await overtimeLaw(mx);
      const p = overtimeParts(e, overtime);
      overtime.room = overtime.room.minus(p.exempt);
      parts.push(p);
    } else if (mx && e.earning_type === SUNDAY_PREMIUM_EARNING) {
      sundays ??= await sundayLaw(mx, Decimal.max(...earnings.filter((x) => x.earning_type === e.earning_type).map((x) => x.amount)));
      parts.push(splitAgainstCap(e.amount, sundays.left > 0 ? sundays.cap : 0));
      sundays.left -= 1;
    } else if (mx && e.earning_type === SOCIAL_WELFARE_EARNING) {
      const left = rooms.get(e.earning_type) ?? (await socialWelfareRoom(mx, earnings));
      const welfare = splitAgainstCap(e.amount, left);
      rooms.set(e.earning_type, left.minus(welfare.exempt));
      parts.push(welfare);
    } else {
      parts.push({ exempt: new Decimal(0), taxable: new Decimal(e.amount) });
    }
  }
  return parts;
}

/**
 * What fr. I needs for one paycheck. `room` is what is left of the period's
 * cap and `hoursLeft` what is left of the period's LFT hours, both net of
 * other runs of the same period and of the lines already read.
 */
interface OvertimeLaw {
  /** Whether fr. I applies, so an overtime line must state hours within the LFT limit. */
  hoursChecked: boolean;
  share: Decimal;
  room: Decimal;
  maxHours: Decimal;
  hoursLeft: Decimal;
}

// ── LISR ART. 93 FR. I · OVERTIME (MNE-001-110) ──
//
// "El 50% de las remuneraciones por concepto de tiempo extraordinario o de
// la prestación de servicios que se realice en los días de descanso sin
// disfrutar de otros en sustitución, que no exceda el límite previsto en la
// legislación laboral y sin que esta exención exceda del equivalente de
// cinco veces el salario mínimo general [...] por cada semana de servicios."
// Text verified on 2026-09-30 against the LISR published by the Chamber of
// Deputies (last reform DOF 01-04-2024); the minimum wage as a unit reads as
// the UMA since the desindexation decree (DOF 27-01-2016).
//
// An `overtime` earning is the DOUBLE-paid hours, within the LFT limit. The
// triple-paid ones (LFT art. 68) go as another earning type, which is taxed
// whole like any earning without a cap. Exempting half of triple pay is the
// one error here that under-withholds, so the limit fails closed three ways:
//   · where fr. I applies every `overtime` line must say its `hours`: a line
//     without them cannot be checked against the limit, and is refused;
//   · the hours ADD UP across the lines of the paycheck;
//   · and across the other runs of the same pay period (an off-cycle or a
//     correction run pays the same weeks of service), as the cap does.
//
// The weeks of service of a period are the panel's `overtime_exempt_weeks`
// (see `weeksOfService`): no SAT rule says how a quincena counts them.
//
// THE MINIMUM-WAGE WORKER (fr. I, first sentence · #196, MNE-001-633). The
// 50 % and the 5 UMA cap quoted above belong to the sentence on the OTHER
// workers (migration 164); the worker who earns the minimum wage has the overtime
// exempt in full up to the labour law's limit (the sentence is quoted in
// payroll.md), so the LFT limit and the triple-pay rule above bind it too. See `earnsTheMinimumWage` (minimum-wage-worker.ts),
// which the ISR withholding of art. 96 reads too. The panel's
// `taxed_in_full` does not reach this worker (MNE-001-1316): the option is
// about the 50 % of the others, so the exemption and its hours apply.
//
// THE REST DAY WORKED (MNE-001-937). Work on a rest day with no other day
// enjoyed in its place is in both sentences of fr. I, next to the overtime,
// under one exemption and one cap: the 50 %, the 5 UMA a week and the
// panel's answer are the overtime's, and both earnings consume ONE room, in
// this paycheck and across the other runs of the period. Its line needs no `hours`: the dated weekly limit read above
// (OVERTIME_WEEKLY_HOURS_KEY) is a limit of double-paid overtime hours, and a
// rest day takes none of it. Text in src/ai/docs/payroll.md, read 2026-12-12
// (last reform DOF 13-11-2026).
async function overtimeLaw(mx: IsrExemptionContext): Promise<OvertimeLaw> {
  const answer = await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, OVERTIME_POLICY_KEY);
  const policy = OVERTIME_POLICIES.find((p) => p === answer.value);
  if (!policy) {
    throw new AccountingError(
      'OVERTIME_ISR_EXEMPTION_UNKNOWN',
      `The policy ${OVERTIME_POLICY_KEY} is "${answer.value}" and this reader only knows ` +
        `${OVERTIME_POLICIES.join(', ')}. Fix it in mnemosine pending.`
    );
  }
  const year = Number(mx.payDate.slice(0, 4));
  if (policy === 'taxed_in_full' && !(mx.annualSalary && (await earnsTheMinimumWage(mx, await getTaxParameters('MX', year, mx.payDate))))) {
    const none = new Decimal(Infinity);
    return { hoursChecked: false, share: new Decimal(0), room: new Decimal(0), maxHours: none, hoursLeft: none };
  }
  const share = await legalParameterAt('MX', OVERTIME_EXEMPT_SHARE_KEY, mx.payDate);
  const cap = await legalParameterAt('MX', OVERTIME_EXEMPT_CAP_KEY, mx.payDate);
  const hours = await legalParameterAt('MX', OVERTIME_WEEKLY_HOURS_KEY, mx.payDate);
  const params = await getTaxParameters('MX', year, mx.payDate);
  const uma = requiredParameter(params, 'uma_daily', 'MX', year);
  const weeks = await weeksOfService(mx);
  const used = await overtimeUsedByOtherRuns(mx);
  const maxHours = new Decimal(hours.value).times(weeks);
  const law: OvertimeLaw = {
    hoursChecked: true,
    share: new Decimal(share.value),
    room: new Decimal(cap.value).times(String(uma)).times(weeks).toDecimalPlaces(2).minus(used.exempt),
    maxHours,
    hoursLeft: maxHours.minus(used.hours),
  };
  if (await earnsTheMinimumWage(mx, params)) {
    law.share = new Decimal(1);
    law.room = new Decimal(Infinity);
  }
  return law;
}

/**
 * The weeks of service of the period, as the panel's `overtime_exempt_weeks`
 * reads "por cada semana de servicios": the calendar days / 7 (a quincena is
 * 15/7 weeks), or the whole weeks in it (a quincena is 2).
 */
async function weeksOfService(mx: IsrExemptionContext): Promise<Decimal> {
  const answer = await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, OVERTIME_WEEKS_POLICY_KEY);
  const days = new Decimal(mx.periodDays);
  if (answer.value === 'calendar_days_over_seven') return days.dividedBy(7);
  if (answer.value === 'whole_weeks_of_period') return days.dividedToIntegerBy(7);
  throw new AccountingError(
    'OVERTIME_EXEMPT_WEEKS_UNKNOWN',
    `The policy ${OVERTIME_WEEKS_POLICY_KEY} is "${answer.value}" and this reader only knows ` +
      `${OVERTIME_WEEKS_POLICIES.join(', ')}. Fix it in mnemosine pending.`
  );
}

/**
 * What OTHER runs of the same pay period already used for this employee: the
 * exempt part of fr. I (overtime and rest day worked, one room) and the
 * overtime hours. The cap and the LFT limit are per week of
 * service, and an off-cycle, correction, bonus or final run of the same
 * period pays the same weeks. The run being calculated is left out, and only
 * runs that count are read, the statuses `exemptRoom` reads.
 *
 * Scope: the tenant and the employee, as in `exemptRoom`; the period is the
 * run's own, reached through the run in the same tenant.
 */
async function overtimeUsedByOtherRuns(mx: IsrExemptionContext): Promise<{ exempt: Decimal; hours: Decimal }> {
  const r = await query<{ exempt: string; hours: string }>(
    `SELECT COALESCE(SUM(pe.isr_exempt_amount), 0) AS exempt,
            COALESCE(SUM(pe.hours) FILTER (WHERE pe.earning_type = 'overtime'), 0) AS hours
       FROM paycheck_earnings pe
       JOIN paychecks p ON p.id = pe.paycheck_id
       JOIN pay_runs pr ON pr.id = p.pay_run_id
      WHERE p.tenant_id = $1
        AND p.employee_id = $2
        AND pe.earning_type IN ('overtime', 'rest_day_worked')
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND pr.id <> $3
        AND pr.pay_period_id = (SELECT pay_period_id FROM pay_runs WHERE id = $3 AND tenant_id = $1)`,
    [mx.tenantId, mx.employeeId, mx.payRunId]
  );
  return { exempt: new Decimal(r.rows[0]?.exempt ?? 0), hours: new Decimal(r.rows[0]?.hours ?? 0) };
}

/**
 * One fr. I line against the law: an overtime line's hours are taken from
 * what is left of the period's limit, and the exempt share of any fr. I line
 * is capped by what is left of the period's room.
 */
function overtimeParts(e: IsrEarning, law: OvertimeLaw): IsrParts {
  if (law.hoursChecked && e.earning_type === 'overtime') {
    const hours: unknown = e.hours;
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0) {
      throw new ValidationError(
        'An overtime line has no valid hours: LISR art. 93 fr. I exempts only overtime within the LFT limit ' +
          '(art. 66), and a line without its hours cannot be checked against it. Send `hours` on every ' +
          '`overtime` line, or, for workers above the minimum wage, answer overtime_isr_exemption=taxed_in_full.',
        'hours'
      );
    }
    law.hoursLeft = law.hoursLeft.minus(hours);
    if (law.hoursLeft.isNegative()) {
      throw new ValidationError(
        `The overtime lines of this period pay ${law.maxHours.minus(law.hoursLeft).toDecimalPlaces(2).toString()} ` +
          `hours and the labour limit for this period is ${law.maxHours.toDecimalPlaces(2).toString()} ` +
          '(LFT art. 66), counting other runs of the same period: put the hours beyond it, paid triple, ' +
          'in an earning of their own, which is taxed whole (LISR art. 93 fr. I).',
        'hours'
      );
    }
  }
  return splitAgainstCap(e.amount, Decimal.min(law.room, new Decimal(e.amount).times(law.share).toDecimalPlaces(2)));
}

// ── LISR ART. 93 FR. XIV · THE SUNDAY PREMIUM (MNE-001-937) ──
//
// Fr. XIV exempts the Sunday premium up to one minimum wage for each Sunday
// worked (text in src/ai/docs/payroll.md, read 2026-12-12): one daily UMA of
// the payment date per Sunday (migration 375).
//
// No column says how many Sundays a line pays, so ONE LINE IS ONE SUNDAY,
// each with its own UMA (not pooled), and a period exempts no more lines than
// the Sundays in its calendar, counting the Sunday-premium lines of the other
// runs of the same period. A line beyond them is taxed whole. Two Sundays in
// one line get one UMA: the reading that can only withhold more. For who earns
// the minimum wage, `cap` also counts the legal minimum of a Sunday (fr. I).
interface SundayLaw {
  cap: Decimal;
  left: number;
}

async function sundayLaw(mx: IsrExemptionContext, largestLine: Decimal): Promise<SundayLaw> {
  if (!mx.periodStart) {
    throw new AccountingError(
      'SUNDAY_PREMIUM_PERIOD_UNKNOWN',
      'A Sunday premium needs the period start to count the Sundays of the period (LISR art. 93 fr. XIV), and this paycheck has none.'
    );
  }
  const year = Number(mx.payDate.slice(0, 4));
  const cap = await legalParameterAt('MX', SUNDAY_PREMIUM_EXEMPT_CAP_KEY, mx.payDate);
  const params = await getTaxParameters('MX', year, mx.payDate);
  const uma = requiredParameter(params, 'uma_daily', 'MX', year);
  const r = await query<{ sundays: string }>(
    `SELECT COUNT(*) AS sundays
       FROM paycheck_earnings pe
       JOIN paychecks p ON p.id = pe.paycheck_id
       JOIN pay_runs pr ON pr.id = p.pay_run_id
      WHERE p.tenant_id = $1
        AND p.employee_id = $2
        AND pe.earning_type = 'sunday_premium'
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND pr.id <> $3
        AND pr.pay_period_id = (SELECT pay_period_id FROM pay_runs WHERE id = $3 AND tenant_id = $1)`,
    [mx.tenantId, mx.employeeId, mx.payRunId]
  );
  const general = new Decimal(cap.value).times(String(uma)).toDecimalPlaces(2);
  const ofMinimumWage = await minimumWageExemption(mx, SUNDAY_PREMIUM_EARNING, params, largestLine, general);
  return {
    cap: ofMinimumWage?.cap ?? general,
    left: sundaysIn(mx.periodStart, mx.periodDays) - Number(r.rows[0]?.sundays ?? 0),
  };
}

/** The Sundays among `days` calendar days from `start` ('YYYY-MM-DD'), inclusive. */
function sundaysIn(start: string, days: number): number {
  const first = new Date(`${start}T00:00:00Z`).getUTCDay();
  const toFirstSunday = (7 - first) % 7;
  return days > toFirstSunday ? Math.floor((days - 1 - toFirstSunday) / 7) + 1 : 0;
}

/** An earning row as stored: its flag, and the parts written since migration 094. */
export interface StoredIsrEarning {
  amount: string;
  is_taxable_isr: boolean;
  isr_exempt_amount: string | null;
  isr_taxable_amount: string | null;
}

/**
 * The parts a stored earning DECLARES, on the payroll CFDI (MNE-001-063).
 *
 * The ones the ISR was computed with, read back from the row. A row written
 * before migration 094 has none, and was taxed by its all-or-nothing flag:
 * that flag, and not a figure invented now, is what it declares.
 */
export function storedIsrParts(row: StoredIsrEarning): IsrParts {
  if (row.isr_exempt_amount !== null && row.isr_taxable_amount !== null) {
    return { exempt: new Decimal(row.isr_exempt_amount), taxable: new Decimal(row.isr_taxable_amount) };
  }
  return row.is_taxable_isr
    ? { exempt: new Decimal(0), taxable: new Decimal(row.amount) }
    : { exempt: new Decimal(row.amount), taxable: new Decimal(0) };
}

/** Fr. I and II for one benefit of a worker who earns the minimum wage; null for anyone else, and for a benefit with no legal minimum. */
async function minimumWageExemption(
  mx: IsrExemptionContext, earningType: string, params: Record<string, unknown>, benefit: Decimal, general: Decimal
): Promise<{ cap: Decimal; fractionOne: Decimal } | null> {
  if (earningType === PTU_EARNING) return null;
  const earned = await earnsTheMinimumWage(mx, params);
  const minimum = earned && (await legalMinimumBenefit(mx, earningType, earned.daily));
  return minimum && exemptionOfMinimumWage(mx, benefit, minimum, general);
}

/**
 * The exemption of one earning type still available to this employee on the
 * payment date, and how much of it is fr. I's. `paying` is what this paycheck
 * pays of it.
 */
async function exemptRoom(
  mx: IsrExemptionContext, earningType: string, capKey: string, paying: Decimal
): Promise<{ room: Decimal; fractionOne: Decimal }> {
  const year = Number(mx.payDate.slice(0, 4));
  const cap = await legalParameterAt('MX', capKey, mx.payDate);
  const params = await getTaxParameters('MX', year, mx.payDate);
  const uma = requiredParameter(params, 'uma_daily', 'MX', year);
  const capMxn = new Decimal(cap.value).times(String(uma)).toDecimalPlaces(2);

  // "DURING A CALENDAR YEAR" (fr. XIV): an aguinaldo (or a vacation premium)
  // paid in two instalments shares one cap, and only earnings of the same type
  // consume it. What earlier paychecks of the year exempted is read from
  // what they stored, in runs that count for the year-to-date (the same
  // statuses `getEmployeeYtd` uses). Rows written before migration 094 have
  // no exempt part: they were taxed whole, so they used none of the cap.
  // What fr. I exempted while the worker earned the minimum wage is told
  // apart (`fraction_one`): for a worker who no longer earns it, it used none.
  //
  // Scope: the tenant and the employee. The employee was already checked
  // against the run's entity by the caller, and an employee has one entity.
  const r = await query<{ used: string; fraction_one: string }>(
    `SELECT COALESCE(SUM(x.exempt), 0) AS used, COALESCE(SUM(x.fraction_one), 0) AS fraction_one FROM (
     SELECT SUM(pe.isr_exempt_amount) AS exempt,
            (p.calculation_details #>> ARRAY['${FRACTION_ONE_DETAIL}', $6::text])::numeric AS fraction_one
       FROM paycheck_earnings pe
       JOIN paychecks p ON p.id = pe.paycheck_id
       JOIN pay_runs pr ON pr.id = p.pay_run_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id
      WHERE p.tenant_id = $1
        AND p.employee_id = $2
        AND pe.earning_type = $6
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND pp.pay_date >= make_date($3, 1, 1)
        AND pp.pay_date <= $4::date
        AND pr.id <> $5
      GROUP BY p.id) x`,
    [mx.tenantId, mx.employeeId, year, mx.payDate, mx.payRunId, earningType]
  );
  const used = new Decimal(r.rows[0]?.used ?? 0);
  const ofMinimumWage = await minimumWageExemption(mx, earningType, params, used.plus(paying), capMxn);
  if (ofMinimumWage) {
    return { room: ofMinimumWage.cap.minus(used), fractionOne: Decimal.max(0, ofMinimumWage.fractionOne.minus(used)) };
  }
  return { room: capMxn.minus(used).plus(r.rows[0]?.fraction_one ?? 0), fractionOne: new Decimal(0) };
}
