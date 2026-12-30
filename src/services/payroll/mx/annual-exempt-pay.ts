import Decimal from 'decimal.js';
import type pg from 'pg';
import { inReadOnlySnapshot } from '../../../database/read-only-snapshot.js';
import type { EntityScope } from '../../../database/scope.js';
import type { TranslationKey } from '../../../i18n/index.js';
import { NotFoundError, ValidationError, type KeyedText } from '../../../utils/errors.js';
import { keepsMexicanBooks } from '../../jurisdiction/jurisdiction.js';
import { MX_OPENING_YTD_BASES, type MxOpeningYtdBase } from '../usa/opening-ytd.js';
import { EXEMPT_PART_SQL, paidElsewhereFirst, runsNotApproved } from './annual-isr.js';
import { PERCEPTION_KEY_BY_EARNING_TYPE } from './cfdi-nomina-generator.js';

// ============================================================
// THE EXEMPT PAY OF THE YEAR AND ITS NON-DEDUCTIBLE PART — MNE-001-944 (#1422)
//
// A READING: nothing is written. Pay that is exempt income for the worker is
// not deductible for the company up to 0.53 of it, or 0.47 when the benefits
// did not go down from one year to the next (LISR art. 28 fr. XXX). RMF rule
// 3.3.1.29 says how that is told: benefits over pay plus benefits, this year
// against the year before; lower, 0.53. Both quotients are CUT at the fourth
// decimal before they are compared (CFF art. 17-A, last paragraph). The texts
// are quoted in the corpus: payroll.md, «Exempt pay of the year».
//
//   · pay for the work itself (keys 001, 019 and 028) is not a benefit; every
//     other key is, taxed and exempt alike (minute of the SAT, 2019).
//   · pay assimilated to wages (046) is out of both sides, and travel expenses
//     (050) have a deduction rule of their own (LISR art. 28 fr. V).
//   · exempt PTU (003) counts in the quotient and NOT in the non-deductible
//     amount: PTU is no deduction at all (art. 28 fr. XXVI), and art. 9 fr. I
//     already takes it off the profit.
//
// WHOSE PAY IT IS: the deduction is of the company that paid, so a paycheck is
// of the entity of its run (run, period, schedule), whose books hold it, and an
// opening figure of the entity it was recorded in. Where the worker is assigned
// TODAY decides neither: moving one to a sister company would move the pay of
// closed years with them. A paycheck of a worker who is now in another company
// stays here and is named.
//
// WHICH LAW IT IS UNDER is a fact of the paycheck too, never of the country the
// worker is registered in today: PAYCHECK_COUNTRY_SQL reads it from what the
// calculation left on it and from the calendar of its run.
//
// When a quotient cannot be known the factor is 0.53, the one that needs no
// comparison, and the sheet says which year and why.
// ============================================================

/** LISR art. 28 fr. XXX. The law writes both numbers; they are not a rate that is published by period. */
export const EXEMPT_PAY_FACTORS = { reduced: '0.53', kept: '0.47' } as const;

export const EXEMPT_PAY_TREATMENTS = ['pay', 'benefit', 'profit_sharing', 'travel_expenses', 'assimilated', 'no_key'] as const;
export type ExemptPayTreatment = (typeof EXEMPT_PAY_TREATMENTS)[number];

const TREATMENT_BY_KEY: Readonly<Record<string, ExemptPayTreatment>> = {
  '001': 'pay', '019': 'pay', '028': 'pay', '003': 'profit_sharing', '046': 'assimilated', '050': 'travel_expenses',
};
/** What enters the quotient, and what the factor is applied to. */
const IN_QUOTIENT: ReadonlySet<ExemptPayTreatment> = new Set(['pay', 'benefit', 'profit_sharing']);
const UNDER_THE_FACTOR: ReadonlySet<ExemptPayTreatment> = new Set(['pay', 'benefit', 'no_key']);

const ZERO = new Decimal(0);
const cents = (d: Decimal): string => d.toFixed(2);

/** The SAT key of a line: the one its earning type has, or the one stored on it. */
function keyOf(earningType: string, stored: string): string | null {
  const known = Object.hasOwn(PERCEPTION_KEY_BY_EARNING_TYPE, earningType) ? PERCEPTION_KEY_BY_EARNING_TYPE[earningType].key : stored;
  return known === '' ? null : known;
}

