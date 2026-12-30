import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { totalVendorCredits, type VendorCreditRow } from '../../../src/services/ap/vendor-credit-balance.js';
import { construirIndirecto, type MovimientoDeCuenta } from '../../../src/services/reporting/cash-flow-service.js';
import { withComparative } from '../../../src/services/reporting/comparative.js';
import { assembleComprehensiveIncome } from '../../../src/services/reporting/comprehensive-income.js';
import { assembleEquityStatement, type AccountMovement } from '../../../src/services/reporting/equity-statement.js';
import { buildIncomeStatementPresentation } from '../../../src/services/reporting/income-statement-levels.js';
import {
  buildBalanceSheetSection,
  buildIncomeStatementSection,
  rollUpTrialBalanceRows,
  totalAging,
  totalTrialBalance,
  type AccountAncestry,
  type BalanceSheetQueryRow,
  type IncomeStatementQueryRow,
  type TrialBalanceReportRow,
} from '../../../src/services/reporting/report-service.js';
import { compareFigures } from '../../../src/services/reporting/statement-ties.js';

// ============================================================
// EVERY SUM OF A STATEMENT IS EXACT AT THE LEDGER'S SCALE (MNE-001-1303)
//
// decimal.js keeps 20 significant digits: from 10,000,000,000,000,000.00 up a
// sum has room for fewer than four decimals, so it was rounded at each step
// and depended on the order of the accounts. A balance that foots was refused
// and a gap was lost.
//
// By hand: 200 accounts of 50,000,000,000,000 are 10,000,000,000,000,000 and
// two more of 0.0004 make ….0008, in any order.
// ============================================================

const BIG = '50000000000000.0000';
const SUM = '10000000000000000.0008';
const amounts = [...Array.from({ length: 200 }, () => BIG), '0.0004', '0.0004'];
const ORDERS: Array<[string, string[]]> = [['the small ones last', amounts], ['the small ones first', [...amounts].reverse()]];

const side = (debit_total: string, credit_total = '0.0000') => ({ debit_total, credit_total });

describe('the footing of a trial balance past 10^16', () => {
  const large = Array.from({ length: 200 }, () => side(BIG, BIG));
  const small = [side('0.0004'), side('0.0004'), side('0.0000', '0.0008')];

  it.each([['last', [...large, ...small]], ['first', [...small, ...large]]])('two debits of 0.0004 and a credit of 0.0008, %s: it foots', (_where, rows) => {
    expect(totalTrialBalance(rows)).toEqual({ total_debits: SUM, total_credits: SUM, is_balanced: true });
  });

  it.each([['last', [...large, side('0.0001')]], ['first', [side('0.0001'), ...large]]])('a debit of 0.0001 with no other side, %s: it does not, and the total shows it', (_where, rows) => {
    expect(totalTrialBalance(rows)).toEqual({
      total_debits: '10000000000000000.0001', total_credits: '10000000000000000.0000', is_balanced: false,
    });
  });
});

