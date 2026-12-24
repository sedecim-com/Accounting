import { describe, it, expect, vi, beforeEach } from 'vitest';

// Only the database is replaced; tax-tables, the FIT and SIT engines are real.
const db = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock('../../src/database/connection.js', () => ({
  // Parameters (no flat_rate => progressive) vs bracket rows, told apart by SQL.
  query: vi.fn(async (sql: string) => ({
    rows: /FROM tax_parameters/.test(sql) ? [{ params: {} }] : db.rows,
  })),
}));
vi.mock('../../src/services/policy/today.js', () => ({ todayFor: vi.fn(async () => '2026-06-01') }));

import { UsFederalFitCalculator } from '../../src/services/payroll/usa/federal/fit-calculator.js';
import { UsStateSitCalculator } from '../../src/services/payroll/usa/state/state-tax-calculator.js';
import { requireBrackets, getBrackets } from '../../src/services/payroll/tax-engine/tax-tables.js';

/**
 * MNE-001-353 (#127): a missing bracket table is an error, not a 0.00
 * withholding. The bracket cache is keyed by date, so each case uses its own.
 */
const input = (tax_year: number, filing_status: 'single' | 'married_separately') => ({
  taxable_wages: 3000, pay_frequency: 'monthly' as const, tax_year, filing_status,
  // The Worksheet 1A amounts the run reads once (MNE-001-976); the SIT ignores them.
  fit_w4: { line1gMarriedJointly: 12900, line1gOther: 8600, allowance: 4300 },
});

beforeEach(() => { db.rows = []; });

describe('requireBrackets', () => {
  it('throws naming the jurisdiction, year and status when the table is empty', () => {
    expect(() => requireBrackets([], 'US-FEDERAL', 'fit', 2031, 'married_separately'))
      .toThrow(/fit brackets for US-FEDERAL, 2031, filing_status «married_separately»/);
  });
  it('returns a non-empty table untouched', () => {
    const t = [{ bracket_order: 1, bracket_low: 0, bracket_high: null, rate: 0.1, base_tax: 0, data: {} }];
    expect(requireBrackets(t, 'US-FEDERAL', 'fit', 2031, 'single')).toBe(t);
  });
});

describe('FIT with no table for the filing_status', () => {
  it('married_separately without rows throws instead of withholding 0.00', async () => {
    await expect(new UsFederalFitCalculator().calculate(input(2032, 'married_separately')))
      .rejects.toThrow(/No fit brackets.*married_separately/s);
  });
  it('a seeded table still computes tax', async () => {
    db.rows = [{ bracket_order: 1, bracket_low: '0', bracket_high: null, rate: '0.10', base_tax: '0', data: {} }];
    const out = await new UsFederalFitCalculator().calculate(input(2033, 'single'));
    expect(out.tax_amount).toBeGreaterThan(0);
  });
});

describe('SIT with no table for the filing_status', () => {
  const calc = () => new UsStateSitCalculator('CA');
  it('throws instead of withholding 0.00 when the progressive table is empty', async () => {
    db.rows = [];
    await expect(calc().calculate(input(2034, 'married_separately')))
      .rejects.toThrow(/No sit brackets for US-CA.*married_separately/s);
  });
  it('an unknown declared status throws instead of falling back to single', async () => {
    await expect(calc().calculate({ ...input(2035, 'single'), filing_status: 'mfs' as never }))
      .rejects.toThrow(/Unknown filing_status/);
  });
  it('a seeded table computes tax for the declared status', async () => {
    db.rows = [{ bracket_order: 1, bracket_low: '0', bracket_high: null, rate: '0.05', base_tax: '0', data: {} }];
    const out = await calc().calculate({ ...input(2037, 'single'), filing_status: 'married_jointly' });
    expect(out.tax_amount).toBeGreaterThan(0);
    expect(out.notes).toBe('Progressive CA married_jointly');
  });
  it('an undeclared status defaults to single and the output says so', async () => {
    db.rows = [{ bracket_order: 1, bracket_low: '0', bracket_high: null, rate: '0.05', base_tax: '0', data: {} }];
    const out = await calc().calculate({ ...input(2038, 'single'), filing_status: undefined });
    expect(out.notes).toBe('Progressive CA single; filing_status undeclared, defaulted to single');
  });
});

describe('FIT undeclared status', () => {
  it('defaults to single and the output says so', async () => {
    db.rows = [{ bracket_order: 1, bracket_low: '0', bracket_high: null, rate: '0.10', base_tax: '0', data: {} }];
    const out = await new UsFederalFitCalculator().calculate({ ...input(2039, 'single'), filing_status: undefined });
    expect(out.notes).toMatch(/defaulted to single/);
  });
});

describe('getBrackets does not cache an empty table', () => {
  it('a table seeded after the gap is read by the next call', async () => {
    db.rows = [];
    expect(await getBrackets('US-FEDERAL', 'fit', '2036-06-30', 'single', 'annual')).toEqual([]);
    db.rows = [{ bracket_order: 1, bracket_low: '0', bracket_high: null, rate: '0.10', base_tax: '0', data: {} }];
    expect(await getBrackets('US-FEDERAL', 'fit', '2036-06-30', 'single', 'annual')).toHaveLength(1);
  });
});

describe('SIT on a schedule that says «at least … but less than» (MNE-001-514 part 2)', () => {
  // Synthetic: 1 % up to 1,000 and, from 1,000, 10 % of everything (as New York's Method III).
  const jump = (bounds: string) => [
    { bracket_order: 1, bracket_low: '0', bracket_high: '1000', rate: '0.01', base_tax: '0', data: { bounds } },
    { bracket_order: 2, bracket_low: '1000', bracket_high: null, rate: '0.10', base_tax: '100', data: { bounds } },
  ];
  const annual = { ...input(2041, 'single'), pay_frequency: 'annual' as const, taxable_wages: 1000 };

  it('wages exactly on a floor belong to the bracket that starts there: 100.00, not 10.00', async () => {
    db.rows = jump('at_least_but_less_than');
    expect((await new UsStateSitCalculator('NY').calculate(annual)).tax_amount).toBe(100);
  });
  it('on a schedule «over … but not over» they belong to the one that ends there: 10.00', async () => {
    db.rows = jump('over_but_not_over');
    expect((await new UsStateSitCalculator('CA').calculate(annual)).tax_amount).toBe(10);
  });
});
