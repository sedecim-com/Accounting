import { describe, it, expect } from 'vitest';
import {
  buildFaceValueCensus,
  type FaceValueRow,
} from '../../../src/services/ap/received-fx-face-value-census.js';

// MNE-001-1015 (#1073) · The pure half of the census: from the lines of each
// entry posted at face value to what a correction at the bill's rate would
// move. Figures by hand, in the plan.

type Line = [code: string, debit: string | null, credit: string | null];

function bill(n: string, day: string, rate: string, lines: Line[]): FaceValueRow[] {
  return lines.map(([code, debit, credit]) => ({
    bill_id: `bill-${n}`,
    bill_number: `BILL-${n}`,
    cfdi_uuid: `UUID-${n}`,
    vendor: 'Limpieza Corporativa del Centro SA de CV',
    bill_date: day,
    bill_status: 'posted',
    amount_paid: '0.0000',
    currency: 'USD',
    rate,
    entry_id: `entry-${n}`,
    entry_number: `JE-${n}`,
    entry_date: day,
    account_code: code,
    account_name: `Account ${code}`,
    debit,
    credit,
  }));
}

// A: USD 1,000.00 + 160.00 at 18.50, as develop posted it before MNE-001-894.
const A = bill('A', '2026-08-10', '18.5000000000', [
  ['6100', '1000.0000', null], ['1135', '160.0000', null], ['2110', null, '1160.0000'],
]);
// B: USD 0.50 + 0.08 = 0.58 at 18.45, whose conversion leaves a cent.
const B = bill('B', '2026-09-10', '18.4500000000', [
  ['6100', '0.5000', null], ['1135', '0.0800', null], ['2110', null, '0.5800'],
]);
// C: USD 200.00 + 32.00 = 232.00 with no TipoCambio: the pre-registration stored 1.
const C = bill('C', '2026-08-20', '1.0000000000', [
  ['6100', '200.0000', null], ['1135', '32.0000', null], ['2110', null, '232.0000'],
]);

describe('MNE-001-1015 · buildFaceValueCensus', () => {
  it('A: each line as posted and at 18.50, and a correction moves 20,300.00', () => {
    const [a] = buildFaceValueCensus(A, 'MXN').findings;
    expect(a).toMatchObject({
      billNumber: 'BILL-A', entryNumber: 'JE-A', month: '2026-08', currency: 'USD', rate: '18.5',
      posted: '1160.0000', atRate: '21460.0000', moves: '20300.0000', cent: '0.0000',
    });
    expect(a.lines).toEqual([
      { accountCode: '6100', accountName: 'Account 6100', side: 'debit', posted: '1000.0000', atRate: '18500.0000' },
      { accountCode: '1135', accountName: 'Account 1135', side: 'debit', posted: '160.0000', atRate: '2960.0000' },
      { accountCode: '2110', accountName: 'Account 2110', side: 'credit', posted: '1160.0000', atRate: '21460.0000' },
    ]);
  });

  it('B: 9.23 + 1.48 against 10.70, so the debits move 10.13 and leave a cent', () => {
    const [b] = buildFaceValueCensus(B, 'MXN').findings;
    expect(b.lines.map((l) => l.atRate)).toEqual(['9.2300', '1.4800', '10.7000']);
    expect(b).toMatchObject({ posted: '0.5800', atRate: '10.7100', moves: '10.1300', cent: '0.0100' });
  });

  it('C: a rate of 1 is no rate: the bill is named, with no figure at a rate', () => {
    const [c] = buildFaceValueCensus(C, 'MXN').findings;
    expect(c).toMatchObject({ rate: null, posted: '232.0000', atRate: null, moves: null, cent: null });
    expect(c.lines.every((l) => l.atRate === null)).toBe(true);
  });

  it('totals by the month of each entry: bills, posted, moved and those with no rate', () => {
    const census = buildFaceValueCensus([...A, ...C, ...B], 'MXN');
    expect(census.findings.map((x) => x.billNumber)).toEqual(['BILL-A', 'BILL-C', 'BILL-B']);
    expect(census.byMonth).toEqual([
      { month: '2026-08', bills: 2, posted: '1392.0000', moves: '20300.0000', withoutRate: 1 },
      { month: '2026-09', bills: 1, posted: '0.5800', moves: '10.1300', withoutRate: 0 },
    ]);
  });

  it('no rows, no findings', () => {
    expect(buildFaceValueCensus([], 'MXN')).toEqual({ functionalCurrency: 'MXN', findings: [], byMonth: [] });
  });
});
