import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { checkOvertimeWeeks, checkWeeklyHours, type HoursByWeek, type OvertimeHours } from '../../../src/services/payroll/mx/overtime-week.js';
import { parseEmployeeInputs } from '../../../src/cli/pay-run-command.js';

// MNE-001-1318 (#1782) · LFT art. 66 limits the overtime of each week, 9 hours
// in 2026, not that of the pay period. The fortnight of 6 to 19 July 2026 has
// the weeks that start on Monday the 6th and the 13th.

const [FIRST, SECOND] = ['2026-07-06', '2026-07-13'];
const line = (hours: number, overtime_week?: string): OvertimeHours => ({ earning_type: 'overtime', hours, overtime_week });
const paid = (hours: number, week: string | null = null) => ({ week, hours: new Decimal(hours) });
const check = (lines: OvertimeHours[], others: HoursByWeek = [], limit = 9) => () => checkWeeklyHours(lines, new Decimal(limit), others);

describe('the limit of double overtime, week by week', () => {
  it('ACCEPTANCE: 14 hours in the first week of a fortnight are refused: five pass the limit, are paid triple and taxed', () => {
    expect(check([line(14, FIRST)])).toThrow(/week from 2026-07-06 to 2026-07-12 has 14 hours .* is 9 hours a week\. Hours of that week over the limit: 5; they are paid triple and taxed whole/);
    expect(check([line(8, FIRST), line(6, FIRST)])).toThrow(/14 hours/);
  });

  it('ACCEPTANCE: 9 and 5 pass, each in its week', () => {
    expect(check([line(9, FIRST), line(5, SECOND)])).not.toThrow();
  });

  it('ACCEPTANCE: without the week, the total passes up to the limit of one week, and beyond it the week is asked for', () => {
    expect(check([line(5), line(4)])).not.toThrow();
    expect(check([line(9), line(5)])).toThrow(/14 hours.*overtime_week/s);
  });

  it('a line without its week counts against the week that has the most hours', () => {
    expect(check([line(4, FIRST), line(3, SECOND), line(5)])).not.toThrow();
    expect(check([line(5, FIRST), line(3, SECOND), line(5)])).toThrow(/could have 10;.*overtime_week/);
  });

  it('ACCEPTANCE: what other runs paid counts, in its week or in any', () => {
    expect(check([line(5, SECOND)], [paid(9, FIRST)])).not.toThrow();
    expect(check([line(5, FIRST)], [paid(9, FIRST)])).toThrow(/14 hours/);
    expect(check([line(5, SECOND)], [paid(9)])).toThrow(/overtime_week/);
  });

  it('two weeks that share days are refused: one week would get the limit twice', () => {
    expect(check([line(9, FIRST), line(5, '2026-07-08')])).toThrow(/2026-07-06.*2026-07-08/s);
    expect(check([line(9, FIRST)], [paid(5, '2026-07-12')])).toThrow(/share days/);
  });

  it('the limit is the one of the date: 10 hours pass in 2028', () => {
    expect(check([line(10, '2028-03-06')], [], 10)).not.toThrow();
  });

  it('a line with no hours is refused, whatever its week', () => {
    for (const hours of [undefined, null, Number.NaN, -1]) expect(check([line(hours as number, FIRST)])).toThrow(/valid hours/);
  });
});

describe('the week a line states', () => {
  const stated = (overtime_week: unknown, earning_type = 'overtime') => () =>
    checkOvertimeWeeks([{ earning_type, hours: 1, overtime_week: overtime_week as string }], '2026-07-19');

  it('is a real date, not after the pay period; an earlier week is taken, and so is none', () => {
    for (const good of [FIRST, '2026-07-19', '2026-06-29', undefined, null]) expect(stated(good)).not.toThrow();
    for (const bad of ['2026-07-20', '2026-02-30', 'week 1', 1, '']) expect(stated(bad)).toThrow(/overtime_week/);
  });

  it('goes only on a line of overtime, double or triple (MNE-001-1457), whose date is read the same', () => {
    for (const type of ['rest_day_worked', 'salary', 'sunday_premium']) expect(stated(FIRST, type)).toThrow(new RegExp(type));
    for (const good of [FIRST, '2026-06-29', undefined]) expect(stated(good, 'overtime_triple')).not.toThrow();
    for (const bad of ['2026-07-20', '2026-02-30']) expect(stated(bad, 'overtime_triple')).toThrow(/overtime_week/);
  });

  it('enters by the file of `pay-run calculate`', () => {
    const file = (overtime_week: unknown, earning_type = 'overtime') => JSON.stringify([{
      employee_id: '3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17', earnings: [{ earning_type, amount: 900, hours: 9, overtime_week }],
    }]);
    expect(parseEmployeeInputs(file(FIRST), 'f.json')[0].earnings[0].overtime_week).toBe(FIRST);
    expect(parseEmployeeInputs(file(FIRST, 'overtime_triple'), 'f.json')[0].earnings[0].overtime_week).toBe(FIRST);
    expect(() => parseEmployeeInputs(file(1), 'f.json')).toThrow(/overtime_week/);
  });
});
