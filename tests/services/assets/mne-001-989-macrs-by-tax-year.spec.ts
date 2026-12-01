import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import {
  MACRS_CLASSES,
  calculateDepreciation,
  calculateMACRS,
  type DepreciationInput,
  type DepreciationResult,
} from '../../../src/services/assets/depreciation-math.js';
import { macrsClassOf } from '../../../src/services/assets/asset-service.js';
import { DepreciationMethod } from '../../../src/types/index.js';
import { AppError } from '../../../src/utils/errors.js';

/**
 * MNE-001-989 (#124) · MACRS BY TAX YEAR, WITH THE ASSET'S CLASS WRITTEN.
 *
 * IRS Pub. 946 (2025), Appendix A, Chart 1: GDS, half-year convention, classes
 * 3, 5, 7 and 10, «Month or Quarter Placed in Service: Any» → Table A-1. Each
 * percentage of the table is a TAX YEAR's, whatever the month the asset was
 * placed in service. Develop spread the first percentage over six months
 * from that month and each next one over twelve: only a July asset matched.
 *
 * THE FIGURES, BY HAND (10,000.00, 5-year: 20 %, 32 %, 19.2 %, 11.52 %,
 * 11.52 %, 5.76 %; calendar tax year):
 *
 *   March 2026     2026: 2,000.00 over March–December, 200.00 a month.
 *                  2027: 3,200.00. 2028: 1,920.00. 2029 and 2030: 1,152.00.
 *                  2031: 576.00 over January–June, 96.00 a month. 64 months.
 *                  Develop: 6 × 333.33 + 4 × 266.67 = 3,066.67 in 2026, and
 *                  2 × 266.67 + 10 × 160.00 + … = 2,773.33 in 2027.
 *   July 2026      2026: 2,000.00 over six months, cumulative at the cent:
 *                  333.33, 666.67, 1,000.00, 1,333.33, 1,666.67, 2,000.00.
 *   November 2026  2026: 2,000.00 = 1,000.00 + 1,000.00. 2027: 3,200.00.
 *   Tax year from July (FY2026 = July 2025 – June 2026), March 2026: the
 *                  first tax year holds March–June, 500.00 a month; FY2027
 *                  3,200.00.
 *   12,345.67, 7-year, March 2026: 14.29 % = 1,764.196… → 1,764.20, 176.42 a
 *                  month; 24.49 % → 3,023.45; 17.49 % → 2,159.26; 12.49 % →
 *                  1,541.97; 8.93 % → 1,102.47; 8.92 % → 1,101.23; 8.93 % →
 *                  1,102.47; the last year is the rest, 12,345.67 − 11,795.05
 *                  = 550.62, which is also 4.46 % (550.6169 → 550.62).
 */

const MACRS = DepreciationMethod.MACRS;

const asset = (over: Partial<DepreciationInput> = {}): DepreciationInput => ({
  acquisition_cost: '10000.0000',
  salvage_value: '0.0000',
  useful_life_months: 60,
  depreciation_start_date: new Date(2026, 2, 1),
  method: MACRS,
  macrs_class: '5-year',
  tax_year_start_month: 1,
  ...over,
});

/** The schedule's expense summed by tax year, the year named by the year it ends in. */
function byTaxYear(rows: DepreciationResult[], startMonth: number): Record<number, string> {
  const out: Record<number, Decimal> = {};
  for (const r of rows) {
    const d = r.period_start_date;
    const year = startMonth === 1 || d.getMonth() + 1 < startMonth ? d.getFullYear() : d.getFullYear() + 1;
    out[year] = (out[year] ?? new Decimal(0)).plus(r.depreciation_expense);
  }
  return Object.fromEntries(Object.entries(out).map(([y, v]) => [y, v.toFixed(2)]));
}

const expenses = (rows: DepreciationResult[]) => rows.map((r) => new Decimal(r.depreciation_expense).toFixed(2));

/** The message key a thrown error carries. */
function keyOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof AppError ? err.messageKey?.key : `not keyed: ${(err as Error).message}`;
  }
  return undefined;
}

