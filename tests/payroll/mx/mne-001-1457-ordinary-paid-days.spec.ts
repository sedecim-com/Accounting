import { describe, expect, it } from 'vitest';
import { ordinaryPaidDays } from '../../../src/services/payroll/mx/ordinary-paid-days.js';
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
    leave_from: (l.disability_from as string | undefined) ?? null,
  });
  const walk = (order: (lines: Line[]) => Line[], employment: Partial<Given>): Record<string, number> =>
    Object.fromEntries(DECISION_TABLE.map((r) => [r.receipt, paid({
      ...employment, earnings: order(r.earnings.map(asStored)), discountedLeaves: r.discounted ? [DISCOUNTED] : [],
    })]));
  const expected = (cover: keyof Row['days']): Record<string, number> =>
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
