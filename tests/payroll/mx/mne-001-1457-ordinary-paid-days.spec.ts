import { describe, expect, it } from 'vitest';
import { ordinaryPaidDays, shortOfTheDaysWorked } from '../../../src/services/payroll/mx/ordinary-paid-days.js';
import { DECISION_TABLE, DISCOUNTED, type Row, type TableLine } from './paid-days-decision-table.js';

// ============================================================
// MNE-001-1457 · the days an ordinary receipt pays, by hand. The period is the
// fortnight of 1 to 15 December 2026, 15 days, unless a case says another.
// ============================================================

type Given = Parameters<typeof ordinaryPaidDays>[0];
type Line = Given['earnings'][number];

const line = (days: number | null, more: Partial<Line> = {}): Line => ({ earning_type: 'salary', cfdi_clave_sat: '001', amount: '3300.00', days, ...more });
const paidLeave = (days: number): Line => line(days, { earning_type: 'social_welfare', cfdi_clave_sat: '014' });
const paid = (given: Partial<Given> = {}): number =>
  ordinaryPaidDays({
    periodStart: '2026-12-01', periodEnd: '2026-12-15', hired: '2025-01-06', terminated: null,
    earnings: [line(null)], discountedLeaves: [], ...given,
  });

describe('MNE-001-1457 · the employment inside the period', () => {
  it.each([
    ['the whole period', '2025-01-06', null, 15],
    ['hired on its first day', '2026-12-01', null, 15],
    ['hired on the 10th', '2026-12-10', null, 6],
    ['hired on its last day', '2026-12-15', null, 1],
    ['left on the 4th, which is worked', '2025-01-06', '2026-12-04', 4],
    ['hired on the 3rd and left on the 9th', '2026-12-03', '2026-12-09', 7],
    ['hired and left the same day', '2026-12-09', '2026-12-09', 1],
    ['leaves in a later period', '2025-01-06', '2026-12-20', 15],
    // The end recorded is of the employment before this one.
    ['left on the 5th and hired again on the 10th', '2026-12-10', '2026-12-05', 6],
  ])('%s', (_case, hired, terminated, days) => {
    expect(paid({ hired, terminated })).toBe(days);
  });

  it('a payment made in a period after the person left: the days of its line, or 1', () => {
    const left = { terminated: '2026-11-30' };
    expect(paid(left)).toBe(1);
    expect(paid({ ...left, earnings: [line(3)] })).toBe(3);
  });

  it('counts February and a month of 31 days by the calendar', () => {
    expect(paid({ periodStart: '2028-02-01', periodEnd: '2028-02-29' })).toBe(29);
    expect(paid({ periodEnd: '2026-12-31' })).toBe(31);
  });
});

