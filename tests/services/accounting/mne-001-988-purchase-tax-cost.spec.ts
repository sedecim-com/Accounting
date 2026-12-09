import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/services/accounting/posting.js', () => ({
  createJournalEntry: vi.fn(async () => ({ id: 'je-1' })),
}));

import type pg from 'pg';
import { postBillEntry } from '../../../src/services/accounting/ar-ap-posting.js';
import { createJournalEntry } from '../../../src/services/accounting/posting.js';
import { purchaseTaxIsCost, spreadTaxOverLines } from '../../../src/services/accounting/purchase-tax-cost.js';
import { catalogoBasePara } from '../../../src/services/accounting/chart-seed.js';
import { rolesPara } from '../../../src/services/xml-ingestion/account-roles-seed.js';
import type { Bill, BillLine } from '../../../src/types/index.js';

// ============================================================
// MNE-001-988 (#124) · Sales tax a United States entity pays on a purchase is
// cost of the bill's lines (IRS Pub. 334, «Taxes · Sales tax»; Pub. 551). The
// figures are worked by hand; none was copied from an output.
// ============================================================

const mockCreate = createJournalEntry as unknown as Mock;
let entity: { country: string; standard: string; functional: string };

/** Roles echo back as `acct:<role>`; an assertion on an account is one on the role the engine chose. */
function client(): pg.PoolClient {
  const query = async (text: string, params?: unknown[]) => {
    const sql = String(text).replace(/\s+/g, ' ');
    if (sql.includes('FROM legal_entities')) {
      return { rows: [{ incorporation_country: entity.country, accounting_standard: entity.standard, functional_currency: entity.functional }] };
    }
    if (sql.includes('FROM account_roles')) {
      return { rows: (((params ?? [])[1] ?? []) as string[]).map((role) => ({ role, account_id: `acct:${role}` })) };
    }
    return { rows: [] };
  };
  return { query } as unknown as pg.PoolClient;
}

const bill = (over: Partial<Bill> = {}): Bill =>
  ({
    id: 'bill-988', entity_id: 'e-988', bill_number: 'BILL-988',
    subtotal: '1000.0000', tax_amount: '82.5000', total_amount: '1082.5000',
    bill_date: new Date('2026-11-10'), journal_entry_id: null, terms: null, memo: null,
    ...over,
  }) as unknown as Bill;

const line = (n: number, amount: string, account: string): BillLine =>
  ({ line_number: n, description: `Line ${n}`, line_amount: amount, account_id: account }) as unknown as BillLine;

/** The posted lines as `account debit/credit`. */
const posted = (): string[] =>
  (mockCreate.mock.calls[0][4] as Array<{ account_id: string; debit_amount: string | null; credit_amount: string | null }>).map(
    (l) => `${l.account_id} ${l.debit_amount ?? '0'}/${l.credit_amount ?? '0'}`
  );

beforeEach(() => {
  mockCreate.mockClear();
  entity = { country: 'US', standard: 'us_gaap', functional: 'USD' };
});

describe('which entity treats the tax of a purchase as cost', () => {
  it.each([
    ['US', 'us_gaap', true],
    ['USA', null, true],
    ['US', 'ifrs', true],
    // A United States entity keeping NIF books is seeded Mexican and keeps its IVA.
    ['US', 'mx_nif', false],
    ['MX', 'mx_nif', false],
    ['', null, false],
    ['CA', 'ifrs', false],
  ])('%s with %s books: %s', (country, standard, expected) => {
    expect(purchaseTaxIsCost({ incorporation_country: country, accounting_standard: standard })).toBe(expected);
  });
});

describe('spreadTaxOverLines', () => {
  it('gives one line all of the tax', () => {
    expect(spreadTaxOverLines(['1000.00'], '82.50', 2, 'B')).toEqual(['82.5000']);
  });

  it('splits by amount, and the cent the rounding leaves goes to the largest line', () => {
    // 10.00 / 3 = 3.333…: 3.33 three times is 9.99; the cent goes to the first of the largest.
    expect(spreadTaxOverLines(['100.00', '100.00', '100.00'], '10.00', 2, 'B')).toEqual(['3.3400', '3.3300', '3.3300']);
    // 206.25 × 2,000 / 2,500 = 165.00 and × 500 / 2,500 = 41.25, exact.
    expect(spreadTaxOverLines(['500.00', '2000.00'], '206.25', 2, 'B')).toEqual(['41.2500', '165.0000']);
    // 0.05 / 3 = 0.0166…: 0.02 three times is 0.06, one cent too many, which the largest line gives back.
    expect(spreadTaxOverLines(['1.00', '1.00', '1.00'], '0.05', 2, 'B')).toEqual(['0.0100', '0.0200', '0.0200']);
  });

  it('refuses by key a document whose lines add up to nothing', () => {
    expect(() => spreadTaxOverLines(['0'], '5.00', 2, 'BILL-9')).toThrow(
      expect.objectContaining({ code: 'PURCHASE_TAX_WITHOUT_BASE', message: expect.stringMatching(/^BILL-9 carries 5\.00 of tax/) as string })
    );
  });
});

