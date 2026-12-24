import { describe, it, expect } from 'vitest';

import { parseImportFile } from '../../../src/services/accounting/entry-import-service.js';

// MNE-001-1025 (#1066) · `entry export` writes each line's foreign origin, and
// `entry import` reads the export back, origin included. The export holds what
// the ledger holds: USD 10,000.0000 at 18.5000000000 is 185,000.0000 MXN.

const HEADER =
  'entry_number,entry_date,entry_type,status,description,reference,line_number,account_code,account_name,' +
  'debit_amount,credit_amount,line_description,currency,foreign_amount,exchange_rate';
const BANK = { account: '1102', debit: '185000.0000', credit: null, description: 'Bank, USD', currency: 'USD', foreign_amount: '10000.0000', exchange_rate: '18.5000000000' };
const LOAN = { account: '2510', debit: null, credit: '185000.0000', description: 'Loan', currency: 'USD', foreign_amount: '10000.0000', exchange_rate: '18.5000000000' };
const RENT = { account: '6100', debit: '100.0000', credit: null, description: 'Rent', currency: null, foreign_amount: null, exchange_rate: null };
const CASH = { account: '1102', debit: null, credit: '100.0000', description: '', currency: null, foreign_amount: null, exchange_rate: null };

describe('MNE-001-1025 · entry import reads what entry export writes', () => {
  it('csv: the export header is read by name, a quoted comma stays in its cell, and the origin comes back', () => {
    const csv = [
      HEADER,
      'JE-2026-00001,2026-08-10,standard,posted,USD loan,,1,1102,Bank,185000.0000,,"Bank, USD",USD,10000.0000,18.5000000000',
      'JE-2026-00001,2026-08-10,standard,posted,USD loan,,2,2510,Loan in USD,,185000.0000,Loan,USD,10000.0000,18.5000000000',
      'JE-2026-00002,2026-08-11,standard,draft,Rent,,1,6100,Rent,100.0000,,Rent,,,',
      'JE-2026-00002,2026-08-11,standard,draft,Rent,,2,1102,Bank,,100.0000,,,,',
    ].join('\n');
    const batch = parseImportFile('csv', csv);
    expect(batch.invalidas).toBe(0);
    expect(batch.filas.map((f) => f.payload)).toEqual([
      { entry_key: 'JE-2026-00001', date: '2026-08-10', description: 'USD loan', entry_type: 'standard', lines: [BANK, LOAN] },
      { entry_key: 'JE-2026-00002', date: '2026-08-11', description: 'Rent', entry_type: 'standard', lines: [RENT, CASH] },
    ]);
  });

  it('ndjson: the export\'s rows, one per line, are grouped back into their entries', () => {
    const row = (n: number, code: string, debit: string | null, credit: string | null, desc: string) => JSON.stringify({
      entry_number: 'JE-2026-00001', entry_date: '2026-08-10', entry_type: 'standard', status: 'posted',
      description: 'USD loan', reference: null, line_number: n, account_code: code, account_name: 'x',
      debit_amount: debit, credit_amount: credit, line_description: desc,
      currency: 'USD', foreign_amount: '10000.0000', exchange_rate: '18.5000000000',
    });
    const batch = parseImportFile('ndjson', `${row(1, '1102', '185000.0000', null, 'Bank, USD')}\n${row(2, '2510', null, '185000.0000', 'Loan')}\n`);
    expect(batch.invalidas).toBe(0);
    expect(batch.filas.map((f) => f.payload)).toEqual([
      { entry_key: 'JE-2026-00001', date: '2026-08-10', description: 'USD loan', entry_type: 'standard', lines: [BANK, LOAN] },
    ]);
  });

  it('a csv with the documented entry_key header is still read by position', () => {
    const batch = parseImportFile('csv', [
      'entry_key,entry_date,description,account_code,debit,credit,line_description,currency,foreign_amount,exchange_rate',
      'K1,2026-08-10,USD loan,1102,185000.00,,Bank,USD,10000.00,18.50',
      'K1,2026-08-10,USD loan,2510,,185000.00,Loan',
    ].join('\n'));
    expect(batch.filas[0].payload).toEqual({
      entry_key: 'K1', date: '2026-08-10', description: 'USD loan',
      lines: [
        { account: '1102', debit: '185000.00', credit: null, description: 'Bank', currency: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50' },
        { account: '2510', debit: null, credit: '185000.00', description: 'Loan', currency: null, foreign_amount: null, exchange_rate: null },
      ],
    });
  });

  it('an ndjson of entries is read as before', () => {
    const entry = { date: '2026-08-10', lines: [{ account: '1102', debit: '1' }, { account: '2510', credit: '1' }] };
    expect(parseImportFile('ndjson', JSON.stringify(entry)).filas).toEqual([{ row_number: 1, payload: entry, parse_error: null }]);
  });
});
