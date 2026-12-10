import { describe, it, expect } from 'vitest';
import { form940Lines, type Form940Inputs } from '../../../src/services/payroll/usa/forms/form-940-generator.js';

// ============================================================
// MNE-001-981 (#1084), part 1 · FORM 940, LINES 3 TO 8, AS ITS INSTRUCTIONS SAY
//
// Instructions for Form 940 (2026), https://www.irs.gov/pub/irs-pdf/i940.pdf,
// read 2026-12-02:
//  · 3 «the total payments you made during the calendar year … even if the
//    payments aren’t taxable for FUTA», employer contributions to a 401(k) plan
//    included;
//  · 4 «You only report a payment as exempt from FUTA tax on line 4 if you
//    included the payment on line 3»;
//  · 5 «Only the first $7,000 you paid to each employee in a calendar year,
//    after subtracting any payments exempt from FUTA tax, is subject to FUTA
//    tax»; 6 = 4 + 5; 7 = 3 − 6; 8 = 7 × 0.006; 12 = 8 + 9 + 10 + 11;
//  · Part 5 «only if line 12 is more than $500»: 16a–16c the liability of each
//    quarter; 16d = line 17 (a copy of line 12) less 16a–16c.
// Hand figures, written before the code.
// ============================================================

const LAW_2026 = { wageBase: 7000, netRate: 0.006 };
const NO_BOXES = { a_fringe_benefits: false, b_group_term_life: false, c_retirement_pension: false, d_dependent_care: false, e_other: false };

describe('one worker paid 208,000.00 in 2026 (the acceptance case)', () => {
  // 8,000.00 biweekly: 26 paychecks, 7 in Q1 (56,000.00), 6 in Q2, 7 in Q3, 6 in Q4.
  const i: Form940Inputs = {
    rows: [
      { employee: 'A', quarter: 1, payments: '56000.00', exempt: '0' },
      { employee: 'A', quarter: 2, payments: '48000.00', exempt: '0' },
      { employee: 'A', quarter: 3, payments: '56000.00', exempt: '0' },
      { employee: 'A', quarter: 4, payments: '48000.00', exempt: '0' },
    ],
    boxes: NO_BOXES, booked: '42.00', deposits: '0', ...LAW_2026,
  };
  const l = form940Lines(i);

  it('line 5 is 201,000.00, line 7 7,000.00, line 8 42.00 (develop: 7 = 208,000.00)', () => {
    expect(l.line_3_total_payments).toBe(208000);
    expect(l.line_4_exempt_payments).toBe(0);
    expect(l.line_5_payments_over_7000).toBe(201000);
    expect(l.line_6_subtotal).toBe(201000);
    expect(l.line_7_total_taxable_wages).toBe(7000);
    expect(l.line_8_futa_before_adjustments).toBe(42);
  });

  it('line 12 is 42.00, all of it due; Part 5 is left blank (42.00 is not more than 500)', () => {
    expect(l.line_11_credit_reduction).toBe(0);
    expect(l.line_12_total_futa).toBe(42);
    expect(l.line_14_balance_due).toBe(42);
    expect(l.line_15_overpayment).toBe(0);
    expect(l.quarterly_liabilities).toBeNull();
    expect(l.line_17_total_liability).toBeNull();
    expect(l.futa_booked).toBe(42);
  });
});