export function treatmentOf(key: string | null): ExemptPayTreatment {
  if (key === null) return 'no_key';
  return Object.hasOwn(TREATMENT_BY_KEY, key) ? TREATMENT_BY_KEY[key] : 'benefit';
}

/** Benefits over pay plus benefits, cut at the fourth decimal. Null when nothing was paid. */
export function benefitQuotient(benefits: Decimal.Value, payAndBenefits: Decimal.Value): string | null {
  const total = new Decimal(payAndBenefits);
  return total.gt(0) ? new Decimal(benefits).div(total).toDecimalPlaces(4, Decimal.ROUND_DOWN).toFixed(4) : null;
}

/** 0.53 when the quotient went down or one of the two is not known; 0.47 when it did not go down. */
export function exemptPayFactor(quotient: string | null, previous: string | null): string {
  return quotient !== null && previous !== null && new Decimal(quotient).gte(previous) ? EXEMPT_PAY_FACTORS.kept : EXEMPT_PAY_FACTORS.reduced;
}

export interface ExemptPayLine {
  earning_type: string;
  key: string | null;
  treatment: ExemptPayTreatment;
  paid: string;
  exempt: string;
  /** The exempt part the factor is applied to. */
  counted: string;
}

export interface AnnualExemptPay {
  year: number;
  /** Whether the system has any pay of the year: a paycheck or an opening figure. */
  has_pay: boolean;
  lines: ExemptPayLine[];
  /** Total less taxable of the opening figures of the year, whose type nobody recorded. Null when there are none. */
  opening: { paid: string; exempt: string } | null;
  exempt: string;
  counted: string;
  /** Null when it cannot be known; the findings say why. */
  quotient: string | null;
  previous_quotient: string | null;
  factor: string;
  non_deductible: string;
  findings: Array<{ code: string; text: KeyedText }>;
}

interface YearOfPay {
  lines: ExemptPayLine[];
  opening: { paid: string; exempt: string } | null;
  hasPay: boolean;
  quotient: string | null;
  findings: AnnualExemptPay['findings'];
}

/**
 * The country whose payroll law calculated the paycheck `p` of the calendar
 * `ps`: MX, 'other', or 'unknown' when what it keeps says both. The payroll
 * leaves in every paycheck it calculates the key of its income tax (`isr` in
 * Mexico, `fit` in the United States), zero included, and its tax lines with
 * their jurisdiction. That rules over the country of the calendar, which no
 * calculation looks at; one that says nothing was not calculated here, and its
 * calendar is all there is. A paycheck of another country in a Mexican calendar
 * is 'unknown', not 'other': the Mexican payroll paid it, so it is named.
 */
const PAYCHECK_COUNTRY_SQL = `(
           SELECT CASE WHEN other AND (mexican OR ps.country_code = 'MX') THEN 'unknown'
                       WHEN mexican OR (NOT other AND ps.country_code = 'MX') THEN 'MX' ELSE 'other' END
             FROM (SELECT COALESCE(p.calculation_details ? 'isr', false) OR COALESCE(bool_or(pt.jurisdiction LIKE 'MX%'), false) AS mexican,
                          COALESCE(p.calculation_details ? 'fit', false) OR COALESCE(bool_or(pt.jurisdiction LIKE 'US%'), false) AS other
                     FROM paycheck_taxes pt WHERE pt.paycheck_id = p.id) said)`;

/**
 * The paychecks of the year of the EMPLOYER $1, of the tenant $2 and the year $3:
 * those of its approved and paid runs whose pay date falls in the year.
 */
const PAYCHECKS_OF_EMPLOYER_SQL = `paychecks p
         JOIN employees e ON e.id = p.employee_id AND e.tenant_id = $2
         JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = $2 AND pr.status IN ('approved', 'paid')
         JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = $2
         JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.tenant_id = $2 AND ps.entity_id = $1
        WHERE p.tenant_id = $2 AND pp.pay_date BETWEEN make_date($3, 1, 1) AND make_date($3, 12, 31)`;

