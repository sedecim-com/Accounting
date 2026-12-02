import Decimal from 'decimal.js';
import { query } from '../../../../database/connection.js';
import type { HallazgoNomina } from '../../mx/isn-calculator.js';
import { futaFigures } from '../federal/futa-calculator.js';
import { saveOneFiling } from './one-filing.js';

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
// as FUTA wages (paychecks.taxable_wages_futa: earnings outside the FICA base
// and pre-tax deductions other than the 401(k) deferral) plus those employer
// contributions. The wage base and the rate after the maximum credit are
// legal_parameters' on 31 December (MNE-001-327), refused by key without a row.
// NOT recorded, so not reported: a predecessor employer's wages, payments made
// outside payroll, agricultural, household and family exemptions. Lines 9, 10
// and 11 (with Schedule A) are zero here and a finding says so: the credit
// reduction is part 2.
// ============================================================

export interface Form940ExemptBoxes {
  a_fringe_benefits: boolean;
  b_group_term_life: boolean;
  c_retirement_pension: boolean;
  d_dependent_care: boolean;
  e_other: boolean;
}

export interface Form940Lines {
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
  /** The FUTA the runs booked on their paychecks, to set against line 8. */
  futa_booked: number;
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
  rows: Array<{ employee: string; quarter: 1 | 2 | 3 | 4; payments: string; exempt: string }>;
  boxes: Form940ExemptBoxes;
  booked: string;
  deposits: string;
  wageBase: number;
  netRate: number;
}

const cents = (d: Decimal.Value): Decimal => new Decimal(d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const PART_5_THRESHOLD = 500;

/** The arithmetic of lines 3 to 17, to the cent, half up: each worker's first wage-base dollars, quarter by quarter. */
export function form940Lines(i: Form940Inputs): Form940Lines {
  const base = new Decimal(i.wageBase);
  const capped = (d: Decimal): Decimal => Decimal.min(Decimal.max(d, 0), base);
  const counted = new Map<string, Decimal>();
  const taxableIn = [new Decimal(0), new Decimal(0), new Decimal(0), new Decimal(0)];
  let payments = new Decimal(0);
  let exempt = new Decimal(0);
  for (const r of [...i.rows].sort((x, y) => x.quarter - y.quarter)) {
    payments = payments.plus(r.payments);
    exempt = exempt.plus(r.exempt);
    const before = counted.get(r.employee) ?? new Decimal(0);
    const after = before.plus(r.payments).minus(r.exempt);
    counted.set(r.employee, after);
    taxableIn[r.quarter - 1] = taxableIn[r.quarter - 1].plus(capped(after).minus(capped(before)));
  }
  const line3 = cents(payments);
  const line4 = cents(exempt);
  const line7 = cents(taxableIn.reduce((a, b) => a.plus(b), new Decimal(0)));
  const line5 = line3.minus(line4).minus(line7);
  const line8 = cents(line7.times(i.netRate));
  const line12 = line8; // + lines 9, 10 and 11, zero in part 1
  const deposits = cents(i.deposits);
  const n = (d: Decimal): number => d.toNumber();
  let quarterly: Form940Lines['quarterly_liabilities'] = null;
  if (line12.gt(PART_5_THRESHOLD)) {
    const [q1, q2, q3] = taxableIn.slice(0, 3).map((t) => cents(t.times(i.netRate)));
    quarterly = { q1: n(q1), q2: n(q2), q3: n(q3), q4: n(line12.minus(q1).minus(q2).minus(q3)) };
  }
  return {
    line_3_total_payments: n(line3),
    line_4_exempt_payments: n(line4),
    line_4_boxes: i.boxes,
    line_5_payments_over_7000: n(line5),
    line_6_subtotal: n(line4.plus(line5)),
    line_7_total_taxable_wages: n(line7),
    line_8_futa_before_adjustments: n(line8),
    line_9_all_wages_excluded_from_state: 0,
    line_10_some_wages_excluded_or_late: 0,
    line_11_credit_reduction: 0,
    line_12_total_futa: n(line12),
    line_13_deposits: n(deposits),
    line_14_balance_due: n(Decimal.max(0, line12.minus(deposits))),
    line_15_overpayment: n(Decimal.max(0, deposits.minus(line12))),
    quarterly_liabilities: quarterly,
    line_17_total_liability: quarterly ? n(line12) : null,
    futa_booked: n(cents(i.booked)),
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
  const futa = await futaFigures(end);

  // ONE read: the entity's US paychecks of approved or paid runs paid in the
  // year; from them each worker's payments and exempt part by quarter, the FUTA
  // booked, the boxes of line 4, and line 13 (deposited FUTA rows, MNE-001-979).
  const read = await query<{ item: string; employee: string | null; quarter: number | null; payments: string | null; exempt: string | null }>(
    `WITH pc AS (
       SELECT p.id, p.employee_id, p.gross_earnings, p.taxable_wages_futa, p.futa,
              EXTRACT(QUARTER FROM pp.pay_date)::int AS quarter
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
     SELECT 'worker' AS item, pc.employee_id::text AS employee, pc.quarter,
            SUM(pc.gross_earnings + COALESCE(employer.amount, 0))::text AS payments,
            SUM(pc.gross_earnings - pc.taxable_wages_futa + COALESCE(employer.amount, 0))::text AS exempt
       FROM pc LEFT JOIN employer ON employer.paycheck_id = pc.id
      GROUP BY pc.employee_id, pc.quarter
     UNION ALL
     SELECT 'booked', NULL, NULL, COALESCE(SUM(futa), 0)::text, NULL FROM pc
     UNION ALL
     SELECT DISTINCT 'box_' || box, NULL, NULL::int, NULL, NULL FROM exempt_deduction
     UNION ALL
     SELECT 'box_e', NULL, NULL, NULL, NULL
      WHERE EXISTS (SELECT 1 FROM paycheck_earnings pe JOIN pc ON pc.id = pe.paycheck_id
                     WHERE pe.is_taxable_fica = false AND pe.amount <> 0)
     UNION ALL
     SELECT 'deposits', NULL, NULL, COALESCE(SUM(amount), 0)::text, NULL
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND tax_type = 'futa' AND jurisdiction = 'US-FEDERAL'
        AND deposited_at IS NOT NULL AND period_start BETWEEN $3::date AND $4::date`,
    [tenantId, entityId, start, end]
  );
  const items = new Set(read.rows.map((r) => r.item));
  const one = (item: string): string => read.rows.find((r) => r.item === item)?.payments ?? '0';

  const lines = form940Lines({
    rows: read.rows
      .filter((r) => r.item === 'worker')
      .map((r) => ({ employee: r.employee ?? '', quarter: r.quarter as 1 | 2 | 3 | 4, payments: r.payments ?? '0', exempt: r.exempt ?? '0' })),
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
  });

  const span = `${start} a ${end}`;
  const findings: HallazgoNomina[] = [];
  const difference = new Decimal(lines.futa_booked).minus(lines.line_8_futa_before_adjustments);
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
          form: lines.line_8_futa_before_adjustments.toFixed(2),
          difference: difference.toFixed(2),
        },
      },
    });
  }
  findings.push({
    codigo: 'form_940_lines_9_to_11_not_prepared',
    severidad: 'aviso',
    periodo: span,
    mensaje: { key: 'payroll.finding.form_940_lines_9_to_11_not_prepared', params: { year: String(taxYear) } },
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
