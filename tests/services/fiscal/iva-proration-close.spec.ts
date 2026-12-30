import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import { placeMonth, type MonthRead, type MonthTaken } from '../../../src/services/fiscal/iva-proration-close.js';

// ============================================================
// MNE-001-1431 · TWO MONTHS OF THE CLOSE, BY EVERY ROUTE
//
// Two bills of 14.58 with 2.01 of VAT, on two accounts, half paid each month: 1.01 and 1.00 released of each, 1.0050
// each month in the paper. Whatever the proportions, the answers of each month and the version that closed the first
// one, 1130 ends at zero and no expense is a cent away from what it owes. The one way to end a cent apart is that no
// expense had a fraction for it: the determination alone credits 1.01 and 1.01 of a bill for taxed acts only.
// ============================================================

type Answer = 'taxed_only' | 'mixed' | 'exempt_only';
const ANSWERS: Answer[] = ['taxed_only', 'mixed', 'exempt_only'];
const FACTORS = ['0', '0.108', '0.3', '0.3333', '0.5', '0.6666', '0.9999'];
const PAID = new Decimal('1.0050');
const sum = (all: Decimal[]): Decimal => all.reduce((a, b) => a.plus(b), new Decimal(0));

function monthOf(n: 0 | 1, factor: string, answers: readonly Answer[]): MonthRead {
  const released = new Decimal(n === 0 ? '1.01' : '1.00');
  const credited = sum(answers.map((a) => (a === 'taxed_only' ? PAID : a === 'mixed' ? PAID.times(factor) : new Decimal(0))));
  return {
    month: `2026-0${n + 1}`, released: released.times(2), roundings: 4,
    credited: credited.toDecimalPlaces(4).toDecimalPlaces(2),
    shares: [
      ...answers.map((a, i) => ({
        account: `61${i}0`,
        exact: a === 'taxed_only' ? new Decimal(0) : a === 'mixed' ? PAID.times(new Decimal(1).minus(factor)) : released,
      })),
      { account: null, exact: new Decimal(0) },
    ],
    ahead: answers.map((a, i) => ({
      account: `61${i}0`, exemptOnly: a === 'exempt_only', before: new Decimal(n === 0 ? 0 : '0.0050'), after: new Decimal(n === 0 ? '0.0050' : 0),
    })),
  };
}

const answersOfTwo = ANSWERS.flatMap((a) => ANSWERS.map((b) => [a, b] as const));

describe('placeMonth: the second month starts with what the first one left', () => {
  it.each([['this version', false], ['the version before', true]])('the first month closed by %s: 1130 ends at zero, or no expense could take the cent', (_, before) => {
    const wrong: string[] = [];
    for (const first of answersOfTwo) for (const second of answersOfTwo) for (const f1 of FACTORS) for (const f2 of FACTORS) {
      const then = monthOf(0, f1, first);
      // The version before rounded each account alone, from the paper's figure.
      const one = before
        ? sum(first.map((a) => PAID.times(a === 'taxed_only' ? 0 : a === 'mixed' ? new Decimal(1).minus(f1) : 1).toDecimalPlaces(2)))
        : sum(placeMonth([then], new Map(), then.month).cents);
      const afterFirst = then.released.minus(then.credited).minus(one);
      const taken = new Map<string, MonthTaken>([[then.month, { close: one, determination: then.credited }]]);
      const own = monthOf(1, f2, second);
      const { cents, unexplained } = placeMonth([monthOf(0, f1, second), own], taken, own.month);
      const left = afterFirst.plus(own.released).minus(own.credited).minus(sum(cents));
      const far = cents.some((c, i) => c.minus(own.shares[i].exact).abs().greaterThanOrEqualTo('0.015'));
      const floor = own.shares.map((x) => x.exact.toDecimalPlaces(2, Decimal.ROUND_FLOOR));
      const canTake = own.shares.some((x, i) => x.account !== null && !x.exact.equals(floor[i]) && cents[i].greaterThan(floor[i]) === left.isNegative());
      const settled = left.isZero() || (left.abs().equals('0.01') && !canTake && second.some((a) => a !== 'mixed'));
      if (!settled || far || unexplained.length > 0 || (!before && afterFirst.isNegative())) {
        wrong.push(`${first.join()} ${f1} then ${second.join()} ${f2}: ${afterFirst.toFixed(2)}, ${cents.join(' ')}, ends ${left.toFixed(2)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('a month the entries took more or less from than it rounds is named, and nothing of it is taken', () => {
    const [first, own] = [monthOf(0, '0.3', ['mixed', 'mixed']), monthOf(1, '0.3', ['mixed', 'mixed'])];
    const plan = placeMonth([first, own], new Map([[first.month, { close: new Decimal('3.00'), determination: first.credited }]]), own.month);
    expect(plan.unexplained.map((u) => [u.month, u.apart.toFixed(2)])).toEqual([['2026-01', '-1.59']]);
    expect(sum(plan.cents).toFixed(2)).toBe('1.41');
  });

  it('a first month closed after the second leaves what the second, in force, counted on', () => {
    const [first, second] = [monthOf(0, '0.3', ['exempt_only', 'exempt_only']), monthOf(1, '0.3', ['exempt_only', 'exempt_only'])];
    const inForce = new Map([[second.month, { close: new Decimal('1.41'), determination: new Decimal('0.60') }]]);
    expect(placeMonth([first, second], inForce, first.month).cents.map((c) => c.toFixed(2))).toEqual(['1.01', '1.00', '0.00']);
  });
});