interface PaidWorker {
  hired: string;
  /** The first day of the earliest pay period paid here in the year. */
  first_day: string | null;
  /** Whether the system knows who paid the worker before that: an earlier paycheck, or opening figures of the year in another company. */
  paid_before: boolean;
  last_pay: string | null;
  leave: string;
  opening: Partial<Record<MxOpeningYtdBase, string>> | null;
  /** Paid here in the year, and assigned to another company of the tenant today. */
  moved: boolean;
}

/** Each worker this entity paid in the year, or whose opening figures of the year were recorded in it. */
async function readPaidWorkers(client: pg.PoolClient, { tenantId, entityId }: EntityScope, year: number): Promise<PaidWorker[]> {
  const { rows } = await client.query<PaidWorker>(
    `WITH checks AS (
       SELECT p.id, p.employee_id, pp.pay_date, pp.period_start FROM ${PAYCHECKS_OF_EMPLOYER_SQL} AND ${PAYCHECK_COUNTRY_SQL} = 'MX'
     ), paid AS (
       SELECT employee_id, MIN(period_start)::text AS first_day, MIN(pay_date) AS first_pay, MAX(pay_date)::text AS last_pay
         FROM checks GROUP BY employee_id
     ), leaves AS (
       SELECT c.employee_id, SUM(d.amount) AS amount
         FROM checks c JOIN paycheck_deductions d ON d.paycheck_id = c.id
        WHERE d.disability_type IS NOT NULL AND NOT d.is_employer_contribution GROUP BY c.employee_id
     ), figures AS (
       SELECT DISTINCT ON (oy.entity_id, oy.employee_id, oy.base) oy.entity_id, oy.employee_id, oy.base, oy.wages
         FROM payroll_opening_ytd oy
         JOIN legal_entities le ON le.id = oy.entity_id AND le.tenant_id = $2
        WHERE oy.calendar_year = $3 AND oy.base = ANY($4)
        ORDER BY oy.entity_id, oy.employee_id, oy.base, oy.seq DESC
     ), opening AS (
       SELECT employee_id, jsonb_object_agg(base, wages::text) AS figures FROM figures WHERE entity_id = $1 GROUP BY employee_id
     )
     SELECT e.hire_date::text AS hired, paid.first_day, paid.last_pay, COALESCE(leaves.amount, 0)::text AS leave, opening.figures AS opening,
            paid.employee_id IS NOT NULL AND e.entity_id <> $1 AS moved,
            EXISTS (SELECT 1 FROM paychecks b
                      JOIN pay_runs br ON br.id = b.pay_run_id AND br.tenant_id = $2 AND br.status IN ('approved', 'paid')
                      JOIN pay_periods bp ON bp.id = br.pay_period_id AND bp.tenant_id = $2
                     WHERE b.employee_id = e.id AND b.tenant_id = $2 AND bp.pay_date < paid.first_pay)
              OR EXISTS (SELECT 1 FROM figures o WHERE o.employee_id = e.id AND o.entity_id <> $1) AS paid_before
       FROM employees e
       LEFT JOIN paid ON paid.employee_id = e.id
       LEFT JOIN leaves ON leaves.employee_id = e.id
       LEFT JOIN opening ON opening.employee_id = e.id
      WHERE e.tenant_id = $2 AND (paid.employee_id IS NOT NULL OR opening.employee_id IS NOT NULL)`,
    [entityId, tenantId, year, [...MX_OPENING_YTD_BASES]]
  );
  return rows;
}

/** Workers with a paycheck of the year that says Mexico and another country: which law that pay was under is not known. */
async function workersOfAnotherCountry(client: pg.PoolClient, scope: EntityScope, year: number): Promise<number> {
  const { rows: [found] } = await client.query<{ workers: number }>(
    `SELECT COUNT(DISTINCT p.employee_id)::int AS workers FROM ${PAYCHECKS_OF_EMPLOYER_SQL} AND ${PAYCHECK_COUNTRY_SQL} = 'unknown'`,
    [scope.entityId, scope.tenantId, year]
  );
  return found.workers;
}

