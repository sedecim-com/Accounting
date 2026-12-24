import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { AccountingError } from '../../../utils/errors.js';
import { legalParameterAt } from '../../jurisdiction/legal-parameters.js';
import { getPolicy } from '../../policy/policy-service.js';
import { getTaxParameters, requiredParameter } from '../tax-engine/tax-tables.js';
import { LEAVE_DEDUCTION_KEY } from './disability-leave.js';
import type { IsrEarning, IsrExemptionContext } from './isr-exemption.js';

// ============================================================
// SOCIAL WELFARE AND ITS CAP (LISR art. 93, the paragraph after the
// fractions · MNE-001-937, #1466)
//
// Fr. VIII exempts social welfare granted in general (`social_welfare`
// earnings), and the paragraph after the fractions limits it: when the year's
// income for subordinated personal services plus the exemption passes 7
// minimum wages raised to the year, only up to 1 such wage is exempt, and
// the limit never leaves income plus exemption below the 7. Read as one
// room for the year:
//
//   exempt in the year ≤ max(1 annual UMA, 7 annual UMA − the year's income)
//
// less what the earlier paychecks of the year exempted. The text is in
// src/ai/docs/payroll.md (read 2026-12-12); the 7 and the 1 are dated rows of
// migration 375, in UMA since the desindexation decree.
//
// TWO READINGS THE LAW LEAVES OPEN, two panel keys (invariant 6, ADR-0006),
// each defaulting to the one that withholds more:
//   · `social_welfare_annual_uma`: "raised to the year" is the daily UMA × 365,
//     or the annual UMA INEGI publishes (LDVUMA art. 4: monthly × 12, the
//     daily × 30.4 × 12). Default: the smaller of the two.
//   · `social_welfare_year_income`: a paycheck cannot know the year's income.
//     Default: the greater of the contractual `annual_salary` and the income
//     of the year to date with this paycheck; or the year to date alone.
//     More income leaves less room, so the default never exempts more.
//
// THE YEAR'S INCOME is every earning of the employee's paychecks of the
// calendar year (runs that count, the statuses `exemptRoom` reads) except
// social welfare itself, exempt parts included: the text speaks of the
// income, not of its taxed part, and counting more can only withhold more.
// The exemptions of the paragraph after it (pensions, medical refunds,
// savings funds, insurance) are other earnings and do not take this cap.
//
// TWO THINGS ARE NOT IN IT (MNE-001-1273, #1769). The wages a leave discounts
// (deduction 006): the worker did not earn them (LFT art. 42 fr. II). And a
// line that states an indemnity for a work risk or an illness (fr. III), which
// that same paragraph lifts from the limit: it takes nothing from the room,
// neither as income nor as social welfare already exempted.
// ============================================================

export const SOCIAL_WELFARE_EARNING = 'social_welfare';
/** The 7 minimum wages raised to the year: in annual UMA. */
export const SOCIAL_WELFARE_INCOME_LIMIT_KEY = 'income_tax.social_welfare.income_limit_annual_uma';
/** The 1 minimum wage raised to the year exempt past the limit: in annual UMA. */
export const SOCIAL_WELFARE_EXEMPT_CAP_KEY = 'income_tax.exempt_cap.social_welfare_annual_uma';

export const SOCIAL_WELFARE_ANNUAL_UMA_POLICY = 'social_welfare_annual_uma';
export const SOCIAL_WELFARE_ANNUAL_UMAS = ['smaller_of_both', 'daily_times_365'] as const;
export const SOCIAL_WELFARE_YEAR_INCOME_POLICY = 'social_welfare_year_income';
export const SOCIAL_WELFARE_YEAR_INCOMES = ['greater_of_annual_salary_and_year_to_date', 'year_to_date'] as const;

/** The answer of a key, or a configuration error naming what the reader knows. */
function knownAnswer<T extends string>(answer: { value: unknown }, key: string, known: readonly T[]): T {
  const value = known.find((v) => v === answer.value);
  if (!value) {
    throw new AccountingError(
      'SOCIAL_WELFARE_POLICY_UNKNOWN',
      `The policy ${key} is "${String(answer.value)}" and this reader only knows ${known.join(', ')}. Fix it in mnemosine pending.`
    );
  }
  return value;
}

