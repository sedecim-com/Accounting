import { describe, it, expect } from 'vitest';
import {
  federalDepositDates,
  futaDepositDates,
  monthlyDueDate,
  semiweeklyDueDate,
  nextWeekday,
  US_DEPOSIT_KEYS,
  usDepositScheduleOf,
} from '../../../src/services/payroll/usa/us-deposit-schedule.js';

// ============================================================
// MNE-001-979 (#1084) · WHEN A US PAY DATE'S TAXES MUST BE DEPOSITED
//
// IRS Publication 15 (2026), section 11 and section 14
// (https://www.irs.gov/publications/p15, read 2026-12-02). Hand figures,
// written before the code; weekdays of 2026: 30 Jan Fri, 3 Mar Tue, 4 Mar Wed,
// 9 Mar Mon, 6 May Wed, 8 May Fri, 29 May Fri, 31 Jul Fri.
// The dates are the law's, not moved for a weekend or a DC holiday
// (MNE-001-338): 15 Feb 2026 is a Sunday and stays.
// ============================================================

const T100K = '100000.0000';
const T500 = '500.0000';

describe('the two keys of the law the schedule reads', () => {
  it('are spelled once, for the registry of readers', () => {
    expect(US_DEPOSIT_KEYS).toEqual({
      nextDayThreshold: 'federal_deposit.next_day_threshold',
      futaDepositThreshold: 'futa.deposit_threshold',
    });
  });
});

describe('monthly schedule: by the 15th of the following month', () => {
  it.each([
    ['2026-01-30', '2026-02-15'],
    ['2026-01-01', '2026-02-15'],
    ['2026-12-31', '2027-01-15'],
  ])('paid %s → %s', (paid, due) => expect(monthlyDueDate(paid)).toBe(due));
});

describe('semiweekly schedule: Wed–Fri by the following Wednesday, Sat–Tue by the following Friday', () => {
  it.each([
    ['2026-03-04', '2026-03-11'], // Wednesday → next Wednesday
    ['2026-03-05', '2026-03-11'], // Thursday
    ['2026-05-29', '2026-06-03'], // Friday: Pub 15's own Green, Inc. example
    ['2026-03-07', '2026-03-13'], // Saturday → following Friday
    ['2026-03-08', '2026-03-13'], // Sunday
    ['2026-03-09', '2026-03-13'], // Monday
    ['2026-03-03', '2026-03-06'], // Tuesday → that Friday
  ])('paid %s → %s', (paid, due) => expect(semiweeklyDueDate(paid)).toBe(due));
});

describe('the next business day skips the weekend only', () => {
  it.each([
    ['2026-03-09', '2026-03-10'],
    ['2026-05-08', '2026-05-11'],
    ['2026-03-07', '2026-03-09'],
  ])('%s → %s', (day, next) => expect(nextWeekday(day)).toBe(next));
});

