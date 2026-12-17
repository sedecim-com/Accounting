import Decimal from 'decimal.js';
import { query } from '../../../../database/connection.js';
import type { HallazgoNomina } from '../../mx/isn-calculator.js';
import { futaFigures } from '../federal/futa-calculator.js';
import { creditReductionRatesOf } from '../federal/futa-credit-reduction.js';
import { saveOneFiling } from './one-filing.js';
import { workersWithOpeningYtd } from '../opening-ytd.js';
import { ValidationError } from '../../../../utils/errors.js';

// ============================================================
// Form 940 — Employer's Annual Federal Unemployment (FUTA) Tax Return
// MNE-001-981 (#1084), part 1: lines 3 to 8, and 12 to 17 that follow them.
//
// Form 940 (2026) and its Instructions (2026), https://www.irs.gov/pub/irs-pdf/f940.pdf
// and https://www.irs.gov/pub/irs-pdf/i940.pdf, read 2026-12-02:
//  · 3 «the total payments you made during the calendar year … even if the
//    payments aren’t taxable for FUTA», among them «Section 125 (cafeteria)
//    plan benefits» and «Employer contributions to a 401(k) plan»;
//  · 4 «You only report a payment as exempt from FUTA tax on line 4 if you
//    included the payment on line 3», with boxes 4a fringe benefits, 4b
//    group-term life insurance, 4c retirement/pension, 4d dependent care, 4e other;
//  · 5 «Only the first $7,000 you paid to each employee in a calendar year,
//    after subtracting any payments exempt from FUTA tax, is subject to FUTA
//    tax»; 6 = 4 + 5; 7 = 3 − 6; 8 = 7 × 0.006; 12 = 8 + 9 + 10 + 11;
//    14 if 13 is less than 12, 15a if more;
//  · Part 5 «only if line 12 is more than $500»: 16a–16c the liability of each
//    quarter; «copy the amount from line 12 onto line 17. Lastly, subtract the
//    sum of lines 16a–16c from line 17 and enter the result on line 16d».
//
// What the payroll records, and so what the form carries: line 3 is the gross
// of the approved or paid US paychecks paid in the year plus the employer
// contributions written on them; line 4 is what of it the runs did not count
// as FUTA wages (paychecks.taxable_wages_futa: earnings marked outside the FUTA
// base and pre-tax deductions other than the 401(k) deferral, MNE-001-1118) plus
// those employer contributions. The wage base and the rate after the maximum credit are
// legal_parameters' on 31 December (MNE-001-327), refused by key without a row.
// NOT recorded, so not reported: a predecessor employer's wages, payments made
// outside payroll, agricultural, household and family exemptions. Wages this
// employer paid before the system (payroll_opening_ytd, #1515) are recorded
// without their quarter, so a year that has them is refused, not understated.
//
// Part 2: Part 1, line 11 and Schedule A. IRC §3302(c)(2)(A),
// https://uscode.house.gov/us/usc/t26/s3302/, read 2026-12-02: the credit is
// reduced «by 5 percent of the tax imposed by section 3301 with respect to the
// wages paid … which are attributable to such State». Schedule A (Form 940) of
// each year, https://www.irs.gov/pub/irs-prior/f940sa--YYYY.pdf, read
// 2026-12-02: step 1 «Place an “X” in the box of every state … in which you had
// to pay state unemployment taxes this year, even if the state’s credit
// reduction rate is zero»; step 2 the FUTA taxable wages paid in each credit
// reduction state times its rate; its example gives the first $7,000 to the
// state where they were paid first. Instructions for Form 940 (2026), line 16:
// the credit reduction liability «should be recorded as being incurred in the
// fourth quarter», so it lands on 16d. A paycheck's state is the one its SUTA
// was charged in, else the worker's work state. The rates are the year's
// official ones (futa-credit-reduction.ts); a year with no list is refused by
// key. Lines 9 and 10 (wages excluded from state unemployment tax, state tax
// paid late) are not recorded: zero, and a finding says so.
// ============================================================

