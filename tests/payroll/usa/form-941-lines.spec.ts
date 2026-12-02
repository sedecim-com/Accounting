import { describe, it, expect } from 'vitest';
import { form941Lines, quarterOf, type Form941Inputs } from '../../../src/services/payroll/usa/forms/form-941-generator.js';

// ============================================================
// MNE-001-980 (#1084) · FORM 941, LINES 1 TO 15, AS ITS INSTRUCTIONS SAY
//
// Form 941 and its Instructions (Rev. March 2026,
// https://www.irs.gov/instructions/i941) and Pub 15 (2026) §13
// (https://www.irs.gov/pub/irs-pdf/p15.pdf), read 2026-12-02:
//  · 5a «× 0.124», 5c «× 0.029», 5d «× 0.009»; 5e adds column 2;
//  · line 7, Pub 15: «multiply the total wages and tips for the quarter
//    subject to: Social security tax … by 6.2% (0.062); Medicare tax … by
//    1.45% (0.0145); and Additional Medicare Tax … by 0.9% (0.009). Compare
//    these amounts (the employee share of social security and Medicare taxes)
//    with the total social security and Medicare taxes actually withheld»;
//  · line 12 «can’t be less than zero»; 14 if 12 is more than 13; 15a if 13
//    is more than 12; «Never make an entry on both lines 14 and 15a».
// Hand figures, written before the code.
// ============================================================

const RATES_2026 = {
  ssRateEmployee: 0.062, ssRateEmployer: 0.062,
  medicareRateEmployee: 0.0145, medicareRateEmployer: 0.0145,
  additionalMedicareRate: 0.009, additionalMedicareThreshold: 200000,
};

/** Two monthly runs of 2026, 10,000.00 each to one employee, FIT 1,200.00 each. */
const TWO_MONTHLY_RUNS: Form941Inputs = {
  employees: 1,
  wages: '20000.00',
  fit: '2400.00',
  ss: { wages: '20000.00', employee: '1240.00', employer: '1240.00' },
  medicare: { wages: '20000.00', employee: '290.00', employer: '290.00' },
  additionalMedicare: { wages: '0', employee: '0' },
  deposits: '5000.00',
  rates: RATES_2026,
};

describe('two monthly runs of 10,000.00: lines 2 to 14', () => {
  const l = form941Lines(TWO_MONTHLY_RUNS);

  it('5a and 5c are the wages times the combined rate', () => {
    expect(l.line_5a_ss_wages).toBe(20000);
    expect(l.line_5a_ss_tax).toBe(2480);
    expect(l.line_5c_medicare_wages).toBe(20000);
    expect(l.line_5c_medicare_tax).toBe(580);
    expect(l.line_5d_additional_medicare_tax).toBe(0);
    expect(l.line_5e_total_ss_medicare_tax).toBe(3060);
  });

  it('6 = 3 + 5e, 7 = 0.00, 10 = 12 = 5,460.00', () => {
    expect(l.line_3_fit_withheld).toBe(2400);
    expect(l.line_6_total_taxes_before_adjustments).toBe(5460);
    expect(l.line_7_fractions_of_cents).toBe(0);
    expect(l.line_10_total_taxes_after_adjustments).toBe(5460);
    expect(l.line_12_total_taxes_after_adjustments).toBe(5460);
  });

  it('5,000.00 deposited: 460.00 due on line 14, nothing on 15', () => {
    expect(l.line_13_total_deposits).toBe(5000);
    expect(l.line_14_balance_due).toBe(460);
    expect(l.line_15_overpayment).toBe(0);
  });

  it('5,500.00 deposited: 40.00 overpaid on line 15, nothing on 14', () => {
    const over = form941Lines({ ...TWO_MONTHLY_RUNS, deposits: '5500.00' });
    expect(over.line_14_balance_due).toBe(0);
    expect(over.line_15_overpayment).toBe(40);
  });

  it('the lines this engine has no source for are zero, and line 4 is unchecked', () => {
    expect(l.line_4_no_ss_medicare).toBe(false);
    expect([l.line_5b_ss_tips, l.line_5b_ss_tips_tax, l.line_5f_section_3121q_tax]).toEqual([0, 0, 0]);
    expect([l.line_8_sick_pay, l.line_9_tips_and_group_term_life, l.line_11_qualified_small_business_credit]).toEqual([0, 0, 0]);
  });
});