describe.each(ORDERS)('the other sums of the statements, %s', (_order, list) => {
  const account = (i: number) => ({ id: `a${i}`, code: String(i), name: `Account ${i}` });

  it('the roll-up of the trial balance', () => {
    const child = (amount: string, i: number): TrialBalanceReportRow => ({
      account_id: `a${i}`, account_code: String(i), account_name: '', account_type: 'asset',
      debit_total: amount, credit_total: '0.0000', ending_balance: amount,
      beginning_balance: '0.0001', final_balance: amount, cuadra: false,
    });
    const parent = { ...child('0.0000', 0), account_id: 'parent', beginning_balance: '0.0000' };
    const ancestry = new Map(list.map((_, i) => [`a${i}`, { ancestors: ['parent'] } as unknown as AccountAncestry]));
    const [rolled] = rollUpTrialBalanceRows([parent, ...list.map(child)], ancestry);
    // The 202 beginning balances of 0.0001 are 0.0202, and the ending one lacks them.
    expect(rolled).toMatchObject({ debit_total: SUM, final_balance: SUM, beginning_balance: '0.0202', cuadra: false });
  });

  it('a section of the balance sheet', () => {
    const rows = list.map((balance, i): BalanceSheetQueryRow => ({ ...account(i), account_type: 'asset', fs_category: `c${i % 3}`, balance }));
    const section = (r: BalanceSheetQueryRow[]) => buildBalanceSheetSection(r, ['asset'], { key: 'assets', name: 'Assets' }, 1);
    expect(section(rows).total).toBe(SUM);
    expect(section(rows.map((r) => ({ ...r, fs_category: 'cash' }))).subsections[0].total).toBe(SUM);
  });

  it('a section of the income statement, and its levels', () => {
    const rows = list.map((credit_total, i) => ({
      ...account(i), account_type: 'revenue', fs_category: 'revenue', income_statement_category: null, debit_total: '0.0000', credit_total,
    })) as unknown as IncomeStatementQueryRow[];
    expect(buildIncomeStatementSection(rows, 'revenue').total).toBe(SUM);
    expect(buildIncomeStatementPresentation(rows, 'by_function').levels).toMatchObject({ gross_profit: SUM, net_income: SUM });
  });

  it('the changes in equity and the comprehensive income', () => {
    const movements = list.map((amount, i): AccountMovement => ({ account: account(i), component: 'ori', movement: 'comprehensive_income', amount }));
    expect(assembleEquityStatement({ opening: [], movements, balanceSheetEquity: SUM })).toMatchObject({ difference: '0.0000', ties: true });
    const income = assembleComprehensiveIncome(movements, '0.0001', 'single_statement');
    expect([income.other_comprehensive_income.total, income.total]).toEqual([SUM, '10000000000000000.0009']);
  });

  it('the statement of cash flows', () => {
    const moved = (account_type: string) => list.map((credit_total, i) => ({
      account_id: `a${i}`, code: String(i), name: '', account_type, fs_category: null, account_subtype: null, debit_total: '0.0000', credit_total,
    })) as unknown as MovimientoDeCuenta[];
    expect(construirIndirecto(moved('revenue'))).toMatchObject({ net_income: SUM, net_change_in_cash: SUM });
  });

  it('the aged listings and the credits of the vendors', () => {
    const rows = list.map((amount) => ({ currency_code: 'MXN', amount_due: amount, book_amount_due: amount }));
    expect(totalAging(rows)).toEqual({
      totals_by_currency: [{ currency_code: 'MXN', documents: 202, amount_due: SUM, book_amount_due: SUM }], total_book_amount_due: SUM,
    });
    expect(totalVendorCredits(list.map((amount_left) => ({ amount_left }) as VendorCreditRow), 4)).toBe(SUM);
  });
});

describe('two large figures side by side', () => {
  const range = { startDate: '2026-01-01', endDate: '2026-12-31' };

  it('a tie names the difference it finds, and the comparison of two periods the change', () => {
    expect(compareFigures('cash_change', [SUM, '-0.0001'], range)).toMatchObject({ difference: '10000000000000000.0009', status: 'differs' });
    expect(withComparative([{ code: '1', amount: SUM }], [{ code: '1', amount: '-0.0001' }])[0].change_amount).toBe('10000000000000000.0009');
  });
});

// The sums above are the ones a test can call without a database. The rest (the balance sheet's own
// totals, the general ledger page, the view drift, the agent's) take the same constructor or fail here.
it('no file that adds up a statement takes the 20 digits of decimal.js', () => {
  const src = path.resolve(__dirname, '../../../src');
  const reporting = readdirSync(path.join(src, 'services/reporting')).filter((f) => f !== 'ledger-decimal.ts').map((f) => `services/reporting/${f}`);
  const others = ['services/ap/vendor-credit-balance.ts', 'ai/tools/report-tools.ts', 'cli/report-command.ts', 'cli/cashflow-command.ts'];
  const direct = [...reporting, ...others].filter((f) => /from 'decimal\.js'/.test(readFileSync(path.join(src, f), 'utf-8')));
  expect(direct).toEqual([]);
});