describe('bill approve on a United States entity', () => {
  it('1,000.00 + 82.50: DR the line 1,082.50 · CR payables 1,082.50, and nothing on a tax account', async () => {
    await postBillEntry(client(), bill(), [line(1, '1000.0000', 'acct:6100')], 'u');
    expect(posted()).toEqual(['acct:cxp 0/1082.5000', 'acct:6100 1082.5000/0']);
  });

  it('three lines of 100.00 + 10.00: 103.34, 103.33 and 103.33', async () => {
    await postBillEntry(
      client(),
      bill({ subtotal: '300.0000', tax_amount: '10.0000', total_amount: '310.0000' }),
      [line(1, '100.0000', 'acct:a'), line(2, '100.0000', 'acct:b'), line(3, '100.0000', 'acct:c')],
      'u'
    );
    expect(posted()).toEqual(['acct:cxp 0/310.0000', 'acct:a 103.3400/0', 'acct:b 103.3300/0', 'acct:c 103.3300/0']);
  });

  it('an asset line and an expense line: 2,165.00 to equipment and 541.25 to the expense', async () => {
    await postBillEntry(
      client(),
      bill({ subtotal: '2500.0000', tax_amount: '206.2500', total_amount: '2706.2500' }),
      [line(1, '2000.0000', 'acct:1220'), line(2, '500.0000', 'acct:6100')],
      'u'
    );
    expect(posted()).toEqual(['acct:cxp 0/2706.2500', 'acct:1220 2165.0000/0', 'acct:6100 541.2500/0']);
  });

  it('in another currency the share rides on the line before converting: CAD 1,000.00 + 50.00 at 13.50 is 14,175.00 both sides', async () => {
    entity.functional = 'MXN';
    await postBillEntry(
      client(),
      bill({ subtotal: '1000.0000', tax_amount: '50.0000', total_amount: '1050.0000', currency_code: 'CAD', exchange_rate: '13.5000' } as Partial<Bill>),
      [line(1, '1000.0000', 'acct:6100')],
      'u'
    );
    const lines = mockCreate.mock.calls[0][4] as Array<Record<string, unknown>>;
    expect(posted()).toEqual(['acct:cxp 0/14175.0000', 'acct:6100 14175.0000/0']);
    expect(lines[1]).toMatchObject({ currency_code: 'CAD', foreign_debit: '1050.0000', exchange_rate: '13.5000' });
  });

  it('a Mexican entity comes out as before: the 80.00 of IVA waits in iva_pendiente_acreditar', async () => {
    entity = { country: 'MX', standard: 'mx_nif', functional: 'MXN' };
    await postBillEntry(
      client(),
      bill({ subtotal: '500.0000', tax_amount: '80.0000', total_amount: '580.0000' }),
      [line(1, '500.0000', 'acct:6100')],
      'u'
    );
    expect(posted()).toEqual(['acct:cxp 0/580.0000', 'acct:6100 500.0000/0', 'acct:iva_pendiente_acreditar 80.0000/0']);
  });
});

describe('a United States entity is born without a creditable purchase tax', () => {
  it('its chart has no 1136 and its roles no iva_acreditable; sales tax payable stays', () => {
    const codes = catalogoBasePara({ incorporation_country: 'US' }).map((a) => a.code);
    expect(codes).not.toContain('1136');
    expect(codes).toContain('2135');
    expect(rolesPara(false, true).iva_acreditable).toBeUndefined();
    expect(rolesPara(false, true).iva_trasladado).toBe('2135');
  });

  it('another non-Mexican entity and a Mexican one are seeded as before', () => {
    expect(catalogoBasePara({ incorporation_country: 'CA' }).map((a) => a.code)).toContain('1136');
    expect(rolesPara(false).iva_acreditable).toBe('1136');
    expect(catalogoBasePara({ incorporation_country: 'US', accounting_standard: 'mx_nif' }).map((a) => a.code)).toContain('1130');
    expect(rolesPara(true).iva_acreditable).toBe('1130');
  });
});