/**
 * The social welfare this paycheck may still exempt: the year's room less
 * what other paychecks of the year exempted. `earnings` are the paycheck's
 * own lines; their income other than social welfare counts for the year,
 * less what its leaves discount (`mx.leaveDiscount`).
 */
export async function socialWelfareRoom(mx: IsrExemptionContext, earnings: readonly IsrEarning[]): Promise<Decimal> {
  const ctx = { tenantId: mx.tenantId, entityId: mx.entityId };
  const annualUma = knownAnswer(
    await getPolicy(ctx, SOCIAL_WELFARE_ANNUAL_UMA_POLICY), SOCIAL_WELFARE_ANNUAL_UMA_POLICY, SOCIAL_WELFARE_ANNUAL_UMAS
  );
  const yearIncome = knownAnswer(
    await getPolicy(ctx, SOCIAL_WELFARE_YEAR_INCOME_POLICY), SOCIAL_WELFARE_YEAR_INCOME_POLICY, SOCIAL_WELFARE_YEAR_INCOMES
  );
  const year = Number(mx.payDate.slice(0, 4));
  const limit = await legalParameterAt('MX', SOCIAL_WELFARE_INCOME_LIMIT_KEY, mx.payDate);
  const cap = await legalParameterAt('MX', SOCIAL_WELFARE_EXEMPT_CAP_KEY, mx.payDate);
  const params = await getTaxParameters('MX', year, mx.payDate);
  let umaYear = new Decimal(String(requiredParameter(params, 'uma_daily', 'MX', year))).times(365);
  if (annualUma === 'smaller_of_both') {
    umaYear = Decimal.min(umaYear, String(requiredParameter(params, 'uma_annual', 'MX', year)));
  }

  // Scope: the tenant and the employee, as `exemptRoom` reads the year.
  const r = await query<{ income: string; used: string; discounted: string }>(
    `SELECT COALESCE(SUM(pe.amount) FILTER (WHERE pe.earning_type <> 'social_welfare'), 0) AS income,
            COALESCE(SUM(pe.isr_exempt_amount) FILTER (WHERE pe.earning_type = 'social_welfare'), 0) AS used,
            COALESCE((SELECT SUM(d.amount)
                        FROM paycheck_deductions d
                        JOIN paychecks dp ON dp.id = d.paycheck_id
                        JOIN pay_runs dr ON dr.id = dp.pay_run_id
                        JOIN pay_periods dd ON dd.id = dr.pay_period_id
                       WHERE dp.tenant_id = $1
                         AND dp.employee_id = $2
                         AND d.cfdi_clave_sat = $6
                         AND NOT d.is_employer_contribution
                         AND dr.status IN ('calculated', 'approved', 'paid')
                         AND dd.pay_date >= make_date($3, 1, 1)
                         AND dd.pay_date <= $4::date
                         AND dr.id <> $5), 0) AS discounted
       FROM paycheck_earnings pe
       JOIN paychecks p ON p.id = pe.paycheck_id
       JOIN pay_runs pr ON pr.id = p.pay_run_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id
      WHERE p.tenant_id = $1
        AND p.employee_id = $2
        AND pe.disability_indemnity_due_by IS NULL
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND pp.pay_date >= make_date($3, 1, 1)
        AND pp.pay_date <= $4::date
        AND pr.id <> $5`,
    [mx.tenantId, mx.employeeId, year, mx.payDate, mx.payRunId, LEAVE_DEDUCTION_KEY]
  );
  const discounted = new Decimal(r.rows[0]?.discounted ?? 0).plus(mx.leaveDiscount ?? 0);
  const paid = earnings
    .filter((e) => e.earning_type !== SOCIAL_WELFARE_EARNING && !e.disability_indemnity_due_by)
    .reduce((sum, e) => sum.plus(e.amount), new Decimal(r.rows[0]?.income ?? 0));
  let income = Decimal.max(0, paid.minus(discounted));
  if (yearIncome === 'greater_of_annual_salary_and_year_to_date' && mx.annualSalary) {
    income = Decimal.max(income, mx.annualSalary);
  }
  const limitMxn = new Decimal(limit.value).times(umaYear).toDecimalPlaces(2);
  const capMxn = new Decimal(cap.value).times(umaYear).toDecimalPlaces(2);
  return Decimal.max(capMxn, limitMxn.minus(income)).minus(r.rows[0]?.used ?? 0);
}