export interface Form940ExemptBoxes {
  a_fringe_benefits: boolean;
  b_group_term_life: boolean;
  c_retirement_pension: boolean;
  d_dependent_care: boolean;
  e_other: boolean;
}

export interface Form940ScheduleA {
  /** Step 1: every state where state unemployment tax was paid, credit reduction or not. */
  states: string[];
  /** Step 2: each credit reduction state, its FUTA taxable wages × its rate. */
  credit_reduction: Array<{ state: string; futa_taxable_wages: number; rate: string; credit_reduction: number }>;
}

export interface Form940Lines {
  /** Part 1: the state's abbreviation when state unemployment tax was paid in one state only. */
  line_1a_state: string | null;
  /** Part 1: paid in more than one state (a multi-state employer). */
  line_1b_multi_state: boolean;
  /** Part 1: paid wages in a credit reduction state. */
  line_2_credit_reduction: boolean;
  line_3_total_payments: number;
  line_4_exempt_payments: number;
  line_4_boxes: Form940ExemptBoxes;
  /** Line 5: over the FUTA wage base (7,000 by the law, read from legal_parameters). */
  line_5_payments_over_7000: number;
  line_6_subtotal: number;
  line_7_total_taxable_wages: number;
  line_8_futa_before_adjustments: number;
  line_9_all_wages_excluded_from_state: number;
  line_10_some_wages_excluded_or_late: number;
  line_11_credit_reduction: number;
  line_12_total_futa: number;
  line_13_deposits: number;
  line_14_balance_due: number;
  line_15_overpayment: number;
  /** Part 5, 16a to 16d: null (left blank) when line 12 is 500.00 or less. */
  quarterly_liabilities: { q1: number; q2: number; q3: number; q4: number } | null;
  line_17_total_liability: number | null;
  /** The FUTA the runs booked on their paychecks, to set against line 12. */
  futa_booked: number;
  schedule_a: Form940ScheduleA;
  /** FUTA taxable wages of paychecks with no state: on line 7, and on no line of Schedule A. */
  futa_wages_without_state: number;
}

export interface Form940Data extends Form940Lines {
  tax_year: number;
  employer: { ein: string; name: string };
  findings: HallazgoNomina[];
  /** The one filing of the entity and year this call created or refreshed. */
  filing: { id: string; action: 'created' | 'refreshed' };
}

/** What the year's paychecks carry, as decimal strings: each worker's payments of each quarter and their exempt part. */
export interface Form940Inputs {
  rows: Array<{
    employee: string; quarter: 1 | 2 | 3 | 4; payments: string; exempt: string;
    /** The pay date: a worker's wages count in the order they were paid. */
    paid_on?: string;
    /** The state whose unemployment tax the payment bore; null when none is known. */
    state?: string | null;
  }>;
  boxes: Form940ExemptBoxes;
  booked: string;
  deposits: string;
  wageBase: number;
  netRate: number;
  /** The year's credit reduction rate of each state on the list (futa-credit-reduction.ts). */
  creditReduction?: Record<string, string>;
}

