import { describe, expect, it } from 'vitest';
import { Decimal } from 'decimal.js';
import { restsThatAddUp } from '../../../src/services/payroll/common/employer-liability-service.js';

// MNE-001-1099: the row of the month keeps an amount, not whom it counted. What
// the runs that stay owe is written only when every choice of workers that adds
// up to the row leaves the same amount.
const workers = (...pairs: Array<[number, number]>) => pairs.map(([asked, stays]) => ({ asked: new Decimal(asked), stays: new Decimal(stays) }));
const rests = (row: string, ...pairs: Array<[number, number]>) =>
  restsThatAddUp(workers(...pairs), row, (asked, stays) => asked.plus(stays).equals(row))?.map((x) => x.toFixed(2)).sort();

describe('what stays in the row of the month when a run is taken out', () => {
  it('two workers with the same quota, one in each run: either one adds up, and they leave different amounts', () => {
    expect(rests('100', [100, 0], [0, 100])).toEqual(['0.00', '100.00']);
  });
  it('a cent apart, only one of them adds up', () => {
    expect(rests('100', [100, 0], [0, 100.01])).toEqual(['0.00']);
    expect(rests('100.01', [100, 0], [0, 100.01])).toEqual(['100.01']);
  });
  it('two choices that leave the same amount are one answer', () => {
    expect(rests('150', [100, 50], [100, 50])).toEqual(['50.00']);
  });
  it('nothing adds up: no answer', () => {
    expect(rests('99', [100, 0], [0, 100])).toEqual([]);
  });
  it('too many choices to follow: null, which the caller refuses as it refuses two answers', () => {
    const many = Array.from({ length: 30 }, (_, i): [number, number] => [2 ** i, 2 ** i]);
    expect(rests(String(2 ** 40), ...many)).toBeUndefined();
  });
});
