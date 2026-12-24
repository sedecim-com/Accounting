import { describe, expect, it } from 'vitest';
import { annualIsr, annualTariffTax } from '../../../src/services/payroll/mx/annual-isr.js';
import type { TaxBracket } from '../../../src/services/payroll/tax-engine/tax-tables.js';

// ============================================================
// MNE-001-934 (#1402), part 1 · the annual ISR of one worker, by hand to the
// cent (LISR arts. 97 and 152; subsidy decree of DOF 01-05-2024, art. Tercero).
// The sheet over a migrated Postgres is in
// tests/integration/mne-001-934-annual-isr.int.spec.ts.
// ============================================================

const tariff = (rows: Array<[number, number | null, number, number]>): TaxBracket[] =>
  rows.map(([bracket_low, bracket_high, base_tax, rate], i) => ({ bracket_order: i + 1, bracket_low, bracket_high, base_tax, rate, data: {} }));

/** Anexo 8 of the RMF 2026, DOF 28-12-2025, heading II. */
const YEAR_2026 = tariff([
  [0.01, 10135.11, 0, 0.0192],
  [10135.12, 86022.11, 194.59, 0.064],
  [86022.12, 151176.19, 5051.37, 0.1088],
  [151176.2, 175735.66, 12140.13, 0.16],
  [175735.67, 210403.69, 16069.64, 0.1792],
  [210403.7, 424353.97, 22282.14, 0.2136],
  [424353.98, 668840.14, 67981.92, 0.2352],
  [668840.15, 1276925.98, 125485.07, 0.3],
  [1276925.99, 1702567.97, 307910.81, 0.32],
  [1702567.98, 5107703.92, 444116.23, 0.34],
  [5107703.93, null, 1601862.46, 0.35],
]);

describe('annualIsr', () => {
  it('ACCEPTANCE, by hand: 180,000.00 taxable, 16,500.00 withheld, no subsidy → 333.81 owed', () => {
    // 16,069.64 + 17.92 % x (180,000.00 - 175,735.67 = 4,264.33) = 16,069.64 + 764.167936 = 16,833.81
    expect(annualIsr({ taxableIncome: '180000', subsidy: '0', withheld: '16500' }, YEAR_2026)).toEqual({
      tax: '16833.81', afterSubsidy: '16833.81', difference: '333.81',
    });
  });

  it('ACCEPTANCE, by hand: 108,000.00 taxable, 6,427.80 of subsidy, 1,024.20 withheld → 9.44 in favor', () => {
    // 5,051.37 + 10.88 % x 21,977.88 = 5,051.37 + 2,391.193344 = 7,442.56; less 6,427.80 = 1,014.76
    expect(annualIsr({ taxableIncome: '108000', subsidy: '6427.80', withheld: '1024.20' }, YEAR_2026)).toEqual({
      tax: '7442.56', afterSubsidy: '1014.76', difference: '-9.44',
    });
  });

  it('a subsidy larger than the tax leaves no tax and hands nothing over (decree, art. Tercero fr. III)', () => {
    // 194.59 + 6.40 % x 49,864.88 = 3,385.94, less than 6,427.80
    expect(annualIsr({ taxableIncome: '60000', subsidy: '6427.80', withheld: '0' }, YEAR_2026)).toEqual({
      tax: '3385.94', afterSubsidy: '0.00', difference: '0.00',
    });
    expect(annualIsr({ taxableIncome: '60000', subsidy: '6427.80', withheld: '12.50' }, YEAR_2026).difference).toBe('-12.50');
  });

  it("the SAT's own example: the payroll filling guide, appendix 8, with the bracket of its year (2021)", () => {
    const guide = tariff([[144119.24, null, 15262.49, 0.2136]]);
    expect(annualIsr({ taxableIncome: '178447.00', subsidy: '0', withheld: '21796.46' }, guide)).toEqual({
      tax: '22594.90', afterSubsidy: '22594.90', difference: '798.44',
    });
  });
});

describe('annualTariffTax', () => {
  it.each([
    ['0', '0.00'],
    ['10135.11', '194.59'], // the end of a bracket is the fixed quota of the next
    ['10135.12', '194.59'],
    ['210403.69', '22282.15'], // 16,069.64 + 17.92 % x 34,668.02 = 22,282.149184; the next quota is 22,282.14
    ['5107703.93', '1601862.46'],
    ['6000000', '1914166.08'], // 1,601,862.46 + 35 % x 892,296.07 = 1,914,166.0845
  ])('%s of taxable income gives %s', (income, tax) => {
    expect(annualTariffTax(income, YEAR_2026).toFixed(2)).toBe(tax);
  });
});
