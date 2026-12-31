import { describe, expect, it } from 'vitest';
import { ordinaryPaidDays, shortOfTheDaysWorked } from '../../../src/services/payroll/mx/ordinary-paid-days.js';

// ============================================================
// MNE-001-1457 · the guard against an oracle that shares no code with it. For
// each random receipt of a period of 7 to 16 days the oracle walks EVERY set
// of days of the period (up to 65,536), keeps those on which all the lines can
// be true at once, and takes the smallest. The guard has to refuse a figure
// below it, to name that very number, and to refuse nothing else.
// ============================================================

type Given = Parameters<typeof ordinaryPaidDays>[0];
type Line = Given['earnings'][number];

const DAY = 86_400_000;
const at = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY;
const text = (n: number): string => new Date(n * DAY).toISOString().slice(0, 10);
const line = (earning_type: string, days: number | null, more: Partial<Line> = {}): Line => ({ earning_type, cfdi_clave_sat: null, amount: '100.00', days, ...more });
const bits = (mask: number): number => {
  let count = 0;
  for (let m = mask; m; m &= m - 1) count += 1;
  return count;
};

/** The fewest days of a consistent placement (null when there is none), and those of the work alone. */
function oracle(p: Given): { fewest: number | null; worked: number | null } {
  const [start, end] = [at(p.periodStart), at(p.periodEnd)];
  const length = end - start + 1;
  const maskOf = (test: (day: number) => boolean): number => {
    let mask = 0;
    for (let i = 0; i < length; i += 1) if (test(start + i)) mask |= 1 << i;
    return mask;
  };
  const left = p.terminated && at(p.terminated) >= at(p.hired) ? at(p.terminated) : Infinity;
  const employed = maskOf((d) => d >= at(p.hired) && d <= left) || maskOf(() => true);
  const leaves = p.earnings.filter((e) => e.cfdi_clave_sat === '014').map((e) => ({ from: e.leave_from!, days: e.days! }));
  const leaveMask = (those: readonly { from: string | null; days: number }[]): number =>
    maskOf((d) => those.some((l) => d >= at(l.from!) && d < at(l.from!) + l.days));
  const paidLeave = leaveMask(leaves);
  const workable = employed & ~paidLeave & ~leaveMask(p.discountedLeaves);
  const sundays = maskOf((d) => new Date(d * DAY).getUTCDay() === 0);

  const wages = p.earnings.filter((e) => ['salary', 'hourly'].includes(e.earning_type));
  const sum = (type: string): number => p.earnings.filter((e) => e.earning_type === type).reduce((total, e) => total + (e.days ?? 1), 0);
  const dated = wages.length > 0 && wages.every((e) => e.days !== null);
  const [premiums, restDays] = dated ? [sum('sunday_premium'), sum('rest_day_worked')] : [0, 0];
  const overtime = p.earnings.filter((e) => e.earning_type.startsWith('overtime')).map((e) => {
    if (!e.overtime_week) return { mask: maskOf(() => true), inside: e.days ?? 1 };
    const mask = maskOf((d) => d >= at(e.overtime_week!) && d < at(e.overtime_week!) + 7);
    return { mask, inside: (e.days ?? 1) - (7 - bits(mask)) };
  });
  const works = (set: number): boolean =>
    overtime.every((o) => bits(set & o.mask) >= o.inside) &&
    bits(set) >= premiums && bits(set & sundays) >= Math.min(premiums, bits(sundays)) && bits(set) >= restDays;
  const paysWages = (set: number): boolean => wages.every((e) => bits(set) >= Math.min(e.days ?? 0, bits(workable)));

  let [fewest, worked]: (number | null)[] = [null, null];
  for (let set = 0; set < 2 ** length; set += 1) {
    if (set & ~workable) continue;
    const size = bits(set);
    if ((worked !== null && size >= worked && fewest !== null && size + bits(paidLeave) >= fewest) || !works(set)) continue;
    worked = Math.min(worked ?? Infinity, size);
    if (paysWages(set)) fewest = Math.min(fewest ?? Infinity, size + bits(paidLeave));
  }
  return { fewest, worked };
}

