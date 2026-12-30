import { Decimal } from './ledger-decimal.js';
import { withReadSnapshot } from '../../database/connection.js';
import { getCashFlowStatement, politicasDeFlujo } from './cash-flow-service.js';
import { conciliarFlujoDeEfectivo } from './cash-flow-reconcile.js';
import { dayAfter } from './comparative.js';
import { componentOf, getEquityStatement, queryCloseRoles, type EquityLine, type EquityStatement } from './equity-statement.js';
import {
  fiscalYearBounds,
  getBalanceSheet,
  getIncomeStatement,
  getTrialBalance,
  LEDGER_SCALE,
  type BalanceSheetReport,
  type IncomeStatementReport,
} from './report-service.js';

// ============================================================
// THE STATEMENTS TIED TO EACH OTHER (MNE-001-874, #1067)
//
// Each statement checked only itself: the balance sheet against its own
// identity, the cash flow against the cash accounts, the changes in equity
// against the balance sheet. Nothing compared the profit of the income
// statement with the one the balance sheet and the cash flow print.
//
// This file computes no statement. It calls the readers each surface prints
// from and puts two of their figures side by side, so a tie compares what a
// person reads in the two documents.
//
// THE FIVE TIES
//   profit_cash_flow      net income of the income statement = first line of
//                         the cash flow, over the range
//   profit_balance_sheet  net income of the fiscal year up to the end of the
//                         range = the year's result in the balance sheet
//   cash_change           net change of the cash flow = movement of the cash
//                         accounts, over the range
//   closing_equity        closing total of the changes in equity = equity of
//                         the balance sheet at the end of the range
//   trial_balance         total debits = total credits, over the range
//
// NOTE: a balance sheet carries the result accumulated since the fiscal year
// began, never a month's. So `profit_balance_sheet` reads the income statement
// from the start of the fiscal year, whatever range was asked, and says those
// dates in its row.
//
// WHERE THE BALANCE SHEET SHOWS THE YEAR'S RESULT. While the year is open, on
// the line `result_of_the_period`. Once its closing entry is posted, on the
// accounts of the close's roles for the result (MNE-001-867), if the close
// went there and they hold no other year's. Otherwise the balance sheet does
// not show the year's profit apart, and the tie does not apply: it says so
// with the amount that came or went, and never compares against a guess.
//
// A tie that does not apply carries a reason and no figures. It is never a
// tie that holds: two zeros with nothing posted behind them prove nothing.
// ============================================================

export const STATEMENT_TIES = [
  'profit_cash_flow',
  'profit_balance_sheet',
  'cash_change',
  'closing_equity',
  'trial_balance',
] as const;
export type StatementTieName = (typeof STATEMENT_TIES)[number];

export type TieStatus = 'ties' | 'differs' | 'not_applicable';

/** Which document each figure is read in. */
export type TieSource =
  | 'income_statement'
  | 'balance_sheet'
  | 'cash_flow_statement'
  | 'cash_accounts'
  | 'equity_statement'
  | 'trial_balance_debits'
  | 'trial_balance_credits';

const SOURCES: Readonly<Record<StatementTieName, readonly [TieSource, TieSource]>> = {
  profit_cash_flow: ['income_statement', 'cash_flow_statement'],
  profit_balance_sheet: ['income_statement', 'balance_sheet'],
  cash_change: ['cash_flow_statement', 'cash_accounts'],
  closing_equity: ['equity_statement', 'balance_sheet'],
  trial_balance: ['trial_balance_debits', 'trial_balance_credits'],
};

export type InapplicableReason =
  /** No entry posted in the range: both figures would be a zero with nothing behind it. */
  | 'nothing_posted'
  /** The balance sheet holds no balance at the end of the range. */
  | 'no_balance'
  /** The panel asks for the direct method, which is refused: there is no cash flow statement. */
  | 'cash_flow_method_direct'
  /** The entity has no fiscal year that reaches the end of the range. */
  | 'no_fiscal_year'
  /** The panel counts the closing entries in the income statement, so it no longer prints the profit. */
  | 'closing_counted_in_income_statement'
  /** The balance sheet does not show the closed year's result apart from other results; `amount` says by how much. */
  | 'result_not_shown_apart';