describe('the fourth quarter of 2024: the wage base, Additional Medicare and fractions of cents', () => {
  // A: 16,600.00 of the 56,000.00 paid fits under 168,600 (152,000 paid before);
  //    SS 1,029.20 each side, Medicare 812.00 each side, Additional 72.00 on 8,000.00.
  // B: 5 × 1,000.10 = 5,000.50; SS 62.01 × 5 = 310.05 each side; Medicare 14.50 × 5 = 72.50 each side.
  const Q4: Form941Inputs = {
    employees: 1,
    wages: '61000.50',
    fit: '9000.00',
    ss: { wages: '21600.50', employee: '1339.25', employer: '1339.25' },
    medicare: { wages: '61000.50', employee: '884.50', employer: '884.50' },
    additionalMedicare: { wages: '8000.00', employee: '72.00' },
    deposits: '0',
    rates: { ...RATES_2026, additionalMedicareThreshold: 200000 },
  };
  const l = form941Lines(Q4);

  it('column 2: 2,678.46 + 1,769.01 + 72.00 = 4,519.47', () => {
    expect(l.line_5a_ss_tax).toBe(2678.46);
    expect(l.line_5c_medicare_tax).toBe(1769.01);
    expect(l.line_5d_additional_medicare_wages).toBe(8000);
    expect(l.line_5d_additional_medicare_tax).toBe(72);
    expect(l.line_5e_total_ss_medicare_tax).toBe(4519.47);
  });

  it('line 7: withheld 2,295.75 less the employee share 1,339.23 + 884.51 + 72.00 = 2,295.74 is +0.01', () => {
    expect(l.line_7_fractions_of_cents).toBe(0.01);
    expect(l.line_12_total_taxes_after_adjustments).toBe(13519.48);
  });

  it('the employer share booked, 2,223.75, is 0.02 over the form’s 2,223.73', () => {
    expect(l.employer_share_booked).toBe(2223.75);
    expect(l.employer_share_on_form).toBe(2223.73);
  });

  it('a negative line 7 when less was withheld than the share', () => {
    const short = form941Lines({ ...Q4, ss: { ...Q4.ss, employee: '1339.20' } });
    // withheld 1,339.20 + 884.50 + 72.00 = 2,295.70 against 2,295.74
    expect(short.line_7_fractions_of_cents).toBe(-0.04);
    expect(short.line_12_total_taxes_after_adjustments).toBe(13519.43);
  });
});

describe('edges', () => {
  it('wages none of which are subject to social security or Medicare check line 4', () => {
    const l = form941Lines({
      ...TWO_MONTHLY_RUNS,
      ss: { wages: '0', employee: '0', employer: '0' },
      medicare: { wages: '0', employee: '0', employer: '0' },
    });
    expect(l.line_4_no_ss_medicare).toBe(true);
    expect(l.line_12_total_taxes_after_adjustments).toBe(2400);
  });

  it('a quarter without wages checks nothing and owes nothing', () => {
    const l = form941Lines({
      employees: 0, wages: '0', fit: '0',
      ss: { wages: '0', employee: '0', employer: '0' },
      medicare: { wages: '0', employee: '0', employer: '0' },
      additionalMedicare: { wages: '0', employee: '0' },
      deposits: '0', rates: RATES_2026,
    });
    expect(l.line_4_no_ss_medicare).toBe(false);
    expect(l.line_12_total_taxes_after_adjustments).toBe(0);
    expect(l.line_14_balance_due).toBe(0);
  });
});

describe('quarterOf', () => {
  it.each<[number, 1 | 2 | 3 | 4, string, string, string]>([
    [2024, 4, '2024-10-01', '2024-12-31', '2024-12-12'],
    [2026, 1, '2026-01-01', '2026-03-31', '2026-03-12'],
    [2026, 2, '2026-04-01', '2026-06-30', '2026-06-12'],
    [2026, 3, '2026-07-01', '2026-09-30', '2026-09-12'],
  ])('%i Q%i runs %s to %s; line 1 counts the period holding %s', (y, q, start, end, twelfth) => {
    expect(quarterOf(y, q)).toEqual({ start, end, twelfth });
  });
});