describe('MNE-001-989 · each percentage of Table A-1 is a tax year', () => {
  it('March: 2,000.00 in 2026 and 3,200.00 in 2027, not 3,066.67 and 2,773.33', () => {
    const rows = calculateMACRS(asset());
    expect(byTaxYear(rows, 1)).toEqual({
      2026: '2000.00', 2027: '3200.00', 2028: '1920.00', 2029: '1152.00', 2030: '1152.00', 2031: '576.00',
    });
    expect(rows).toHaveLength(64);
    expect(expenses(rows).slice(0, 10)).toEqual(new Array(10).fill('200.00'));
    expect(expenses(rows).slice(58)).toEqual(new Array(6).fill('96.00'));
    expect(rows[63].ending_book_value).toBe('0.0000');
  });

  it('July: six months of 2026 carry 20 %, at the cent', () => {
    const rows = calculateMACRS(asset({ depreciation_start_date: new Date(2026, 6, 1) }));
    expect(expenses(rows).slice(0, 6)).toEqual(['333.33', '333.34', '333.33', '333.33', '333.34', '333.33']);
    expect(byTaxYear(rows, 1)).toMatchObject({ 2026: '2000.00', 2027: '3200.00', 2031: '576.00' });
  });

  it('November: two months of 2026 carry 20 %', () => {
    const rows = calculateMACRS(asset({ depreciation_start_date: new Date(2026, 10, 1) }));
    expect(expenses(rows).slice(0, 2)).toEqual(['1000.00', '1000.00']);
    expect(byTaxYear(rows, 1)).toMatchObject({ 2026: '2000.00', 2027: '3200.00' });
  });

  it('a tax year that starts in July: March 2026 is the fourth-to-last month of FY2026', () => {
    const rows = calculateMACRS(asset({ tax_year_start_month: 7 }));
    expect(expenses(rows).slice(0, 4)).toEqual(['500.00', '500.00', '500.00', '500.00']);
    expect(byTaxYear(rows, 7)).toMatchObject({ 2026: '2000.00', 2027: '3200.00', 2028: '1920.00' });
  });

  it('a 7-year asset of 12,345.67: every year at the cent, the last the rest, the life its cost', () => {
    const rows = calculateMACRS(asset({ acquisition_cost: '12345.6700', macrs_class: '7-year' }));
    expect(byTaxYear(rows, 1)).toEqual({
      2026: '1764.20', 2027: '3023.45', 2028: '2159.26', 2029: '1541.97',
      2030: '1102.47', 2031: '1101.23', 2032: '1102.47', 2033: '550.62',
    });
    expect(expenses(rows)[0]).toBe('176.42');
    expect(rows.every((r) => new Decimal(r.depreciation_expense).decimalPlaces() <= 2)).toBe(true);
    expect(rows[rows.length - 1].accumulated_depreciation).toBe('12345.6700');
  });

  it('every class recovers its whole cost, and its first year is its first percentage', () => {
    const first: Record<string, string> = {
      '3-year': '3333.00', '5-year': '2000.00', '7-year': '1429.00',
      '10-year': '1000.00', '15-year': '500.00', '20-year': '375.00',
    };
    for (const cls of MACRS_CLASSES) {
      const rows = calculateMACRS(asset({ macrs_class: cls }));
      expect(byTaxYear(rows, 1)[2026], cls).toBe(first[cls]);
      expect(rows[rows.length - 1].accumulated_depreciation, cls).toBe('10000.0000');
    }
  });

  it('the first-month convention of the panel does not move a month across the tax year', () => {
    const rows = calculateDepreciation(
      asset({ depreciation_start_date: new Date(2026, 2, 15), convencion: 'proporcional_dias' })
    );
    expect(byTaxYear(rows, 1)).toMatchObject({ 2026: '2000.00', 2027: '3200.00' });
  });
});

describe('MNE-001-989 · the class is written, never assumed', () => {
  it('a MACRS asset with no class is refused by key, naming the classes; no 5-year default', () => {
    expect(keyOf(() => calculateMACRS(asset({ macrs_class: undefined })))).toBe(
      'error.VALIDATION_ERROR.asset.macrs_class_missing'
    );
    expect(() => calculateMACRS(asset({ macrs_class: undefined }))).toThrow(
      /3-year, 5-year, 7-year, 10-year, 15-year, 20-year/
    );
  });

  it('a class the table does not have is refused by key', () => {
    expect(keyOf(() => calculateMACRS(asset({ macrs_class: '4-year' })))).toBe(
      'error.VALIDATION_ERROR.asset.macrs_class_unknown'
    );
  });

  it('registration: MACRS takes its class, a class without MACRS is refused, the rest stay null', () => {
    expect(macrsClassOf(MACRS, DepreciationMethod.STRAIGHT_LINE, '7-year')).toBe('7-year');
    expect(macrsClassOf(DepreciationMethod.STRAIGHT_LINE, MACRS, ' 7-year ')).toBe('7-year');
    expect(keyOf(() => macrsClassOf(MACRS, DepreciationMethod.STRAIGHT_LINE, undefined))).toBe(
      'error.VALIDATION_ERROR.asset.macrs_class_missing'
    );
    expect(keyOf(() => macrsClassOf(MACRS, undefined, 'seven'))).toBe(
      'error.VALIDATION_ERROR.asset.macrs_class_unknown'
    );
    expect(keyOf(() => macrsClassOf(DepreciationMethod.STRAIGHT_LINE, DepreciationMethod.STRAIGHT_LINE, '5-year'))).toBe(
      'error.VALIDATION_ERROR.asset.macrs_class_without_macrs'
    );
    expect(macrsClassOf(DepreciationMethod.STRAIGHT_LINE, DepreciationMethod.STRAIGHT_LINE, undefined)).toBeNull();
  });

  it('an edit keeps the class written, and refuses MACRS on an asset that has none', () => {
    expect(macrsClassOf(MACRS, DepreciationMethod.STRAIGHT_LINE, undefined, '10-year')).toBe('10-year');
    expect(keyOf(() => macrsClassOf(MACRS, DepreciationMethod.STRAIGHT_LINE, undefined, null))).toBe(
      'error.VALIDATION_ERROR.asset.macrs_class_missing'
    );
  });
});
