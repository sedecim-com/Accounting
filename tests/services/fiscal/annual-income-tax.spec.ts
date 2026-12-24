import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { currentIncomeTax } from '../../../src/services/accruals/income-tax-provision.js';
import {
  KINDS,
  WORKPAPER_ITEM_KINDS,
  annualIncomeTaxFigures,
  type WorkpaperItemKind,
} from '../../../src/services/fiscal/annual-income-tax.js';

// MNE-001-850 (#1422) · the arithmetic of the annual ISR workpaper (LISR art.
// 9), with the hand figures of the coordinator's plan on #111: accumulable
// income 5,000,000, authorized deductions 3,800,000 (already net of the
// 94,000 of art. 28 fr. XXX), PTU paid 90,000 and losses 400,000 give a
// utilidad fiscal of 1,110,000, a resultado fiscal of 710,000, a tax of
// 213,000.00 at 30 % and a PTU base of 1,106,000.

const items = (o: Partial<Record<WorkpaperItemKind, string>>): Array<{ kind: WorkpaperItemKind; amount: string }> =>
  Object.entries(o).map(([kind, amount]) => ({ kind: kind as WorkpaperItemKind, amount: amount as string }));
const fixed = (f: ReturnType<typeof annualIncomeTaxFigures>): Record<string, string> =>
  Object.fromEntries(Object.entries(f).map(([k, v]) => [k, (v as Decimal).toFixed(2)]));

const PLAN = {
  accumulableIncome: '5000000.00', authorizedDeductions: '3800000.00', ptuPaid: '90000.00', fiscalProfit: '1110000.00',
  fiscalLoss: '0.00', lossesApplied: '400000.00', taxResult: '710000.00', ptuBase: '1106000.00',
};

describe('annualIncomeTaxFigures', () => {
  it('the plan\'s figures: utilidad 1,110,000, resultado 710,000, tax 213,000.00, PTU base 1,106,000', () => {
    const f = annualIncomeTaxFigures({
      bookIncome: '5000000', bookExpenses: '3894000', pendingLosses: '400000',
      items: items({ non_deductible_exempt_pay: '94000', ptu_paid: '90000' }),
    });
    expect(fixed(f)).toEqual(PLAN);
    expect(currentIncomeTax(f.taxResult, '0.30').toFixed(2)).toBe('213000.00');
  });

  it('every kind moves its figure in its own direction, to the same result', () => {
    const f = annualIncomeTaxFigures({
      // An accounting result of 1,036,000.
      bookIncome: '4950000', bookExpenses: '3914000', pendingLosses: '400000',
      items: items({
        inflation_adjustment_accumulable: '30000', advances_collected: '50000', advances_accumulated_before: '20000',
        non_accumulable_income: '10000',
        non_deductible_expenses: '60000', non_deductible_exempt_pay: '94000', book_depreciation: '120000',
        tax_depreciation: '150000', inflation_adjustment_deductible: '10000', book_cost_of_sales: '1000000',
        tax_cost_of_sales: '1010000', credit_loss_allowance: '25000', bad_debt_deduction: '15000', ptu_paid: '90000',
      }),
    });
    expect(fixed(f)).toEqual(PLAN);
  });

  it('knows every kind of migration 433, each on one side', () => {
    expect(WORKPAPER_ITEM_KINDS).toHaveLength(14);
    expect(new Set(WORKPAPER_ITEM_KINDS.map((k) => KINDS[k].effect))).toEqual(
      new Set(['adds_income', 'less_income', 'adds_deduction', 'less_deduction', 'ptu_paid']));
  });

  it('deductions above income are a loss increased by the PTU paid (art. 57), with no profit to apply losses to', () => {
    const f = annualIncomeTaxFigures({
      bookIncome: '1000000', bookExpenses: '1200000', pendingLosses: '300000', items: items({ ptu_paid: '50000' }),
    });
    expect(fixed(f)).toMatchObject({ fiscalProfit: '0.00', fiscalLoss: '250000.00', lossesApplied: '0.00', taxResult: '0.00', ptuBase: '-200000.00' });
  });

  it('a PTU paid above the margin leaves no profit and, income being above deductions, no loss (art. 57)', () => {
    const f = annualIncomeTaxFigures({ bookIncome: '1000000', bookExpenses: '980000', pendingLosses: '0', items: items({ ptu_paid: '50000' }) });
    expect(fixed(f)).toMatchObject({ fiscalProfit: '0.00', fiscalLoss: '0.00', taxResult: '0.00', ptuBase: '20000.00' });
  });

  it('losses reduce the profit up to all of it and no further', () => {
    const f = annualIncomeTaxFigures({
      bookIncome: '5000000', bookExpenses: '3894000', pendingLosses: '2000000',
      items: items({ non_deductible_exempt_pay: '94000', ptu_paid: '90000' }),
    });
    expect(fixed(f)).toMatchObject({ fiscalProfit: '1110000.00', lossesApplied: '1110000.00', taxResult: '0.00' });
  });
});
