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
      bill: String(i), account: `61${i}0`, exemptOnly: a === 'exempt_only', before: new Decimal(n === 0 ? 0 : '0.0050'), after: new Decimal(n === 0 ? '0.0050' : 0),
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

// ============================================================
// COMPANIES AT RANDOM, AGAINST A LEDGER OF THEIR OWN
//
// One to ten bills on one to three accounts, paid in one to three parts over two to four months, with answers that change
// after a month was closed. The ledger here adds what was released and takes out what each entry took, and knows which bill
// changed; it uses nothing of the program but the plan.
// ============================================================

interface Bill { account: string; vat: number; total: number; paid: Record<number, number>; answer: Answer }
interface Company { bills: Bill[]; factors: string[]; changes: Array<{ month: number; bill: number; to: Answer }> }

/** Numbers that repeat from one run to the next. */
function numbers(seed: number): (from: number, to: number) => number {
  let state = seed;
  return (from, to) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return from + ((t ^ (t >>> 14)) >>> 0) % (to - from + 1);
  };
}

const paidUpTo = (b: Bill, month: number): number => Object.entries(b.paid).reduce((s, [m, p]) => s + (Number(m) <= month ? p : 0), 0);
const vatOf = (b: Bill, paid: number, decimals: number): Decimal => new Decimal(b.vat).times(paid).dividedBy(b.total).dividedBy(100).toDecimalPlaces(decimals);
const inMonth = (b: Bill, month: number, decimals: number): Decimal => vatOf(b, paidUpTo(b, month), decimals).minus(vatOf(b, paidUpTo(b, month - 1), decimals));
const aheadOf = (b: Bill, month: number): Decimal => {
  const paid = paidUpTo(b, month);
  return paid === 0 || paid === b.total ? new Decimal(0) : vatOf(b, paid, 2).minus(vatOf(b, paid, 4));
};

function readOf({ bills, factors }: Company, month: number): MonthRead {
  const paid = bills.filter((b) => b.paid[month]);
  const of = (answer: Answer) => sum(paid.filter((b) => b.answer === answer).map((b) => inMonth(b, month, 4)));
  const exact = new Map<string, Decimal>();
  const add = (account: string, d: Decimal) => exact.set(account, (exact.get(account) ?? new Decimal(0)).plus(d));
  for (const b of paid) {
    add(b.account, b.answer === 'exempt_only' ? inMonth(b, month, 2)
      : b.answer === 'mixed' ? inMonth(b, month, 4).times(new Decimal(1).minus(factors[month])) : new Decimal(0));
  }
  const ahead = bills.map((b, i) => ({
    bill: String(i), account: b.account, exemptOnly: b.answer === 'exempt_only', before: aheadOf(b, month - 1), after: aheadOf(b, month),
  })).filter((a) => !a.before.isZero() || !a.after.isZero());
  ahead.forEach((a) => add(a.account, new Decimal(0)));
  return {
    month: `2026-0${month + 1}`, released: sum(paid.map((b) => inMonth(b, month, 2))), ahead, roundings: paid.length + exact.size,
    credited: of('taxed_only').plus(of('mixed').times(factors[month])).toDecimalPlaces(4).toDecimalPlaces(2),
    shares: [...[...exact].map(([account, e]) => ({ account, exact: e })), { account: null, exact: new Decimal(0) }],
  };
}

/** Closes and determines every month in order. What each draft moves, 1130 after each month, and what is wrong of each. */
function closeAll(company: Company): Array<{ moves: string; left: string; wrong: string[] }> {
  const bills = company.bills.map((b) => ({ ...b }));
  const taken = new Map<string, MonthTaken>();
  const charged = new Map<string, Decimal>();
  let held = new Decimal(0);
  return company.factors.map((_, n) => {
    for (const c of company.changes) if (c.month === n) bills[c.bill].answer = c.to;
    const read = company.factors.slice(0, n + 1).map((__, m) => readOf({ ...company, bills }, m));
    const own = read[n];
    const { cents, unexplained } = placeMonth(read, taken, own.month);
    const toExpenses = new Map(own.shares.flatMap((x, i) => (x.account && !cents[i].isZero() ? [[x.account, cents[i]] as const] : [])));
    const wrong = unexplained.map(() => 'unexplained');
    held = held.plus(own.released).minus(own.credited).minus(sum([...toExpenses.values()]));
    const back = sum([...toExpenses.values()].filter((d) => d.isNegative())).negated();
    if (back.greaterThan(0) && held.greaterThanOrEqualTo(back)) wrong.push(`gives ${back.toFixed(2)} back that 1130 was not short of`);
    for (const [account, d] of toExpenses) {
      const before = charged.get(account) ?? new Decimal(0);
      if (d.isNegative() && before.plus(d).isNegative()) wrong.push(`${account} gives back ${d.toFixed(2)} of ${before.toFixed(2)} charged`);
      charged.set(account, before.plus(d));
    }
    if (held.isNegative() && canTake(own, cents, held)) wrong.push(`1130 at ${held.toFixed(2)}, and an expense was rounded up`);
    taken.set(own.month, { close: toExpenses.size > 0 ? sum([...toExpenses.values()]) : null, determination: own.credited, toExpenses });
    return { moves: [...toExpenses].map(([a, d]) => `${a} ${d.toFixed(2)}`).sort().join(', '), left: held.toFixed(2), wrong };
  });
}