describe('MNE-001-1457 · the line and the employment', () => {
  it('the line wins under the employment: an unpaid absence, and a fortnight of 16 days agreed at 15', () => {
    expect(paid({ earnings: [line(12)] })).toBe(12);
    expect(paid({ periodStart: '2026-12-16', periodEnd: '2026-12-31', earnings: [line(15)] })).toBe(15);
    expect(paid({ periodStart: '2026-12-16', periodEnd: '2026-12-31' })).toBe(16);
  });

  it('the employment wins over a line that says more', () => {
    expect(paid({ hired: '2026-12-10', earnings: [line(15)] })).toBe(6);
    expect(paid({ hired: '2026-12-10', earnings: [line(6)] })).toBe(6);
  });

  it('days of several concepts are never added up', () => {
    const premium = line(10, { earning_type: 'prima_vacacional', cfdi_clave_sat: '021' });
    const overtime = line(3, { earning_type: 'overtime', cfdi_clave_sat: null });
    expect(paid({ earnings: [line(10), premium, overtime] })).toBe(10);
    // Two wage lines may share their days, or not: the employment's, when both can cover it.
    expect(paid({ earnings: [line(10), line(5)] })).toBe(15);
    // 5 and 5 are 10 days at most, and nothing says how many: 1, never a fortnight.
    expect(paid({ earnings: [line(5), line(5)] })).toBe(1);
    expect(paid({ earnings: [line(5), line(5), line(null)] })).toBe(15);
    expect(paid({ earnings: [line(12), line(3, { earning_type: 'vacaciones' })] })).toBe(15);
    expect(paid({ hired: '2026-12-10', earnings: [line(6), line(6, { earning_type: 'hourly', cfdi_clave_sat: null })] })).toBe(6);
    // The days of the vacations alone are not the receipt's.
    expect(paid({ earnings: [line(null), line(3, { earning_type: 'vacaciones' })] })).toBe(15);
  });

  it('a line that says nothing of the days paid is not read: another concept, overtime, or 0.00', () => {
    const premium = line(3, { earning_type: 'prima_vacacional', cfdi_clave_sat: '021' });
    expect(paid({ earnings: [line(null), premium] })).toBe(15);
    expect(paid({ earnings: [line(3, { earning_type: 'overtime', cfdi_clave_sat: '019' })] })).toBe(15);
    expect(paid({ earnings: [line(8), line(2, { amount: '0.00' })] })).toBe(8);
    expect(paid({ earnings: [] })).toBe(15);
  });

  it('with no wages, its only line says it', () => {
    expect(paid({ earnings: [line(4, { earning_type: 'commission', cfdi_clave_sat: null })] })).toBe(4);
    expect(paid({ earnings: [line(9, { earning_type: 'asimilados', cfdi_clave_sat: '046' }), line(2, { earning_type: 'commission' , cfdi_clave_sat: '028' })] })).toBe(9);
  });
});

describe('MNE-001-1457 · the leaves', () => {
  const five = [{ from: '2026-12-04', days: 5 }];

  it('a discounted leave comes out once, whether the line had it out or not', () => {
    expect(paid({ discountedLeaves: five })).toBe(10);
    expect(paid({ discountedLeaves: five, earnings: [line(15)] })).toBe(10);
    expect(paid({ discountedLeaves: five, earnings: [line(10)] })).toBe(10);
    expect(paid({ discountedLeaves: five, earnings: [line(8)] })).toBe(8);
  });

  it('only its days inside the employment come out', () => {
    expect(paid({ hired: '2026-12-10', discountedLeaves: [{ from: '2026-12-11', days: 2 }] })).toBe(4);
    // 8 to 12: the 8th and the 9th are out already.
    expect(paid({ hired: '2026-12-10', discountedLeaves: [{ from: '2026-12-08', days: 5 }] })).toBe(3);
    // The certificate goes on after the last day.
    expect(paid({ terminated: '2026-12-10', discountedLeaves: [{ from: '2026-12-08', days: 5 }] })).toBe(7);
    expect(paid({ hired: '2026-12-10', discountedLeaves: [{ from: '2026-12-02', days: 3 }] })).toBe(6);
  });

  it('two leaves come out, a row with no date whole, and a whole period on leave is 1', () => {
    expect(paid({ discountedLeaves: [...five, { from: null, days: 2 }] })).toBe(8);
    expect(paid({ discountedLeaves: [{ from: '2026-12-01', days: 15 }] })).toBe(1);
  });

  it('the days of a paid leave are paid: added to the wages, never over the employment', () => {
    expect(paid({ earnings: [line(null), paidLeave(5)] })).toBe(15);
    expect(paid({ earnings: [line(10), paidLeave(5)] })).toBe(15);
    expect(paid({ earnings: [line(15), paidLeave(5)] })).toBe(15);
    expect(paid({ earnings: [line(6), paidLeave(5)] })).toBe(11);
    expect(paid({ earnings: [paidLeave(5)] })).toBe(5);
    expect(paid({ hired: '2026-12-10', earnings: [line(4), paidLeave(2)] })).toBe(6);
  });
});

