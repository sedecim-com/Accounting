import { describe, it, expect } from 'vitest';
import {
  compareBasisOf,
  comparedRange,
  priorPeriodCutoff,
  withComparative,
  yearEarlier,
} from '../../../src/services/reporting/comparative.js';

// MNE-001-872 (#1067) · the comparative column: which dates are compared, and
// how the prior statement's rows go beside the current ones. The figures
// themselves come from the statement services (integration spec).

describe('the basis', () => {
  it('a bare --compare is the prior year; an unknown word is null, not a default', () => {
    expect(compareBasisOf(undefined)).toBeUndefined();
    expect(compareBasisOf(true)).toBe('prior-year');
    expect(compareBasisOf('')).toBe('prior-year');
    expect(compareBasisOf('prior-period')).toBe('prior-period');
    expect(compareBasisOf('prior-quarter')).toBeNull();
    expect(compareBasisOf(['prior-year', 'prior-period'])).toBeNull();
  });
});

describe('the compared dates', () => {
  it('prior-year moves both ends a year back, and a month end stays a month end', () => {
    expect(comparedRange('prior-year', { startDate: '2026-01-01', endDate: '2026-12-31' })).toEqual({
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });
    expect(yearEarlier('2028-02-29')).toBe('2027-02-28');
    expect(yearEarlier('2027-02-28')).toBe('2026-02-28');
    expect(yearEarlier('2025-02-28')).toBe('2024-02-29');
    expect(yearEarlier('2026-07-15')).toBe('2025-07-15');
  });

  it('prior-period takes as many whole months just before, or as many days', () => {
    expect(comparedRange('prior-period', { startDate: '2026-07-01', endDate: '2026-07-31' })).toEqual({
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    });
    expect(comparedRange('prior-period', { startDate: '2026-01-01', endDate: '2026-03-31' })).toEqual({
      startDate: '2025-10-01',
      endDate: '2025-12-31',
    });
    expect(comparedRange('prior-period', { startDate: '2026-07-10', endDate: '2026-07-20' })).toEqual({
      startDate: '2026-06-29',
      endDate: '2026-07-09',
    });
  });

  it('a balance sheet under prior-period: the close of the period before, else of the month before', () => {
    expect(priorPeriodCutoff('2026-09-30', '2026-07-01')).toBe('2026-06-30');
    expect(priorPeriodCutoff('2026-07-15')).toBe('2026-06-30');
    expect(priorPeriodCutoff('2026-01-31')).toBe('2025-12-31');
  });
});

describe('the two columns side by side', () => {
  const row = (code: string, amount: string, line = 'account') => ({ section: 'revenue', code, name: code, amount, line });

  it('sales 10,000.00 against 8,000.00: compared 8,000.00, change 2,000.00', () => {
    const [sales] = withComparative([row('4100', '10000.0000')], [row('4100', '8000.0000')]);
    expect([sales.amount, sales.prior_amount, sales.change_amount]).toEqual(['10000.0000', '8000.0000', '2000.0000']);
  });

  it('a row only in the prior period stays, after the row before it there, with zero now', () => {
    const out = withComparative(
      [row('4100', '10000.0000'), row('', '10000.0000', 'total')],
      [row('4100', '8000.0000'), row('4200', '500.0000'), row('', '8500.0000', 'total')]
    );
    expect(out.map((r) => [r.code, r.amount, r.prior_amount, r.change_amount])).toEqual([
      ['4100', '10000.0000', '8000.0000', '2000.0000'],
      ['4200', '0.0000', '500.0000', '-500.0000'],
      ['', '10000.0000', '8500.0000', '1500.0000'],
    ]);
  });

  it('a row only in the current period compares with zero', () => {
    const [sales] = withComparative([row('4100', '10000.0000')], []);
    expect([sales.prior_amount, sales.change_amount]).toEqual(['0.0000', '10000.0000']);
  });

  it('without books for the compared period both columns stay empty', () => {
    const [sales] = withComparative([row('4100', '10000.0000')], null);
    expect([sales.amount, sales.prior_amount, sales.change_amount]).toEqual(['10000.0000', '', '']);
  });
});