describe('the instructions’ own example: Joan, Sara and John', () => {
  // Joan 44,000 with 2,000 of health insurance; Sara 8,000 with 500 of retirement;
  // John 16,000 with 2,000 of health and retirement. Line 4 = 4,500.00, line 5 =
  // 35,000 + 500 + 7,000 = 42,500.00, line 6 = 47,000.00, line 7 = 68,000 − 47,000
  // = 21,000.00, line 8 = 126.00.
  const l = form940Lines({
    rows: [
      { employee: 'Joan', quarter: 2, payments: '44000.00', exempt: '2000.00' },
      { employee: 'Sara', quarter: 2, payments: '8000.00', exempt: '500.00' },
      { employee: 'John', quarter: 2, payments: '16000.00', exempt: '2000.00' },
    ],
    boxes: { ...NO_BOXES, a_fringe_benefits: true, c_retirement_pension: true },
    booked: '126.00', deposits: '126.00', ...LAW_2026,
  });

  it('lines 3 to 8: 68,000.00, 4,500.00, 42,500.00, 47,000.00, 21,000.00, 126.00', () => {
    expect([
      l.line_3_total_payments, l.line_4_exempt_payments, l.line_5_payments_over_7000,
      l.line_6_subtotal, l.line_7_total_taxable_wages, l.line_8_futa_before_adjustments,
    ]).toEqual([68000, 4500, 42500, 47000, 21000, 126]);
    expect(l.line_4_boxes).toMatchObject({ a_fringe_benefits: true, c_retirement_pension: true, e_other: false });
  });

  it('126.00 deposited: nothing due, nothing over', () => {
    expect(l.line_13_deposits).toBe(126);
    expect(l.line_14_balance_due).toBe(0);
    expect(l.line_15_overpayment).toBe(0);
  });
});

describe('sixteen workers: Part 5 by quarter, 16d takes the cent', () => {
  // Fifteen workers paid 3,000.00 in each quarter: 3,000 + 3,000 + 1,000 + 0 of
  // FUTA wages each → Q1 45,000, Q2 45,000, Q3 15,000. The sixteenth paid 1,000.70
  // in Q1 and in Q2. Q1 = Q2 = 46,000.70 × 0.006 = 276.0042 → 276.00; Q3 15,000 ×
  // 0.006 = 90.00. Line 7 = 107,001.40; line 8 = 642.0084 → 642.01; line 3 =
  // 180,000 + 2,001.40 = 182,001.40; line 5 = 182,001.40 − 107,001.40 = 75,000.00.
  // 16d = 642.01 − (276.00 + 276.00 + 90.00) = 0.01, though Q4 carried no FUTA wage.
  const rows: Form940Inputs['rows'] = [];
  for (let w = 1; w <= 15; w++) {
    for (const quarter of [4, 3, 2, 1] as const) rows.push({ employee: `W${w}`, quarter, payments: '3000.00', exempt: '0' });
  }
  rows.push({ employee: 'W16', quarter: 2, payments: '1000.70', exempt: '0' });
  rows.push({ employee: 'W16', quarter: 1, payments: '1000.70', exempt: '0' });
  const l = form940Lines({ rows, boxes: NO_BOXES, booked: '642.00', deposits: '700.00', ...LAW_2026 });

  it('lines 3, 5, 7 and 8, whatever order the rows come in', () => {
    expect(l.line_3_total_payments).toBe(182001.4);
    expect(l.line_5_payments_over_7000).toBe(75000);
    expect(l.line_7_total_taxable_wages).toBe(107001.4);
    expect(l.line_8_futa_before_adjustments).toBe(642.01);
  });

  it('16a 276.00, 16b 276.00, 16c 90.00, 16d 0.01; 17 = 12 = 642.01', () => {
    expect(l.quarterly_liabilities).toEqual({ q1: 276, q2: 276, q3: 90, q4: 0.01 });
    expect(l.line_17_total_liability).toBe(642.01);
    expect(l.line_12_total_futa).toBe(642.01);
  });

  it('700.00 deposited: 57.99 over on 15, nothing on 14; the runs booked 642.00', () => {
    expect(l.line_14_balance_due).toBe(0);
    expect(l.line_15_overpayment).toBe(57.99);
    expect(l.futa_booked).toBe(642);
  });
});

