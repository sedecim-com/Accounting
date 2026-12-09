import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../../../database/connection.js';
import { getPolicy } from '../../../policy/policy-service.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../../../jurisdiction/legal-parameters.js';
import { ValidationError } from '../../../../utils/errors.js';
import type { TaxOutput } from '../../tax-engine/tax-engine.interface.js';

// ============================================================
// US · THE FEDERAL INCOME TAX OF SUPPLEMENTAL WAGES (MNE-001-977, #91)
//
// IRS Publication 15, section 7 «Supplemental Wages» (2024-2026 editions,
// https://www.irs.gov/pub/irs-prior/p15--YYYY.pdf, read 2026-12-02):
//
//   · «If you pay supplemental wages with regular wages but don’t specify the amount of
//     each, withhold federal income tax as if the total were a single payment for a regular
//     payroll period.» Here an amount is specified when its line is supplemental (see
//     `isSupplementalLine`); an unmarked bonus is part of the regular wages, and this module
//     is not reached.
//   · Identified separately: «1. If you withheld income tax from an employee’s regular wages
//     in the current or immediately preceding calendar year, you can use one of the following
//     methods […] a. Withhold a flat 22% (no other percentage allowed). b. […] add the
//     supplemental wages to […] the regular wages […] Subtract the tax already withheld […]»
//     «2. If you didn’t […], use method 1b.»
//   · «If a supplemental wage payment, together with other supplemental wage payments made to
//     the employee during the calendar year, exceeds $1 million, the excess is subject to
//     withholding at 37% […] without regard to the employee’s Form W-4.»
//
// Which of 1a and 1b is the firm's choice: the panel key us_supplemental_wage_method
// (ADR-0006). The two conditions of the law are not: when income tax was not withheld from
// the regular wages this year or last, the aggregate method applies whatever the panel says,
// and the excess over the threshold is withheld at the mandatory rate under either answer.
// The three figures are read from legal_parameters on the pay date (migration 363).
// ============================================================

/** The panel key. Its values are persisted: never rename them. */
export const US_SUPPLEMENTAL_WAGE_METHOD_POLICY = 'us_supplemental_wage_method';

export type UsSupplementalWageMethod = 'flat_rate' | 'aggregate';
const METHODS: readonly UsSupplementalWageMethod[] = ['flat_rate', 'aggregate'];

/** The key of `paychecks.calculation_details` that records how the FIT of supplemental wages was withheld. Persisted. */
export const US_SUPPLEMENTAL_WAGES_DETAIL = 'us_supplemental_wages';

/** The legal_parameters keys of Pub 15 §7 (docs/jurisdicciones.md §3.4), read in this order. */
export const SUPPLEMENTAL_KEYS = {
  optionalFlatRate: 'fit.supplemental.optional_flat_rate',
  mandatoryFlatRate: 'fit.supplemental.mandatory_flat_rate',
  mandatoryThreshold: 'fit.supplemental.mandatory_threshold',
} as const;

/** The Pub 15 §7 figures in force on a pay date, as the table holds them. */
export type UsSupplementalFigures = { -readonly [K in keyof typeof SUPPLEMENTAL_KEYS]: string };

/** The three figures in force on `onDate`; without a row in force for any of them it refuses by key. */
export async function supplementalFigures(onDate: string, client?: pg.PoolClient): Promise<UsSupplementalFigures> {
  const figures = {} as UsSupplementalFigures;
  try {
    for (const [name, key] of Object.entries(SUPPLEMENTAL_KEYS) as Array<[keyof UsSupplementalFigures, string]>) {
      figures[name] = (await legalParameterAt('US', key, onDate, client)).value;
    }
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
  return figures;
}

/** The panel's answer, or a refusal by key: an unknown answer is never defaulted. */
export function usSupplementalWageMethodOf(value: string): UsSupplementalWageMethod {
  const method = METHODS.find((m) => m === value);
  if (!method) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.policy.us_supplemental_wage_method',
        params: { value, known: METHODS.join(', '), choices: METHODS.join('|') },
      },
      US_SUPPLEMENTAL_WAGE_METHOD_POLICY
    );
  }
  return method;
}

export interface UsSupplementalWageMethodPolicy {
  method: UsSupplementalWageMethod;
  answeredByFirm: boolean;
}

