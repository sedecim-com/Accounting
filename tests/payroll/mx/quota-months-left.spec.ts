import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import {
  chargedNothingIn, daysChargedInMonth, monthsHold, quotaMonthsLeft, quotasStillCharged, storedQuotaInMonth, type ChargedQuotas, type PeriodPaycheck, type QuotaMonth,
} from '../../../src/services/payroll/mx/quota-days.js';

// ============================================================
// MNE-001-1434 (#329) · A PAYCHECK CALCULATED AFTER ANOTHER OF ITS PERIOD
// CHARGED OTHER DAYS SAYS WHICH MONTH EACH AMOUNT IS OF
//
// Week of 28 September to 4 October 2026. The figures are chosen round: 10 a
// day of the worker's IMSS, 90 of the employer's, 25 of INFONAVIT, 60 of credit.
// ============================================================

const PARTS = ['imss_employee', 'imss_employer', 'imss_absorbed', 'infonavit_employer', 'infonavit_credit'] as const;
type Amounts = Record<(typeof PARTS)[number], Decimal.Value>;

const amounts = (days: number): Amounts => ({
  imss_employee: 10 * days, imss_employer: 90 * days, imss_absorbed: 0, infonavit_employer: 25 * days, infonavit_credit: 60 * days,
});
const paycheck = (from: string, to: string, a: Amounts, more: Pick<Partial<ChargedQuotas>, 'certified_leave' | 'quota_months'> = {}) => ({
  ...a, period_start: from, period_end: to, certified_leave: null, quota_months: null, ...more,
});
const sum = (months: QuotaMonth[], part: (typeof PARTS)[number]) =>
  Decimal.sum(0, ...months.map((m) => m[part])).toFixed(2);

