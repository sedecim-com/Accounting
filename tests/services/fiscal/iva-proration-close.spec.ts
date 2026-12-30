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

/** What a close in force debits 6100, 6110… */
const debits = (...each: Array<Decimal | string>): Map<string, Decimal> => new Map(each.map((d, i) => [`61${i}0`, new Decimal(d)]));

/** Whether an expense of the month still has a fraction to round toward what is left in 1130. */
const canTake = (own: MonthRead, cents: Decimal[], left: Decimal): boolean => own.shares.some((x, i) => {
  const floor = x.exact.toDecimalPlaces(2, Decimal.ROUND_FLOOR);
  return x.account !== null && !x.exact.equals(floor) && cents[i].greaterThan(floor) === left.isNegative();
});

const answersOfTwo = ANSWERS.flatMap((a) => ANSWERS.map((b) => [a, b] as const));

describe('placeMonth: the second month starts with what the first one left', () => {
  it.each([['this version', false], ['the version before', true]])('the first month closed by %s: 1130 ends at zero, or no expense could take the cent', (_, before) => {
    const wrong: string[] = [];
    for (const first of answersOfTwo) for (const second of answersOfTwo) for (const f1 of FACTORS) for (const f2 of FACTORS) {
      const then = monthOf(0, f1, first);
      // The version before rounded each account alone, from the paper's figure.
      const each = before
        ? first.map((a) => PAID.times(a === 'taxed_only' ? 0 : a === 'mixed' ? new Decimal(1).minus(f1) : 1).toDecimalPlaces(2))
        : placeMonth([then], new Map(), then.month).cents;
      const one = sum(each);
      const afterFirst = then.released.minus(then.credited).minus(one);
      const taken = new Map<string, MonthTaken>([[then.month, { close: one, determination: then.credited, toExpenses: debits(...each) }]]);
      const own = monthOf(1, f2, second);
      const { cents, unexplained } = placeMonth([monthOf(0, f1, second), own], taken, own.month);
      const left = afterFirst.plus(own.released).minus(own.credited).minus(sum(cents));
      const far = cents.some((c, i) => c.minus(own.shares[i].exact).abs().greaterThanOrEqualTo('0.015'));
      const settled = left.isZero() || (left.abs().equals('0.01') && !canTake(own, cents, left) && second.some((a) => a !== 'mixed'));
      if (!settled || far || unexplained.length > 0 || (!before && afterFirst.isNegative())) {
        wrong.push(`${first.join()} ${f1} then ${second.join()} ${f2}: ${afterFirst.toFixed(2)}, ${cents.join(' ')}, ends ${left.toFixed(2)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('a month the entries took more or less from than it rounds is named, and nothing of it is taken', () => {
    const [first, own] = [monthOf(0, '0.3', ['mixed', 'mixed']), monthOf(1, '0.3', ['mixed', 'mixed'])];
    const plan = placeMonth([first, own], new Map([[first.month, { close: new Decimal('3.00'), determination: first.credited, toExpenses: debits('1.50', '1.50') }]]), own.month);
    expect(plan.unexplained.map((u) => [u.month, u.apart.toFixed(2)])).toEqual([['2026-01', '-1.59']]);
    expect(sum(plan.cents).toFixed(2)).toBe('1.41');
  });

  it('a first month closed after the second leaves what the second, in force, counted on', () => {
    const [first, second] = [monthOf(0, '0.3', ['exempt_only', 'exempt_only']), monthOf(1, '0.3', ['exempt_only', 'exempt_only'])];
    const inForce = new Map([[second.month, { close: new Decimal('1.41'), determination: new Decimal('0.60'), toExpenses: debits('0.71', '0.70') }]]);
    expect(placeMonth([first, second], inForce, first.month).cents.map((c) => c.toFixed(2))).toEqual(['1.01', '1.00', '0.00']);
  });

  // Bills half paid in January. The ones whose answer changed after January was closed are on accounts of their own; the
  // others share one account and never change. What comes back in February comes from the accounts that changed, one cent
  // of each at most, and never more than the entries are apart, however many bills beside them wait for their half cent.
  it('a cent comes back only from an expense whose answer changed, however many bills beside it wait', () => {
    const wrong: string[] = [];
    const world = (n: 0 | 1, changed: Answer, moved: number, beside: number, still: Answer, factor: string): MonthRead => {
      const answers = [...Array.from({ length: moved }, () => changed), ...Array.from({ length: beside }, () => still)];
      const one = monthOf(n, factor, answers);
      const name = (i: number) => (i < moved ? `61${i}0` : '6900');
      const exact = new Map<string, Decimal>();
      answers.forEach((_, i) => exact.set(name(i), (exact.get(name(i)) ?? new Decimal(0)).plus(one.shares[i].exact)));
      return {
        ...one, released: new Decimal(n === 0 ? '1.01' : '1.00').times(answers.length), roundings: answers.length * 2,
        shares: [...[...exact].map(([account, e]) => ({ account, exact: e })), { account: null, exact: new Decimal(0) }],
        ahead: one.ahead.map((a, i) => ({ ...a, account: name(i) })),
      };
    };
    const twoMonths = (was: Answer, is: Answer, moved: number, beside: number, still: Answer, factor: string) => {
      const then = world(0, was, moved, beside, still, factor);
      const each = placeMonth([then], new Map(), then.month).cents;
      const closed: MonthTaken = {
        close: sum(each), determination: then.credited, toExpenses: new Map(then.shares.flatMap((x, i) => (x.account ? [[x.account, each[i]] as const] : []))),
      };
      const own = world(1, is, moved, beside, still, factor);
      const { cents } = placeMonth([world(0, is, moved, beside, still, factor), own], new Map([[then.month, closed]]), own.month);
      return { own, cents, left: then.released.minus(then.credited).minus(sum(each)).plus(own.released).minus(own.credited).minus(sum(cents)) };
    };
    for (const was of ANSWERS) for (const is of ANSWERS) for (const still of ANSWERS) for (const factor of ['0', '0.3', '0.5']) {
      for (const moved of [1, 2, 3]) for (const beside of [0, 1, 2, 3, 4, 7]) {
        if (was === is) continue;
        const { own, cents, left } = twoMonths(was, is, moved, beside, still, factor);
        const at = own.shares.findIndex((x) => x.account === '6900');
        const beyond = at >= 0 && cents[at].minus(own.shares[at].exact).abs().greaterThanOrEqualTo('0.01');
        const far = cents.some((c, i) => c.minus(own.shares[i].exact).abs().greaterThanOrEqualTo('0.015'));
        // The determinations credit 1.01 and 1.01 of a taxed bill of 2.01: that cent is of no expense. It stays with no change of
        // answer too, unless a mixed one beside it had a fraction to take it in the first month.
        const alone = left.equals(still === 'taxed_only' ? '-0.01' : twoMonths(is, is, moved, beside, still, factor).left);
        const settled = left.isZero() || (alone && !canTake(own, cents, left));
        if (beyond || far || !settled) wrong.push(`${moved} ${was} to ${is} beside ${beside} ${still}, ${factor}: ${cents.join(' ')}, ends ${left.toFixed(2)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each([[0], [2], [4], [40]])('two bills no longer for exempt acts, beside %i for taxed acts on one account: that account is not touched', (beside) => {
    const answers = (first: Answer): Answer[] => [first, first, ...Array.from({ length: beside }, (): Answer => 'taxed_only')];
    const of = (n: 0 | 1, first: Answer): MonthRead => {
      const m = monthOf(n, '0.3', answers(first));
      const [a, b] = m.shares;
      return {
        ...m, released: new Decimal(n === 0 ? '1.01' : '1.00').times(beside + 2), roundings: beside * 2 + 4,
        shares: [a, b, { account: '6130', exact: new Decimal(0) }, { account: null, exact: new Decimal(0) }],
        ahead: m.ahead.map((x, i) => (i < 2 ? x : { ...x, account: '6130' })),
      };
    };
    const then = of(0, 'exempt_only');
    const { cents } = placeMonth([of(0, 'taxed_only'), of(1, 'taxed_only')], new Map([[then.month, {
      close: new Decimal('2.02'), determination: then.credited, toExpenses: debits('1.01', '1.01'),
    }]]), '2026-02');
    expect(cents.map((c) => c.toFixed(2))).toEqual(['0.00', '-0.01', '0.00', '0.00']);
    const next = of(1, 'taxed_only');
    expect(then.released.minus(then.credited).minus('2.02').plus(next.released).minus(next.credited).minus(sum(cents)).toFixed(2)).toBe('0.00');
  });
});
