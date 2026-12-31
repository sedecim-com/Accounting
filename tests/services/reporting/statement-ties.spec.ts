import { describe, it, expect, vi, beforeEach } from 'vitest';

// MNE-001-874 (#1067). The five ties without a database: the readers of the
// statements are the ones each surface prints from, mocked here, and what is
// tested is which two figures each tie puts side by side, when one does not
// apply, and that a difference of any size is a difference.
vi.mock('../../../src/database/connection.js', async (o) => ({ ...(await o<Record<string, unknown>>()), withReadSnapshot: (fn: () => Promise<unknown>) => fn() }));
vi.mock('../../../src/services/reporting/report-service.js', () => ({
  LEDGER_SCALE: 4,
  fiscalYearBounds: vi.fn(),
  getBalanceSheet: vi.fn(),
  getIncomeStatement: vi.fn(),
  getTrialBalance: vi.fn(),
}));
vi.mock('../../../src/services/reporting/cash-flow-service.js', () => ({
  getCashFlowStatement: vi.fn(),
  politicasDeFlujo: vi.fn(),
}));
vi.mock('../../../src/services/reporting/cash-flow-reconcile.js', () => ({ conciliarFlujoDeEfectivo: vi.fn() }));
vi.mock('../../../src/services/reporting/equity-statement.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/reporting/equity-statement.js')>();
  return { ...real, getEquityStatement: vi.fn(), queryCloseRoles: vi.fn() };
});

import { fiscalYearBounds, getBalanceSheet, getIncomeStatement, getTrialBalance } from '../../../src/services/reporting/report-service.js';
import { getCashFlowStatement, politicasDeFlujo } from '../../../src/services/reporting/cash-flow-service.js';
import { conciliarFlujoDeEfectivo } from '../../../src/services/reporting/cash-flow-reconcile.js';
import { getEquityStatement, queryCloseRoles } from '../../../src/services/reporting/equity-statement.js';
import { compareFigures, getStatementTies, STATEMENT_TIES, type StatementTie } from '../../../src/services/reporting/statement-ties.js';

const YEAR = { startDate: '2026-01-01', endDate: '2026-12-31' };
const JULY = { startDate: '2026-07-01', endDate: '2026-07-31' };

interface Books {
  net?: string;
  closing?: { included: boolean };
  /** Equity subsections of the balance sheet: key, total and the accounts under it. */
  equity?: Array<{ key: string; total: string; accounts?: Array<{ id: string; balance: string }> }>;
  unsweptPriorYears?: string;
  cashFlowNet?: string;
  cash?: [string, string];
  closingEquity?: [string, string];
  resultColumn?: { opening?: string; transfers?: string; owners?: string };
  trialBalance?: [string, string];
  method?: string;
  years?: { first_start: string | null; prior_end: string | null };
}

const HEALTHY_EQUITY = [
  { key: 'equity', total: '50000.0000' },
  { key: 'earned_capital', total: '8000.0000', accounts: [{ id: 'acc-accumulated', balance: '8000.0000' }] },
  { key: 'result_of_the_period', total: '1700.0000' },
];

function books(b: Books = {}): void {
  const section = (subsections: unknown[]) => ({ subsections });
  const equity = b.equity ?? HEALTHY_EQUITY;
  vi.mocked(getIncomeStatement).mockResolvedValue({
    net_income: b.net ?? '1700.0000',
    ...(b.closing ? { closing: { entries: 2, note: '', ...b.closing } } : {}),
  } as never);
  vi.mocked(getBalanceSheet).mockResolvedValue({
    assets: section(equity.length ? [{ key: 'current_assets' }] : []),
    liabilities: section([]),
    equity: section(equity.map((s) => ({ accounts: [], ...s }))),
    ...(b.unsweptPriorYears ? { unswept_prior_years: { amount: b.unsweptPriorYears, through: '2025-12-31', years: [2025] } } : {}),
  } as never);
  const [closing, bsEquity] = b.closingEquity ?? ['59700.0000', '59700.0000'];
  const column = b.resultColumn ?? {};
  vi.mocked(getEquityStatement).mockResolvedValue({
    rows: [
      { line: 'opening', result_of_the_year: column.opening ?? '0.0000' },
      { line: 'owners', result_of_the_year: column.owners ?? '0.0000' },
      { line: 'transfers', result_of_the_year: column.transfers ?? '0.0000' },
      { line: 'closing', total: closing },
    ],
    balance_sheet_equity: bsEquity,
  } as never);
  vi.mocked(queryCloseRoles).mockResolvedValue(
    new Map([['acc-result', 'resultado_del_ejercicio'], ['acc-accumulated', 'resultados_acumulados']])
  );
  const [debits, credits] = b.trialBalance ?? ['66300.0000', '66300.0000'];
  vi.mocked(getTrialBalance).mockResolvedValue({ totals: { total_debits: debits, total_credits: credits } } as never);
  vi.mocked(politicasDeFlujo).mockResolvedValue({ metodo: b.method ?? 'indirecto' } as never);
  vi.mocked(getCashFlowStatement).mockResolvedValue({ operating_activities: { net_income: b.cashFlowNet ?? '1700.0000' } } as never);
  const [stated, moved] = b.cash ?? ['59700.0000', '59700.0000'];
  vi.mocked(conciliarFlujoDeEfectivo).mockResolvedValue({ residuo: { derivado: stated, real: moved } } as never);
  vi.mocked(fiscalYearBounds).mockResolvedValue(b.years ?? { first_start: '2026-01-01', prior_end: null });
}