/** The opening figures of the year, and the workers whose figures do not say how much was exempt. */
function openingOf(workers: readonly PaidWorker[]): { workers: number; unknown: number; paid: Decimal; exempt: Decimal } {
  const sum = { workers: 0, unknown: 0, paid: ZERO, exempt: ZERO };
  for (const { opening } of workers) {
    if (opening === null) continue;
    sum.workers += 1;
    const { isr_total_income: total, isr_taxable_income: taxable } = opening;
    if (total === undefined || taxable === undefined || new Decimal(taxable).gt(total)) { sum.unknown += 1; continue; }
    sum.paid = sum.paid.plus(total);
    sum.exempt = sum.exempt.plus(total).minus(taxable);
  }
  return sum;
}

/** One year of pay: its lines by type and key, its quotient, and what keeps that quotient from being known. Bounded by the entity and its tenant. */
async function readYearOfPay(client: pg.PoolClient, scope: EntityScope, year: number): Promise<YearOfPay> {
  const workers = await readPaidWorkers(client, scope, year);
  const { rows } = await client.query<{ earning_type: string; key: string; paid: string; exempt: string }>(
    `SELECT pe.earning_type, btrim(COALESCE(pe.cfdi_clave_sat, '')) AS key, SUM(pe.amount)::text AS paid, SUM(${EXEMPT_PART_SQL})::text AS exempt
       FROM paycheck_earnings pe
      INNER JOIN (SELECT p.id FROM ${PAYCHECKS_OF_EMPLOYER_SQL} AND ${PAYCHECK_COUNTRY_SQL} = 'MX') c ON c.id = pe.paycheck_id
      GROUP BY 1, 2
      ORDER BY pe.earning_type COLLATE "C", btrim(COALESCE(pe.cfdi_clave_sat, '')) COLLATE "C"`,
    [scope.entityId, scope.tenantId, year]
  );
  // The key of the type rules, so two stored keys of one known type are one line.
  const byLine = new Map<string, { earning_type: string; key: string | null; paid: Decimal; exempt: Decimal }>();
  for (const r of rows) {
    const key = keyOf(r.earning_type, r.key);
    const id = `${r.earning_type}\n${key ?? ''}`;
    const line = byLine.get(id) ?? { earning_type: r.earning_type, key, paid: ZERO, exempt: ZERO };
    byLine.set(id, { ...line, paid: line.paid.plus(r.paid), exempt: line.exempt.plus(r.exempt) });
  }
  const lines = [...byLine.values()].map((l): ExemptPayLine => {
    const treatment = treatmentOf(l.key);
    return {
      earning_type: l.earning_type, key: l.key, treatment, paid: cents(l.paid), exempt: cents(l.exempt),
      counted: cents(UNDER_THE_FACTOR.has(treatment) ? l.exempt : ZERO),
    };
  });

  const findings: AnnualExemptPay['findings'] = [];
  const note = (code: string, key: TranslationKey, params: Record<string, string | number> = {}): void => {
    findings.push({ code, text: { key, params: { year, ...params } } });
  };
  const foreign = await workersOfAnotherCountry(client, scope, year);
  const hasPay = workers.length > 0 || foreign > 0;
  const opening = openingOf(workers);
  const elsewhere = workers.filter((w) => paidElsewhereFirst(w, year)).length;
  const moved = workers.filter((w) => w.moved).length;
  const noKey = lines.filter((l) => l.treatment === 'no_key').map((l) => l.earning_type);
  const sum = (over: ReadonlySet<ExemptPayTreatment>): Decimal =>
    lines.filter((l) => over.has(l.treatment)).reduce((s, l) => s.plus(l.paid), ZERO);
  // The leave discounted is pay the worker did not earn, as in the annual ISR.
  const leave = workers.reduce((s, w) => s.plus(w.leave), ZERO);
  const known = opening.workers === 0 && elsewhere === 0 && noKey.length === 0 && foreign === 0;
  const quotient = known
    ? benefitQuotient(sum(new Set<ExemptPayTreatment>(['benefit', 'profit_sharing'])), sum(IN_QUOTIENT).minus(leave))
    : null;

  if (known && quotient === null) note('NO-PAY', 'annual.exempt_pay.finding.no_pay');
  if (opening.workers > 0) note('OPENING-FIGURES', 'annual.exempt_pay.finding.opening_figures', { workers: opening.workers });
  if (opening.unknown > 0) note('OPENING-FIGURES-INCOMPLETE', 'annual.exempt_pay.finding.opening_incomplete', { workers: opening.unknown });
  if (elsewhere > 0) note('PAID-ELSEWHERE-FIRST', 'annual.exempt_pay.finding.paid_elsewhere', { workers: elsewhere });
  if (moved > 0) note('WORKERS-NOW-IN-ANOTHER-COMPANY', 'annual.exempt_pay.finding.moved', { workers: moved });
  if (foreign > 0) note('WORKERS-OF-ANOTHER-COUNTRY', 'annual.exempt_pay.finding.other_country', { workers: foreign });
  if (noKey.length > 0) note('LINES-WITHOUT-KEY', 'annual.exempt_pay.finding.no_key', { types: noKey.join(', ') });
  const runs = await runsNotApproved(client, scope, year);
  if (runs > 0) note('RUNS-NOT-APPROVED', 'isr.annual.finding.runs_not_approved', { runs });
  const lastPay = workers.reduce((last, w) => ((w.last_pay ?? '') > last ? w.last_pay as string : last), '');
  if (lastPay !== '' && lastPay < `${year}-12-01`) note('DECEMBER-NOT-PAID', 'annual.exempt_pay.finding.december_not_paid', { through: lastPay });
  return {
    lines, hasPay, quotient, findings,
    opening: opening.workers > 0 ? { paid: cents(opening.paid), exempt: cents(opening.exempt) } : null,
  };
}

