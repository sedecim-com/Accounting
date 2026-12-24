import Decimal from 'decimal.js';
import { AccountingError } from '../../../utils/errors.js';
import { legalParameterAt } from '../../jurisdiction/legal-parameters.js';
import { getPolicy } from '../../policy/policy-service.js';
import { aFechaUtc, aniosDeServicioCumplidos, diasDelEjercicio, diasDeVacacionesPorAnio, diasInclusive } from './finiquito-math.js';
import type { IsrEarning, IsrExemptionContext, IsrParts } from './isr-exemption.js';

// ============================================================
// THE LEGAL-MINIMUM BENEFITS OF WHO EARNS THE MINIMUM WAGE (LISR art. 93
// fr. I and II · MNE-001-1316, #1778)
//
// Fr. I exempts the benefits other than salary of the workers on the general
// minimum wage, computed on that wage, when they do not exceed the minimums of
// the labour law; fr. II taxes the excess in the terms of its Title. The text
// is in src/ai/docs/payroll.md (last reform DOF 13-11-2026). The minimums, read
// in the LFT (last reform DOF 14-05-2026):
//   · YEAR-END BONUS, art. 87: 15 days of salary, in proportion to the time
//     worked for who has not completed the year. Counted as the settlement counts it:
//     the days of the calendar year inside the employment, over the year's.
//   · VACATION PREMIUM, art. 80: 25 % of the salary of the days of art. 76 for
//     the last completed service year, or of the days accrued since then when
//     those are more (art. 79).
//   · SUNDAY PREMIUM, art. 71: 25 % of the salary of an ordinary day.
// The PTU is not here: the labour law sets no minimum of it on the wage.
//
// Above the minimum the text admits two readings: the panel key
// `minimum_wage_benefit_excess`, read only then.
//
// WHAT FR. I EXEMPTED USES NO ROOM OF FR. XIV. Both are measured per calendar
// year, and a worker may leave the minimum wage during it. So the paycheck
// records what fr. I exempted, per benefit, under FRACTION_ONE_DETAIL, and
// `exemptRoom` takes it out of what a later paycheck counts as used.
// ============================================================

export const MINIMUM_WAGE_EXCESS_POLICY = 'minimum_wage_benefit_excess';
/** Its values are persisted: never rename them. */
export const MINIMUM_WAGE_EXCESS_POLICIES = ['larger_of_the_two', 'general_cap_on_the_excess'] as const;

/** The key of `paychecks.calculation_details` with what fr. I exempted, per earning type. Persisted: never rename it. */
export const FRACTION_ONE_DETAIL = 'minimum_wage_benefits_exempt';

/** LFT art. 71: the Sunday premium is at least 25 % of the salary of an ordinary day. */
const SUNDAY_PREMIUM_MINIMUM_RATE = '0.25';

/**
 * The legal minimum of a benefit on a daily minimum wage, to the cent; null
 * for an earning with none, or for a context that does not say when the worker
 * was hired (then the general cap applies, the one that withholds more).
 */
export async function legalMinimumBenefit(
  mx: IsrExemptionContext,
  earningType: string,
  dailyMinimum: Decimal.Value
): Promise<Decimal | null> {
  const days = await minimumDaysOf(mx, earningType);
  return days && days.times(dailyMinimum).toDecimalPlaces(2);
}

/** The days of salary the law sets as the minimum of the benefit. */
async function minimumDaysOf(mx: IsrExemptionContext, earningType: string): Promise<Decimal | null> {
  if (earningType === 'sunday_premium') return new Decimal(SUNDAY_PREMIUM_MINIMUM_RATE);
  if (!mx.hireDate) return null;
  const hired = aFechaUtc(mx.hireDate);
  const left = mx.terminationDate ? aFechaUtc(mx.terminationDate) : null;
  if (earningType === 'aguinaldo') {
    const minimum = await legalParameterAt('MX', 'aguinaldo.minimum_days', mx.payDate);
    const year = Number(mx.payDate.slice(0, 4));
    const first = new Date(Date.UTC(year, 0, 1));
    const last = new Date(Date.UTC(year, 11, 31));
    const worked = diasInclusive(hired > first ? hired : first, left && left < last ? left : last);
    return new Decimal(minimum.value).times(worked).dividedBy(diasDelEjercicio(year));
  }
  if (earningType === 'prima_vacacional') {
    const rate = await legalParameterAt('MX', 'vacation_premium.minimum_rate', mx.payDate);
    const paid = aFechaUtc(mx.payDate);
    const until = left && left < paid ? left : paid;
    const completed = aniosDeServicioCumplidos(hired, until);
    const anniversary = new Date(Date.UTC(hired.getUTCFullYear() + completed, hired.getUTCMonth(), hired.getUTCDate()));
    const accrued = new Decimal(diasDeVacacionesPorAnio(completed + 1))
      .times(Math.min(diasInclusive(anniversary, until), 365)).dividedBy(365);
    return Decimal.max(completed > 0 ? diasDeVacacionesPorAnio(completed) : 0, accrued).times(rate.value);
  }
  return null;
}

/**
 * What the law exempts of a benefit whose minimum is `minimum` and whose cap
 * for everyone is `general` (fr. XIV), and how much of it is fr. I's.
 */
export async function exemptionOfMinimumWage(
  mx: IsrExemptionContext,
  benefit: Decimal,
  minimum: Decimal,
  general: Decimal
): Promise<{ cap: Decimal; fractionOne: Decimal }> {
  if (benefit.lte(minimum)) return { cap: minimum, fractionOne: minimum };
  const { value } = await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, MINIMUM_WAGE_EXCESS_POLICY);
  const reading = MINIMUM_WAGE_EXCESS_POLICIES.find((known) => known === value);
  if (!reading) {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.payroll_reader',
      params: { policy: MINIMUM_WAGE_EXCESS_POLICY, value, known: MINIMUM_WAGE_EXCESS_POLICIES.join(', ') },
    });
  }
  if (reading === 'general_cap_on_the_excess') return { cap: minimum.plus(general), fractionOne: minimum };
  return general.gte(minimum) ? { cap: general, fractionOne: new Decimal(0) } : { cap: minimum, fractionOne: minimum };
}

/** What fr. I exempted on a paycheck, per earning type, as FRACTION_ONE_DETAIL stores it; null when nothing. */
export function fractionOneDetail(earnings: readonly IsrEarning[], parts: readonly IsrParts[]): Record<string, string> | null {
  const byType = new Map<string, Decimal>();
  parts.forEach((p, i) => {
    if (p.fractionOne?.greaterThan(0)) {
      const type = earnings[i].earning_type;
      byType.set(type, (byType.get(type) ?? new Decimal(0)).plus(p.fractionOne));
    }
  });
  return byType.size > 0 ? Object.fromEntries([...byType].map(([type, amount]) => [type, amount.toFixed(2)])) : null;
}
