import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/services/accounting/posting.js', () => ({
  createJournalEntry: vi.fn(async () => ({ id: 'je-1' })),
}));

import Decimal from 'decimal.js';
import type pg from 'pg';
import { createJournalEntry } from '../../../src/services/accounting/posting.js';
import { postVendorApplicationEntry, type AplicacionPosterior } from '../../../src/services/accounting/ar-ap-posting.js';
import { discountVatShare, receivedVatStillParked } from '../../../src/services/accounting/iva-cash-basis.js';

// MNE-001-862 part 2d (#1066) · what the vendor side posts is in cents. Every figure here is by hand,
// on a PPD bill of 1,000.00 + 160.00 = 1,160.00 unless a test says otherwise.

const mockCreate = createJournalEntry as unknown as Mock;

/** What the bill has in 1135 by the ledger, and what its live applications stored as released. */
let parked: string;
let released: string;

function fakeClient(): pg.PoolClient {
  const query = async (text: string): Promise<{ rows: unknown[] }> => {
    const sql = String(text).replace(/\s+/g, ' ');
    if (sql.includes('FROM legal_entities')) return { rows: [{ incorporation_country: 'MX', accounting_standard: 'mx_nif' }] };
    if (sql.includes('AS released')) return { rows: [{ released }] };
    if (sql.includes('AS parked')) return { rows: [{ parked }] };
    if (sql.includes('FROM account_roles')) {
      const roles = ['cxp', 'anticipo_proveedores', 'devolucion_compras', 'iva_acreditable', 'iva_pendiente_acreditar'];
      return { rows: roles.map((role) => ({ role, account_id: `acct:${role}` })) };
    }
    return { rows: [] };
  };
  return { query } as unknown as pg.PoolClient;
}

const payment = {
  id: 'pay-1', entity_id: 'e-1', payment_number: 'VPMT-1', payment_amount: '1160.00',
  payment_date: '2026-08-15', bank_account_id: null, journal_entry_id: null,
};
const app = (over: Partial<AplicacionPosterior>): AplicacionPosterior => ({
  invoiceId: 'bill-1', invoiceNumber: 'BILL-1', amount: '0', priorApplied: '0',
  taxAmount: '160.00', totalAmount: '1160.00', cfdiUuid: null, terms: null, memo: null, ...over,
});
type Line = { account_id: string; debit_amount: string | null; credit_amount: string | null };
const lines = (): Line[] => mockCreate.mock.calls.at(-1)?.[4] as Line[];
const onAccount = (role: string, side: 'debit_amount' | 'credit_amount'): string[] =>
  lines().filter((l) => l.account_id === `acct:${role}` && l[side] !== null).map((l) => l[side] as string);
const foots = (): void => {
  const side = (k: 'debit_amount' | 'credit_amount') => lines().reduce((s, l) => s.plus(l[k] ?? '0'), new Decimal(0)).toFixed(4);
  expect(side('debit_amount')).toBe(side('credit_amount'));
};

beforeEach(() => {
  mockCreate.mockClear();
  parked = '160.0000';
  released = '0';
});

describe('the IVA an application of cash on account releases, in cents', () => {
  it('500.00, 500.00 and 160.00 release 68.97, 68.96 and 22.07: 160 × 500 / 1,160 = 68.9655 → 68.97; × 1,000 = 137.9310 → 137.93', async () => {
    const parts: string[] = [];
    for (const [amount, prior] of [['500.00', '0'], ['500.00', '500.00'], ['160.00', '1000.00']]) {
      const posted = await postVendorApplicationEntry(fakeClient(), payment, [app({ amount, priorApplied: prior })], 'u-1', '2026-08-15');
      parts.push(posted.ivaPorGasto.get('bill-1') as string);
    }
    expect(parts).toEqual(['68.9700', '68.9600', '22.0700']);
    expect(parts.reduce((s, p) => s.plus(p), new Decimal(0)).toFixed(2)).toBe('160.00');
  });

  it('980.00 with a discount of 20.00: 135.17 is credited, 20 × 160 / 1,160 = 2.7586 → 2.76 leaves 1135, and 5200 takes 17.24', async () => {
    const posted = await postVendorApplicationEntry(
      fakeClient(), payment, [app({ amount: '980.00', discount: '20.00' })], 'u-1', '2026-08-15'
    );
    expect(posted.ivaPorGasto.get('bill-1')).toBe('135.1700');
    expect(posted.discountVatByBill.get('bill-1')).toBe('2.7600');
    expect(onAccount('devolucion_compras', 'credit_amount')).toEqual(['17.2400']);
    expect(onAccount('iva_pendiente_acreditar', 'credit_amount')).toEqual(['2.7600', '135.1700']);
    foots();
  });

  it('1,000.00 closing it short: 137.93 is credited and the 160.00 written off carries 160 × 160 / 1,160 = 22.0690 → 22.07 of IVA', async () => {
    const posted = await postVendorApplicationEntry(
      fakeClient(), payment, [app({ amount: '1000.00', writeOff: '160.00' })], 'u-1', '2026-08-15', 'devolucion_compras'
    );
    expect(posted.ivaPorGasto.get('bill-1')).toBe('137.9300');
    expect(posted.ivaNoAcreditablePorGasto.get('bill-1')).toBe('22.0700');
    expect(onAccount('devolucion_compras', 'credit_amount')).toEqual(['137.9300']);
    expect(onAccount('iva_pendiente_acreditar', 'credit_amount')).toEqual(['22.0700', '137.9300']);
    foots();
  });

  it('a bill that parked 160.0041 before releases no more than the cents parked: the whole 1,160.00 credits 160.00, 0.0041 stays', async () => {
    parked = '160.0041';
    const posted = await postVendorApplicationEntry(fakeClient(), payment, [app({ amount: '1160.00', taxAmount: '160.0041' })], 'u-1', '2026-08-15');
    expect(posted.ivaPorGasto.get('bill-1')).toBe('160.0000');
  });
});

describe('what a bill still has in 1135, read at the cent', () => {
  it('160.00 parked less 68.9655 a payment stored before is 91.0345: 91.03 can leave, 0.0045 stays for MNE-001-863', async () => {
    released = '68.9655';
    expect(await receivedVatStillParked(fakeClient(), 'e-1', 'bill-1')).toBe('91.0300');
  });
});

describe('the VAT of an early-payment discount, in cents', () => {
  const bill = { taxAmount: '160.00', totalAmount: '1160.00' };

  it('20.00 of discount is 20 × 160 / 1,160 = 2.7586 → 2.76', () => {
    expect(discountVatShare({ ...bill, discount: '20.00', remainder: '160.00', closes: false })).toBe('2.7600');
  });

  it('closing the bill it takes a rounding gap of a cent or less, but never a fraction parked before', () => {
    expect(discountVatShare({ ...bill, discount: '58.00', remainder: '8.0001', closes: true })).toBe('8.0000');
    expect(discountVatShare({ ...bill, discount: '58.00', remainder: '7.9950', closes: true })).toBe('7.9900');
  });
});
