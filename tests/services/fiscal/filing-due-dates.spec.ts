import { describe, expect, it } from 'vitest';
import { filingDueDate, isWorkingDay, sixthDigitExtension, type DueDateQuestion } from '../../../src/services/fiscal/filing-due-dates.js';

/** #1321. When a monthly return is due. RFCs are invented; the digit named is the last of the six of the date. */
const due = (q: Partial<DueDateQuestion> & Pick<DueDateQuestion, 'obligation' | 'period'>) =>
  filingDueDate({ taxId: null, isIndividual: false, ...q });

describe('working days (CFF art. 12)', () => {
  it.each([
    ['2026-01-01', false], ['2026-02-02', false], ['2026-02-05', true], ['2026-03-16', false], ['2026-03-21', false],
    ['2026-05-01', false], ['2026-05-05', false], ['2026-09-16', false], ['2026-11-16', false], ['2026-12-25', false],
    ['2026-04-02', false], ['2026-04-03', false], ['2026-11-02', false], ['2026-07-22', true], ['2027-02-01', false],
    ['2028-05-01', false], ['2030-12-02', true],
  ])('%s → %s', (day, works) => expect(isWorkingDay(day)).toBe(works));
});

describe('the sixth digit of the RFC (decree of DOF 26-12-2013, art. 5.1)', () => {
  it.each([[1, 1], [2, 1], [3, 2], [4, 2], [5, 3], [6, 3], [7, 4], [8, 4], [9, 5], [0, 5]])('%s adds %s working day(s)', (digit, days) => {
    // Day 1x of October, so that every digit makes a real date.
    expect(sixthDigitExtension(`SYN20101${digit}AB2`)).toEqual({ digit, days });
    expect(sixthDigitExtension(`SYNA20101${digit}AB2`)).toEqual({ digit, days });
  });
  it.each([null, '', 'XAXX010101000', 'XEXX010101000', '12-3456789'])('%s takes none', (rfc) => expect(sixthDigitExtension(rfc)).toBeNull());
});

describe('the payments of the 17th', () => {
  it.each([
    // period, sixth digit (null: no RFC), base, extended
    ['2025-12', null, '2026-01-19', '2026-01-19'], // Saturday 17
    ['2026-01', 1, '2026-02-17', '2026-02-18'],
    ['2026-03', 1, '2026-04-20', '2026-04-20'], // Friday 17: to pay on, it moves
    ['2026-03', 5, '2026-04-20', '2026-04-22'],
    ['2026-06', 5, '2026-07-20', '2026-07-22'], // the SAT's vacations count for returns
    ['2026-06', 0, '2026-07-20', '2026-07-27'], // five days reach Friday 24
    ['2026-11', 0, '2026-12-17', '2026-12-24'],
  ])('%s, digit %s: %s, extended to %s', (period, digit, baseOn, on) => {
    const d = due({ obligation: 'iva_monthly', period, taxId: digit === null ? null : `SYN20101${digit}AB2` });
    expect(d).toMatchObject({ baseOn, on });
  });

  it('a return with nothing to pay keeps its Friday', () => {
    expect(due({ obligation: 'iva_monthly', period: '2026-03', withoutPayment: true }).on).toBe('2026-04-17');
  });

  it('names the article of each, and of the regime for the ISR', () => {
    expect(due({ obligation: 'ieps_monthly', period: '2026-03' }).rule.params).toMatchObject({ article: 'LIEPS art. 5o.' });
    expect(due({ obligation: 'isr_provisional', period: '2026-03', incomeTaxArticle: 'LISR art. 211' }).rule.params)
      .toMatchObject({ article: 'LISR art. 211' });
  });
});

describe('what only informs, by the RMF of the year it is due in', () => {
  it('the DIOT has the whole next month, with no extension', () => {
    expect(due({ obligation: 'diot', period: '2026-03', taxId: 'SYN201015AB2' })).toMatchObject({ on: '2026-04-30', extension: null });
    expect(due({ obligation: 'diot', period: '2026-04' }).on).toBe('2026-06-01'); // 31 May is Sunday
  });

  it('the trial balance has three working days of the second month after, five for an individual', () => {
    expect(due({ obligation: 'e_accounting', period: '2026-03' }).on).toBe('2026-05-07');
    expect(due({ obligation: 'e_accounting', period: '2026-02' }).on).toBe('2026-04-07');
    expect(due({ obligation: 'e_accounting', period: '2026-09' }).on).toBe('2026-11-05');
    expect(due({ obligation: 'e_accounting', period: '2026-06', isIndividual: true }).on).toBe('2026-08-07');
  });

  it('a year whose RMF was not read gives no day, and says which year', () => {
    expect(due({ obligation: 'diot', period: '2026-12' })).toMatchObject({ on: null, rule: { key: 'obligation.due.diot_rmf_not_read', params: { year: 2027 } } });
    expect(due({ obligation: 'e_accounting', period: '2026-11' })).toMatchObject({ on: null, rule: { params: { year: 2027 } } });
  });
});
