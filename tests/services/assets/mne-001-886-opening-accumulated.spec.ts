import { describe, it, expect } from 'vitest';
import {
  calculateStraightLine,
  rowToPost,
  type DepreciationInput,
  type PostedMonth,
} from '../../../src/services/assets/depreciation-math.js';
import { depreciableBaseOf, openingAccumulated } from '../../../src/services/assets/asset-service.js';
import { DepreciationMethod } from '../../../src/types/index.js';
import type { AppError } from '../../../src/utils/errors.js';

/**
 * MNE-001-886 (#1069), part 1 · An asset that enters the register with months
 * already depreciated in another system carries that figure, and the run
 * reads it as what the ledger held before its first month.
 *
 * THE ISSUE'S CASE, BY HAND. A machine of 240,000.00 from January 2024 at
 * 120 months enters in January 2027 with 72,000.00 already depreciated:
 *
 *   240,000.00 / 120                       = 2,000.00 a month
 *   January 2027 is month 37 (index 36)    → 2,000.00
 *   after it                                 74,000.00 accumulated, 166,000.00 in books
 *   months 37 to 119 posted (83 × 2,000)   = 166,000.00; with the opening, 238,000.00
 *   month 120 (index 119)                  → 2,000.00, and the life adds up to 240,000.00
 *
 * The months before entry (indexes 0 to 35) are the opening's, not «never
 * posted»: without an opening they stay uncaught, as before.
 */

const machine = (over: Partial<DepreciationInput> = {}): DepreciationInput => ({
  acquisition_cost: '240000.0000',
  salvage_value: '0.0000',
  useful_life_months: 120,
  depreciation_start_date: new Date(2024, 0, 1),
  method: DepreciationMethod.STRAIGHT_LINE,
  ...over,
});
const calendar = calculateStraightLine(machine());
const months = (from: number, to: number, expense = '2000.0000'): PostedMonth[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ index: from + i, expense }));
const row = (index: number, posted: PostedMonth[], opening?: string) =>
  rowToPost({ cost: '240000.0000', base: '240000.0000', calendar, index, posted, opening });

describe('the run reads the opening as what the ledger held', () => {
  it('January 2027 posts 2,000.00 and leaves 74,000.00 accumulated and 166,000.00 in books', () => {
    expect(row(36, [], '72000.0000')).toEqual({
      beginning_book_value: '168000.0000',
      depreciation_expense: '2000.0000',
      accumulated_depreciation: '74000.0000',
      ending_book_value: '166000.0000',
    });
  });

  it('the last month closes the life against cost less salvage, the opening included', () => {
    expect(row(119, months(36, 118), '72000.0000')).toMatchObject({
      depreciation_expense: '2000.0000',
      accumulated_depreciation: '240000.0000',
      ending_book_value: '0.0000',
    });
  });

  it('an opening a cent short of the schedule is closed by the last month', () => {
    expect(row(119, months(36, 118), '71999.9900')?.depreciation_expense).toBe('2000.0100');
  });

  it('an opening ahead of the schedule ends the life early, never above the base', () => {
    expect(row(36, [], '239000.0000')?.depreciation_expense).toBe('1000.0000');
    expect(row(37, months(36, 36, '1000.0000'), '239000.0000')).toMatchObject({
      depreciation_expense: '0.0000',
      ending_book_value: '0.0000',
    });
  });

  it('without an opening the months never posted are still not caught up', () => {
    expect(row(119, months(36, 118))?.depreciation_expense).toBe('2000.0000');
    expect(row(119, months(36, 118))?.ending_book_value).toBe('72000.0000');
  });
});

describe('the opening at registration', () => {
  const key = (act: () => unknown): string | undefined => {
    try {
      act();
    } catch (e) {
      return (e as AppError).messageKey?.key;
    }
    return undefined;
  };

  it('none is zero; a figure keeps the four decimals of the column', () => {
    expect(openingAccumulated(undefined, '240000.0000')).toBe('0.0000');
    expect(openingAccumulated('72000.00', '240000.0000')).toBe('72000.0000');
    expect(openingAccumulated('240000.00', '240000.0000')).toBe('240000.0000');
  });

  it('is refused by key when it is not a number, is negative or exceeds the depreciable base', () => {
    expect(key(() => openingAccumulated('abc', '240000.0000'))).toBe('error.VALIDATION_ERROR.asset.amount_not_a_number');
    expect(key(() => openingAccumulated('-1', '240000.0000'))).toBe('error.VALIDATION_ERROR.asset.opening_accumulated_negative');
    expect(key(() => openingAccumulated('230000.01', '230000.0000'))).toBe('error.VALIDATION_ERROR.asset.opening_accumulated_exceeds_base');
  });

  it('the base is the one the governing schedule spreads: less salvage on the life, the whole cost on the LISR rate', () => {
    const typed = { cost: '240000.0000', salvage: '10000.0000', lifeMonths: 120, taxRate: '0.1000' };
    expect(depreciableBaseOf({ ...typed, method: DepreciationMethod.STRAIGHT_LINE, base: 'vida_util_nif' })).toBe('230000.0000');
    expect(depreciableBaseOf({ ...typed, method: DepreciationMethod.STRAIGHT_LINE, base: 'tasa_lisr' })).toBe('240000.0000');
    expect(depreciableBaseOf({ ...typed, taxRate: null, method: DepreciationMethod.STRAIGHT_LINE, base: 'tasa_lisr' })).toBe('230000.0000');
  });

  it('a car under the art. 36 cap opens against its capped base in the tax schedule, never in the books (MNE-001-916)', () => {
    const car = { cost: '240000.0000', salvage: '10000.0000', lifeMonths: 120, taxRate: '0.2500', taxBase: '175000.0000', method: DepreciationMethod.STRAIGHT_LINE };
    expect(depreciableBaseOf({ ...car, base: 'tasa_lisr' })).toBe('175000.0000');
    expect(depreciableBaseOf({ ...car, base: 'vida_util_nif' })).toBe('230000.0000');
  });
});
