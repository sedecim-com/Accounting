import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import {
  baseDeLaVida,
  calculateStraightLine,
  rowToPost,
  type DepreciationInput,
  type DepreciationResult,
} from '../../../src/services/assets/depreciation-math.js';
import { DepreciationMethod } from '../../../src/types/index.js';

/**
 * MNE-001-862 (#1066), part 2c · Depreciation posts cents, and the last month
 * closes the life against what was POSTED.
 *
 * THE FIGURES, BY HAND.
 *
 *   10,000.00 over 36 months is 277.7777… a month. Each month is the
 *   difference of two cumulative figures, each half-up to the cent:
 *     after 1: 277.78 · after 2: 555.56 · after 3: 833.33 · after 4: 1,111.11
 *     → 277.78, 277.78, 277.77, 277.78; after 12: 3,333.33; after 35:
 *     9,722.22, so the 36th is 277.78 and the life adds up to 10,000.00.
 *
 *   100,000.00 over 36 months, twenty months posted before at 2,777.7778
 *   (55,555.556 in the ledger): month 21 is 58,333.33 − 55,555.56 = 2,777.77.
 *   With months 21 to 35 posted (97,222.22 − 55,555.56 = 41,666.66), the
 *   ledger holds 97,222.216 and the 36th posts 2,777.784 cut down to
 *   2,777.78: 0.004 stays for the adjusting entry of MNE-001-863.
 *
 *   1,200.00 over 3 months, 400.00 a month whole; from 16 January by days,
 *   400 × 16/31 = 206.4516 → 206.45, then 400.00, 400.00 and 193.55.
 */

const january = (day = 1) => new Date(2026, 0, day);

const asset = (over: Partial<DepreciationInput> = {}): DepreciationInput => ({
  acquisition_cost: '10000.0000',
  salvage_value: '0.0000',
  useful_life_months: 36,
  depreciation_start_date: january(),
  method: DepreciationMethod.STRAIGHT_LINE,
  ...over,
});

const expenses = (rows: DepreciationResult[]): string[] => rows.map((f) => f.depreciation_expense);
const total = (rows: DepreciationResult[]): string =>
  rows.reduce((acc, f) => acc.plus(f.depreciation_expense), new Decimal(0)).toFixed(4);

describe('the schedule is in cents, and a month carries the fraction to the next', () => {
  it('10,000.00 over 36 months: 277.78, 277.78, 277.77, 277.78 … and the life adds up to 10,000.00', () => {
    const rows = calculateStraightLine(asset());
    expect(rows).toHaveLength(36);
    expect(expenses(rows).slice(0, 4)).toEqual(['277.7800', '277.7800', '277.7700', '277.7800']);
    expect(rows[2].accumulated_depreciation).toBe('833.3300');
    expect(rows[11].accumulated_depreciation).toBe('3333.3300');
    expect(rows[34].accumulated_depreciation).toBe('9722.2200');
    expect(rows[35].depreciation_expense).toBe('277.7800');
    expect(total(rows)).toBe('10000.0000');
    expect(rows[35].ending_book_value).toBe('0.0000');
  });

  it('no row of any figure holds a fraction of a cent', () => {
    const rows = calculateStraightLine(asset());
    for (const f of rows) {
      for (const v of [f.depreciation_expense, f.accumulated_depreciation, f.ending_book_value, f.beginning_book_value]) {
        expect(new Decimal(v).decimalPlaces(), v).toBeLessThanOrEqual(2);
      }
    }
  });

  it('by days from 16 January: 206.45, 400.00, 400.00, 193.55', () => {
    const rows = calculateStraightLine(
      asset({ acquisition_cost: '1200.0000', useful_life_months: 3, depreciation_start_date: january(16), convencion: 'proporcional_dias' })
    );
    expect(expenses(rows)).toEqual(['206.4500', '400.0000', '400.0000', '193.5500']);
  });

  it('a cost finer than a cent depreciates its base cut down to the cent: 1,000.005 spreads 1,000.00', () => {
    const input = asset({ acquisition_cost: '1000.0050', useful_life_months: 3 });
    expect(baseDeLaVida(input)).toBe('1000.0000');
    const rows = calculateStraightLine(input);
    // 1,000.005 / 3 = 333.335 → 333.34; after two 666.67; the rest 333.33.
    expect(expenses(rows)).toEqual(['333.3400', '333.3300', '333.3300']);
    expect(rows[2].ending_book_value).toBe('0.0050');
  });
});