describe('MNE-001-1457 · the end of the employment and a paid leave of the 1st to the 5th', () => {
  it.each<[string, string | null]>([
    ['nobody left', null], ['left on the 5th', '2026-12-05'], ['left on the 2nd', '2026-12-02'], ['left on 30 November', '2026-11-30'],
  ])('%s: the 5 days its node states', (_case, terminated) => {
    expect(paid({ terminated, earnings: [paidLeave(5)] })).toBe(5);
  });

  it('the wages are still cut to the employment, and the days never pass the period', () => {
    expect(paid({ terminated: '2026-12-02', earnings: [line(15)] })).toBe(2);
    expect(paid({ terminated: '2026-12-02', earnings: [line(1), paidLeave(5)] })).toBe(5);
    expect(paid({ terminated: '2026-12-02', earnings: [paidLeave(20)] })).toBe(15);
  });
});

describe('MNE-001-1457 · wages and a paid leave of days that are not the same', () => {
  const leaveFrom = (from: string, days: number): Line => ({ ...paidLeave(days), leave_from: from });

  // The leave is of the 11th to the 15th: its days after the end are paid besides the days worked.
  it.each<[string, string | null, number]>([
    ['nobody left', null, 15], ['left on the 15th', '2026-12-15', 15], ['left on the 12th', '2026-12-12', 15],
    ['left on the 10th', '2026-12-10', 15], ['left on the 5th', '2026-12-05', 10], ['left on 30 November', '2026-11-30', 15],
  ])('wages of 10 and the leave, %s, in both orders: %s, %d days', (_case, terminated, days) => {
    const lines = [line(10), leaveFrom('2026-12-11', 5)];
    expect(paid({ terminated, earnings: lines })).toBe(days);
    expect(paid({ terminated, earnings: [...lines].reverse() })).toBe(days);
  });

  it('wages with no days, a line typed for the whole period, a leave before the hire date, and two leaves', () => {
    const leave = leaveFrom('2026-12-11', 5);
    expect(paid({ terminated: '2026-12-04', earnings: [line(null), leave] })).toBe(9);
    expect(paid({ terminated: '2026-12-04', earnings: [line(15), leave] })).toBe(9);
    expect(paid({ terminated: '2026-12-04', earnings: [line(2), leave] })).toBe(7);
    expect(paid({ hired: '2026-12-10', earnings: [line(6), leaveFrom('2026-12-01', 3)] })).toBe(9);
    // 11 to 12 and 14 to 15: the 11th is of the employment.
    expect(paid({ terminated: '2026-12-11', earnings: [line(10), leaveFrom('2026-12-11', 2), leaveFrom('2026-12-14', 2)] })).toBe(14);
    // A certificate that goes on after the period adds none of those days.
    expect(paid({ terminated: '2026-12-10', earnings: [line(10), leaveFrom('2026-12-14', 5)] })).toBe(12);
  });
});

describe('MNE-001-1457 · every cell of the decision table, in both orders of the lines', () => {
  const asStored = (l: TableLine): Line => ({
    earning_type: l.earning_type, cfdi_clave_sat: l.cfdi_clave_sat ?? null, amount: l.amount, days: l.days ?? null,
    leave_from: (l.disability_from as string | undefined) ?? null, overtime_week: (l.overtime_week as string | undefined) ?? null,
  });
  const walk = (order: (lines: Line[]) => Line[], employment: Partial<Given>): Record<string, number | null> =>
    Object.fromEntries(DECISION_TABLE.map((r) => {
      const given: Given = {
        periodStart: '2026-12-01', periodEnd: '2026-12-15', hired: '2025-01-06', terminated: null,
        ...employment, earnings: order(r.earnings.map(asStored)), discountedLeaves: r.discounted ? [DISCOUNTED] : [],
      };
      return [r.receipt, shortOfTheDaysWorked(given) ? null : ordinaryPaidDays(given)];
    }));
  const expected = (cover: keyof Row['days']): Record<string, number | null> =>
    Object.fromEntries(DECISION_TABLE.map((r) => [r.receipt, r.days[cover]]));

  it.each<[string, keyof Row['days'], Partial<Given>]>([
    ['the employment covers the whole period', 'whole', {}],
    ['it covers a part: hired on the 10th', 'part', { hired: '2026-12-10' }],
    ['it covers none: left before the period', 'none', { terminated: '2026-11-30' }],
    ['it covers none: hired after the period', 'none', { hired: '2026-12-16' }],
  ])('%s', (_case, cover, employment) => {
    expect(walk((lines) => lines, employment)).toEqual(expected(cover));
    expect(walk((lines) => [...lines].reverse(), employment)).toEqual(expected(cover));
  });

  it('a line of 0.00 is not a perception paid: it neither decides nor keeps another from deciding', () => {
    const [sunday, overtime] = [line(1, { earning_type: 'sunday_premium', cfdi_clave_sat: null }), line(3, { earning_type: 'overtime', cfdi_clave_sat: null })];
    expect(paid({ earnings: [sunday, { ...overtime, amount: '0.00' }] })).toBe(1);
    expect(paid({ earnings: [overtime, { ...sunday, amount: '0.00' }] })).toBe(15);
    expect(paid({ earnings: [overtime, sunday, line(2, { amount: '0.00' })] })).toBe(15);
  });
});

