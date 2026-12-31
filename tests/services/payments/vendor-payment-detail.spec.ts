import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

import { query } from '../../../src/database/connection.js';
import { APPLIED_ON, UNDONE_ON } from '../../../src/services/sat/diot/hechos.js';
import { getVendorPayment } from '../../../src/services/payments/vendor-payment-detail.js';

// MNE-001-744 (#1408) · what the SQL must keep: one statement for the payment
// and none per application, the entity in it, and the DIOT's own day.

const ID = '0f0e0d0c-0b0a-4908-8706-050403020100';
const app = (bill_number: string, cfdi_withheld: boolean) => ({
  bill_number, applied_on: '2026-04-10', amount_applied: '10.0000', discount_amount: '0', vat_withheld_parked: null,
  live: true, unapplied_on: null, unapply_reason: null, cfdi_withheld,
});
const answer = (rows: unknown[]) => vi.mocked(query).mockResolvedValue({ rows } as never);

beforeEach(() => vi.clearAllMocks());

describe('getVendorPayment (MNE-001-744)', () => {
  it('reads the payment and its three applications in one statement, bounded by the entity', async () => {
    answer([{
      id: ID, payment_amount: '30.0000',
      applications: [app('B-1', true), app('B-2', true), app('B-2', true)],
      withholdings: [{ bill_number: 'B-1', account_code: '2141', account_name: 'ISR', amount: '1.5000', currency_code: 'MXN' }],
      refunds: [{ entry_number: 'JE-1', date: '2026-10-05', amount: '50.0000', reversed_on: null }],
    }]);
    const shown = await getVendorPayment('e1', ' VPMT-1 ');
    expect(vi.mocked(query)).toHaveBeenCalledTimes(1);
    const [sql, params] = vi.mocked(query).mock.calls[0];
    expect(params).toEqual(['e1', 'VPMT-1']);
    expect(sql).toContain('vp.entity_id = $1 AND vp.payment_number = $2');
    // The day is the DIOT's definition, imported and not copied.
    expect(sql).toContain(APPLIED_ON);
    expect(sql).toContain(UNDONE_ON);
    expect(shown.payment_amount).toBe('30.00');
    expect(shown.withholdings[0].amount).toBe('1.50');
    expect(shown.refunds).toEqual([{ entry_number: 'JE-1', date: '2026-10-05', amount: '50.00', reversed_on: null }]);
    // B-1 has its credit; B-2 is named once.
    expect(shown.withholdings_not_located).toEqual(['B-2']);
    expect(shown.applications[0]).not.toHaveProperty('cfdi_withheld');
  });

  it('takes an id, and refuses an empty reference and an unknown one', async () => {
    answer([]);
    await expect(getVendorPayment('e1', ID)).rejects.toMatchObject({ statusCode: 404 });
    expect(vi.mocked(query).mock.calls[0][0]).toContain('vp.entity_id = $1 AND vp.id = $2');
    await expect(getVendorPayment('e1', '  ')).rejects.toMatchObject({ statusCode: 404 });
    expect(vi.mocked(query)).toHaveBeenCalledTimes(1);
  });
});