export interface Inapplicable {
  reason: InapplicableReason;
  amount?: string;
}

export interface StatementTie {
  tie: StatementTieName;
  statement: TieSource;
  /** Null when the tie does not apply, like the other two figures. */
  amount: string | null;
  against: TieSource;
  against_amount: string | null;
  /** amount − against_amount. */
  difference: string | null;
  status: TieStatus;
  since: string;
  until: string;
  inapplicable?: Inapplicable;
}

export interface DateRange {
  startDate: string;
  endDate: string;
}

/** Two figures side by side: any difference, of any size, is one that does not tie. */
export function compareFigures(tie: StatementTieName, figures: readonly [string, string], range: DateRange): StatementTie {
  const [amount, against] = figures.map((f) => new Decimal(f));
  const difference = amount.minus(against);
  return {
    tie,
    statement: SOURCES[tie][0],
    amount: amount.toFixed(LEDGER_SCALE),
    against: SOURCES[tie][1],
    against_amount: against.toFixed(LEDGER_SCALE),
    difference: difference.toFixed(LEDGER_SCALE),
    status: difference.isZero() ? 'ties' : 'differs',
    since: range.startDate,
    until: range.endDate,
  };
}

/** A tie with nothing to compare: no figures, so nobody reads a zero, and the reason. */
export function doesNotApply(tie: StatementTieName, inapplicable: Inapplicable, range: DateRange): StatementTie {
  return {
    tie,
    statement: SOURCES[tie][0],
    amount: null,
    against: SOURCES[tie][1],
    against_amount: null,
    difference: null,
    status: 'not_applicable',
    since: range.startDate,
    until: range.endDate,
    inapplicable,
  };
}

const isEmpty = (bs: BalanceSheetReport): boolean =>
  [bs.assets, bs.liabilities, bs.equity].every((section) => section.subsections.length === 0);

const isZero = (amount: string): boolean => new Decimal(amount).isZero();

/** The result of the year not yet swept, as the balance sheet prints it: no line is a zero. */
function resultOfThePeriod(bs: BalanceSheetReport): string {
  return bs.equity.subsections.find((s) => s.key === 'result_of_the_period')?.total ?? '0';
}

/** What the balance sheet prints on the accounts the close leaves the result of the year on. */
function closedResult(bs: BalanceSheetReport, roles: Map<string, string>): Decimal {
  return bs.equity.subsections
    .flatMap((s) => s.accounts)
    .filter((a) => {
      const role = roles.get(a.id);
      return role !== undefined && componentOf({ account_type: 'equity', fs_category: null, role }) === 'result_of_the_year';
    })
    .reduce((sum, a) => sum.plus(a.balance), new Decimal(0));
}

/**
 * What the result column of the changes in equity holds beyond the year's own
 * result: another year's result still there when the year began, plus what was
 * transferred or distributed out of it. Zero means the balance sheet's result
 * accounts hold this year's result and nothing else. An earlier year not swept
 * yet has its own line in the balance sheet, so it is not counted.
 */
function heldBeyondTheYear(equity: EquityStatement, bs: BalanceSheetReport): Decimal {
  const result = (line: EquityLine): string => equity.rows.find((r) => r.line === line)?.result_of_the_year ?? '0';
  return new Decimal(result('opening'))
    .plus(result('transfers'))
    .plus(result('owners'))
    .minus(bs.unswept_prior_years?.amount ?? 0);
}