describe('MNE-001-1434 · what a second paycheck of the period charged in each month', () => {
  it('three days of September charged, three of October added: all of it is October\'s', () => {
    const months = quotaMonthsLeft(
      paycheck('2026-09-28', '2026-10-03', amounts(6)), [paycheck('2026-09-28', '2026-09-30', amounts(3))], amounts(3)
    )!;
    expect(months).toEqual([
      { month: '2026-09', days: 0, leave: 0, imss_employee: '0.00', imss_employer: '0.00', imss_absorbed: '0.00', infonavit_employer: '0.00', infonavit_credit: '0.00' },
      { month: '2026-10', days: 3, leave: 0, imss_employee: '30.00', imss_employer: '270.00', imss_absorbed: '0.00', infonavit_employer: '75.00', infonavit_credit: '180.00' },
    ]);
  });

  it('a third share reads the months of one over its same days: each month takes what is left of it', () => {
    // The first run charged to 30 September, the second the rest to 3 October; the first is calculated again to 3 October.
    const second = paycheck('2026-09-28', '2026-10-03', amounts(3), {
      quota_months: quotaMonthsLeft(paycheck('2026-09-28', '2026-10-03', amounts(6)), [paycheck('2026-09-28', '2026-09-30', amounts(3))], amounts(3)),
    });
    const again = quotaMonthsLeft(paycheck('2026-09-28', '2026-10-03', amounts(6)), [second], amounts(3))!;
    expect(again.map((m) => PARTS.map((part) => m[part]))).toEqual([
      ['30.00', '270.00', '0.00', '75.00', '180.00'], ['0.00', '0.00', '0.00', '0.00', '0.00'],
    ]);
  });

  it('whether a paycheck charged anything in a month: by its months, by its days, and with no day at all', () => {
    const joined = paycheck('2026-10-01', '2026-10-04', amounts(4));
    expect(['2026-09', '2026-10'].map((m) => chargedNothingIn(joined, m))).toEqual([true, false]);
    const [none, creditOnly] = [amounts(0), { ...amounts(0), infonavit_credit: 60 }];
    expect(chargedNothingIn({ ...joined, ...none, period_start: null, period_end: null }, '2026-10')).toBe(true);
    // The credit of the worker alone is a share of the month's sheet.
    expect(chargedNothingIn(paycheck('2026-09-28', '2026-10-04', creditOnly), '2026-09')).toBe(false);
    expect(chargedNothingIn(paycheck('2026-09-28', '2026-10-04', amounts(3), {
      quota_months: quotaMonthsLeft(paycheck('2026-09-28', '2026-10-04', amounts(7)), [paycheck('2026-09-28', '2026-09-30', amounts(3))], amounts(3)),
    }), '2026-09')).toBe(true);
  });

  it('a third paycheck reads the months of the second, not a split of its days', () => {
    const first = paycheck('2026-09-28', '2026-09-30', amounts(3));
    const second = paycheck('2026-09-28', '2026-10-03', amounts(3), {
      quota_months: quotaMonthsLeft(paycheck('2026-09-28', '2026-10-03', amounts(6)), [first], amounts(3)),
    });
    const third = quotaMonthsLeft(paycheck('2026-09-28', '2026-10-04', amounts(7)), [first, second], amounts(1))!;
    expect(third.map((m) => [m.month, m.infonavit_employer])).toEqual([['2026-09', '0.00'], ['2026-10', '25.00']]);
  });

  it('a month charged in excess takes nothing, and the months still add up to the paycheck', () => {
    // Three days of September were charged; the employment is now 30 September to 3 October: one and three.
    const months = quotaMonthsLeft(
      paycheck('2026-09-30', '2026-10-03', amounts(4)), [paycheck('2026-09-28', '2026-09-30', amounts(3))], amounts(1)
    )!;
    for (const part of PARTS) {
      expect(sum(months, part)).toBe(new Decimal(amounts(1)[part]).toFixed(2));
      expect(months.every((m) => Number(m[part]) >= 0)).toBe(true);
    }
    expect(months[1].infonavit_employer).toBe('25.00');
  });

  it('the worker\'s quota the employer absorbed (LSS art. 36) is on the employer\'s side, also when only the second absorbed it', () => {
    const absorbing = (days: number): Amounts => ({ ...amounts(days), imss_employee: 0, imss_employer: 100 * days, imss_absorbed: 10 * days });
    for (const charged of [absorbing(3), amounts(3)]) {
      const months = quotaMonthsLeft(
        paycheck('2026-09-28', '2026-10-03', absorbing(6)), [paycheck('2026-09-28', '2026-09-30', charged)], absorbing(3)
      )!;
      expect(months.map((m) => [m.imss_employee, m.imss_employer, m.imss_absorbed])).toEqual([['0.00', '0.00', '0.00'], ['0.00', '300.00', '30.00']]);
    }
  });

  it('with a certified leave each month owes the IMSS of its quoted days, and the days split INFONAVIT', () => {
    // Two of the September days were on leave: its IMSS is 10 and 94 (one day, and 2.00 a day of retirement).
    const leave = { own_dates: [], months: [
      { month: '2026-09', days: 1, employee: '10', employer: '94' }, { month: '2026-10', days: 3, employee: '30', employer: '270' },
    ] };
    const first = paycheck('2026-09-28', '2026-09-30', { ...amounts(3), imss_employee: 10, imss_employer: 94 }, {
      certified_leave: { own_dates: [], months: [leave.months[0]] },
    });
    const months = quotaMonthsLeft(
      paycheck('2026-09-28', '2026-10-03', { ...amounts(6), imss_employee: 40, imss_employer: 364 }, { certified_leave: leave }), [first], amounts(3)
    )!;
    expect(months.map((m) => [m.imss_employee, m.imss_employer, m.infonavit_employer])).toEqual([['0.00', '0.00', '0.00'], ['30.00', '270.00', '75.00']]);
  });

  it('the days split it, as before, when the others charged the same days', () => {
    const same = paycheck('2026-09-28', '2026-10-03', amounts(5));
    expect(quotaMonthsLeft(paycheck('2026-09-28', '2026-10-03', amounts(6)), [same], amounts(1))).toBeNull();
    expect(storedQuotaInMonth(null, 'imss_employer', '2026-10')).toBeNull();
  });

  it('in a period of one month it says how many of its days it charged', () => {
    const months = quotaMonthsLeft(paycheck('2026-05-01', '2026-05-15', amounts(15)), [paycheck('2026-05-01', '2026-05-10', amounts(10))], amounts(5))!;
    expect(months).toMatchObject([{ month: '2026-05', days: 5, leave: 0, imss_employer: '450.00', infonavit_employer: '125.00' }]);
  });

  it('months that leave part of a column out do not hold it: the others changed between the sum and the detail', () => {
    const [due, first] = [paycheck('2026-09-28', '2026-10-03', amounts(6)), paycheck('2026-09-28', '2026-09-30', amounts(3))];
    expect(monthsHold(quotaMonthsLeft(due, [first], amounts(3))!, amounts(3))).toBe(true);
    // A third one charged October meanwhile: nothing is left for either month, and the paycheck still charges three days.
    const third = { ...due, ...amounts(3), quota_months: quotaMonthsLeft(due, [first], amounts(3)) };
    expect(monthsHold(quotaMonthsLeft(due, [first, third], amounts(3))!, amounts(3))).toBe(false);
  });
});

