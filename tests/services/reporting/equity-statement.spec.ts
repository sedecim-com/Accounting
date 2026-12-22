import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  currentTenant: vi.fn(() => 'ten-1'),
}));
vi.mock('../../../src/services/reporting/report-service.js', () => ({
  LEDGER_SCALE: 4,
  getBalanceSheet: vi.fn(),
  queryBalanceSheetRows: vi.fn(),
  queryUnclosedEarnings: vi.fn(),
}));

import { query } from '../../../src/database/connection.js';
import { getBalanceSheet, queryBalanceSheetRows, queryUnclosedEarnings } from '../../../src/services/reporting/report-service.js';
import {
  assembleEquityStatement,
  componentOf,
  getEquityStatement,
  movementOf,
  EQUITY_COMPONENTS,
  EQUITY_LINES,
} from '../../../src/services/reporting/equity-statement.js';

// MNE-001-871 (#1067). The arithmetic of the statement of changes in equity,
// without a database: the opening plus the three movements gives the closing
// row, column by column, and the closing total is compared with the balance
// sheet. The integration spec proves the classification against Postgres.

const amounts = (row: Record<string, string> | undefined) => [...EQUITY_COMPONENTS, 'total'].map((c) => row?.[c]);

describe('assembleEquityStatement', () => {
  it('the acceptance case: 58,000.00 + 1,700.00 = 59,700.00, the balance sheet\'s equity', () => {
    const s = assembleEquityStatement({
      opening: [
        { component: 'contributed', amount: '50000' },
        { component: 'accumulated_results', amount: '8000' },
      ],
      movements: [{ component: 'result_of_the_year', movement: 'comprehensive_income', amount: '1700' }],
      balanceSheetEquity: '59700.0000',
    });
    expect(s.rows.map((r) => r.line)).toEqual([...EQUITY_LINES]);
    expect(amounts(s.rows[0])).toEqual(['50000.0000', '0.0000', '8000.0000', '0.0000', '0.0000', '58000.0000']);
    expect(amounts(s.rows[1])).toEqual(['0.0000', '0.0000', '0.0000', '0.0000', '0.0000', '0.0000']);
    expect(amounts(s.rows[3])).toEqual(['0.0000', '0.0000', '0.0000', '1700.0000', '0.0000', '1700.0000']);
    expect(amounts(s.rows[4])).toEqual(['50000.0000', '0.0000', '8000.0000', '1700.0000', '0.0000', '59700.0000']);
    expect(s).toMatchObject({ ties: true, difference: '0.0000', balance_sheet_equity: '59700.0000' });
  });

  it('sums repeated amounts of one cell, and a transfer moves between columns without moving the total', () => {
    const s = assembleEquityStatement({
      opening: [{ component: 'result_of_the_year', amount: '1000' }, { component: 'result_of_the_year', amount: '700' }],
      movements: [
        { component: 'result_of_the_year', movement: 'transfers', amount: '-1700' },
        { component: 'accumulated_results', movement: 'transfers', amount: '1700' },
        { component: 'accumulated_results', movement: 'owners', amount: '-500' },
      ],
      balanceSheetEquity: '1200',
    });
    expect(amounts(s.rows[2])).toEqual(['0.0000', '0.0000', '1700.0000', '-1700.0000', '0.0000', '0.0000']);
    expect(amounts(s.rows[4])).toEqual(['0.0000', '0.0000', '1200.0000', '0.0000', '0.0000', '1200.0000']);
    expect(s.ties).toBe(true);
  });

  it('a closing total that is not the balance sheet\'s equity does not tie, and says by how much', () => {
    const s = assembleEquityStatement({
      opening: [{ component: 'contributed', amount: '50000' }],
      movements: [],
      balanceSheetEquity: '50000.0100',
    });
    expect(s).toMatchObject({ ties: false, difference: '-0.0100' });
  });

  it('refuses a component or a movement it does not know rather than drop its amount', () => {
    expect(() => assembleEquityStatement({ opening: [{ component: 'treasury', amount: '1' }], movements: [], balanceSheetEquity: '1' }))
      .toThrow('Unknown equity component: treasury');
    expect(() => assembleEquityStatement({
      opening: [], movements: [{ component: 'ori', movement: 'restatement', amount: '1' }], balanceSheetEquity: '0',
    })).toThrow('Unknown equity movement: restatement');
  });
});