const byName = (ties: StatementTie[]) => Object.fromEntries(ties.map((x) => [x.tie, x])) as Record<string, StatementTie>;
const figures = (x: StatementTie) => [x.status, x.amount, x.against_amount, x.difference];

beforeEach(() => vi.clearAllMocks());

describe('the acceptance case', () => {
  it('reads 1,700.00 in the three statements and 59,700.00 in the two that carry equity', async () => {
    books();
    const ties = await getStatementTies('ent-1', YEAR);
    expect(ties.map((x) => x.tie)).toEqual([...STATEMENT_TIES]);
    expect(ties.every((x) => x.status === 'ties')).toBe(true);
    const t = byName(ties);
    expect(figures(t.profit_cash_flow)).toEqual(['ties', '1700.0000', '1700.0000', '0.0000']);
    expect(figures(t.profit_balance_sheet)).toEqual(['ties', '1700.0000', '1700.0000', '0.0000']);
    expect(figures(t.closing_equity)).toEqual(['ties', '59700.0000', '59700.0000', '0.0000']);
    // Read once: the range is the fiscal year, so its income statement serves both profit ties.
    expect(getIncomeStatement).toHaveBeenCalledTimes(1);
  });
});

describe('a difference is named with its amount, whichever tie it is', () => {
  it.each([
    ['profit_cash_flow', { cashFlowNet: '1600.0000' }, '100.0000'],
    ['profit_balance_sheet', { equity: [{ key: 'result_of_the_period', total: '1800.0000' }] }, '-100.0000'],
    ['cash_change', { cash: ['59700.0000', '59699.9999'] as [string, string] }, '0.0001'],
    ['closing_equity', { closingEquity: ['59700.0000', '58000.0000'] as [string, string] }, '1700.0000'],
    ['trial_balance', { trialBalance: ['66300.0000', '66200.0000'] as [string, string] }, '100.0000'],
  ])('%s', async (name, change, difference) => {
    books(change);
    const ties = await getStatementTies('ent-1', YEAR);
    expect(ties.filter((x) => x.status !== 'ties').map((x) => [x.tie, x.status, x.difference])).toEqual([[name, 'differs', difference]]);
  });

  it('a profit the balance sheet does not print at all differs by the whole of it', async () => {
    books({ equity: [{ key: 'equity', total: '50000.0000' }] });
    expect(figures(byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet)).toEqual(['differs', '1700.0000', '0.0000', '1700.0000']);
  });

  it('compareFigures has no tolerance', () => {
    expect(compareFigures('cash_change', ['1.0001', '1.0000'], YEAR).status).toBe('differs');
  });
});