async function profitAgainstBalanceSheet(
  entityId: string,
  range: DateRange,
  read: { income: IncomeStatementReport; equity: EquityStatement; balanceSheet: BalanceSheetReport }
): Promise<StatementTie> {
  const tie = 'profit_balance_sheet';
  const { balanceSheet } = read;
  // The boundary the balance sheet itself splits its result at.
  const { first_start, prior_end } = await fiscalYearBounds(entityId, range.endDate);
  const yearStart = prior_end ? dayAfter(prior_end) : first_start;
  if (!yearStart || yearStart > range.endDate) return doesNotApply(tie, { reason: 'no_fiscal_year' }, range);

  const year = { startDate: yearStart, endDate: range.endDate };
  const sameRange = yearStart === range.startDate;
  const income = sameRange ? read.income : await getIncomeStatement(entityId, year);
  // Only with both sides empty: a profit against an empty balance sheet differs.
  if (isEmpty(balanceSheet) && isZero(income.net_income)) return doesNotApply(tie, { reason: 'no_balance' }, year);
  if (!income.closing) return compareFigures(tie, [income.net_income, resultOfThePeriod(balanceSheet)], year);
  if (income.closing.included) return doesNotApply(tie, { reason: 'closing_counted_in_income_statement' }, year);

  const equity = sameRange ? read.equity : await getEquityStatement(entityId, year);
  const beyond = heldBeyondTheYear(equity, balanceSheet);
  if (!beyond.isZero()) {
    return doesNotApply(tie, { reason: 'result_not_shown_apart', amount: beyond.toFixed(LEDGER_SCALE) }, year);
  }
  const shown = closedResult(balanceSheet, await queryCloseRoles(entityId)).plus(resultOfThePeriod(balanceSheet));
  return compareFigures(tie, [income.net_income, shown.toString()], year);
}

/** The five ties of `[startDate, endDate]`, in the order of STATEMENT_TIES. It reads and corrects nothing. */
export async function getStatementTies(entityId: string, range: DateRange): Promise<StatementTie[]> {
  // Five statements compared with each other: all of them read the same ledger, or an entry posted meanwhile is a difference.
  return withReadSnapshot(() => readStatementTies(entityId, range));
}

async function readStatementTies(entityId: string, range: DateRange): Promise<StatementTie[]> {
  const { totals } = await getTrialBalance(entityId, { sinceDate: range.startDate, untilDate: range.endDate });
  const income = await getIncomeStatement(entityId, range);
  const balanceSheet = await getBalanceSheet(entityId, { asOfDate: range.endDate });
  const equity = await getEquityStatement(entityId, range);

  const closingEquity = equity.rows.find((r) => r.line === 'closing')!.total;

  const inTrialBalance = !isZero(totals.total_debits) || !isZero(totals.total_credits);
  const noCashFlow: Inapplicable | null = !inTrialBalance && isZero(income.net_income)
    ? { reason: 'nothing_posted' }
    : (await politicasDeFlujo(entityId)).metodo === 'directo'
      ? { reason: 'cash_flow_method_direct' }
      : null;

  let profitCashFlow: StatementTie;
  let cashChange: StatementTie;
  if (noCashFlow) {
    profitCashFlow = doesNotApply('profit_cash_flow', noCashFlow, range);
    cashChange = doesNotApply('cash_change', noCashFlow, range);
  } else {
    // The method just read, so that the panel answering otherwise by now does not refuse every tie.
    const cashFlow = await getCashFlowStatement(entityId, { ...range, metodo: 'indirecto' });
    const { residuo: cash } = await conciliarFlujoDeEfectivo(entityId, { ...range, derivado: cashFlow });
    // CONTRACT (MNE-001-1301): the cash flow never counts the closing entries,
    // so an income statement that does states another figure on purpose.
    profitCashFlow = income.closing?.included
      ? doesNotApply('profit_cash_flow', { reason: 'closing_counted_in_income_statement' }, range)
      : compareFigures('profit_cash_flow', [income.net_income, cashFlow.operating_activities.net_income], range);
    cashChange = compareFigures('cash_change', [cash.derivado, cash.real], range);
  }

  return [
    profitCashFlow,
    await profitAgainstBalanceSheet(entityId, range, { income, equity, balanceSheet }),
    cashChange,
    isEmpty(balanceSheet) && isZero(closingEquity)
      ? doesNotApply('closing_equity', { reason: 'no_balance' }, range)
      : compareFigures('closing_equity', [closingEquity, equity.balance_sheet_equity], range),
    inTrialBalance
      ? compareFigures('trial_balance', [totals.total_debits, totals.total_credits], range)
      : doesNotApply('trial_balance', { reason: 'nothing_posted' }, range),
  ];
}