describe('a worker whose exempt payments keep the FUTA wages under the base', () => {
  // 7,500.00 paid with 800.00 of section 125 benefits: 6,700.00 subject, all of
  // it under 7,000 → line 5 = 0, line 7 = 6,700.00, line 8 = 40.20.
  const l = form940Lines({
    rows: [{ employee: 'B', quarter: 1, payments: '7500.00', exempt: '800.00' }],
    boxes: { ...NO_BOXES, a_fringe_benefits: true }, booked: '40.20', deposits: '0', ...LAW_2026,
  });

  it('line 4 800.00, line 5 0.00, line 7 6,700.00, line 8 40.20', () => {
    expect(l.line_4_exempt_payments).toBe(800);
    expect(l.line_5_payments_over_7000).toBe(0);
    expect(l.line_7_total_taxable_wages).toBe(6700);
    expect(l.line_8_futa_before_adjustments).toBe(40.2);
  });
});

// ============================================================
// MNE-001-981 (#1084), part 2 · LINE 11 AND SCHEDULE A: THE CREDIT REDUCTION
//
// IRC §3302(c)(2)(A), https://uscode.house.gov/us/usc/t26/s3302/, read
// 2026-12-02: the credit «shall be reduced … by 5 percent of the tax imposed by
// section 3301 with respect to the wages paid … which are attributable to such
// State». Schedule A (Form 940) of each year,
// https://www.irs.gov/pub/irs-prior/f940sa--2024.pdf, --2025.pdf, --2026.pdf,
// read 2026-12-02: step 1, «Place an “X” in the box of every state … in which
// you had to pay state unemployment taxes this year, even if the state’s credit
// reduction rate is zero»; step 2, the FUTA taxable wages paid in each credit
// reduction state times its rate; «Credit reduction states for 2024 … California
// and New York is 0.009 (0.9%)»; «… for 2025 … California is 0.012 (1.2%)». Its
// example: Mary is paid in State B and then in State C, and the first $7,000 of
// FUTA wages go to the state where they were paid first.
// Hand figures, written before the code.
// ============================================================

describe('one California worker paid 208,000.00 in 2025 (the acceptance case, part 2)', () => {
  const l = form940Lines({
    rows: [
      { employee: 'A', quarter: 1, paid_on: '2025-03-28', state: 'CA', payments: '52000.00', exempt: '0' },
      { employee: 'A', quarter: 2, paid_on: '2025-06-27', state: 'CA', payments: '52000.00', exempt: '0' },
      { employee: 'A', quarter: 3, paid_on: '2025-09-26', state: 'CA', payments: '52000.00', exempt: '0' },
      { employee: 'A', quarter: 4, paid_on: '2025-12-19', state: 'CA', payments: '52000.00', exempt: '0' },
    ],
    boxes: NO_BOXES, booked: '126.00', deposits: '0', creditReduction: { CA: '0.0120' }, ...LAW_2026,
  });

  it('Schedule A: CA, 7,000.00 × 0.012 = 84.00; line 11 84.00, line 12 126.00', () => {
    expect(l.line_8_futa_before_adjustments).toBe(42);
    expect(l.schedule_a.states).toEqual(['CA']);
    expect(l.schedule_a.credit_reduction).toEqual([{ state: 'CA', futa_taxable_wages: 7000, rate: '0.012', credit_reduction: 84 }]);
    expect(l.line_11_credit_reduction).toBe(84);
    expect(l.line_12_total_futa).toBe(126);
    expect(l.line_14_balance_due).toBe(126);
  });

  it('Part 1: line 1a CA, 1b not checked, line 2 checked', () => {
    expect([l.line_1a_state, l.line_1b_multi_state, l.line_2_credit_reduction]).toEqual(['CA', false, true]);
    expect(l.futa_wages_without_state).toBe(0);
  });
});