describe('the profit of the year against the balance sheet', () => {
  it('a month reads the income statement from the start of the fiscal year, and says those dates', async () => {
    books({ years: { first_start: '2025-01-01', prior_end: '2025-12-31' } });
    const t = byName(await getStatementTies('ent-1', JULY));
    expect(getIncomeStatement).toHaveBeenCalledWith('ent-1', JULY);
    expect(getIncomeStatement).toHaveBeenCalledWith('ent-1', { startDate: '2026-01-01', endDate: '2026-07-31' });
    expect([t.profit_balance_sheet.since, t.profit_balance_sheet.until]).toEqual(['2026-01-01', '2026-07-31']);
    expect(t.profit_cash_flow.since).toBe('2026-07-01');
  });

  const swept = (balance: string) => [
    { key: 'equity', total: '50000.0000' },
    { key: 'earned_capital', total: '9700.0000', accounts: [{ id: 'acc-accumulated', balance: '8000.0000' }, { id: 'acc-result', balance }] },
  ];

  it('closed in two steps, it is read on the account of the result of the year', async () => {
    books({ closing: { included: false }, equity: swept('1700.0000') });
    expect(figures(byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet)).toEqual(['ties', '1700.0000', '1700.0000', '0.0000']);
  });

  it('closed with another amount on that account, it differs', async () => {
    books({ closing: { included: false }, equity: swept('1500.0000') });
    expect(figures(byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet)).toEqual(['differs', '1700.0000', '1500.0000', '200.0000']);
  });

  it('last year\'s result moved out during the year does not stop the tie: what is left is this year\'s', async () => {
    books({ closing: { included: false }, equity: swept('1700.0000'), resultColumn: { opening: '900.0000', transfers: '-900.0000' } });
    expect(byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet.status).toBe('ties');
  });

  it('an earlier year not swept yet has its own line, and does not stop the tie', async () => {
    books({ closing: { included: false }, equity: swept('1700.0000'), resultColumn: { opening: '900.0000' }, unsweptPriorYears: '900.0000' });
    expect(byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet.status).toBe('ties');
  });

  it.each([
    ['closed straight to accumulated results', { transfers: '-1700.0000' }, '-1700.0000'],
    ['last year\'s result still on the account', { opening: '900.0000' }, '900.0000'],
  ])('%s: it does not apply, with the amount and without figures', async (_case, resultColumn, amount) => {
    books({ closing: { included: false }, equity: swept('0.0000'), resultColumn });
    const tie = byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet;
    expect(figures(tie)).toEqual(['not_applicable', null, null, null]);
    expect(tie.inapplicable).toEqual({ reason: 'result_not_shown_apart', amount });
  });

  it('while the year is open, last year\'s result on its account is not this year\'s and does not matter', async () => {
    books({ equity: [...HEALTHY_EQUITY, { key: 'earned_capital', total: '900.0000', accounts: [{ id: 'acc-result', balance: '900.0000' }] }], resultColumn: { opening: '900.0000' } });
    expect(byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet.status).toBe('ties');
  });

  it('with the closing counted in the income statement it does not apply', async () => {
    books({ net: '0.0000', cashFlowNet: '1700.0000', closing: { included: true } });
    expect(byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet.inapplicable).toEqual({ reason: 'closing_counted_in_income_statement' });
  });

  it('nor against the cash flow, which never counts it; the cash is still compared (MNE-001-1301)', async () => {
    books({ net: '0.0000', cashFlowNet: '1700.0000', closing: { included: true }, cash: ['59700.0000', '59699.0000'] });
    const t = byName(await getStatementTies('ent-1', YEAR));
    expect(figures(t.profit_cash_flow)).toEqual(['not_applicable', null, null, null]);
    expect(t.profit_cash_flow.inapplicable).toEqual({ reason: 'closing_counted_in_income_statement' });
    expect(figures(t.cash_change)).toEqual(['differs', '59700.0000', '59699.0000', '1.0000']);
  });

  it('a close in the range that the income statement leaves out does not excuse the first line', async () => {
    books({ closing: { included: false }, cashFlowNet: '1600.0000', equity: swept('1700.0000') });
    expect(figures(byName(await getStatementTies('ent-1', YEAR)).profit_cash_flow)).toEqual(['differs', '1700.0000', '1600.0000', '100.0000']);
  });

  it.each([{ first_start: null, prior_end: null }, { first_start: '2027-01-01', prior_end: null }])(
    'without a fiscal year that reaches the end it does not apply (%o)',
    async (years) => {
      books({ years });
      expect(byName(await getStatementTies('ent-1', YEAR)).profit_balance_sheet.inapplicable).toEqual({ reason: 'no_fiscal_year' });
    }
  );
});

describe('a tie with nothing to compare does not apply, it does not hold', () => {
  it('nothing ever posted: none of the five holds, and the cash flow is not built', async () => {
    books({ net: '0.0000', equity: [], closingEquity: ['0.0000', '0.0000'], trialBalance: ['0.0000', '0.0000'] });
    const ties = await getStatementTies('ent-1', YEAR);
    expect(ties.map((x) => [x.tie, x.status, x.inapplicable?.reason])).toEqual([
      ['profit_cash_flow', 'not_applicable', 'nothing_posted'],
      ['profit_balance_sheet', 'not_applicable', 'no_balance'],
      ['cash_change', 'not_applicable', 'nothing_posted'],
      ['closing_equity', 'not_applicable', 'no_balance'],
      ['trial_balance', 'not_applicable', 'nothing_posted'],
    ]);
    expect(getCashFlowStatement).not.toHaveBeenCalled();
  });

  it('an empty balance sheet against a profit or an equity differs: it is not excused', async () => {
    books({ equity: [], closingEquity: ['59700.0000', '0.0000'] });
    const t = byName(await getStatementTies('ent-1', YEAR));
    expect([t.profit_balance_sheet.status, t.closing_equity.status]).toEqual(['differs', 'differs']);
  });

  it('under the direct method there is no cash flow to tie, and the other three are compared', async () => {
    books({ method: 'directo' });
    const ties = await getStatementTies('ent-1', YEAR);
    expect(ties.map((x) => x.inapplicable?.reason ?? x.status)).toEqual([
      'cash_flow_method_direct', 'ties', 'cash_flow_method_direct', 'ties', 'ties',
    ]);
    expect(getCashFlowStatement).not.toHaveBeenCalled();
  });
});
