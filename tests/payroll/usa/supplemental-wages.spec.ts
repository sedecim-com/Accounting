import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import Decimal from 'decimal.js';

vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, legalParameterAt: vi.fn() };
});

import { legalParameterAt, LegalParameterUnavailableError } from '../../../src/services/jurisdiction/legal-parameters.js';
import {
  SUPPLEMENTAL_KEYS,
  US_SUPPLEMENTAL_WAGE_METHOD_POLICY,
  isSupplementalLine,
  supplementalFigures,
  supplementalFit,
  usSupplementalWageMethodOf,
  type SupplementalHistory,
  type UsSupplementalFigures,
} from '../../../src/services/payroll/usa/federal/supplemental-wages.js';
import type { TaxOutput } from '../../../src/services/payroll/tax-engine/tax-engine.interface.js';
import type { AppError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-977 (#91) · A US SUPPLEMENTAL PAYMENT WITHHOLDS BY THE METHOD THE PANEL CHOSE
//
// IRS Publication 15 (2026), section 7 «Supplemental Wages»
// (https://www.irs.gov/pub/irs-prior/p15--2026.pdf and https://www.irs.gov/publications/p15,
// read 2026-12-02):
//   «1. If you withheld income tax from an employee’s regular wages in the current or
//    immediately preceding calendar year, you can use one of the following methods for the
//    supplemental wages. a. Withhold a flat 22% (no other percentage allowed). b. […] add the
//    supplemental wages to […] the regular wages […] Subtract the tax already withheld […]»
//   «2. If you didn’t withhold income tax from the employee’s regular wages in the current or
//    immediately preceding calendar year, use method 1b.»
//   «If you pay supplemental wages with regular wages but don’t specify the amount of each,
//    withhold federal income tax as if the total were a single payment for a regular payroll period.»
//   «If a supplemental wage payment, together with other supplemental wage payments made to the
//    employee during the calendar year, exceeds $1 million, the excess is subject to withholding
//    at 37% […] without regard to the employee’s Form W-4.»
//
// Hand figures, written before the code. The worksheet below is Pub 15-T 2026 Worksheet 1A for
// a single employee paid biweekly, 2020+ W-4, box unchecked: (26 × wages − 8,600) on the
// STANDARD single schedule, ÷ 26, cents at the end.
//   regular 2,000: 43,400 → 1,240 + 12 % × 23,500 = 4,060 ÷ 26 = 156.15.
//   A. 5,000 paid separately, flat: 5,000 × 22 % = 1,100.00.
//   B. aggregate with the last regular 2,000: 7,000 → 182,000 − 8,600 = 173,400 → 17,966 +
//      24 % × 60,200 = 32,414 ÷ 26 = 1,246.69; − 156.15 = 1,090.54.
//      Pub 15 Example 4: bonus 1,000 → 3,000: 69,400 → 5,800 + 22 % × 11,500 = 8,330 ÷ 26 =
//      320.38 − 156.15 = 164.23; then 2,000 → 5,000: 121,400 → 17,966 + 24 % × 8,200 = 19,934
//      ÷ 26 = 766.69 − 156.15 − 164.23 = 446.31.
//   C. 990,000 of supplemental wages before, 50,000 now, flat: 10,000 × 22 % = 2,200.00 +
//      40,000 × 37 % = 14,800.00 → 17,000.00. Aggregate, 999,000 before, 5,000 now, last regular
//      2,000 (156.15): 1,000 aggregated → 320.38 − 156.15 = 164.23 + 4,000 × 37 % = 1,480.00
//      → 1,644.23. 1,200,000 before, 10,000 now: all 37 % → 3,700.00, whatever the method.
//   D. Regular 2,000 and an identified 5,000 in one paycheck: flat 156.15 + 1,100.00 = 1,256.15;
//      aggregate 1,246.69.
//   E. No income tax withheld from regular wages this year or last, flat chosen: aggregate is
//      mandatory. Last regular 300 (0.00): 5,300 → 137,800 − 8,600 = 129,200 → 17,966 + 24 % ×
//      16,000 = 21,806 ÷ 26 = 838.69. No regular wages ever: 5,000 alone → 766.69.
// ============================================================

const SINGLE_2026: Array<[number, number | null, number, number]> = [
  [0, 7500, 0, 0], [7500, 19900, 0, 0.1], [19900, 57900, 1240, 0.12], [57900, 113200, 5800, 0.22],
  [113200, 209275, 17966, 0.24], [209275, 263725, 41024, 0.32], [263725, 648100, 58448, 0.35], [648100, null, 192979.25, 0.37],
];

/** Pub 15-T 2026 Worksheet 1A, single, biweekly, 2020+ W-4, box unchecked. */
async function worksheet(wages: Decimal): Promise<TaxOutput> {
  const annual = Decimal.max(0, wages.times(26).minus(8600));
  const [low, , base, rate] = SINGLE_2026.find(([a, b]) => annual.gte(a) && (b === null || annual.lt(b)))!;
  const tax = new Decimal(base).plus(annual.minus(low).times(rate)).dividedBy(26).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return {
    jurisdiction: 'US-FEDERAL',
    tax_type: 'fit',
    tax_amount: tax.toNumber(),
    taxable_wages_used: wages.toNumber(),
    rate_applied: rate,
    notes: `Pub 15-T Worksheet 1A 2026, single: adjusted annual ${annual.toFixed(2)}`,
  };
}

const FIGURES: UsSupplementalFigures = {
  optionalFlatRate: '0.2200',
  mandatoryFlatRate: '0.3700',
  mandatoryThreshold: '1000000.0000',
};

const history = (over: Partial<SupplementalHistory> = {}): SupplementalHistory => ({
  supplementalYtd: new Decimal(0),
  withheldFromRegularWages: true,
  aggregate: { paychecks: ['r1'], wages: new Decimal(2000), withheld: new Decimal(156.15) },
  ...over,
});

const flat = { method: 'flat_rate', answeredByFirm: true } as const;
const aggregate = { method: 'aggregate', answeredByFirm: true } as const;

async function fit(args: {
  method: typeof flat | typeof aggregate;
  history?: SupplementalHistory;
  regular?: number;
  supplemental: number;
  exempt?: boolean;
}) {
  return supplementalFit({
    method: args.method,
    exempt: args.exempt,
    figures: FIGURES,
    history: args.history ?? history(),
    regularWages: new Decimal(args.regular ?? 0),
    supplementalWages: new Decimal(args.supplemental),
    worksheet,
  });
}

describe('the worksheet stub reproduces the regular paycheck', () => {
  it('2,000 biweekly → 156.15', async () => expect((await worksheet(new Decimal(2000))).tax_amount).toBe(156.15));
});

describe('A · paid separately, by the optional flat rate', () => {
  it('5,000 → 1,100.00, and the detail names the method and the rate', async () => {
    const r = await fit({ method: flat, supplemental: 5000 });
    expect(r.output.tax_amount).toBe(1100);
    expect(r.output.rate_applied).toBe(0.22);
    expect(r.detail).toMatchObject({
      method_chosen: 'flat_rate',
      answered_by_firm: true,
      method_applied: 'flat_rate',
      reason: null,
      supplemental_wages: '5000.00',
      optional_withheld: '1100.00',
      mandatory_wages: '0.00',
      fit_withheld: '1100.00',
    });
    expect(r.output.notes).toMatch(/flat rate 22%/);
  });
});

describe('B · paid separately, by the aggregate method', () => {
  it('5,000 with the last regular 2,000 → 1,246.69 − 156.15 = 1,090.54', async () => {
    const r = await fit({ method: aggregate, supplemental: 5000 });
    expect(r.output.tax_amount).toBe(1090.54);
    expect(r.detail).toMatchObject({
      method_applied: 'aggregate',
      aggregated_with: { paychecks: ['r1'], wages: '2000.00', already_withheld: '156.15', tax_on_total: '1246.69' },
    });
  });

  it('Pub 15 Example 4: a second bonus of the period adds the first and subtracts what both withheld → 446.31', async () => {
    const first = await fit({ method: aggregate, supplemental: 1000 });
    expect(first.output.tax_amount).toBe(164.23);
    const second = await fit({
      method: aggregate,
      supplemental: 2000,
      history: history({ aggregate: { paychecks: ['r1', 's1'], wages: new Decimal(3000), withheld: new Decimal(320.38) } }),
    });
    expect(second.output.tax_amount).toBe(446.31);
  });

  it('with no regular wages ever, the payment is withheld as a regular payment of its own → 766.69', async () => {
    const r = await fit({ method: aggregate, supplemental: 5000, history: history({ aggregate: null, withheldFromRegularWages: false }) });
    expect(r.output.tax_amount).toBe(766.69);
    expect(r.detail).toMatchObject({ aggregated_with: null });
  });
});

describe('C · the excess over $1,000,000 of supplemental wages in the year is withheld at 37 %, by law', () => {
  it('flat: 990,000 before and 50,000 now → 2,200.00 + 14,800.00 = 17,000.00', async () => {
    const r = await fit({ method: flat, supplemental: 50000, history: history({ supplementalYtd: new Decimal(990000) }) });
    expect(r.output.tax_amount).toBe(17000);
    expect(r.detail).toMatchObject({
      supplemental_ytd_before: '990000.00',
      mandatory_threshold: '1000000.00',
      optional_wages: '10000.00',
      optional_withheld: '2200.00',
      mandatory_wages: '40000.00',
      mandatory_rate: '0.3700',
      mandatory_withheld: '14800.00',
    });
  });

  it('aggregate: 999,000 before and 5,000 now → 164.23 on the 1,000 aggregated + 1,480.00 → 1,644.23', async () => {
    const r = await fit({ method: aggregate, supplemental: 5000, history: history({ supplementalYtd: new Decimal(999000) }) });
    expect(r.output.tax_amount).toBe(1644.23);
  });

  it.each([flat, aggregate])('already over the threshold, all of it at 37 % whatever the panel says (%o) → 3,700.00', async (method) => {
    const r = await fit({ method, supplemental: 10000, history: history({ supplementalYtd: new Decimal(1200000) }) });
    expect(r.output.tax_amount).toBe(3700);
    expect(r.output.rate_applied).toBe(0.37);
    expect(r.detail).toMatchObject({ optional_wages: '0.00', mandatory_withheld: '3700.00' });
  });
});

describe('D · paid with regular wages in one paycheck, its amount specified', () => {
  it('flat: the regular wages by the worksheet and the bonus at 22 % → 156.15 + 1,100.00 = 1,256.15', async () => {
    const r = await fit({ method: flat, regular: 2000, supplemental: 5000, history: history({ withheldFromRegularWages: false, aggregate: null }) });
    expect(r.output.tax_amount).toBe(1256.15);
    expect(r.detail).toMatchObject({ method_applied: 'flat_rate', regular_wages: '2000.00', regular_withheld: '156.15' });
  });

  it('aggregate: one regular payment of 7,000 → 1,246.69', async () => {
    const r = await fit({ method: aggregate, regular: 2000, supplemental: 5000 });
    expect(r.output.tax_amount).toBe(1246.69);
  });
});

describe('E · no income tax withheld from regular wages this year or last: the aggregate method is mandatory', () => {
  it('flat chosen, regular 300 withheld 0.00 → aggregate 838.69, and the detail says why', async () => {
    const r = await fit({
      method: flat,
      supplemental: 5000,
      history: history({ withheldFromRegularWages: false, aggregate: { paychecks: ['r0'], wages: new Decimal(300), withheld: new Decimal(0) } }),
    });
    expect(r.output.tax_amount).toBe(838.69);
    expect(r.detail).toMatchObject({
      method_chosen: 'flat_rate',
      method_applied: 'aggregate',
      reason: 'no_income_tax_withheld_from_regular_wages',
    });
    expect(r.output.notes).toMatch(/no income tax withheld from regular wages/);
  });

  it('flat chosen, a paycheck whose own regular wages withhold 0.00 → aggregate on the whole', async () => {
    const r = await fit({ method: flat, regular: 300, supplemental: 5000, history: history({ withheldFromRegularWages: false, aggregate: null }) });
    expect(r.output.tax_amount).toBe(838.69);
    expect(r.detail).toMatchObject({ method_applied: 'aggregate', reason: 'no_income_tax_withheld_from_regular_wages' });
  });
});

describe('what is a supplemental line', () => {
  it.each([
    ['regular', {}, false],
    ['regular', { is_supplemental: true }, true],
    ['bonus', {}, true],
    ['bonus', { is_supplemental: false }, false],
    ['off_cycle', {}, false],
    ['final', { is_supplemental: true }, true],
  ] as const)('a %s run, line %o → %s', (runType, line, expected) => {
    expect(isSupplementalLine(runType, line)).toBe(expected);
  });
});

describe('the panel answer', () => {
  it('is spelled once', () => expect(US_SUPPLEMENTAL_WAGE_METHOD_POLICY).toBe('us_supplemental_wage_method'));

  it.each(['flat_rate', 'aggregate'])('%s is understood', (v) => expect(usSupplementalWageMethodOf(v)).toBe(v));

  it('an unknown answer is refused by key, never defaulted', () => {
    let err: unknown;
    try {
      usSupplementalWageMethodOf('percentage');
    } catch (e) {
      err = e;
    }
    expect((err as AppError).code).toBe('VALIDATION_ERROR');
    expect((err as AppError).messageKey).toMatchObject({
      key: 'error.VALIDATION_ERROR.payroll.policy.us_supplemental_wage_method',
      params: { value: 'percentage', known: 'flat_rate, aggregate' },
    });
  });
});

describe('the three figures of the law, read by key on the pay date', () => {
  beforeEach(() => {
    (legalParameterAt as Mock).mockReset();
  });

  it('are spelled once, for the registry of readers', () => {
    expect(SUPPLEMENTAL_KEYS).toEqual({
      optionalFlatRate: 'fit.supplemental.optional_flat_rate',
      mandatoryFlatRate: 'fit.supplemental.mandatory_flat_rate',
      mandatoryThreshold: 'fit.supplemental.mandatory_threshold',
    });
  });

  it('read on the pay date', async () => {
    const values: Record<string, string> = {
      'fit.supplemental.optional_flat_rate': '0.2200',
      'fit.supplemental.mandatory_flat_rate': '0.3700',
      'fit.supplemental.mandatory_threshold': '1000000.0000',
    };
    (legalParameterAt as Mock).mockImplementation(async (_j: string, key: string) => ({ value: values[key] }));
    expect(await supplementalFigures('2026-07-17')).toEqual(FIGURES);
    expect((legalParameterAt as Mock).mock.calls.map((c: unknown[]) => c.slice(0, 3))).toEqual([
      ['US', 'fit.supplemental.optional_flat_rate', '2026-07-17'],
      ['US', 'fit.supplemental.mandatory_flat_rate', '2026-07-17'],
      ['US', 'fit.supplemental.mandatory_threshold', '2026-07-17'],
    ]);
  });

  it('a gap refuses by key, naming it and the day: no fallback rate', async () => {
    (legalParameterAt as Mock).mockImplementation(async (_j: string, key: string, onDate: string) => {
      throw new LegalParameterUnavailableError('US', key, onDate, 'not_yet_in_force', 'no row');
    });
    const err = (await supplementalFigures('2023-07-17').catch((e: unknown) => e)) as AppError;
    expect(err.code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect(err.messageKey).toMatchObject({ params: { key: 'fit.supplemental.optional_flat_rate', date: '2023-07-17', gap: 'not_yet_in_force' } });
  });
});

describe('G · a Form W-4 that claims exemption (MNE-001-1123)', () => {
  // Pub 15-T (2026): an employee who claims exemption «shall have no federal income tax withheld
  // from their paychecks except in the case of certain supplemental wages» — the mandatory 37 %.
  it('5,000 by the flat rate withholds 0.00, and says why', async () => {
    const r = await fit({ method: flat, supplemental: 5000, exempt: true });
    expect(r.output.tax_amount).toBe(0);
    expect(r.detail).toMatchObject({ exempt: true, optional_withheld: '0.00', reason: 'form_w4_claims_exemption' });
    expect(r.output.notes).toMatch(/claims exemption/);
  });
  it('the aggregate method withholds 0.00 too', async () => {
    const r = await fit({ method: aggregate, supplemental: 5000, exempt: true });
    expect(r.output.tax_amount).toBe(0);
  });
  it('the mandatory 37 % still applies over 1,000,000: 1,000,000 before, 5,000 now → 1,850.00', async () => {
    const r = await fit({ method: flat, supplemental: 5000, exempt: true, history: history({ supplementalYtd: new Decimal(1000000) }) });
    expect(r.output.tax_amount).toBe(1850);
  });
});