function companyOf(seed: number): Company {
  const upTo = numbers(seed);
  const pick = <T>(all: readonly T[]): T => all[upTo(0, all.length - 1)];
  const months = upTo(2, 4);
  const accounts = ['6110', '6120', '6130'].slice(0, upTo(1, 3)).map((account) => ({ account, answer: pick(ANSWERS) }));
  const bills = Array.from({ length: upTo(1, 10) }, (): Bill => {
    const paid: Record<number, number> = {};
    const parts = pick([[729, 729], [729, 729], [361, 1097], [488, 970], [486, 486, 486], [1458]]);
    const first = upTo(0, months - 1);
    parts.forEach((p, i) => { const m = Math.min(first + i, months - 1); paid[m] = (paid[m] ?? 0) + p; });
    return { ...pick(accounts), vat: 201, total: 1458, paid };
  });
  // The answer of a whole account changes, once or twice, or none does.
  const changes = Array.from({ length: upTo(0, 2) }, () => ({ month: upTo(1, months - 1), account: pick(accounts).account, to: pick(ANSWERS) }))
    .flatMap(({ month, account, to }) => bills.flatMap((b, bill) => (b.account === account ? [{ month, bill, to }] : [])));
  const usual = pick(FACTORS);
  return { bills, changes, factors: Array.from({ length: months }, () => (upTo(0, 1) ? usual : pick([...FACTORS, '0.9950']))) };
}

/** The same company after months of purchases paid whole, on the same accounts, whose answers never change. */
function withMonthsBefore(company: Company, seed: number): { company: Company; months: number } {
  const upTo = numbers(seed);
  const months = upTo(1, 2);
  const whole = Array.from({ length: months * 2 }, (_, i): Bill => ({
    account: ['6110', '6120', '6130'][upTo(0, 2)], vat: [100, 201, 3200][upTo(0, 2)], total: 1000, paid: { [Math.floor(i / 2)]: 1000 }, answer: ANSWERS[upTo(0, 2)],
  }));
  return {
    months,
    company: {
      factors: [...Array.from({ length: months }, () => ['0.9950', '0.5', '0.3333'][upTo(0, 2)]), ...company.factors],
      bills: [...whole, ...company.bills.map((b) => ({ ...b, paid: Object.fromEntries(Object.entries(b.paid).map(([m, p]) => [Number(m) + months, p])) }))],
      changes: company.changes.map((c) => ({ ...c, month: c.month + months, bill: c.bill + whole.length })),
    },
  };
}

describe('placeMonth: random companies whose answers change after a close', () => {
  // 3,000 companies, three hundred in each case: the CI measures the coverage of the whole sweep.
  const HUNDREDS = Array.from({ length: 10 }, (_, i) => i * 300 + 1);
  const LAST = 299;

  it.each(HUNDREDS)('from company %i: no expense gives back more than the closes took to it, nor more than 1130 is short of', (first) => {
    const wrong: string[] = [];
    for (let seed = first; seed <= first + LAST; seed++) {
      closeAll(companyOf(seed)).forEach((m, i) => m.wrong.forEach((w) => wrong.push(`company ${seed}, month ${i + 1}: ${w}`)));
    }
    expect(wrong).toEqual([]);
  });

  it.each(HUNDREDS)('from company %i: months already tied before it change no cent of any draft', (first) => {
    const wrong: string[] = [];
    let compared = 0;
    for (let seed = first; seed <= first + LAST; seed++) {
      const alone = closeAll(companyOf(seed));
      const { company, months } = withMonthsBefore(companyOf(seed), seed);
      const after = closeAll(company);
      if (after.slice(0, months).some((m) => m.left !== '0.00')) continue;
      compared++;
      const [a, b] = [alone, after.slice(months)].map((all) => all.map((m) => m.moves).join(' | '));
      if (a !== b) wrong.push(`company ${seed}: ${a}, and after ${months} months ${b}`);
    }
    expect(compared).toBeGreaterThan(150);
    expect(wrong).toEqual([]);
  });

  // The review's case: two roundings down of 6130 in tied months passed for a cent it had taken.
  it.each([0, 1, 2, 5])('after %i tied months, 6110 gives back the 0.02 its close took over and 6130 nothing', (tied) => {
    const half = (account: string, answer: Answer): Bill => ({ account, vat: 201, total: 1458, paid: { [tied]: 729, [tied + 1]: 729 }, answer });
    const months = closeAll({
      factors: Array.from({ length: tied + 2 }, () => '0.9950'),
      bills: [
        ...Array.from({ length: tied }, (_, m): Bill[] => [
          { account: '6130', vat: 100, total: 725, paid: { [m]: 725 }, answer: 'mixed' },
          { account: '6140', vat: 3200, total: 23200, paid: { [m]: 23200 }, answer: 'exempt_only' },
        ]).flat(),
        ...Array.from({ length: 4 }, () => half('6110', 'exempt_only')), half('6130', 'taxed_only'), half('6130', 'taxed_only'),
      ],
      changes: [0, 1, 2, 3].map((i) => ({ month: tied + 1, bill: tied * 2 + i, to: 'taxed_only' })),
    });
    expect(months.map((m) => [m.moves, m.left, m.wrong])).toEqual([
      ...Array.from({ length: tied }, () => ['6140 32.00', '0.00', []]), ['6110 4.04', '0.01', []], ['6110 -0.02', '0.00', []],
    ]);
  });

  it('one bill from exempt to taxed gives its cent back', () => {
    const bills: Bill[] = [{ account: '6110', vat: 201, total: 1458, paid: { 0: 729, 1: 729 }, answer: 'exempt_only' }];
    const months = closeAll({ bills, factors: ['0.3', '0.3'], changes: [{ month: 1, bill: 0, to: 'taxed_only' }] });
    expect(months.map((m) => [m.moves, m.left])).toEqual([['6110 1.01', '0.00'], ['6110 -0.01', '0.00']]);
  });
});