describe('MNE-001-1434 · the days a month\'s sheet shows are the ones its amounts are of', () => {
  const first = paycheck('2026-09-28', '2026-09-29', amounts(2));
  const due = paycheck('2026-09-28', '2026-10-03', amounts(6));
  const second = { ...due, ...amounts(4), quota_months: quotaMonthsLeft(due, [first], amounts(4)) };
  const days = (...of: Parameters<typeof daysChargedInMonth>[0]) => ['2026-09', '2026-10'].map((m) => daysChargedInMonth(of, m).days);

  it('each alone shows its own, and the two in either order all of them', () => {
    expect(days(first)).toEqual([2, 0]);
    expect(days(second)).toEqual([1, 3]);
    expect(days(first, second)).toEqual([3, 3]);
    expect(days(second, first)).toEqual([3, 3]);
  });

  it('paychecks over the same days hold them once, and one that only leaned on another shows none without it', () => {
    const [whole, bonus] = [due, { ...due, ...amounts(0), leans: true }];
    expect(days(whole, bonus)).toEqual([3, 3]);
    expect(days(bonus)).toEqual([0, 0]);
    // Calculated alone, with nothing to charge (no SBC): its days are the period's, as before.
    expect(days({ ...due, ...amounts(0) })).toEqual([3, 3]);
  });

  it('the days of a certified leave are told apart in each one, and never more than its days', () => {
    // 29 and 30 September on leave; the first paycheck charged the 28 and the 29.
    const months = (quoted: [number, number], both = true) => ({ own_dates: [], months: [
      { month: '2026-09', days: quoted[0], employee: '10', employer: '94' }, ...(both ? [{ month: '2026-10', days: quoted[1], employee: '30', employer: '270' }] : []),
    ] });
    const left = { ...first, certified_leave: months([1, 0], false) };
    const owed = { ...due, imss_employee: 40, imss_employer: 364, certified_leave: months([1, 3]) };
    const rest = { ...owed, ...amounts(4), quota_months: quotaMonthsLeft(owed, [left], amounts(4)) };
    expect(daysChargedInMonth([left], '2026-09')).toEqual({ days: 2, leave: 1 });
    expect(daysChargedInMonth([rest], '2026-09')).toEqual({ days: 1, leave: 1 });
    expect(daysChargedInMonth([rest, left], '2026-09')).toEqual({ days: 3, leave: 2 });
    // Recorded after the first charged both days whole: the second states two days of leave and charges one day.
    const late = { ...owed, ...amounts(4), quota_months: quotaMonthsLeft(owed, [first], amounts(4)) };
    expect(daysChargedInMonth([late], '2026-09')).toEqual({ days: 1, leave: 1 });
    expect(daysChargedInMonth([first, late], '2026-09')).toEqual({ days: 3, leave: 2 });
  });
});

