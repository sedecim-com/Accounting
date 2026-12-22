import { v4 as uuidv4 } from 'uuid';
import { query } from '../../../../database/connection.js';
import type { EntityScope } from '../../../../database/scope.js';
import { NotFoundError, ValidationError } from '../../../../utils/errors.js';

// ============================================================
// USA Benefits — 401k, HSA, FSA, Section 125 cafeteria plans
// Handles employee elections + employer match/contributions.
// Annual limits (IRS 2026): 401(k) $23,500 + catch-up $7,500 (50+),
// HSA $4,300 self / $8,550 family, FSA $3,200, DCFSA $5,000.
// ============================================================

export type BenefitPlanType = '401k' | 'roth_401k' | 'hsa' | 'fsa' | 'dcfsa' | 'health_insurance' | 'dental' | 'vision';

export interface BenefitPlanInput {
  tenant_id: string;
  entity_id: string;
  plan_type: BenefitPlanType;
  plan_name: string;
  is_pre_tax: boolean;
  employer_match_formula?: {
    type: 'percentage_of_contribution' | 'percentage_of_salary' | 'fixed';
    match_rate?: number;       // e.g. 1.0 = 100% match
    max_salary_pct?: number;   // e.g. 0.06 = match up to 6% of salary
    fixed_amount?: number;
  };
  annual_limit?: number;
}

export interface EmployeeElectionInput {
  employee_id: string;
  benefit_plan_id: string;
  election_type: 'percentage' | 'fixed_amount';
  election_value: number;
  effective_date: string;
}

export interface BenefitDeductionResult {
  deduction_type: BenefitPlanType;
  is_pre_tax: boolean;
  employee_amount: number;
  employer_match: number;
  benefit_plan_id: string;
  limited_by: 'annual_cap' | 'match_cap' | null;
}

export async function createBenefitPlan(input: BenefitPlanInput): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO benefits_plans (id, tenant_id, entity_id, plan_type, name,
       is_pre_tax, employer_match_formula, contribution_limit_annual)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [id, input.tenant_id, input.entity_id, input.plan_type, input.plan_name,
     input.is_pre_tax, JSON.stringify(input.employer_match_formula || null), input.annual_limit || null]
  );
  return id;
}

/**
 * Creates or OVERWRITES an employee's election — type, value, date — and
 * reactivates it. The table keeps no history, so the previous value is gone.
 *
 * TEN-11 (#235), measured against Postgres: with a session granted only
 * company A, all three crossings answered 201 — the sibling's employee with an
 * own plan, the sibling's employee with its own plan (reactivating and
 * rewriting a deactivated election), and an OWN employee with the sibling's
 * plan. It was an INSERT … ON CONFLICT with no WHERE at all, and a
 * non-existent employee answered 500 (the foreign key) while a foreign one
 * answered 201: an oracle.
 *
 * There are TWO keys to scope, not one. The boundary lives inside the same
 * statement that writes: the row is built from a SELECT that ties the employee
 * to the session's entity and the plan to the EMPLOYEE's entity, so no
 * combination crossing either key produces a row. Zero rows is a 404,
 * indistinguishable from an id that does not exist. `RETURNING id` also fixes
 * a smaller lie: it used to answer with a fresh uuid even when it updated.
 */
