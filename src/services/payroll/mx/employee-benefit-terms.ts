import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { exigirPisoLegal } from '../../policy/policy-service.js';
import { ValidationError } from '../../../utils/errors.js';
import type { TranslationKey } from '../../../i18n/index.js';
import { withEmployeeExtraVacationDays, type VacationDaysSchedule } from './finiquito-math.js';

// ============================================================
// A WORKER'S OWN BENEFIT TERMS — setting `employee_benefit_terms`
// (decision review #1502, migration 394)
//
// LFT art. 87 sets fifteen days of year-end bonus as a minimum, art. 80 a
// vacation premium of no less than 25 %, and art. 25 fr. IX lets the written
// contract carry other conditions of work, vacation among them, that worker
// and employer agree (the Spanish text is quoted in migration 394). The panel
// answers the bonus days and the premium per entity; a worker whose contract
// grants more is declared here, dated:
//
//   inherit_entity     (the default, and a worker with no row) the entity's answers
//   employee_override  the worker's bonus days, premium and extra vacation
//                      days; a figure not given is the entity's
//
// Who answers it: the entity's administrator (settings:manage), as every
// answer the norm leaves to the entity (ADR-0006, amendment of 15 Dec 2026).
// The settlement and the monthly accrual read the row in force on the date of their fact and
// check the figure they use against the legal floor in force on that date
// (`exigirPisoLegal`); the writer checks it on the row's own date, so an
// override below the floor is never filed.
//
// INSERT only, with its audit row: a change is a new row from its date, and
// the accruals already posted keep the row that explains them.
// ============================================================

export const EMPLOYEE_BENEFIT_TERMS = ['inherit_entity', 'employee_override'] as const;
export type EmployeeBenefitTerms = (typeof EMPLOYEE_BENEFIT_TERMS)[number];

export interface BenefitTermsInput {
  terms: string;
  effectiveFrom: string;
  yearEndBonusDays?: string | number;
  vacationPremium?: string | number;
  extraVacationDays?: string | number;
  source: string;
}

export interface ParsedBenefitTerms {
  terms: EmployeeBenefitTerms;
  effective_from: string;
  aguinaldo_days: number | null;
  /** A fraction, as the panel's premium key: '0.3000' is 30 %. */
  vacation_premium_rate: string | null;
  extra_vacation_days: number | null;
  source: string;
}

type Refusal = TranslationKey extends infer K
  ? K extends `error.VALIDATION_ERROR.payroll.benefit_terms.${infer R}` ? R : never
  : never;

export const invalidBenefitTerms = (key: Refusal, params: Record<string, string>, field: string): ValidationError =>
  new ValidationError({ key: `error.VALIDATION_ERROR.payroll.benefit_terms.${key}`, params }, field);

const wholeDays = (raw: string | number, field: string): number => {
  const text = String(raw).trim();
  if (!/^\d{1,3}$/.test(text)) throw invalidBenefitTerms('days_invalid', { field, value: text }, field);
  return Number(text);
};

/** What `employee benefit-terms set` accepts, refused by key before anything is read or written. */
export function parseBenefitTermsInput(input: BenefitTermsInput): ParsedBenefitTerms {
  const terms = input.terms.trim() as EmployeeBenefitTerms;
  if (!EMPLOYEE_BENEFIT_TERMS.includes(terms)) {
    throw invalidBenefitTerms('terms_invalid', { value: input.terms, known: EMPLOYEE_BENEFIT_TERMS.join(' | ') }, 'terms');
  }
  const date = input.effectiveFrom.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw invalidBenefitTerms('date_invalid', { value: date }, 'effective_from');
  }
  const source = input.source.trim();
  if (source === '') throw invalidBenefitTerms('source_missing', {}, 'source');

  const given = [input.yearEndBonusDays, input.vacationPremium, input.extraVacationDays].some((v) => v !== undefined);
  if (terms === 'inherit_entity') {
    if (given) throw invalidBenefitTerms('inherit_takes_no_figure', {}, 'terms');
    return { terms, effective_from: date, aguinaldo_days: null, vacation_premium_rate: null, extra_vacation_days: null, source };
  }
  if (!given) throw invalidBenefitTerms('override_needs_a_figure', {}, 'terms');

  let rate: string | null = null;
  if (input.vacationPremium !== undefined) {
    // A FRACTION, as the panel's: 0.30 is 30 %. The 1 (100 %) ceiling is the
    // panel's too, there to catch «30» typed for «30 %».
    const text = String(input.vacationPremium).trim();
    if (!/^\d(\.\d{1,4})?$/.test(text) || new Decimal(text).greaterThan(1)) {
      throw invalidBenefitTerms('premium_invalid', { value: text }, 'vacation_premium');
    }
    rate = new Decimal(text).toFixed(4);
  }
  return {
    terms,
    effective_from: date,
    aguinaldo_days: input.yearEndBonusDays === undefined ? null : wholeDays(input.yearEndBonusDays, 'aguinaldo_days'),
    vacation_premium_rate: rate,
    extra_vacation_days:
      input.extraVacationDays === undefined ? null : wholeDays(input.extraVacationDays, 'extra_vacation_days'),
    source,
  };
}