/** A generator with a seed, so that a failure is the same tomorrow. */
function randomFrom(seed: number): (n: number) => number {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

function receipt(pick: (n: number) => number, length: number): Given {
  const start = at('2026-12-01') + pick(7);
  const some = (n: number, make: () => Line): Line[] => Array.from({ length: pick(n + 1) }, make);
  const daysOr = (n: number): number | null => (pick(6) === 0 ? null : 1 + pick(n));
  const employment = ((): Pick<Given, 'hired' | 'terminated'> => {
    const [one, other] = [pick(length), pick(length)].sort((a, b) => a - b).map((i) => text(start + i));
    return [
      { hired: '2025-01-06', terminated: null }, { hired: '2025-01-06', terminated: null }, { hired: one, terminated: null },
      { hired: '2025-01-06', terminated: other }, { hired: one, terminated: other }, { hired: '2025-01-06', terminated: text(start - 1) },
      { hired: other, terminated: text(at(one) - 1) },
    ][pick(7)];
  })();
  const leaves: { from: string; days: number }[] = [];
  for (let i = pick(length); pick(2) === 0 && i < length;) {
    const days = 1 + pick(Math.min(6, length - i));
    leaves.push({ from: text(start + i), days });
    i += days + pick(3);
  }
  const paidLeaves = pick(3) > 0;
  return {
    periodStart: text(start), periodEnd: text(start + length - 1), ...employment,
    earnings: [
      ...some(2, () => line(pick(3) ? 'salary' : 'hourly', daysOr(length))),
      ...some(3, () => line(pick(2) ? 'overtime' : 'overtime_triple', daysOr(5), { overtime_week: pick(5) ? text(start - 7 + pick(length + 7)) : null })),
      ...(pick(2) ? some(3, () => line('sunday_premium', pick(4) ? 1 : daysOr(3))) : []),
      ...(pick(3) ? [] : some(2, () => line('rest_day_worked', daysOr(2)))),
      ...(pick(4) ? [] : [line('bonus', null, { cfdi_clave_sat: '038' })]),
      ...(paidLeaves ? leaves.map((l) => line('social_welfare', l.days, { cfdi_clave_sat: '014', leave_from: l.from })) : []),
    ],
    discountedLeaves: paidLeaves ? [] : leaves,
  };
}

describe('MNE-001-1457 · the guard against every placement of the days', () => {
  // The receipts of a length are one sequence, checked fifty at a time: CI measures its coverage under a limit for each case.
  describe.each<[number, number, number]>([[7, 1500, 1], [10, 1200, 2], [12, 1000, 3], [14, 800, 4], [15, 600, 5], [16, 500, 6]])('periods of %i days, %i random receipts', (length, receipts, seed) => {
    const pick = randomFrom(seed);
    const drawn = Array.from({ length: receipts }, () => receipt(pick, length));
    const seen = { passed: 0, tooFew: 0, impossible: 0, undetailed: 0 };
    let checked = 0;

    it.each(Array.from({ length: receipts / 50 }, (_, n) => n * 50))('from the receipt %i on, fifty', (from) => {
      for (const given of drawn.slice(from, from + 50)) {
        checked += 1;
        const said = JSON.stringify(given);
        const days = ordinaryPaidDays(given);
        const answer = shortOfTheDaysWorked(given);
        const reversed = { ...given, earnings: [...given.earnings].reverse() };
        expect(shortOfTheDaysWorked(reversed), said).toEqual(answer);
        expect(ordinaryPaidDays(reversed), said).toBe(days);

        const { fewest, worked } = oracle(given);
        const onLeave = given.earnings.some((e) => e.cfdi_clave_sat === '014');
        if (fewest === null) {
          seen.impossible += 1;
          expect(answer?.stated, said).toBe(days);
          expect(answer!.proven, said).toBeGreaterThan(days);
        } else if (days === 1 && !onLeave && worked! <= 1) {
          // The guide's 1: the days cannot be detailed, and nothing else on the receipt details them.
          if (fewest > 1) seen.undetailed += 1;
          expect(answer, said).toBeNull();
        } else if (days < fewest) {
          seen.tooFew += 1;
          expect(answer, said).toEqual({ stated: days, proven: fewest });
        } else {
          seen.passed += 1;
          expect(answer, said).toBeNull();
        }
      }
    });

    it('each of the four answers was really asked for, over all of them', () => {
      expect(checked).toBe(receipts);
      for (const times of Object.values(seen)) expect(times).toBeGreaterThan(3);
    });
  });

  it('two Sundays and three days of the week of the 1st: the 35 ways give 4 or 5 different days, never 3', () => {
    const sizes = new Set<number>();
    for (let a = 1; a <= 7; a += 1) for (let b = a + 1; b <= 7; b += 1) for (let c = b + 1; c <= 7; c += 1) sizes.add(new Set([a, b, c, 6, 13]).size);
    expect([...sizes].sort()).toEqual([4, 5]);
    const given = (wages: number, ...premiums: number[]): Given => ({
      periodStart: '2026-12-01', periodEnd: '2026-12-15', hired: '2025-01-06', terminated: null, discountedLeaves: [],
      earnings: [line('salary', wages), line('overtime', 3, { overtime_week: '2026-12-01' }), ...premiums.map((n) => line('sunday_premium', n))],
    });
    for (const premiums of [[2], [1, 1]]) {
      expect(shortOfTheDaysWorked(given(3, ...premiums))).toEqual({ stated: 3, proven: 4 });
      expect(shortOfTheDaysWorked(given(4, ...premiums))).toBeNull();
    }
    expect(shortOfTheDaysWorked(given(3, 1))).toBeNull();
  });
});