/**
 * The sheet of `year` for a caller that already holds its transaction, the
 * annual ISR paper; null for an entity that does not keep Mexican books: this
 * is the LISR. NOTE: that transaction has to be one snapshot
 * (inReadOnlySnapshot). The leave, the lines and the runs of two years are
 * several statements, and a run approved between two of them would put its
 * pay in the quotient without its leave.
 */
export async function annualExemptPay(client: pg.PoolClient, scope: EntityScope, year: number): Promise<AnnualExemptPay | null> {
  const { rows: [entity] } = await client.query<{ country: string | null; standard: string | null }>(
    'SELECT incorporation_country AS country, accounting_standard AS standard FROM legal_entities WHERE id = $1 AND tenant_id = $2',
    [scope.entityId, scope.tenantId]
  );
  if (!entity) throw new NotFoundError('Legal entity', scope.entityId);
  if (!keepsMexicanBooks(entity.country, entity.standard)) return null;
  const now = await readYearOfPay(client, scope, year);
  const before = await readYearOfPay(client, scope, year - 1);
  const add = (pick: (l: ExemptPayLine) => string): Decimal =>
    now.lines.reduce((s, l) => s.plus(pick(l)), new Decimal(now.opening?.exempt ?? 0));
  const counted = add((l) => l.counted);
  const factor = exemptPayFactor(now.quotient, before.quotient);
  const travel = now.lines.filter((l) => l.treatment === 'travel_expenses').reduce((s, l) => s.plus(l.exempt), ZERO);
  const findings = [...now.findings, ...before.findings];
  if (!travel.isZero()) {
    findings.push({ code: 'TRAVEL-EXPENSES', text: { key: 'annual.exempt_pay.finding.travel_expenses', params: { exempt: cents(travel) } } });
  }
  return {
    year, has_pay: now.hasPay, lines: now.lines, opening: now.opening,
    exempt: cents(add((l) => l.exempt)), counted: cents(counted),
    quotient: now.quotient, previous_quotient: before.quotient, factor,
    non_deductible: counted.times(factor).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    findings,
  };
}

/** The sheet of `year`. An entity that does not keep Mexican books is refused by key. */
export async function readAnnualExemptPay(scope: EntityScope, year: number): Promise<AnnualExemptPay> {
  const sheet = await inReadOnlySnapshot(scope.tenantId, (client) => annualExemptPay(client, scope, year));
  if (sheet === null) throw new ValidationError({ key: 'error.VALIDATION_ERROR.annual_exempt_pay.not_mexican' }, 'entity');
  return sheet;
}