/** Read once per run, and only for a run with supplemental wages. */
export async function readUsSupplementalWageMethod(
  ctx: { tenantId: string; entityId?: string },
  client?: pg.PoolClient
): Promise<UsSupplementalWageMethodPolicy> {
  const policy = await getPolicy(ctx, US_SUPPLEMENTAL_WAGE_METHOD_POLICY, client);
  return { method: usSupplementalWageMethodOf(policy.value), answeredByFirm: policy.defined };
}

/**
 * Whether an earning line is a supplemental wage whose amount is specified: marked so, or
 * any line of a bonus run unless it says it is not. A bonus line of a regular run that is
 * not marked is part of the regular wages («don’t specify the amount of each»).
 */
export function isSupplementalLine(runType: string, line: { is_supplemental?: boolean }): boolean {
  return line.is_supplemental ?? runType === 'bonus';
}

/** What the worker's earlier paychecks tell about this one. */
export interface SupplementalHistory {
  /** Supplemental FIT wages paid earlier in the pay date's calendar year. */
  supplementalYtd: Decimal;
  /** Income tax withheld from regular wages in this calendar year or the one before. */
  withheldFromRegularWages: boolean;
  /**
   * For a payment with no regular wages of its own: the last paycheck with regular wages
   * and the supplemental-only ones paid after it, with what they withheld (Pub 15 §7,
   * method 1b and its Example 4). Null when the worker was never paid regular wages.
   */
  aggregate: { paychecks: string[]; wages: Decimal; withheld: Decimal } | null;
}

/**
 * The worker's paychecks before `payRunId`, in the order of MNE-001-978 (pay date, creation,
 * id), with their FIT-taxable earnings split into regular and supplemental. Two statements.
 */
export async function supplementalHistory(ctx: {
  tenantId: string;
  employeeId: string;
  payRunId: string;
}): Promise<SupplementalHistory> {
  const before = `
    WITH this_run AS (
      SELECT r.id, r.created_at, pp.pay_date
        FROM pay_runs r JOIN pay_periods pp ON pp.id = r.pay_period_id
       WHERE r.id = $3 AND r.tenant_id = $1
    ), earlier AS (
      SELECT p.id, p.taxable_wages_fit AS wages, p.fit_withheld AS withheld,
             pp.pay_date, pr.created_at, pr.id AS run_id,
             COALESCE(e.regular, 0) AS regular, COALESCE(e.supplemental, 0) AS supplemental,
             x.pay_date AS this_pay_date
        FROM this_run x
        JOIN paychecks p ON p.employee_id = $2 AND p.tenant_id = $1
        JOIN pay_runs pr ON pr.id = p.pay_run_id
        JOIN pay_periods pp ON pp.id = pr.pay_period_id
        LEFT JOIN LATERAL (
          SELECT SUM(pe.amount) FILTER (WHERE NOT pe.is_supplemental) AS regular,
                 SUM(pe.amount) FILTER (WHERE pe.is_supplemental) AS supplemental
            FROM paycheck_earnings pe
           WHERE pe.paycheck_id = p.id AND pe.is_taxable_fit
        ) e ON true
       WHERE pr.id <> x.id
         AND pr.status IN ('calculated', 'approved', 'paid')
         AND (pp.pay_date, pr.created_at, pr.id) < (x.pay_date, x.created_at, x.id)
    )`;
  const params = [ctx.tenantId, ctx.employeeId, ctx.payRunId];
  const totals = await query<{ found: boolean; supplemental_ytd: string | null; withheld_from_regular: boolean | null }>(
    `${before}
     SELECT EXISTS (SELECT 1 FROM this_run) AS found,
            (SELECT SUM(b.supplemental) FROM earlier b
              WHERE b.pay_date >= date_trunc('year', b.this_pay_date)::date) AS supplemental_ytd,
            (SELECT bool_or(b.regular > 0 AND b.withheld > 0) FROM earlier b
              WHERE b.pay_date >= (date_trunc('year', b.this_pay_date) - interval '1 year')::date) AS withheld_from_regular`,
    params
  );
  const row = totals.rows[0];
  if (!row?.found) throw new Error(`Pay run ${ctx.payRunId} not found for the supplemental wages of ${ctx.employeeId}`);

  // The last paycheck with regular wages, and the supplemental-only ones paid after it.
  const since = await query<{ id: string; wages: string; withheld: string }>(
    `${before}, last_regular AS (
       SELECT b.pay_date, b.created_at, b.run_id FROM earlier b WHERE b.regular > 0
        ORDER BY b.pay_date DESC, b.created_at DESC, b.run_id DESC LIMIT 1
     )
     SELECT b.id, b.wages, b.withheld
       FROM earlier b, last_regular l
      WHERE (b.pay_date, b.created_at, b.run_id) >= (l.pay_date, l.created_at, l.run_id)
        AND (b.regular = 0 OR b.run_id = l.run_id)
      ORDER BY b.pay_date, b.created_at, b.run_id`,
    params
  );
  const aggregate =
    since.rows.length === 0
      ? null
      : {
          paychecks: since.rows.map((r) => r.id),
          wages: since.rows.reduce((s, r) => s.plus(r.wages), new Decimal(0)),
          withheld: since.rows.reduce((s, r) => s.plus(r.withheld), new Decimal(0)),
        };
  return {
    supplementalYtd: new Decimal(row.supplemental_ytd ?? 0),
    withheldFromRegularWages: row.withheld_from_regular === true,
    aggregate,
  };
}