describe('MNE-001-1457 · the figure held against the days the receipt proves were worked', () => {
  const overtime = (days: number | null, week: string | null, type = 'overtime'): Line =>
    line(days, { earning_type: type, cfdi_clave_sat: null, amount: '900.00', overtime_week: week });
  const premium = (days: number | null, type = 'sunday_premium', key: string | null = null): Line =>
    line(days, { earning_type: type, cfdi_clave_sat: key, amount: '137.50' });
  const [first, second, before, straddles] = ['2026-12-01', '2026-12-08', '2026-11-24', '2026-11-28'];
  /** [stated, proven], or null; the same in both orders of the lines, or the case fails. */
  const held = (earnings: Line[], given: Partial<Given> = {}): [number, number] | null => {
    const [one, other] = [earnings, [...earnings].reverse()].map((lines) => shortOfTheDaysWorked({
      periodStart: '2026-12-01', periodEnd: '2026-12-15', hired: '2025-01-06', terminated: null, discountedLeaves: [], ...given, earnings: lines,
    }));
    expect(one).toEqual(other);
    return one && [one.stated, one.proven];
  };

  it.each<[string, Line[], [number, number] | null]>([
    ['wages of 2, overtime worked on 3 days', [line(2), overtime(3, first)], [2, 3]],
    ['wages of 3, two weeks of 3', [line(3), overtime(3, first), overtime(3, second)], [3, 6]],
    ['wages of 5, two weeks of 3', [line(5), overtime(3, first), overtime(3, second)], [5, 6]],
    ['wages of 6, two weeks of 3', [line(6), overtime(3, first), overtime(3, second)], null],
    ['wages of 12, one week of 3', [line(12), overtime(3, first)], null],
    ['wages of 3, two lines of one week', [line(3), overtime(3, first), overtime(2, first)], null],
    ['wages of 3, a week before the period, paid late', [line(3), overtime(3, first), overtime(3, before)], null],
    ['wages of 2, the same week before the period, alone', [line(2), overtime(3, before)], null],
    // 28 November to 4 December: three of its days are out of the period.
    ['wages of 2, 3 days of a week that straddles the start', [line(2), overtime(3, straddles)], null],
    ['wages of 2, 6 days of it, of which 3 have to be inside', [line(2), overtime(6, straddles)], [2, 3]],
    ['wages of 2, 3 days of a week that goes on after the end', [line(2), overtime(3, '2026-12-14')], null],
    ['wages of 2, overtime with no week', [line(2), overtime(3, null)], [2, 3]],
    ['wages of 3, a week of 3 and triple hours that may be of its days', [line(3), overtime(3, first), overtime(3, null, 'overtime_triple')], null],
    ['wages of 2, overtime with no days', [line(2), overtime(null, first)], null],
    ['wages of 2, overtime of 0.00', [line(2), { ...overtime(3, first), amount: '0.00' }], null],
    ['wages of 1 and hours of 1, overtime on 3', [line(1), line(1, { earning_type: 'hourly' }), overtime(3, first)], [1, 3]],
    ['wages of 3 and hours of 5, overtime on 3', [line(3), line(5, { earning_type: 'hourly' }), overtime(3, first)], [1, 5]],
    ['wages of 3 and hours of 5, overtime on 1', [line(3), line(5, { earning_type: 'hourly' }), overtime(1, first)], null],
    ['wages with no days, two weeks of 3', [line(null), overtime(3, first), overtime(3, second)], null],
    ['two weeks of 3 and nothing else', [overtime(3, first), overtime(3, second)], null],
    ['wages of 1, two Sundays', [line(1), premium(2)], [1, 2]],
    ['wages of 1, two Sundays by the key alone', [line(1), premium(2, 'other', '020')], [1, 2]],
    ['wages of 1, two rest days worked', [line(1), premium(2, 'rest_day_worked', '001')], [1, 2]],
    // Only the 6th is of that week: the 13th is a fourth day.
    ['wages of 3, two Sundays and overtime on 3 days of one week', [line(3), premium(2), overtime(3, first)], [3, 4]],
    ['the same, a line for each Sunday', [line(3), premium(1), premium(1), overtime(3, first)], [3, 4]],
    ['wages of 4, two Sundays and overtime on 3', [line(4), premium(1), premium(1), overtime(3, first)], null],
    ['wages of 3, one Sunday and overtime on 3', [line(3), premium(1), overtime(3, first)], null],
    ['wages of 3, two Sundays and overtime of two weeks', [line(3), premium(2), overtime(2, first), overtime(1, second)], null],
    ['wages of 3, two Sundays, and overtime of the week of the 1st and of one that goes on after the end', [line(3), premium(2), overtime(2, first), overtime(6, '2026-12-14')], [3, 4]],
    ['wages of 1, two lines of a Sunday', [line(1), premium(1), premium(1)], [1, 2]],
    ['wages of 1, two lines of a Sunday with no days', [line(1), premium(null), premium(null)], [1, 2]],
    ['wages of 1, two lines of a rest day worked', [line(1), premium(1, 'rest_day_worked', '054'), premium(1, 'rest_day_worked', '055')], [1, 2]],
    ['wages of 2, a rest day worked and two Sundays, which may be the same', [line(2), premium(1, 'rest_day_worked', '054'), premium(2)], null],
    // The fortnight has two Sundays: a third premium is of none of them, and still a day.
    ['wages of 3, three Sundays', [line(3), premium(3)], null],
    ['wages of 2, three Sundays', [line(2), premium(3)], [2, 3]],
    ['two weeks that share days: the 4th and the 5th are of both', [line(2), overtime(2, first), overtime(2, '2026-12-04')], null],
    ['the same, on more days than they share', [line(4), overtime(5, first), overtime(5, '2026-12-04')], [4, 6]],
    ['triple hours of the week before the period', [line(2), overtime(3, before, 'overtime_triple')], null],
    ['triple hours of the first week', [line(2), overtime(3, first, 'overtime_triple')], [2, 3]],
    ['two Sundays on a receipt of their own', [premium(2)], null],
    ['two Sundays and a bonus with no days', [premium(2), line(null, { earning_type: 'bonus', cfdi_clave_sat: '038' })], null],
    // Not paid for a day worked: the days of a vacation premium are those of the vacation.
    ['wages of 2, a vacation premium of 12', [line(2), premium(12, 'prima_vacacional', '021')], null],
    // A day on leave was not worked.
    ['wages of 2 and a paid leave of 5, overtime on 3', [line(2), paidLeave(5), overtime(3, first)], [7, 8]],
    ['wages of 3 and a paid leave of 5, overtime on 3', [line(3), paidLeave(5), overtime(3, first)], null],
    ['wages of 1 and a paid leave of 5, two Sundays', [line(1), paidLeave(5), premium(2)], [6, 7]],
  ])('%s', (_case, earnings, answer) => {
    expect(held(earnings)).toEqual(answer);
  });

  it('the employment is a limit too: hired on the 14th, nobody worked three days of the second week', () => {
    expect(held([line(null), overtime(3, second)], { hired: '2026-12-14' })).toEqual([2, 3]);
    expect(held([line(15), overtime(3, second)], { hired: '2026-12-14' })).toEqual([2, 3]);
    expect(held([line(null), overtime(3, second)], { hired: '2026-12-10' })).toBeNull();
    // On leave from the 11th to the 15th: the 10th is the only day worked.
    expect(held([overtime(3, '2026-12-07'), paidLeave(5)], { hired: '2026-12-10' })).toEqual([6, 8]);
    expect(held([overtime(1, '2026-12-07'), paidLeave(5)], { hired: '2026-12-10' })).toBeNull();
    // A premium has no date: paid late to who left on the 2nd, it proves nothing.
    expect(held([line(null), premium(3)], { terminated: '2026-12-02' })).toBeNull();
  });

  it('paid after the person left: the guide\'s 1 beside overtime of one day or paid late, and never beside three days of the period', () => {
    const left = { terminated: '2026-11-30' };
    for (const wages of [[line(null)], []]) {
      expect(held([...wages, overtime(3, first)], left)).toEqual([1, 3]);
      expect(held([...wages, overtime(1, first)], left)).toBeNull();
      expect(held([...wages, overtime(3, before)], left)).toBeNull();
    }
    expect(held([line(2), overtime(3, first)], left)).toEqual([2, 3]);
    expect(held([line(2), overtime(3, before)], left)).toBeNull();
  });

  const leaveFrom = (from: string, days: number): Line => ({ ...paidLeave(days), leave_from: from });
  const hours = (days: number): Line => line(days, { earning_type: 'hourly', cfdi_clave_sat: null });

  it('two wage lines and a paid leave: the days of the leave alone are not the days paid', () => {
    const leave = leaveFrom('2026-12-11', 5);
    expect(held([line(1), hours(2), overtime(3, first), leave])).toEqual([5, 8]);
    expect(held([line(3), overtime(3, first), leave])).toBeNull();
    expect(held([line(1), hours(2), leave])).toEqual([5, 7]);
    // With a leave of one day the figure is 1 as well, and it is the leave's.
    expect(held([line(1), hours(2), leaveFrom('2026-12-15', 1)])).toEqual([1, 3]);
    // Ten and five reach the fortnight, with the leave or without it.
    expect(held([line(10), hours(5), overtime(3, first), leave])).toBeNull();
    expect(held([line(1), hours(2)])).toBeNull();
  });

  it('work on a day of leave, before the hire date or after the end contradicts any figure', () => {
    expect(held([line(null), overtime(3, second), leaveFrom('2026-12-11', 5)])).toBeNull();
    expect(held([line(null), overtime(4, second), leaveFrom('2026-12-11', 5)])).toEqual([15, 16]);
    expect(held([line(6), overtime(3, first)], { hired: '2026-12-10' })).toEqual([6, 7]);
    expect(held([line(6), premium(2)], { hired: '2026-12-10' })).toEqual([6, 7]);
    expect(held([line(6), premium(1)], { hired: '2026-12-10' })).toBeNull();
    expect(held([line(5), overtime(1, second)], { terminated: '2026-12-05' })).toEqual([5, 6]);
  });

  it('a discounted leave takes its days out first', () => {
    const discountedLeaves = [{ from: '2026-12-01', days: 13 }];
    expect(held([line(null), overtime(3, second)], { discountedLeaves })).toEqual([2, 3]);
    // The 14th is the only day of that week that is not on leave.
    expect(held([line(null), overtime(2, second)], { discountedLeaves })).toEqual([2, 3]);
    expect(held([line(null), overtime(1, second)], { discountedLeaves })).toBeNull();
  });
});