const cents = (d: Decimal.Value): Decimal => new Decimal(d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const PART_5_THRESHOLD = 500;

/** The arithmetic of lines 3 to 17, to the cent, half up: each worker's first wage-base dollars, quarter by quarter. */
export function form940Lines(i: Form940Inputs): Form940Lines {
  const base = new Decimal(i.wageBase);
  const capped = (d: Decimal): Decimal => Decimal.min(Decimal.max(d, 0), base);
  const counted = new Map<string, Decimal>();
  const taxableIn = [new Decimal(0), new Decimal(0), new Decimal(0), new Decimal(0)];
  const taxableInState = new Map<string, Decimal>();
  let withoutState = new Decimal(0);
  let payments = new Decimal(0);
  let exempt = new Decimal(0);
  const order = (x: Form940Inputs['rows'][number]): string => x.paid_on ?? String(x.quarter);
  for (const r of [...i.rows].sort((x, y) => x.quarter - y.quarter || order(x).localeCompare(order(y)))) {
    payments = payments.plus(r.payments);
    exempt = exempt.plus(r.exempt);
    const before = counted.get(r.employee) ?? new Decimal(0);
    const after = before.plus(r.payments).minus(r.exempt);
    counted.set(r.employee, after);
    const taxable = capped(after).minus(capped(before));
    taxableIn[r.quarter - 1] = taxableIn[r.quarter - 1].plus(taxable);
    if (r.state) taxableInState.set(r.state, (taxableInState.get(r.state) ?? new Decimal(0)).plus(taxable));
    else withoutState = withoutState.plus(taxable);
  }
  const line3 = cents(payments);
  const line4 = cents(exempt);
  const line7 = cents(taxableIn.reduce((a, b) => a.plus(b), new Decimal(0)));
  const line5 = line3.minus(line4).minus(line7);
  const line8 = cents(line7.times(i.netRate));
  const states = [...taxableInState.keys()].sort();
  const reductions = states
    .filter((st) => i.creditReduction?.[st] !== undefined)
    .map((st) => {
      const rate = new Decimal(i.creditReduction?.[st] ?? 0);
      const wages = cents(taxableInState.get(st) ?? 0);
      return { state: st, wages, rate, reduction: cents(wages.times(rate)) };
    });
  const line11 = reductions.reduce((a, r) => a.plus(r.reduction), new Decimal(0));
  const line12 = line8.plus(line11); // + lines 9 and 10, not recorded
  const deposits = cents(i.deposits);
  const n = (d: Decimal): number => d.toNumber();
  let quarterly: Form940Lines['quarterly_liabilities'] = null;
  if (line12.gt(PART_5_THRESHOLD)) {
    const [q1, q2, q3] = taxableIn.slice(0, 3).map((t) => cents(t.times(i.netRate)));
    quarterly = { q1: n(q1), q2: n(q2), q3: n(q3), q4: n(line12.minus(q1).minus(q2).minus(q3)) };
  }
  return {
    line_1a_state: states.length === 1 ? states[0] : null,
    line_1b_multi_state: states.length > 1,
    line_2_credit_reduction: reductions.length > 0,
    line_3_total_payments: n(line3),
    line_4_exempt_payments: n(line4),
    line_4_boxes: i.boxes,
    line_5_payments_over_7000: n(line5),
    line_6_subtotal: n(line4.plus(line5)),
    line_7_total_taxable_wages: n(line7),
    line_8_futa_before_adjustments: n(line8),
    line_9_all_wages_excluded_from_state: 0,
    line_10_some_wages_excluded_or_late: 0,
    line_11_credit_reduction: n(line11),
    line_12_total_futa: n(line12),
    line_13_deposits: n(deposits),
    line_14_balance_due: n(Decimal.max(0, line12.minus(deposits))),
    line_15_overpayment: n(Decimal.max(0, deposits.minus(line12))),
    quarterly_liabilities: quarterly,
    line_17_total_liability: quarterly ? n(line12) : null,
    futa_booked: n(cents(i.booked)),
    schedule_a: {
      states,
      credit_reduction: reductions.map((r) => ({
        state: r.state, futa_taxable_wages: n(r.wages), rate: r.rate.toString(), credit_reduction: n(r.reduction),
      })),
    },
    futa_wages_without_state: n(cents(withoutState)),
  };
}

/** Box of line 4 for a deduction type the runs record (008 and benefits-service.ts name them). */
const BOX_OF_DEDUCTION = `CASE
    WHEN d.deduction_type IN ('hsa', 'fsa', 'fsa_medical', 'health', 'health_insurance', 'dental', 'vision') THEN 'a'
    WHEN d.deduction_type IN ('life', 'life_insurance') THEN 'b'
    WHEN d.deduction_type IN ('401k', 'roth_401k') THEN 'c'
    WHEN d.deduction_type IN ('dcfsa', 'fsa_dependent') THEN 'd'
    ELSE 'e' END`;

export async function generateForm940(
  tenantId: string,
  entityId: string,
  taxYear: number
): Promise<Form940Data> {
  const start = `${taxYear}-01-01`;
  const end = `${taxYear}-12-31`;
  // Line 3 is every payment of the year and line 7 the first 7,000 of each
  // worker: wages paid before the system (decision review #1515) belong on
  // both, but their record holds no quarter (Part 5) and no exempt part.
  // Refused by key, naming the workers, until the form carries them.
  const opening = await workersWithOpeningYtd(tenantId, entityId, taxYear);
  if (opening.length > 0) {
    const named = opening.slice(0, 10);
    throw new ValidationError(
      {
        key: 'payroll.form_940.opening_ytd_not_carried',
        params: {
          year: String(taxYear),
          count: opening.length,
          workers: named.map((w) => `${w.name} (${w.employee_number})`).join(', '),
          more: opening.length - named.length,
        },
      },
      undefined,
      { workers: opening }
    );
  }
  const futa = await futaFigures(end);

  // ONE read: the entity's US paychecks of approved or paid runs paid in the
  // year; from them each worker's payments and exempt part by pay date and state
  // (the paycheck's SUTA jurisdiction, else the work state), the FUTA booked,
  // the boxes of line 4, and line 13 (deposited FUTA rows, MNE-001-979).
  const read = await query<{
    item: string; employee: string | null; quarter: number | null; paid_on: string | null; state: string | null;
    payments: string | null; exempt: string | null;
  }>(
    `WITH pc AS (
       SELECT p.id, p.employee_id, p.gross_earnings, p.taxable_wages_futa, p.futa,
              EXTRACT(QUARTER FROM pp.pay_date)::int AS quarter, pp.pay_date,
              COALESCE((SELECT substring(pt.jurisdiction FROM 4) FROM paycheck_taxes pt
                         WHERE pt.paycheck_id = p.id AND pt.tax_type = 'suta' AND pt.jurisdiction LIKE 'US-%'
                         ORDER BY pt.jurisdiction COLLATE "C" LIMIT 1), NULLIF(e.work_state, '')) AS state
         FROM paychecks p
         JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.status IN ('approved', 'paid')
         JOIN pay_periods pp ON pp.id = pr.pay_period_id
         JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
        WHERE p.tenant_id = $1 AND e.entity_id = $2 AND e.country_code = 'US'
          AND pp.pay_date BETWEEN $3::date AND $4::date
     ), exempt_deduction AS (
       SELECT d.paycheck_id, d.amount, d.is_employer_contribution, ${BOX_OF_DEDUCTION} AS box
         FROM paycheck_deductions d JOIN pc ON pc.id = d.paycheck_id
        WHERE d.is_employer_contribution OR (d.is_pre_tax AND d.deduction_type NOT IN ('401k', 'roth_401k'))
     ), employer AS (
       SELECT paycheck_id, SUM(amount) AS amount FROM exempt_deduction WHERE is_employer_contribution GROUP BY paycheck_id
     )
     SELECT 'worker' AS item, pc.employee_id::text AS employee, pc.quarter, pc.pay_date::text AS paid_on, pc.state,
            SUM(pc.gross_earnings + COALESCE(employer.amount, 0))::text AS payments,
            SUM(pc.gross_earnings - pc.taxable_wages_futa + COALESCE(employer.amount, 0))::text AS exempt
       FROM pc LEFT JOIN employer ON employer.paycheck_id = pc.id
      GROUP BY pc.employee_id, pc.quarter, pc.pay_date, pc.state
     UNION ALL
     SELECT 'booked', NULL, NULL, NULL, NULL, COALESCE(SUM(futa), 0)::text, NULL FROM pc
     UNION ALL
     SELECT DISTINCT 'box_' || box, NULL, NULL::int, NULL, NULL, NULL, NULL FROM exempt_deduction
     UNION ALL
     SELECT 'box_e', NULL, NULL, NULL, NULL, NULL, NULL
      WHERE EXISTS (SELECT 1 FROM paycheck_earnings pe JOIN pc ON pc.id = pe.paycheck_id
                     WHERE pe.is_taxable_futa = false AND pe.amount <> 0)
     UNION ALL
     SELECT 'deposits', NULL, NULL, NULL, NULL, COALESCE(SUM(amount), 0)::text, NULL
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND tax_type = 'futa' AND jurisdiction = 'US-FEDERAL'
        AND deposited_at IS NOT NULL AND period_start BETWEEN $3::date AND $4::date`,
    [tenantId, entityId, start, end]
  );
  const items = new Set(read.rows.map((r) => r.item));
  const one = (item: string): string => read.rows.find((r) => r.item === item)?.payments ?? '0';
  const workers = read.rows.filter((r) => r.item === 'worker');
  // The year's official list (Schedule A): refused by key when it was not loaded.
  const creditReduction = await creditReductionRatesOf(taxYear, workers.flatMap((r) => (r.state ? [r.state] : [])));

  const lines = form940Lines({
    rows: workers.map((r) => ({
      employee: r.employee ?? '', quarter: r.quarter as 1 | 2 | 3 | 4, paid_on: r.paid_on ?? undefined, state: r.state,
      payments: r.payments ?? '0', exempt: r.exempt ?? '0',
    })),
    boxes: {
      a_fringe_benefits: items.has('box_a'),
      b_group_term_life: items.has('box_b'),
      c_retirement_pension: items.has('box_c'),
      d_dependent_care: items.has('box_d'),
      e_other: items.has('box_e'),
    },
    booked: one('booked'),
    deposits: one('deposits'),
    wageBase: futa.wageBase,
    netRate: futa.netRate,
    creditReduction,
  });

  const span = `${start} a ${end}`;
  const findings: HallazgoNomina[] = [];
  const difference = new Decimal(lines.futa_booked).minus(lines.line_12_total_futa);
  if (!difference.isZero()) {
    findings.push({
      codigo: 'form_940_futa_booked_differs',
      severidad: 'aviso',
      periodo: span,
      mensaje: {
        key: 'payroll.finding.form_940_futa_booked_differs',
        params: {
          year: String(taxYear),
          booked: lines.futa_booked.toFixed(2),
          form: lines.line_12_total_futa.toFixed(2),
          difference: difference.toFixed(2),
        },
      },
    });
  }
  if (lines.futa_wages_without_state > 0) {
    findings.push({
      codigo: 'form_940_wages_without_state',
      severidad: 'aviso',
      periodo: span,
      mensaje: {
        key: 'payroll.finding.form_940_wages_without_state',
        params: { year: String(taxYear), amount: lines.futa_wages_without_state.toFixed(2) },
      },
    });
  }
  findings.push({
    codigo: 'form_940_lines_9_and_10_not_prepared',
    severidad: 'aviso',
    periodo: span,
    mensaje: { key: 'payroll.finding.form_940_lines_9_and_10_not_prepared', params: { year: String(taxYear) } },
  });

  const entity = await query<{ tax_id: string; name: string }>(
    `SELECT tax_id, name FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [entityId, tenantId]
  );
  const form = {
    tax_year: taxYear,
    employer: { ein: entity.rows[0]?.tax_id ?? '', name: entity.rows[0]?.name ?? '' },
    ...lines,
    findings,
  };
  const filing = await saveOneFiling({
    tenantId, entityId, formType: '940', taxYear, period: null, data: form,
    alreadyFiled: { key: 'payroll.form_940.already_filed', params: { year: String(taxYear) } },
  });
  return { ...form, filing };
}