const cents = (d: Decimal): Decimal => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const money = (d: Decimal.Value): string => new Decimal(d).toFixed(2);

/** What `supplementalFit` records in `calculation_details`. */
export type SupplementalWagesDetail = Record<string, string | boolean | null | Record<string, unknown>>;

/**
 * The FIT of a paycheck with supplemental wages.
 *
 * @param regularWages the paycheck's own FIT-taxable regular wages (zero for a payment made apart).
 * @param supplementalWages its FIT-taxable supplemental wages, above zero.
 * @param worksheet Pub 15-T Worksheet 1A on an amount of the period: the FIT of regular wages.
 * @param exempt the Form W-4 claims exemption and the claim is in force on the pay date: Pub 15-T
 *   (2026) says such an employee «shall have no federal income tax withheld from their paychecks
 *   except in the case of certain supplemental wages», which are those over the year's threshold
 *   at the mandatory flat rate (MNE-001-1123).
 */
export async function supplementalFit(args: {
  method: UsSupplementalWageMethodPolicy;
  figures: UsSupplementalFigures;
  history: SupplementalHistory;
  regularWages: Decimal;
  supplementalWages: Decimal;
  worksheet: (wages: Decimal) => Promise<TaxOutput>;
  exempt?: boolean;
}): Promise<{ output: TaxOutput; detail: SupplementalWagesDetail }> {
  const { figures, history, regularWages: regular, supplementalWages: supplemental, worksheet } = args;
  const threshold = new Decimal(figures.mandatoryThreshold);
  const before = history.supplementalYtd;

  // The excess over the threshold of the year, this payment's share of it: 37 %, by law.
  const over = (d: Decimal): Decimal => Decimal.max(0, d.minus(threshold));
  const mandatoryWages = over(before.plus(supplemental)).minus(over(before));
  const optionalWages = supplemental.minus(mandatoryWages);
  const mandatoryWithheld = cents(mandatoryWages.times(figures.mandatoryFlatRate));

  // The flat rate only where the law allows it: income tax withheld from regular wages this
  // year or last, the paycheck's own regular wages counted.
  const ownRegular = regular.greaterThan(0) ? await worksheet(regular) : null;
  const withheldFromRegular = history.withheldFromRegularWages || (ownRegular?.tax_amount ?? 0) > 0;
  const exempt = args.exempt === true;
  const forced = !exempt && args.method.method === 'flat_rate' && !withheldFromRegular && optionalWages.greaterThan(0);
  const applied: UsSupplementalWageMethod = forced ? 'aggregate' : args.method.method;

  const regularWithheld = new Decimal(ownRegular?.tax_amount ?? 0);
  let optionalWithheld = new Decimal(0);
  let aggregatedWith: Record<string, unknown> | null = null;
  let rate: number | undefined;
  if (exempt) {
    // No optional withholding, by either method; only the mandatory flat rate below.
    rate = regular.isZero() && mandatoryWages.greaterThan(0) && optionalWages.isZero() ? Number(figures.mandatoryFlatRate) : undefined;
  } else if (optionalWages.isZero()) {
    rate = regular.isZero() ? Number(figures.mandatoryFlatRate) : undefined;
  } else if (applied === 'flat_rate') {
    optionalWithheld = cents(optionalWages.times(figures.optionalFlatRate));
    rate = regular.isZero() && mandatoryWages.isZero() ? Number(figures.optionalFlatRate) : undefined;
  } else if (regular.greaterThan(0)) {
    // Paid with regular wages, its amount specified: one regular payment of the total.
    const total = await worksheet(regular.plus(optionalWages));
    optionalWithheld = Decimal.max(0, new Decimal(total.tax_amount).minus(regularWithheld));
  } else if (history.aggregate) {
    // Paid apart: added to the last regular wages and the supplemental wages paid since;
    // what those already withheld is subtracted (Pub 15 §7, method 1b, Example 4).
    const total = await worksheet(history.aggregate.wages.plus(optionalWages));
    optionalWithheld = Decimal.max(0, new Decimal(total.tax_amount).minus(history.aggregate.withheld));
    aggregatedWith = {
      paychecks: history.aggregate.paychecks,
      wages: money(history.aggregate.wages),
      already_withheld: money(history.aggregate.withheld),
      tax_on_total: money(total.tax_amount),
    };
  } else {
    // No regular wages ever paid: the payment is withheld as a regular payment of its own.
    optionalWithheld = new Decimal((await worksheet(optionalWages)).tax_amount);
  }
  const fit = regularWithheld.plus(optionalWithheld).plus(mandatoryWithheld);

  const rateText = (r: string): string => `${new Decimal(r).times(100).toString()}%`;
  const parts = [
    regular.greaterThan(0) ? `regular wages ${money(regular)} by Worksheet 1A` : null,
    optionalWages.greaterThan(0)
      ? exempt
        ? `supplemental wages ${money(optionalWages)} not withheld: the Form W-4 claims exemption (Pub 15-T)`
        : applied === 'flat_rate'
        ? `supplemental wages ${money(optionalWages)} at the optional flat rate ${rateText(figures.optionalFlatRate)}`
        : `supplemental wages ${money(optionalWages)} by the aggregate method${forced ? ' (mandatory: no income tax withheld from regular wages this year or last)' : ''}`
      : null,
    mandatoryWages.greaterThan(0)
      ? `${money(mandatoryWages)} over ${money(threshold)} of supplemental wages in the year at the mandatory flat rate ${rateText(figures.mandatoryFlatRate)}`
      : null,
  ].filter((p): p is string => p !== null);

  return {
    output: {
      jurisdiction: 'US-FEDERAL',
      tax_type: 'fit',
      tax_amount: fit.toNumber(),
      taxable_wages_used: regular.plus(supplemental).toNumber(),
      ...(rate === undefined ? {} : { rate_applied: rate }),
      notes:
        `Pub 15 §7 supplemental wages [${US_SUPPLEMENTAL_WAGE_METHOD_POLICY} = ${args.method.method}]: ` +
        `${parts.join('; ')}; withheld ${money(fit)}`,
    },
    detail: {
      method_chosen: args.method.method,
      answered_by_firm: args.method.answeredByFirm,
      method_applied: applied,
      reason: exempt ? 'form_w4_claims_exemption' : forced ? 'no_income_tax_withheld_from_regular_wages' : null,
      exempt,
      regular_wages: money(regular),
      regular_withheld: money(regularWithheld),
      supplemental_wages: money(supplemental),
      supplemental_ytd_before: money(before),
      optional_wages: money(optionalWages),
      optional_rate: !exempt && applied === 'flat_rate' ? figures.optionalFlatRate : null,
      optional_withheld: money(optionalWithheld),
      mandatory_threshold: money(threshold),
      mandatory_wages: money(mandatoryWages),
      mandatory_rate: figures.mandatoryFlatRate,
      mandatory_withheld: money(mandatoryWithheld),
      aggregated_with: aggregatedWith,
      fit_withheld: money(fit),
    },
  };
}