export async function electBenefit(scope: EntityScope, input: EmployeeElectionInput): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO employee_benefit_elections
       (id, employee_id, benefit_plan_id, employee_contribution_type,
        employee_contribution_value, effective_date, is_active)
     SELECT $1, e.id, bp.id, $4, $5, $6, true
       FROM employees e
       JOIN benefits_plans bp ON bp.id = $3 AND bp.entity_id = e.entity_id
      WHERE e.id = $2 AND e.entity_id = $7
     ON CONFLICT (employee_id, benefit_plan_id)
     DO UPDATE SET employee_contribution_type = EXCLUDED.employee_contribution_type,
                   employee_contribution_value = EXCLUDED.employee_contribution_value,
                   effective_date = EXCLUDED.effective_date,
                   is_active = true
     RETURNING id`,
    [uuidv4(), input.employee_id, input.benefit_plan_id, input.election_type, input.election_value,
     input.effective_date, scope.entityId]
  );
  if (r.rows.length === 0) throw new NotFoundError('Employee', input.employee_id);
  return r.rows[0].id;
}

/**
 * Compute per-paycheck benefit deductions for an employee.
 * Returns list of deductions to feed into paycheck-service.
 */
export async function calculateBenefitsForPaycheck(
  employeeId: string,
  grossEarnings: number,
  taxYear: number,
  ytdBenefits: Record<string, number> = {}
): Promise<BenefitDeductionResult[]> {
  const elections = await query<{
    election_id: string;
    benefit_plan_id: string;
    election_type: 'percentage' | 'fixed_amount';
    election_value: string;
    plan_type: BenefitPlanType;
    is_pre_tax: boolean;
    employer_match_formula: Record<string, unknown> | null;
    annual_limit: string | null;
  }>(
    // Las columnas reales son employee_contribution_* , contribution_limit_annual
    // e is_active; se les pone alias para no propagar el cambio al cálculo.
    `SELECT ebe.id AS election_id, ebe.benefit_plan_id,
            ebe.employee_contribution_type AS election_type,
            ebe.employee_contribution_value AS election_value,
            bp.plan_type, bp.is_pre_tax, bp.employer_match_formula,
            bp.contribution_limit_annual AS annual_limit
     FROM employee_benefit_elections ebe
     JOIN benefits_plans bp ON bp.id = ebe.benefit_plan_id
     WHERE ebe.employee_id = $1 AND ebe.is_active = true`,
    [employeeId]
  );

  const results: BenefitDeductionResult[] = [];

  for (const e of elections.rows) {
    let eeAmount = e.election_type === 'percentage'
      ? grossEarnings * (parseFloat(e.election_value) / 100)
      : parseFloat(e.election_value);

    // Apply annual cap
    let limitedBy: BenefitDeductionResult['limited_by'] = null;
    const annualLimit = e.annual_limit ? parseFloat(e.annual_limit) : Infinity;
    const ytd = ytdBenefits[e.plan_type] || 0;
    if (ytd + eeAmount > annualLimit) {
      eeAmount = Math.max(0, annualLimit - ytd);
      limitedBy = 'annual_cap';
    }

    // Employer match
    let employerMatch = 0;
    const formula = e.employer_match_formula as {
      type?: string; match_rate?: number; max_salary_pct?: number; fixed_amount?: number;
    } | null;
    if (formula && formula.type) {
      if (formula.type === 'percentage_of_contribution') {
        const rate = formula.match_rate || 0;
        const cap = formula.max_salary_pct ? grossEarnings * formula.max_salary_pct : Infinity;
        employerMatch = Math.min(eeAmount * rate, cap);
        if (employerMatch === cap && cap < eeAmount * rate) limitedBy = 'match_cap';
      } else if (formula.type === 'percentage_of_salary') {
        employerMatch = grossEarnings * (formula.match_rate || 0);
      } else if (formula.type === 'fixed') {
        employerMatch = formula.fixed_amount || 0;
      }
    }

    results.push({
      deduction_type: e.plan_type,
      is_pre_tax: e.is_pre_tax,
      employee_amount: Math.round(eeAmount * 100) / 100,
      employer_match: Math.round(employerMatch * 100) / 100,
      benefit_plan_id: e.benefit_plan_id,
      limited_by: limitedBy,
    });
  }

  return results;
}

export async function listBenefitPlans(entityId: string): Promise<Record<string, unknown>[]> {
  const result = await query(
    `SELECT * FROM benefits_plans WHERE entity_id = $1 ORDER BY plan_type, name`,
    [entityId]
  );
  return result.rows;
}

/** An id that is not a uuid is «not found», not a 22P02 from Postgres. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The active elections of one employee of the scope's entity.
 *
 * SECURITY: the tenant and the entity go inside the SQL (MNE-001-640,
 * invariant 4 of AGENTS.md). The employee is read first, in its scope, so an
 * employee of another entity answers 404 like one that does not exist, and an
 * empty list only ever means an own employee with no election. The elections
 * are then read with the same scope and with the plan of the employee's
 * entity, the two keys `electBenefit` ties as well.
 */
export async function listEmployeeElections(scope: EntityScope, employeeId: string): Promise<Record<string, unknown>[]> {
  if (!UUID_RE.test(employeeId)) throw new NotFoundError('Employee', employeeId);
  const employee = await query(
    `SELECT id FROM employees WHERE id = $1 AND tenant_id = $2 AND entity_id = $3`,
    [employeeId, scope.tenantId, scope.entityId]
  );
  if (employee.rows.length === 0) throw new NotFoundError('Employee', employeeId);
  const result = await query(
    // benefits_plans.name (no plan_name) y employee_benefit_elections.is_active
    // (no status): dos columnas inventadas que el contrato de esquema no veía
    // porque su alcance excluía las consultas con alias y JOIN.
    `SELECT ebe.*, bp.name AS plan_name, bp.plan_type, bp.is_pre_tax
     FROM employee_benefit_elections ebe
     JOIN employees e ON e.id = ebe.employee_id AND e.tenant_id = $2 AND e.entity_id = $3
     JOIN benefits_plans bp ON bp.id = ebe.benefit_plan_id AND bp.tenant_id = $2 AND bp.entity_id = $3
     WHERE ebe.employee_id = $1 AND ebe.tenant_id = $2 AND ebe.is_active`,
    [employeeId, scope.tenantId, scope.entityId]
  );
  return result.rows;
}

export function validateContribution(planType: BenefitPlanType, amount: number, ytd: number, year: number): void {
  const limits2026: Partial<Record<BenefitPlanType, number>> = {
    '401k': 23500, 'roth_401k': 23500, 'hsa': 4300, 'fsa': 3200, 'dcfsa': 5000,
  };
  const limit = limits2026[planType];
  if (limit && (ytd + amount) > limit) {
    throw new ValidationError(`Contribution exceeds IRS ${year} limit for ${planType}: $${limit}`);
  }
}
