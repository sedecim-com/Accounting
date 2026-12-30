import Decimal from 'decimal.js';
import type pg from 'pg';
import { inReadOnlySnapshot } from '../../../database/read-only-snapshot.js';
import type { EntityScope } from '../../../database/scope.js';
import { legalParameterAt } from '../../jurisdiction/legal-parameters.js';
import { getPolicy } from '../../policy/policy-service.js';
import { AccountingError, ValidationError, type KeyedText } from '../../../utils/errors.js';
import { getBrackets, type TaxBracket } from '../tax-engine/tax-tables.js';
import { SUBORDINATE_CONTRACTS, WAGES_REGIME } from '../common/employee-service.js';
import { MX_OPENING_YTD_BASES, type MxOpeningYtdBase } from '../usa/opening-ytd.js';
import { MINIMUM_WAGE_ISR_DETAIL, type MinimumWageIsr } from './minimum-wage-worker.js';

// ============================================================
// THE ANNUAL ISR OF EACH WORKER — MNE-001-934 (#1402), part 1
//
// A READING: nothing is written, withheld or filed. For each worker paid in the
// calendar year it computes what LISR art. 97 asks of the employer (quoted, with
// art. 152 and its 2026 tariff, in the corpus: payroll.md, «Annual ISR of each
// worker»):
//
//   tax of the year = tariff of art. 152 on the year's taxable income
//   less the employment subsidy the worker caused, never below zero
//     (decree of DOF 01-05-2024, its third article)
//   less the ISR withheld in the year (art. 96)
//   = the difference: positive, the worker owes it; negative, it is in their favor.
//
// EVERY FIGURE IS THE STORED ONE of the approved and paid runs whose PAY DATE
// falls in the year; no base is computed again, so the sheet agrees with the
// receipts whatever rule each was calculated under:
//   · taxable income: paychecks.taxable_wages_isr, which already leaves out the
//     exempt parts and the deductions that lower the base (the local tax on
//     wages of art. 97 among them).
//   · withheld: the tariff ISR less the subsidy of each paycheck, never below
//     zero, as the ledger and the CFDI take it.
//   · total income: gross earnings less the disability leave discounted, which
//     is pay the worker did not earn.
// To them it adds the opening figures of the year, when the payroll was adopted
// in the middle of it (payroll_opening_ytd). A worker whose year is not whole is
// excluded and says so: a partial year gives a tax that looks right and is not.
//
// Art. 97, last paragraph, names who is left out; each is listed with every
// reason that applies. The written notice of its c) is not recorded in the
// system, so the caller names those workers (`ownReturn`).
// ============================================================

export const ANNUAL_ISR_INCOME_LIMIT = 'income_tax.annual_calculation.income_limit';
/** What is compared with the 400,000 of art. 97 b). Its values are persisted: never rename them. */
export const ANNUAL_ISR_LIMIT_BASIS_POLICY = 'annual_isr_income_limit_basis';
export const ANNUAL_ISR_LIMIT_BASES = ['total_income', 'taxable_income'] as const;
type LimitBasis = (typeof ANNUAL_ISR_LIMIT_BASES)[number];

export const ANNUAL_ISR_EXCLUSIONS = [
  'started_after_january_1', 'left_before_december_1', 'income_over_limit', 'files_own_return',
  'not_wage_earner', 'separation_payments', 'year_incomplete', 'opening_figures_incomplete',
] as const;
export type AnnualIsrExclusion = (typeof ANNUAL_ISR_EXCLUSIONS)[number];

/** c_TipoPercepcion of the payments of LISR art. 95, whose annual tax has its own rule. */
const SEPARATION_KEYS = ['022', '023', '025'];
const NOT_WITHHELD: MinimumWageIsr['treatment'] = 'not_withheld';
const ZERO = new Decimal(0);
const cents = (d: Decimal): string => d.toFixed(2);