describe('MNE-001-1434 · whether the paychecks left of a period still charge what it owes', () => {
  const [FROM, TO] = ['2026-09-28', '2026-10-04'];
  const found = (days: number, owed?: number) => ({
    imss_employee: `${10 * days}`, imss_employer: `${90 * days}`, infonavit_employer: `${25 * days}`, infonavit_credit: `${60 * days}`,
    ...(owed === undefined ? {} : { owed: { employee: `${10 * owed}`, employer: `${90 * owed}`, infonavit: `${25 * owed}`, credit: `${60 * owed}` } }),
  });
  const of = (a: Amounts, elsewhere: PeriodPaycheck['elsewhere'] = null, more: Partial<PeriodPaycheck> = {}): PeriodPaycheck => ({
    ...paycheck(FROM, TO, a), paycheck_id: 'p', employee_id: 'e', pay_period_id: 'pp', terminated: null, only_ptu: false, elsewhere, ...more,
  });

  it('two that charged nothing do not cover it, however many they are; one that charges it does', () => {
    const zero = (paychecks: number) => of(amounts(0), found(7, 7), { paycheck_id: `${paychecks}` });
    expect(quotasStillCharged([zero(2), zero(1)])).toBe(false);
    expect(quotasStillCharged([zero(2), zero(1), of(amounts(7))])).toBe(true);
    expect(quotasStillCharged([])).toBe(false);
  });

  it('the last one calculated is the measure: one calculated again for less leaves nothing owed', () => {
    expect(quotasStillCharged([of(amounts(6)), of(amounts(0), found(7, 7))])).toBe(true);
    expect(quotasStillCharged([of(amounts(0), found(7, 7)), of(amounts(6))])).toBe(false);
  });

  it('an excess found is not owed, and one side short is enough', () => {
    expect(quotasStillCharged([of(amounts(0), found(7, 0))])).toBe(true);
    expect(quotasStillCharged([of(amounts(0), found(7, 3)), of(amounts(3))])).toBe(true);
    expect(quotasStillCharged([of(amounts(0), found(7, 3)), of({ ...amounts(3), infonavit_credit: 0 })])).toBe(false);
  });

  it('stored before this rule, it owed what it charged and what it found; PTU alone says nothing of what is owed', () => {
    expect(quotasStillCharged([of(amounts(1), found(6))])).toBe(false);
    expect(quotasStillCharged([of(amounts(1), found(6)), of(amounts(6))])).toBe(true);
    expect(quotasStillCharged([of(amounts(0), found(7, 0), { only_ptu: true }), of(amounts(0), found(7, 7))])).toBe(false);
  });

  it('the worker\'s quota the employer absorbed is theirs all the same (LSS art. 36)', () => {
    const absorbed = { ...amounts(7), imss_employee: 0, imss_employer: 700, imss_absorbed: 70 };
    expect(quotasStillCharged([of(amounts(0), found(7, 7)), of(absorbed)])).toBe(true);
    expect(quotasStillCharged([of(amounts(0), found(7, 7)), of({ ...absorbed, imss_absorbed: 0 })])).toBe(false);
  });

  it('a day is charged by a paycheck whose days hold it, when all it owed is', () => {
    const [until30, until3] = [{ period_end: '2026-09-30' }, { period_end: '2026-10-03' }];
    expect(quotasStillCharged([of(amounts(3), null, until30)], '2026-10-03')).toBe(false);
    expect(quotasStillCharged([of(amounts(3), found(3, 6), until3)], '2026-10-03')).toBe(false);
    expect(quotasStillCharged([of(amounts(3), found(3, 6), until3), of(amounts(3), null, until30)], '2026-10-03')).toBe(true);
    expect(quotasStillCharged([of(amounts(0), found(7, 0), { period_start: null, period_end: null })], '2026-10-03')).toBe(false);
    expect(quotasStillCharged([of(amounts(0))], '2026-10-03')).toBe(false);
  });
});
