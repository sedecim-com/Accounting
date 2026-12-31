import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/services/accounting/posting.js', () => ({
  createJournalEntry: vi.fn(async () => ({ id: 'je-ref-1' })),
}));

import type pg from 'pg';
import { postVendorCreditRefundEntry } from '../../src/services/accounting/ar-ap-posting.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';

const mockCreate = createJournalEntry as unknown as ReturnType<typeof vi.fn>;

// ============================================================
// MNE-001-1251 · THE ENTRY OF A VENDOR'S REFUND, UNIT.
//
// The integration spec drives it through Postgres; here a fake client that
// answers by the shape of the SQL pins the two lines, and that the bank is
// asked for within the entity. Accounts come back as `acct:<role>`.
// ============================================================

const ENTITY = 'e0000000-0000-0000-0000-000000000001';
const USER = 'u0000000-0000-0000-0000-000000000001';
let bankAsked: unknown[] | undefined;

function fakeClient(bank: Record<string, unknown> | null): pg.PoolClient {
  const query = async (text: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    if (text.includes('FROM account_roles')) {
      return { rows: (params[1] as string[]).map((role) => ({ role, account_id: `acct:${role}` })) };
    }
    if (text.includes('FROM bank_accounts')) {
      bankAsked = params;
      return { rows: bank ? [bank] : [] };
    }
    return { rows: [] };
  };
  return { query } as unknown as pg.PoolClient;
}

const refund = {
  id: 'pay-1', entity_id: ENTITY, number: 'VPAY-2026-00009', note: '3F2504E0-4F89-11D3-9A0C-0305E82C3301', currency: 'MXN',
  amount: '580.00', date: '2026-07-15', bank_account_id: 'bank-1',
};

beforeEach(() => {
  mockCreate.mockClear();
  bankAsked = undefined;
});

describe('postVendorCreditRefundEntry (MNE-001-1251)', () => {
  it('posts DR the bank it was paid into / CR the advances to vendors, with no VAT line, under the UUID of the note', async () => {
    await postVendorCreditRefundEntry(fakeClient({ account_name: 'Cheques', gl_account_id: 'acct:bank-1', currency_code: 'MXN' }), refund, USER);

    expect(bankAsked).toEqual(['bank-1', ENTITY]);
    expect(mockCreate).toHaveBeenCalledOnce();
    const [entityId, date, , description, lines, userId, options] = mockCreate.mock.calls[0] as unknown[];
    expect([entityId, date, userId]).toEqual([ENTITY, '2026-07-15', USER]);
    expect(description).toBe(`Refund of vendor credit VPAY-2026-00009 (credit note ${refund.note})`);
    expect(lines).toEqual([
      { account_id: 'acct:bank-1', debit_amount: '580.00', credit_amount: null, description },
      { account_id: 'acct:anticipo_proveedores', debit_amount: null, credit_amount: '580.00', description },
    ]);
    expect(options).toMatchObject({ autoPost: true, sourceId: 'pay-1', reference: refund.note, monthOnly: true });
  });

  it('refuses a bank account that is not of the entity, and one kept in another currency, and posts nothing', async () => {
    await expect(postVendorCreditRefundEntry(fakeClient(null), refund, USER)).rejects.toThrow('bank-1');
    await expect(postVendorCreditRefundEntry(
      fakeClient({ account_name: 'Dólares', gl_account_id: 'acct:bank-1', currency_code: 'USD' }), refund, USER
    )).rejects.toThrow('VPAY-2026-00009');
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