/** The tax of the art. 152 tariff on `income`, to the cent, half up. */
export function annualTariffTax(income: Decimal.Value, brackets: readonly TaxBracket[]): Decimal {
  const base = new Decimal(income);
  const row = [...brackets].reverse().find((b) => base.gte(b.bracket_low));
  if (!row) return ZERO;
  return base.minus(row.bracket_low).times(row.rate).plus(row.base_tax).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** Tax, less the subsidy caused and never below zero, less what was withheld. Positive is owed. */
export function annualIsr(
  year: { taxableIncome: Decimal.Value; subsidy: Decimal.Value; withheld: Decimal.Value },
  brackets: readonly TaxBracket[]
): { tax: string; afterSubsidy: string; difference: string } {
  const tax = annualTariffTax(year.taxableIncome, brackets);
  const afterSubsidy = Decimal.max(tax.minus(year.subsidy), ZERO);
  return { tax: cents(tax), afterSubsidy: cents(afterSubsidy), difference: cents(afterSubsidy.minus(year.withheld)) };
}

export interface AnnualIsrRow {
  employee_id: string;
  employee_number: string;
  name: string;
  status: 'calculated' | 'excluded';
  reasons: AnnualIsrExclusion[];
  /** The last pay date counted: the year is read up to it. */
  paid_through: string | null;
  total_income: string;
  taxable_income: string;
  /** Null for an excluded worker: art. 97 has no annual tax computed for them. */
  annual_tax: string | null;
  subsidy: string;
  withheld: string;
  /** Positive, owed; negative, in their favor; null for an excluded worker. */
  difference: string | null;
}

export interface AnnualIsrSheet {
  year: number;
  income_limit: string;
  limit_basis: LimitBasis;
  workers: AnnualIsrRow[];
  /** What the calculated workers owe, and what is in their favor, never netted. */
  total_charge: string;
  total_favor: string;
  findings: Array<{ code: string; text: KeyedText }>;
}

/**
 * The paychecks of a year, shared with the exempt pay of the year (MNE-001-944):
 * approved and paid runs whose pay date falls in it, of the Mexican workers of
 * the entity. $1 is the entity, $2 its tenant and $3 the year.
 */
export const PAYCHECKS_OF_YEAR_SQL = `paychecks p
         JOIN employees e ON e.id = p.employee_id AND e.entity_id = $1 AND e.tenant_id = $2 AND e.country_code = 'MX'
         JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = $2 AND pr.status IN ('approved', 'paid')
         JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = $2
        WHERE p.tenant_id = $2 AND pp.pay_date BETWEEN make_date($3, 1, 1) AND make_date($3, 12, 31)`;
/** The exempt part of an earning line `pe`; a line from before the parts were stored is exempt or taxed whole, as its flag says. */
export const EXEMPT_PART_SQL = 'COALESCE(pe.isr_exempt_amount, CASE WHEN pe.is_taxable_isr THEN 0 ELSE pe.amount END)';

export interface WorkerYear {
  employee_id: string;
  employee_number: string;
  name: string;
  hired: string;
  left: string | null;
  contract: string | null;
  regime: string | null;
  /** The first day of the earliest pay period paid in the year. */
  first_day: string | null;
  /** Whether a run here paid the worker before the year. */
  paid_before: boolean;
  last_pay: string | null;
  gross: string;
  exempt: string;
  leave: string;
  taxable: string;
  withheld: string;
  subsidy: string;
  separation: boolean;
  not_withheld: boolean;
  opening: Partial<Record<MxOpeningYtdBase, string>> | null;
}

/** One statement, bounded by the entity and its tenant: each worker with a paycheck or an opening figure in the year. */
export async function readYear(client: pg.PoolClient, { tenantId, entityId }: EntityScope, year: number): Promise<WorkerYear[]> {
  const { rows } = await client.query<WorkerYear>(
    `WITH checks AS (
       SELECT p.id, p.employee_id, pp.pay_date, pp.period_start, p.gross_earnings, COALESCE(p.taxable_wages_isr, 0) AS taxable,
              COALESCE(p.subsidio_empleo, 0) AS subsidy,
              GREATEST(COALESCE(p.isr_withheld, 0) - COALESCE(p.subsidio_empleo, 0), 0) AS withheld,
              COALESCE(p.calculation_details -> $6 ->> 'treatment' = $7, false) AS not_withheld
         FROM ${PAYCHECKS_OF_YEAR_SQL}
     ), paid AS (
       SELECT employee_id, MIN(period_start)::text AS first_day, MAX(pay_date)::text AS last_pay, SUM(gross_earnings) AS gross,
              SUM(taxable) AS taxable, SUM(subsidy) AS subsidy, SUM(withheld) AS withheld,
              bool_or(not_withheld) AS not_withheld
         FROM checks GROUP BY employee_id
     ), lines AS (
       SELECT c.employee_id, bool_or(pe.cfdi_clave_sat = ANY($4)) AS separation,
              SUM(${EXEMPT_PART_SQL}) AS exempt
         FROM checks c JOIN paycheck_earnings pe ON pe.paycheck_id = c.id GROUP BY c.employee_id
     ), leaves AS (
       SELECT c.employee_id, SUM(d.amount) AS amount
         FROM checks c JOIN paycheck_deductions d ON d.paycheck_id = c.id
        WHERE d.disability_type IS NOT NULL AND NOT d.is_employer_contribution GROUP BY c.employee_id
     ), opening AS (
       SELECT o.employee_id, jsonb_object_agg(o.base, o.wages::text) AS figures
         FROM (SELECT DISTINCT ON (oy.employee_id, oy.base) oy.employee_id, oy.base, oy.wages
                 FROM payroll_opening_ytd oy
                WHERE oy.entity_id = $1 AND oy.calendar_year = $3 AND oy.base = ANY($5)
                ORDER BY oy.employee_id, oy.base, oy.seq DESC) o
        GROUP BY o.employee_id
     )
     SELECT e.id AS employee_id, e.employee_number, concat_ws(' ', e.first_name, e.last_name, e.second_last_name) AS name,
            e.hire_date::text AS hired, e.termination_date::text AS left,
            e.tipo_contrato_sat AS contract, e.tipo_regimen_sat AS regime, paid.first_day, paid.last_pay,
            EXISTS (SELECT 1 FROM paychecks b
                      JOIN pay_runs br ON br.id = b.pay_run_id AND br.tenant_id = $2 AND br.status IN ('approved', 'paid')
                      JOIN pay_periods bp ON bp.id = br.pay_period_id AND bp.tenant_id = $2
                     WHERE b.employee_id = e.id AND b.tenant_id = $2 AND bp.pay_date < make_date($3, 1, 1)) AS paid_before,
            COALESCE(paid.gross, 0)::text AS gross, COALESCE(lines.exempt, 0)::text AS exempt,
            COALESCE(leaves.amount, 0)::text AS leave, COALESCE(paid.taxable, 0)::text AS taxable,
            COALESCE(paid.withheld, 0)::text AS withheld, COALESCE(paid.subsidy, 0)::text AS subsidy,
            COALESCE(lines.separation, false) AS separation, COALESCE(paid.not_withheld, false) AS not_withheld,
            opening.figures AS opening
       FROM employees e
       LEFT JOIN paid ON paid.employee_id = e.id
       LEFT JOIN lines ON lines.employee_id = e.id
       LEFT JOIN leaves ON leaves.employee_id = e.id
       LEFT JOIN opening ON opening.employee_id = e.id
      WHERE e.entity_id = $1 AND e.tenant_id = $2 AND e.country_code = 'MX'
        AND (paid.employee_id IS NOT NULL OR opening.employee_id IS NOT NULL)
      ORDER BY e.employee_number COLLATE "C"`,
    [entityId, tenantId, year, SEPARATION_KEYS, [...MX_OPENING_YTD_BASES], MINIMUM_WAGE_ISR_DETAIL, NOT_WITHHELD]
  );
  return rows;
}

/**
 * Who was here on 1 January, was not paid here before the year and has no period that reaches it
 * was paid somewhere else first: a payroll adopted midway, with no opening figure to say how much.
 */
export function paidElsewhereFirst(w: WorkerYear, year: number): boolean {
  return w.hired <= `${year}-01-01` && Object.keys(w.opening ?? {}).length === 0 && !w.paid_before
    && (w.first_day ?? '') > `${year}-01-01`;
}

/** The runs of the entity's Mexican payroll paid in the year that nobody approved yet: no reading of the year counts them. */
export async function runsNotApproved(client: pg.PoolClient, scope: EntityScope, year: number): Promise<number> {
  const { rows: [open] } = await client.query<{ runs: number }>(
    `SELECT COUNT(*)::int AS runs
       FROM pay_runs pr
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = $2
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.entity_id = $1 AND ps.country_code = 'MX'
      WHERE pr.tenant_id = $2 AND pr.status IN ('draft', 'calculating', 'calculated')
        AND pp.pay_date BETWEEN make_date($3, 1, 1) AND make_date($3, 12, 31)`,
    [scope.entityId, scope.tenantId, year]
  );
  return open.runs;
}

/** Who art. 97 leaves out, and whose year the system does not hold whole. Every reason that applies. */
function exclusionsOf(
  w: WorkerYear,
  year: number,
  incomeOverLimit: boolean,
  ownReturn: ReadonlySet<string>
): AnnualIsrExclusion[] {
  const opened = Object.keys(w.opening ?? {}).length;
  const startedLate = w.hired > `${year}-01-01`;
  const facts: Record<AnnualIsrExclusion, boolean> = {
    started_after_january_1: startedLate,
    left_before_december_1: w.left !== null && w.left < `${year}-12-01`,
    income_over_limit: incomeOverLimit,
    files_own_return: ownReturn.has(w.employee_number),
    not_wage_earner: !SUBORDINATE_CONTRACTS.test(w.contract ?? '01') || (w.regime ?? WAGES_REGIME) !== WAGES_REGIME,
    separation_payments: w.separation,
    year_incomplete: paidElsewhereFirst(w, year),
    opening_figures_incomplete: opened > 0 && opened < MX_OPENING_YTD_BASES.length,
  };
  return ANNUAL_ISR_EXCLUSIONS.filter((r) => facts[r]);
}

/** Reads `annual_isr_income_limit_basis`. A value it does not know is refused, never taken as the default. */
async function readLimitBasis({ tenantId, entityId }: EntityScope, client: pg.PoolClient): Promise<LimitBasis> {
  const { value } = await getPolicy({ tenantId, entityId }, ANNUAL_ISR_LIMIT_BASIS_POLICY, client);
  const known = ANNUAL_ISR_LIMIT_BASES.find((b) => b === value);
  if (known) return known;
  throw new AccountingError('POLICY_VALUE_UNKNOWN', {
    key: 'error.POLICY_VALUE_UNKNOWN.payroll_reader',
    params: { policy: ANNUAL_ISR_LIMIT_BASIS_POLICY, value, known: ANNUAL_ISR_LIMIT_BASES.join(', ') },
  });
}

/**
 * The sheet of `year`, one row per worker with a paycheck or an opening figure
 * in it. `ownReturn` are the employee numbers of who told the employer in
 * writing that they file their own return, and `employee` narrows the sheet to
 * one worker; a number not in the sheet is refused.
 */
export async function readAnnualIsr(
  scope: EntityScope,
  input: { year: number; employee?: string; ownReturn?: ReadonlySet<string> }
): Promise<AnnualIsrSheet> {
  const { year, employee } = input;
  const ownReturn = input.ownReturn ?? new Set<string>();
  const lastDay = `${year}-12-31`;
  const brackets = await getBrackets('MX', 'isr', lastDay, null, 'annual');
  if (brackets.length === 0) throw new ValidationError({ key: 'error.VALIDATION_ERROR.isr.annual.no_tariff', params: { year } });
  // One snapshot: a run approved between the two readings would be neither counted nor named.
  return inReadOnlySnapshot(scope.tenantId, async (client) => {
    const limit = new Decimal((await legalParameterAt('MX', ANNUAL_ISR_INCOME_LIMIT, lastDay, client)).value);
    const basis = await readLimitBasis(scope, client);

    const all = await readYear(client, scope, year);
    const known = new Set(all.map((w) => w.employee_number));
    const unknown = [...ownReturn, ...(employee === undefined ? [] : [employee])].filter((n) => !known.has(n));
    if (unknown.length > 0) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.isr.annual.unknown_worker', params: { workers: unknown.join(', '), year } });
    }

    let charge = ZERO;
    let favor = ZERO;
    let spared = 0;
    let withoutDecember = 0;
    const workers = all.filter((w) => employee === undefined || w.employee_number === employee).map((w): AnnualIsrRow => {
      const opened = (base: MxOpeningYtdBase): Decimal => new Decimal(w.opening?.[base] ?? 0);
      const earned = new Decimal(w.gross).minus(w.leave);
      const income = {
        total_income: earned.plus(opened('isr_total_income')),
        taxable_income: earned.minus(w.exempt).plus(opened('isr_taxable_income')),
      };
      const taxable = new Decimal(w.taxable).plus(opened('isr_taxable_income'));
      const subsidy = new Decimal(w.subsidy).plus(opened('employment_subsidy'));
      const withheld = new Decimal(w.withheld).plus(opened('isr_withheld'));
      const reasons = exclusionsOf(w, year, income[basis].gt(limit), ownReturn);
      const result = reasons.length === 0 ? annualIsr({ taxableIncome: taxable, subsidy, withheld }, brackets) : null;
      if (result) {
        const difference = new Decimal(result.difference);
        if (difference.isPositive()) charge = charge.plus(difference);
        else favor = favor.minus(difference);
        if (w.not_withheld && difference.gt(0)) spared += 1;
        if ((w.last_pay ?? '') < `${year}-12-01`) withoutDecember += 1;
      }
      return {
        employee_id: w.employee_id, employee_number: w.employee_number, name: w.name,
        status: result ? 'calculated' : 'excluded', reasons, paid_through: w.last_pay,
        total_income: cents(income.total_income), taxable_income: cents(taxable),
        annual_tax: result?.tax ?? null, subsidy: cents(subsidy), withheld: cents(withheld), difference: result?.difference ?? null,
      };
    });

    const runs = await runsNotApproved(client, scope, year);
    const findings: AnnualIsrSheet['findings'] = [];
    if (runs > 0) findings.push({ code: 'RUNS-NOT-APPROVED', text: { key: 'isr.annual.finding.runs_not_approved', params: { runs, year } } });
    if (withoutDecember > 0) {
      findings.push({ code: 'DECEMBER-NOT-PAID', text: { key: 'isr.annual.finding.december_not_paid', params: { workers: withoutDecember, year } } });
    }
    if (spared > 0) findings.push({ code: 'MINIMUM-WAGE-CHARGE', text: { key: 'isr.annual.finding.minimum_wage_charge', params: { workers: spared } } });

    return {
      year, income_limit: cents(limit), limit_basis: basis, workers,
      total_charge: cents(charge), total_favor: cents(favor), findings,
    };
  });
}