describe('what the month posts is read against what was posted', () => {
  const hundred = asset({ acquisition_cost: '100000.0000' });
  const schedule = calculateStraightLine(hundred);
  const legacy = Array.from({ length: 20 }, (_, index) => ({ index, expense: '2777.7778' }));
  const months21to35 = schedule.slice(20, 35).map((f, j) => ({ index: 20 + j, expense: f.depreciation_expense }));

  it('nothing posted: the month is its row, and the book value is the cost less it', () => {
    const r = rowToPost({ cost: '10000.0000', base: '10000.0000', calendar: calculateStraightLine(asset()), index: 0, posted: [] });
    expect(r).toEqual({
      beginning_book_value: '10000.0000',
      depreciation_expense: '277.7800',
      accumulated_depreciation: '277.7800',
      ending_book_value: '9722.2200',
    });
  });

  it('after twenty months posted at 2,777.7778, month 21 posts 2,777.77 and the row says what the ledger holds', () => {
    const r = rowToPost({ cost: '100000.0000', base: '100000.0000', calendar: schedule, index: 20, posted: legacy });
    expect(r).toEqual({
      beginning_book_value: '44444.4440',
      depreciation_expense: '2777.7700',
      accumulated_depreciation: '58333.3260',
      ending_book_value: '41666.6740',
    });
  });

  it('the last month closes against the ledger: 2,777.784 cut down to 2,777.78, and 0.004 stays', () => {
    const r = rowToPost({ cost: '100000.0000', base: '100000.0000', calendar: schedule, index: 35, posted: [...legacy, ...months21to35] });
    expect(r?.depreciation_expense).toBe('2777.7800');
    expect(r?.accumulated_depreciation).toBe('99999.9960');
    expect(r?.ending_book_value).toBe('0.0040');
  });

  it('a first month posted by days (206.45) is completed by the last one: 593.55, and the life is 1,200.00', () => {
    const whole = calculateStraightLine(asset({ acquisition_cost: '1200.0000', useful_life_months: 3, depreciation_start_date: january(16) }));
    expect(expenses(whole)).toEqual(['400.0000', '400.0000', '400.0000']);
    const r = rowToPost({
      cost: '1200.0000', base: '1200.0000', calendar: whole, index: 2,
      posted: [{ index: 0, expense: '206.4500' }, { index: 1, expense: '400.0000' }],
    });
    expect(r).toEqual({
      beginning_book_value: '593.5500',
      depreciation_expense: '593.5500',
      accumulated_depreciation: '1200.0000',
      ending_book_value: '0.0000',
    });
  });

  it('a month never posted is not caught up by the last one', () => {
    const whole = calculateStraightLine(asset({ acquisition_cost: '1200.0000', useful_life_months: 3 }));
    const r = rowToPost({ cost: '1200.0000', base: '1200.0000', calendar: whole, index: 2, posted: [{ index: 0, expense: '400.0000' }] });
    expect(r?.depreciation_expense).toBe('400.0000');
    expect(r?.ending_book_value).toBe('400.0000');
  });

  it('never more than the base still holds: whole months posted, then by days, the tail posts nothing', () => {
    const byDays = calculateStraightLine(
      asset({ acquisition_cost: '1200.0000', useful_life_months: 3, depreciation_start_date: january(16), convencion: 'proporcional_dias' })
    );
    const posted = [{ index: 0, expense: '1000.0000' }];
    expect(rowToPost({ cost: '1200.0000', base: '1200.0000', calendar: byDays, index: 1, posted })?.depreciation_expense).toBe('200.0000');
    const all = [{ index: 0, expense: '400.0000' }, { index: 1, expense: '400.0000' }, { index: 2, expense: '400.0000' }];
    expect(rowToPost({ cost: '1200.0000', base: '1200.0000', calendar: byDays, index: 3, posted: all })?.depreciation_expense).toBe('0.0000');
  });

  it('a month after the life has no row', () => {
    expect(rowToPost({ cost: '10000.0000', base: '10000.0000', calendar: calculateStraightLine(asset()), index: 36, posted: [] })).toBeNull();
  });
});