/**
 * THE FLOOR OF THE LAW ON A WORKER'S FIGURE, on the date given: the same check
 * the panel's answers go through (`exigirPisoLegal`, legal_parameters
 * the minimum days and the minimum premium rate). Extra vacation
 * days go on top of a schedule already floored by LFT art. 76, so they have
 * no floor of their own.
 */
export async function requireLegalFloor(
  figures: Pick<ParsedBenefitTerms, 'aguinaldo_days' | 'vacation_premium_rate'>,
  onDate: string
): Promise<void> {
  if (figures.aguinaldo_days !== null) {
    await exigirPisoLegal('dias_aguinaldo', String(figures.aguinaldo_days), onDate);
  }
  if (figures.vacation_premium_rate !== null) {
    await exigirPisoLegal('prima_vacacional_pct', figures.vacation_premium_rate, onDate);
  }
}

/** The row in force for each worker on a date, as the readers take it. */
export interface BenefitTermsInForce {
  id: string;
  employee_id: string;
  effective_from: string;
  terms: EmployeeBenefitTerms;
  aguinaldo_days: number | null;
  vacation_premium_rate: string | null;
  extra_vacation_days: number | null;
  source: string;
}

/**
 * THE ROW IN FORCE ON A DATE, per worker of the entity: the latest
 * effective_from on or before it, the highest seq among equal dates. One
 * query for the whole roll (the accrual) or one worker (the settlement).
 * Tenant and entity inside the SQL; a worker with no row is absent, which
 * means `inherit_entity`.
 */
export async function benefitTermsInForce(
  scope: { tenantId: string; entityId: string },
  onDate: string,
  employeeIds?: readonly string[]
): Promise<Map<string, BenefitTermsInForce>> {
  const { rows } = await query<BenefitTermsInForce>(
    `SELECT DISTINCT ON (bt.employee_id)
            bt.id, bt.employee_id, to_char(bt.effective_from, 'YYYY-MM-DD') AS effective_from, bt.terms,
            bt.aguinaldo_days, bt.vacation_premium_rate::text AS vacation_premium_rate, bt.extra_vacation_days, bt.source
       FROM employee_benefit_terms bt
       JOIN employees e ON e.id = bt.employee_id AND e.entity_id = bt.entity_id AND e.tenant_id = $1
      WHERE bt.entity_id = $2 AND bt.effective_from <= $3::date
        AND ($4::uuid[] IS NULL OR bt.employee_id = ANY($4::uuid[]))
      ORDER BY bt.employee_id, bt.effective_from DESC, bt.seq DESC`,
    [scope.tenantId, scope.entityId, onDate, employeeIds ? [...employeeIds] : null]
  );
  return new Map(rows.map((r) => [r.employee_id, r]));
}

/** The entity's answers, already read and floored where the reader reads them. */
export interface EntityBenefitFigures {
  aguinaldo_days: number;
  vacation_premium_rate: string;
  vacation_days_schedule: VacationDaysSchedule;
}

/** The figures a calculation uses for one worker, and where they come from. */
export interface ResolvedBenefitTerms {
  terms: EmployeeBenefitTerms;
  /** The row in force; null when the worker has none (inherits by default). */
  terms_id: string | null;
  effective_from: string | null;
  source: string | null;
  aguinaldo_days: number;
  vacation_premium_rate: string;
  extra_vacation_days: number;
  vacation_days_schedule: VacationDaysSchedule;
}

/**
 * THE RESOLVED FIGURE, FLOORED. A figure the override gives is checked
 * against the legal floor in force on the date of the fact; one it leaves to
 * the entity was checked where the entity's answer was read. A row filed
 * below the floor another way is refused here, never paid.
 */
export async function resolveBenefitTerms(
  entity: EntityBenefitFigures,
  row: BenefitTermsInForce | undefined,
  onDate: string
): Promise<ResolvedBenefitTerms> {
  if (!row || row.terms === 'inherit_entity') {
    return {
      terms: 'inherit_entity',
      terms_id: row?.id ?? null,
      effective_from: row?.effective_from ?? null,
      source: row?.source ?? null,
      aguinaldo_days: entity.aguinaldo_days,
      vacation_premium_rate: entity.vacation_premium_rate,
      extra_vacation_days: 0,
      vacation_days_schedule: entity.vacation_days_schedule,
    };
  }
  const rate = row.vacation_premium_rate === null ? null : new Decimal(row.vacation_premium_rate).toFixed(4);
  await requireLegalFloor({ aguinaldo_days: row.aguinaldo_days, vacation_premium_rate: rate }, onDate);
  const extra = row.extra_vacation_days ?? 0;
  return {
    terms: 'employee_override',
    terms_id: row.id,
    effective_from: row.effective_from,
    source: row.source,
    aguinaldo_days: row.aguinaldo_days ?? entity.aguinaldo_days,
    vacation_premium_rate: rate ?? entity.vacation_premium_rate,
    extra_vacation_days: extra,
    vacation_days_schedule: withEmployeeExtraVacationDays(entity.vacation_days_schedule, extra),
  };
}
