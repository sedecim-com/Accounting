import { describe, it, expect } from 'vitest';
import {
  form941Lines,
  form941Liabilities,
  form941Line16,
  type Form941Day,
  type Form941Line16Inputs,
} from '../../../src/services/payroll/usa/forms/form-941-generator.js';

// ============================================================
// MNE-001-980 (#1084), part 2 · FORM 941 LINE 16 AND SCHEDULE B
//
// Instructions for Form 941 (Rev. March 2026, https://www.irs.gov/pub/irs-prior/i941--2026.pdf),
// Instructions for Schedule B (Form 941) (Rev. June 2025, https://www.irs.gov/instructions/i941sb)
// and Pub 15 (2026) §13 (https://www.irs.gov/pub/irs-pdf/p15.pdf), read 2026-12-02:
//  · box 1: «If line 12 is less than $2,500 or line 12 on the prior quarterly
//    return was less than $2,500, and you didn’t incur a $100,000 next-day
//    deposit obligation during the current quarter»; «If you meet the de minimis
//    exception based on the prior quarter and line 12 for the current quarter is
//    $100,000 or more, you must provide a record of your federal tax liability»;
//  · box 2: «enter your tax liability for each month … in the month that
//    corresponds to the dates you paid wages»; box 3: Schedule B, «the spaces
//    that correspond to the dates you paid wages»; either total «must equal line 12»;
//  · Pub 15: «Don’t make any changes to your record of federal tax liability …
//    for current period adjustments. The amounts reported on the record reflect
//    the actual amounts you withheld».
// Hand figures, written before the code.
// ============================================================

const RATES = {
  ssRateEmployee: 0.062, ssRateEmployer: 0.062,
  medicareRateEmployee: 0.0145, medicareRateEmployer: 0.0145,
  additionalMedicareRate: 0.009, additionalMedicareThreshold: 200000,
};

const day = (payDate: string, fit: string, ss: [string, string], med: [string, string], addl = '0'): Form941Day => ({
  payDate, fit, ssWages: ss[0], ssWithheld: ss[1], medicareWages: med[0], medicareWithheld: med[1], additionalMedicareWithheld: addl,
});

/** 10,000.00 of wages, FIT 1,200.00, FICA withheld 620.00 + 145.00: 2,730.00 with the employer share. */
const monthlyRun = (payDate: string): Form941Day => day(payDate, '1200.00', ['10000.00', '620.00'], ['10000.00', '145.00']);
/** FIT 84,700.00 on 100,000.00 of wages: 84,700 + 6,200 × 2 + 1,450 × 2 = 100,000.00. */
const bigRun = (payDate: string): Form941Day => day(payDate, '84700.00', ['100000.00', '6200.00'], ['100000.00', '1450.00']);

const THRESHOLDS = { exception: '2500.0000', record: '100000.0000' };

const inputs = (days: Form941Day[], over: Partial<Form941Line16Inputs> = {}): Form941Line16Inputs => {
  const liabilities = form941Liabilities(days, RATES);
  const line12 = liabilities.reduce((s, d) => s + d.liability, 0);
  return {
    liabilities, line12: Math.round(line12 * 100) / 100, priorQuarterLine12: '6000.00', thresholds: THRESHOLDS,
    nextDayInQuarter: false, semiweekly: false, ...over,
  };
};

describe('form941Liabilities: what each pay date owes', () => {
  it('two monthly runs: 1,200 + 620 + 145 withheld + 765 of employer share = 2,730.00 a day', () => {
    expect(form941Liabilities([monthlyRun('2026-01-30'), monthlyRun('2026-02-27')], RATES)).toEqual([
      { day: '2026-01-30', liability: 2730 },
      { day: '2026-02-27', liability: 2730 },
    ]);
  });

  it('three days of 1,000.10: the employer share by cumulative rounding, the days add up to line 12, line 7 is not spread', () => {
    // Withheld each day 62.01 + 14.50 = 76.51. Employer share, cumulative:
    //   1,000.10: (124.01 − 62.01) + (29.00 − 14.50) = 76.50
    //   2,000.20: (248.02 − 124.01) + (58.01 − 29.00) = 153.02 → 76.52
    //   3,000.30: (372.04 − 186.02) + (87.01 − 43.50) = 229.53 → 76.51
    const days = ['2026-01-09', '2026-01-23', '2026-02-06'].map((d) => day(d, '0', ['1000.10', '62.01'], ['1000.10', '14.50']));
    const liabilities = form941Liabilities(days, RATES);
    expect(liabilities.map((d) => d.liability)).toEqual([153.01, 153.03, 153.02]);
    const lines = form941Lines({
      employees: 1, wages: '3000.30', fit: '0',
      ss: { wages: '3000.30', employee: '186.03', employer: '186.03' },
      medicare: { wages: '3000.30', employee: '43.50', employer: '43.50' },
      additionalMedicare: { wages: '0', employee: '0' }, deposits: '0', rates: RATES,
    });
    expect(lines.line_7_fractions_of_cents).toBe(0.01);
    expect(lines.line_12_total_taxes_after_adjustments).toBe(459.06);
    expect(153.01 + 153.03 + 153.02).toBeCloseTo(459.06, 10);
  });

  it('adds the Additional Medicare withheld, which has no employer share, and sorts the days', () => {
    const later = day('2024-12-27', '0', ['0', '0'], ['8000.00', '116.00'], '72.00');
    const earlier = day('2024-12-13', '0', ['0', '0'], ['8000.00', '116.00']);
    // 8,000.00: 232.00 − 116.00 = 116.00; 16,000.00: 464.00 − 232.00 = 232.00 → 116.00
    expect(form941Liabilities([later, earlier], RATES)).toEqual([
      { day: '2024-12-13', liability: 232 },
      { day: '2024-12-27', liability: 304 },
    ]);
  });
});