describe('2024: a worker moves from New York to California, another works in Texas', () => {
  // M: 5,000.00 in NY on 03-15, then 10,000.00 in CA on 06-14 → NY 5,000.00,
  // CA 2,000.00 of FUTA wages. T: 3,000.00 in TX. Line 7 = 10,000.00, line 8
  // 60.00. NY 5,000 × 0.009 = 45.00, CA 2,000 × 0.009 = 18.00 → line 11 63.00,
  // line 12 123.00. Texas is not on the 2024 list: its box, no reduction.
  // Part 5: 123.00 is not over 500, blank. The rows come in any order.
  const l = form940Lines({
    rows: [
      { employee: 'M', quarter: 2, paid_on: '2024-06-14', state: 'CA', payments: '10000.00', exempt: '0' },
      { employee: 'T', quarter: 1, paid_on: '2024-02-16', state: 'TX', payments: '3000.00', exempt: '0' },
      { employee: 'M', quarter: 1, paid_on: '2024-03-15', state: 'NY', payments: '5000.00', exempt: '0' },
    ],
    boxes: NO_BOXES, booked: '60.00', deposits: '60.00',
    creditReduction: { CA: '0.0090', NY: '0.0090' }, ...LAW_2026,
  });

  it('Schedule A step 1: CA, NY and TX; step 2: NY 45.00 and CA 18.00', () => {
    expect(l.schedule_a.states).toEqual(['CA', 'NY', 'TX']);
    expect(l.schedule_a.credit_reduction).toEqual([
      { state: 'CA', futa_taxable_wages: 2000, rate: '0.009', credit_reduction: 18 },
      { state: 'NY', futa_taxable_wages: 5000, rate: '0.009', credit_reduction: 45 },
    ]);
  });

  it('lines 7 10,000.00, 8 60.00, 11 63.00, 12 123.00, 14 63.00; 1a blank, 1b and 2 checked', () => {
    expect(l.line_7_total_taxable_wages).toBe(10000);
    expect(l.line_8_futa_before_adjustments).toBe(60);
    expect(l.line_11_credit_reduction).toBe(63);
    expect(l.line_12_total_futa).toBe(123);
    expect(l.line_14_balance_due).toBe(63);
    expect([l.line_1a_state, l.line_1b_multi_state, l.line_2_credit_reduction]).toEqual([null, true, true]);
    expect(l.quarterly_liabilities).toBeNull();
  });
});

describe('the credit reduction lands on 16d, the fourth quarter', () => {
  // Instructions for Form 940 (2026), line 16: the credit reduction liability
  // «should be recorded as being incurred in the fourth quarter». 100 workers in
  // CA paid 7,000.00 each in Q1, 2026 at 0.015: line 7 700,000.00, line 8
  // 4,200.00, line 11 10,500.00, line 12 14,700.00; 16a 4,200.00, 16d 10,500.00.
  const rows: Form940Inputs['rows'] = [];
  for (let w = 1; w <= 100; w++) rows.push({ employee: `C${w}`, quarter: 1, paid_on: '2026-03-27', state: 'CA', payments: '7000.00', exempt: '0' });
  const l = form940Lines({ rows, boxes: NO_BOXES, booked: '0', deposits: '0', creditReduction: { CA: '0.0150' }, ...LAW_2026 });

  it('16a 4,200.00, 16b and 16c 0.00, 16d 10,500.00, 17 14,700.00', () => {
    expect(l.line_11_credit_reduction).toBe(10500);
    expect(l.quarterly_liabilities).toEqual({ q1: 4200, q2: 0, q3: 0, q4: 10500 });
    expect(l.line_17_total_liability).toBe(14700);
  });
});

describe('wages with no state are counted on line 7 and left off Schedule A', () => {
  const l = form940Lines({
    rows: [{ employee: 'N', quarter: 1, paid_on: '2026-01-30', state: null, payments: '5000.00', exempt: '0' }],
    boxes: NO_BOXES, booked: '30.00', deposits: '0', creditReduction: { CA: '0.0150' }, ...LAW_2026,
  });

  it('line 7 5,000.00, line 11 0.00, and the 5,000.00 are named', () => {
    expect(l.line_7_total_taxable_wages).toBe(5000);
    expect(l.line_11_credit_reduction).toBe(0);
    expect(l.schedule_a).toEqual({ states: [], credit_reduction: [] });
    expect(l.futa_wages_without_state).toBe(5000);
    expect([l.line_1a_state, l.line_1b_multi_state, l.line_2_credit_reduction]).toEqual([null, false, false]);
  });
});