describe('federalDepositDates', () => {
  const day = (payDate: string, amount: string) => ({ payDate, amount });

  it('2,000.00 paid Friday 31 July 2026 by a semiweekly depositor: Wednesday 5 August', () => {
    const d = federalDepositDates([day('2026-07-31', '2000.00')], 'semiweekly', T100K);
    expect(d.get('2026-07-31')).toEqual({ dueDate: '2026-08-05', frequency: 'semi_weekly' });
  });

  it('a monthly depositor\'s January run: 15 February', () => {
    const d = federalDepositDates([day('2026-01-30', '2000.00')], 'monthly', T100K);
    expect(d.get('2026-01-30')).toEqual({ dueDate: '2026-02-15', frequency: 'monthly' });
  });

  it('Fir Co.: 110,000 on Monday is due Tuesday; 30,000 on Tuesday starts anew and is due Friday', () => {
    const d = federalDepositDates([day('2026-03-10', '30000.00'), day('2026-03-09', '110000.00')], 'semiweekly', T100K);
    expect(d.get('2026-03-09')).toEqual({ dueDate: '2026-03-10', frequency: 'next_day' });
    expect(d.get('2026-03-10')).toEqual({ dueDate: '2026-03-13', frequency: 'semi_weekly' });
  });

  it('exactly 100,000.00 is "100,000 or more"; 99,999.99 is not', () => {
    expect(federalDepositDates([day('2026-03-09', '100000.00')], 'semiweekly', T100K).get('2026-03-09')?.frequency).toBe('next_day');
    expect(federalDepositDates([day('2026-03-09', '99999.99')], 'semiweekly', T100K).get('2026-03-09')?.frequency).toBe('semi_weekly');
  });

  it('accumulation stops at the end of a deposit period: 95,000 on Tuesday and 10,000 on Wednesday are not next-day', () => {
    const d = federalDepositDates([day('2026-03-10', '95000.00'), day('2026-03-11', '10000.00')], 'semiweekly', T100K);
    expect(d.get('2026-03-10')).toEqual({ dueDate: '2026-03-13', frequency: 'semi_weekly' });
    expect(d.get('2026-03-11')).toEqual({ dueDate: '2026-03-18', frequency: 'semi_weekly' });
  });

  it('Elm, Inc.: a monthly depositor reaching 100,000 on Friday 8 May deposits both pay dates Monday 11 May, then is semiweekly', () => {
    const d = federalDepositDates(
      [day('2026-05-06', '40000.00'), day('2026-05-08', '60000.00'), day('2026-05-15', '5000.00'), day('2027-03-30', '1000.00')],
      'monthly',
      T100K
    );
    expect(d.get('2026-05-06')).toEqual({ dueDate: '2026-05-11', frequency: 'next_day' });
    expect(d.get('2026-05-08')).toEqual({ dueDate: '2026-05-11', frequency: 'next_day' });
    // Semiweekly for the rest of 2026 and for 2027: 20 May, not 15 June.
    expect(d.get('2026-05-15')).toEqual({ dueDate: '2026-05-20', frequency: 'semi_weekly' });
    expect(d.get('2027-03-30')).toEqual({ dueDate: '2027-04-02', frequency: 'semi_weekly' });
  });

  it('the monthly accumulation counts the whole month: 60,000 on 2 March and 50,000 on 27 March', () => {
    const d = federalDepositDates([day('2026-03-02', '60000.00'), day('2026-03-27', '50000.00')], 'monthly', T100K);
    expect(d.get('2026-03-02')).toEqual({ dueDate: '2026-03-30', frequency: 'next_day' });
    expect(d.get('2026-03-27')).toEqual({ dueDate: '2026-03-30', frequency: 'next_day' });
  });
});

describe('futaDepositDates', () => {
  const day = (payDate: string, amount: string) => ({ payDate, amount });

  it('600.00 in the first quarter is over 500: by 30 April', () => {
    expect(futaDepositDates([day('2026-03-31', '600.00')], T500).get('2026-03-31')).toEqual({
      dueDate: '2026-04-30',
      frequency: 'quarterly',
    });
  });

  it('300.00 in the first quarter is carried; alone in the year it is due with the fourth quarter, 31 January', () => {
    expect(futaDepositDates([day('2026-03-31', '300.00')], T500).get('2026-03-31')).toEqual({
      dueDate: '2027-01-31',
      frequency: 'quarterly',
    });
  });

  it('300.00 carried plus 250.00 of the second quarter is 550.00, over 500: both by 31 July', () => {
    const d = futaDepositDates([day('2026-04-30', '250.00'), day('2026-03-31', '300.00')], T500);
    expect(d.get('2026-03-31')).toEqual({ dueDate: '2026-07-31', frequency: 'quarterly' });
    expect(d.get('2026-04-30')).toEqual({ dueDate: '2026-07-31', frequency: 'quarterly' });
  });

  it('exactly 500.00 is not over 500: carried', () => {
    expect(futaDepositDates([day('2026-02-27', '500.00')], T500).get('2026-02-27')?.dueDate).toBe('2027-01-31');
  });

  it('a fourth quarter of 36.00 is due 31 January either way', () => {
    expect(futaDepositDates([day('2026-12-18', '36.00')], T500).get('2026-12-18')?.dueDate).toBe('2027-01-31');
  });
});

describe('us_federal_deposit_schedule is read closed', () => {
  it('takes its two answers', () => {
    expect(usDepositScheduleOf('semiweekly')).toBe('semiweekly');
    expect(usDepositScheduleOf('monthly')).toBe('monthly');
  });

  it('refuses any other answer by key, naming the two it knows, instead of falling back to the default', () => {
    expect(() => usDepositScheduleOf('weekly')).toThrow(
      expect.objectContaining({
        messageKey: {
          key: 'error.VALIDATION_ERROR.payroll.policy.us_federal_deposit_schedule',
          params: { value: 'weekly', known: 'semiweekly, monthly', choices: 'semiweekly|monthly' },
        },
      })
    );
  });
});