describe('form941Line16: which box, and the record it carries', () => {
  it('monthly, 5,460.00, the prior quarter 6,000.00: box 2, 2,730.00 / 2,730.00 / 0.00', () => {
    expect(form941Line16(inputs([monthlyRun('2026-01-30'), monthlyRun('2026-02-27')]))).toEqual({
      box: 2, months: [2730, 2730, 0], schedule_b: null, total: 5460,
    });
  });

  it('semiweekly: box 3, Schedule B by the day wages were paid', () => {
    expect(form941Line16(inputs([monthlyRun('2026-01-30'), monthlyRun('2026-02-27')], { semiweekly: true }))).toEqual({
      box: 3, months: null, total: 5460,
      schedule_b: [{ day: '2026-01-30', liability: 2730 }, { day: '2026-02-27', liability: 2730 }],
    });
  });

  it('100,000.00 on Friday 13 March made a next-day deposit: box 3 for the whole quarter, 105,460.00', () => {
    const r = form941Line16(inputs([monthlyRun('2026-01-30'), monthlyRun('2026-02-27'), bigRun('2026-03-13')], {
      nextDayInQuarter: true, semiweekly: true, priorQuarterLine12: '2000.00',
    }));
    expect(r).toEqual({
      box: 3, months: null, total: 105460,
      schedule_b: [
        { day: '2026-01-30', liability: 2730 },
        { day: '2026-02-27', liability: 2730 },
        { day: '2026-03-13', liability: 100000 },
      ],
    });
  });

  it('line 12 of 2,499.99: box 1 and no record', () => {
    expect(form941Line16(inputs([day('2026-02-27', '2499.99', ['0', '0'], ['0', '0'])], { semiweekly: true }))).toEqual({
      box: 1, months: null, schedule_b: null, total: null,
    });
  });

  it('line 12 of exactly 2,500.00 is not under the threshold: box 2', () => {
    expect(form941Line16(inputs([day('2026-02-27', '2500.00', ['0', '0'], ['0', '0'])])).box).toBe(2);
  });

  it('the prior quarter’s filed return under 2,500.00: box 1, though this quarter is 5,460.00', () => {
    expect(form941Line16(inputs([monthlyRun('2026-01-30'), monthlyRun('2026-02-27')], { priorQuarterLine12: '2000.00' })))
      .toEqual({ box: 1, months: null, schedule_b: null, total: null });
  });

  it('no prior return on file: the prior-quarter rule is not applied', () => {
    expect(form941Line16(inputs([monthlyRun('2026-01-30'), monthlyRun('2026-02-27')], { priorQuarterLine12: null })).box)
      .toBe(2);
  });

  it('box 1 by the prior quarter with 120,000.00 this quarter: the record goes with it, by month or by day', () => {
    const days = [day('2026-01-15', '60000.00', ['0', '0'], ['0', '0']), day('2026-02-13', '60000.00', ['0', '0'], ['0', '0'])];
    expect(form941Line16(inputs(days, { priorQuarterLine12: '2000.00' }))).toEqual({
      box: 1, months: [60000, 60000, 0], schedule_b: null, total: 120000,
    });
    expect(form941Line16(inputs(days, { priorQuarterLine12: '2000.00', semiweekly: true }))).toEqual({
      box: 1, months: null, total: 120000,
      schedule_b: [{ day: '2026-01-15', liability: 60000 }, { day: '2026-02-13', liability: 60000 }],
    });
  });

  it('a next-day obligation in the quarter takes box 1 away, even with the prior quarter under 2,500.00', () => {
    const r = form941Line16(inputs([bigRun('2026-03-13')], { nextDayInQuarter: true, semiweekly: true, priorQuarterLine12: '0.00' }));
    expect(r.box).toBe(3);
    expect(r.total).toBe(100000);
  });
});