describe('componentOf and movementOf', () => {
  it('a role of the close wins over the category, and a revenue or expense account is the result of the year', () => {
    expect(componentOf({ account_type: 'equity', fs_category: 'equity' })).toBe('contributed');
    expect(componentOf({ account_type: 'contra_equity', fs_category: null })).toBe('contributed');
    expect(componentOf({ account_type: 'equity', fs_category: 'earned_capital' })).toBe('reserves');
    expect(componentOf({ account_type: 'equity', fs_category: 'earned_capital', role: 'resultados_acumulados' })).toBe('accumulated_results');
    expect(componentOf({ account_type: 'equity', fs_category: 'equity', role: 'resultado_del_ejercicio' })).toBe('result_of_the_year');
    expect(componentOf({ account_type: 'equity', fs_category: 'earned_capital', role: 'resumen_de_resultados' })).toBe('result_of_the_year');
    expect(componentOf({ account_type: 'equity', fs_category: 'ori' })).toBe('ori');
    expect(componentOf({ account_type: 'revenue', fs_category: 'revenue' })).toBe('result_of_the_year');
    expect(componentOf({ account_type: 'expense', fs_category: 'operating_expenses' })).toBe('result_of_the_year');
  });

  it('outside a transfer, revenue, expense and ORI are comprehensive income and any other equity line the owners\'', () => {
    expect(movementOf({ account_type: 'revenue', fs_category: 'revenue' })).toBe('comprehensive_income');
    expect(movementOf({ account_type: 'equity', fs_category: 'ori' })).toBe('comprehensive_income');
    expect(movementOf({ account_type: 'equity', fs_category: 'equity' })).toBe('owners');
    expect(movementOf({ account_type: 'equity', fs_category: 'earned_capital', role: 'resultados_acumulados' })).toBe('owners');
  });
});

describe('getEquityStatement', () => {
  beforeEach(() => {
    vi.mocked(query).mockReset();
    vi.mocked(getBalanceSheet).mockReset();
    vi.mocked(queryBalanceSheetRows).mockReset();
    vi.mocked(queryUnclosedEarnings).mockReset();
  });

  it('reads the opening from report-service the day before the range, the movements in it, and the balance sheet at its end', async () => {
    vi.mocked(query)
      .mockResolvedValueOnce({ rows: [{ account_id: 'acc-3200', role: 'resultados_acumulados' }] } as never)
      .mockResolvedValueOnce({
        rows: [
          { account_id: 'acc-3600', account_type: 'equity', fs_category: 'ori', transfers: null, other: '900' },
          { account_id: 'acc-3200', account_type: 'equity', fs_category: 'earned_capital', transfers: '-400', other: '-2000' },
          { account_id: 'acc-3150', account_type: 'equity', fs_category: 'earned_capital', transfers: '400', other: null },
        ],
      } as never);
    vi.mocked(queryBalanceSheetRows).mockResolvedValueOnce([
      { id: 'acc-1111', code: '1111', name: 'Bank', account_type: 'asset', fs_category: 'current_assets', balance: '58000' },
      { id: 'acc-3100', code: '3100', name: 'Capital', account_type: 'equity', fs_category: 'equity', balance: '-50000' },
      { id: 'acc-3200', code: '3200', name: 'Accumulated', account_type: 'equity', fs_category: 'earned_capital', balance: '-8000' },
    ]);
    vi.mocked(queryUnclosedEarnings).mockResolvedValueOnce('-300');
    vi.mocked(getBalanceSheet).mockResolvedValueOnce({ equity: { total: '57200.0000' } } as never);

    const s = await getEquityStatement('ent-1', { startDate: '2026-07-01', endDate: '2026-12-31' });

    expect(queryBalanceSheetRows).toHaveBeenCalledWith('ent-1', '2026-06-30');
    expect(queryUnclosedEarnings).toHaveBeenCalledWith('ent-1', '2026-06-30');
    expect(vi.mocked(query).mock.calls[1][1]).toEqual(['ent-1', '2026-07-01', '2026-12-31']);
    expect(getBalanceSheet).toHaveBeenCalledWith('ent-1', { asOfDate: '2026-12-31' });
    expect(amounts(s.rows[0])).toEqual(['50000.0000', '0.0000', '8000.0000', '300.0000', '0.0000', '58300.0000']);
    expect(amounts(s.rows[1])).toEqual(['0.0000', '0.0000', '-2000.0000', '0.0000', '0.0000', '-2000.0000']);
    expect(amounts(s.rows[2])).toEqual(['0.0000', '400.0000', '-400.0000', '0.0000', '0.0000', '0.0000']);
    expect(amounts(s.rows[3])).toEqual(['0.0000', '0.0000', '0.0000', '0.0000', '900.0000', '900.0000']);
    expect(s).toMatchObject({ start_date: '2026-07-01', end_date: '2026-12-31', ties: true });
  });

  it('reads the roles of the close by entity, and splits the movements by the closing predicate', async () => {
    vi.mocked(query).mockResolvedValue({ rows: [] } as never);
    vi.mocked(queryBalanceSheetRows).mockResolvedValue([]);
    vi.mocked(queryUnclosedEarnings).mockResolvedValue('0');
    vi.mocked(getBalanceSheet).mockResolvedValue({ equity: { total: '0' } } as never);
    await getEquityStatement('ent-1', { startDate: '2026-01-01', endDate: '2026-12-31' });

    const [roles, movements] = vi.mocked(query).mock.calls;
    expect(String(roles[0])).toContain('ar.entity_id = $1');
    expect(roles[1]).toEqual(['ent-1', ['resultados_acumulados', 'resultado_del_ejercicio', 'resumen_de_resultados']]);
    expect(String(movements[0])).toContain("je.entry_type = 'closing'");
    expect(String(movements[0])).toContain('FILTER (WHERE l.closing OR e.within_equity)');
  });
});
