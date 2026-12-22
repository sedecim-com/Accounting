import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { getBalanceSheet, getIncomeStatement } from '../../src/services/reporting/report-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// #1504 · THE RESULT OF THE PERIOD IS THE CURRENT YEAR'S, NOT EVERY UNSWEPT YEAR'S
//
// NIF B-6 / C-11 (repository summary, src/ai/docs/nif-registro.md): earned
// capital presents the accumulated results and the result of the year not
// yet closed as distinct items; LGSM art. 172 C-D asks for a statement of
// financial position and a statement of the results OF THE YEAR.
//
// Until the prior year's closing entry is posted — many firms post it months
// after year end — the balance sheet summed every revenue and expense line
// from inception and printed the lot as «Utilidad (pérdida) del ejercicio».
//
// Hand figures, all synthetic: a 2026 sale of 500,000.00 never swept, and a
// February 2027 sale of 80,000.00. At 2027-02-28 the bank holds 580,000.00;
// the result of the period is 80,000.00 (the income statement's net income
// for January-February 2027) and the 500,000.00 of 2026 is a separate
// earned-capital line, with a warning naming 2026. Equity stays 580,000.00.
// ============================================================

describe('a balance sheet after year end, before the prior year is swept', () => {
  let f: Fixture;
  const post = (date: Date, memo: string, lines: [string, string | null, string | null][], type = JournalEntryType.STANDARD) =>
    createJournalEntry(
      f.entityId,
      date,
      type,
      memo,
      lines.map(([code, debit, credit]) => ({
        account_id: f.cuentas[code], debit_amount: debit, credit_amount: credit, description: memo,
      })),
      f.userId,
      { autoPost: true }
    );

  beforeAll(async () => {
    f = await crearInquilino('#1504 unswept prior years');
    enterTenant(f.tenantId);
    const year = uuidv4();
    await query(
      `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
       VALUES ($1, $2, 2027, '2027-01-01', '2027-12-31', true, 'open')`,
      [year, f.entityId]
    );
    for (const [n, start, end] of [[1, '2027-01-01', '2027-01-31'], [2, '2027-02-01', '2027-02-28']] as const) {
      await query(
        `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
        [uuidv4(), year, f.entityId, n, `Periodo ${n}/2027`, start, end]
      );
    }
    await post(new Date(Date.UTC(2026, 5, 15)), 'Sale 2026 (synthetic)', [['1111', '500000.0000', null], ['4100', null, '500000.0000']]);
    await post(new Date(Date.UTC(2027, 1, 10)), 'Sale 2027 (synthetic)', [['1111', '80000.0000', null], ['4100', null, '80000.0000']]);
  });

  afterAll(async () => {
    await drainAttestations(3000);
    await closeDatabase();
  });

  it('presents only 2027 as the result of the period, equal to the income statement', async () => {
    const bs = await getBalanceSheet(f.entityId, { asOfDate: '2027-02-28' });
    const is = await getIncomeStatement(f.entityId, { startDate: '2027-01-01', endDate: '2027-02-28' });
    const line = (key: string) => bs.equity.subsections.find((s) => s.key === key)?.total;

    expect(line('result_of_the_period')).toBe('80000.0000');
    expect(is.net_income).toBe('80000.0000');
    expect(line('unswept_prior_years')).toBe('500000.0000');
  });

  it('keeps total equity, inside earned capital, and names 2026 as the year not swept', async () => {
    const bs = await getBalanceSheet(f.entityId, { asOfDate: '2027-02-28' });
    expect(bs.equity.subsections.map((s) => s.key)).toEqual(['unswept_prior_years', 'result_of_the_period']);
    expect(bs.earned_capital).toEqual({
      key: 'earned_capital',
      total: '580000.0000',
      subsections: ['unswept_prior_years', 'result_of_the_period'],
    });
    expect(bs.equity.total).toBe('580000.0000');
    expect(bs.is_balanced).toBe(true);
    expect(bs.unswept_prior_years).toEqual({ amount: '500000.0000', through: '2026-12-31', years: [2026] });
  });

  it('at the close of 2026 itself, the 500,000.00 is still the result of the period and nothing is prior', async () => {
    const bs = await getBalanceSheet(f.entityId, { asOfDate: '2026-12-31' });
    expect(bs.equity.subsections.map((s) => [s.key, s.total])).toEqual([['result_of_the_period', '500000.0000']]);
    expect(bs.unswept_prior_years).toBeUndefined();
  });

  it('once 2026 is swept, the prior-years line and its warning disappear', async () => {
    await post(new Date(Date.UTC(2026, 11, 31)), 'Closing 2026 (synthetic)', [['4100', '500000.0000', null], ['3300', null, '500000.0000']], JournalEntryType.CLOSING);
    const bs = await getBalanceSheet(f.entityId, { asOfDate: '2027-02-28' });
    expect(bs.equity.subsections.map((s) => [s.key, s.total])).toEqual([
      ['earned_capital', '500000.0000'],
      ['result_of_the_period', '80000.0000'],
    ]);
    expect(bs.unswept_prior_years).toBeUndefined();
    expect(bs.equity.total).toBe('580000.0000');
  });
});
