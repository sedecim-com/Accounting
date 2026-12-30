import { describe, it, expect } from 'vitest';
import { yearToCorrect } from '../../../src/services/payroll/common/benefit-payment-correction.js';
import { isFiscalYearSealed } from '../../../src/services/accounting/ledger-checks.js';
import type { BenefitPaymentFinding } from '../../../src/services/payroll/common/benefit-payment-census.js';

// ============================================================
// Decision review #1502 · A correction of an earlier year's payment is dated
// in that year, never in the current one (NIF B-1, as the register of entries
// carries it: an error of the year in course is corrected in that year,
// against the original accounts). A fiscal year counts as closed once its last
// period is sealed (MNE-001-1300), so until then, from January to March as a
// rule, the prior year's payments are still "open". One draft per fiscal
// year: a request corrects the earliest year that has payments, and names the
// later ones.
// ============================================================

const finding = (entryNumber: string, entryDate: string): BenefitPaymentFinding => ({
  runId: `run-${entryNumber}`,
  entryId: `entry-${entryNumber}`,
  entryNumber,
  entryDate,
  month: entryDate.slice(0, 7),
  periodEnd: entryDate,
  benefit: 'aguinaldo',
  provisionAccount: '2202',
  paid: '100.00',
  debited: '0.00',
  expensedWhileHeld: '100.00',
});

const year = (n: number, sealed: 'open' | 'sealed') => ({
  id: `fy-${n}`,
  year_number: n,
  start_date: `${n}-01-01`,
  end_date: `${n}-12-31`,
  sealed: sealed === 'sealed',
});

describe('which fiscal year a request corrects', () => {
  const dec2026 = finding('PAY-2026-0012', '2026-12-15');
  const jan2027 = finding('PAY-2027-0001', '2027-01-15');
  const jul2025 = finding('PAY-2025-0007', '2025-07-15');

  it('in February 2027, a payment of December 2026 is corrected in 2026, and January 2027 waits for its own draft', () => {
    const r = yearToCorrect([dec2026, jan2027], [year(2026, 'open'), year(2027, 'open')], '2027-02-10');
    expect(r.year?.year_number).toBe(2026);
    expect(r.earlier).toBe(true);
    expect(r.corrects).toEqual([dec2026]);
    expect(r.waiting).toEqual([jan2027]);
    expect(r.leftOut).toEqual([]);
  });

  it('a payment of the year in course is the year in course: not an earlier year', () => {
    const r = yearToCorrect([jan2027], [year(2026, 'open'), year(2027, 'open')], '2027-02-10');
    expect([r.year?.year_number, r.earlier, r.corrects, r.waiting]).toEqual([2027, false, [jan2027], []]);
  });

  it('a sealed year is left out and named, and the earliest open year is corrected', () => {
    const r = yearToCorrect([jul2025, dec2026, jan2027], [year(2025, 'sealed'), year(2026, 'open'), year(2027, 'open')], '2027-02-10');
    expect(r.leftOut).toEqual([jul2025]);
    expect([r.year?.year_number, r.corrects, r.waiting]).toEqual([2026, [dec2026], [jan2027]]);
  });

  it('the earliest year is chosen by its dates, whatever order the findings come in', () => {
    const r = yearToCorrect([jan2027, dec2026], [year(2027, 'open'), year(2026, 'open')], '2027-02-10');
    expect([r.year?.year_number, r.corrects, r.waiting]).toEqual([2026, [dec2026], [jan2027]]);
  });

  it('nothing open: no year, nothing to correct', () => {
    const r = yearToCorrect([jul2025], [year(2025, 'sealed')], '2027-02-10');
    expect([r.year, r.earlier, r.corrects, r.waiting, r.leftOut]).toEqual([undefined, false, [], [], [jul2025]]);
  });
});

describe('the predicate that says a year is sealed', () => {
  it('reads the alias it is given, and refuses one that is not an identifier', () => {
    expect(isFiscalYearSealed('p13')).toContain("p13.status IN ('hard_close', 'locked')");
    expect(() => isFiscalYearSealed('p; DROP TABLE x')).toThrow(/Invalid table alias/);
  });
});
