import { describe, it, expect, vi, beforeEach } from 'vitest';
import type pg from 'pg';
import { cashLimitFinding } from '../../../src/services/ap/cash-deductibility.js';

/**
 * MNE-001-1053 · The LISR art. 27 fr. III limit is a peso figure («los pagos cuyo
 * monto exceda de $2,000.00», read 2026-12-01 at
 * https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf), so `cashLimitFinding`
 * converts an amount in another currency at the rate it is booked at before
 * comparing. Before the task, any currency but MXN came back as [] (silent).
 *
 * Hand figures (half-up at the cent, as `convertirImporte`):
 *   USD 1,500.00 × 18.50   = 27,750.00 > 2,000.00 → signalled
 *   USD 1,500.00 × 18.40   = 27,600.00 > 2,000.00 → signalled
 *   USD   100.00 × 20.00   =  2,000.00 → not above the limit → silent
 *   USD   100.01 × 20.00   =  2,000.20 → signalled
 *   USD   108.11 × 18.4567 =  1,995.353837 → 1,995.35 → silent
 */

const state = vi.hoisted(() => ({
  policy: 'signal',
  limit: { value: '2000.0000', sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf' } as
    | { value: string; sourceUrl: string }
    | null,
}));

vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(async () => ({ value: state.policy })),
}));
vi.mock('../../../src/services/audit/audit-log.js', () => ({
  tenantDe: vi.fn(async () => 'tenant-1053'),
}));
vi.mock('../../../src/ai/draft-service.js', () => ({
  createDraft: vi.fn(),
  DraftValidationError: class extends Error { errors: string[] = []; },
}));
vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>();
  return {
    ...real,
    legalParameterAt: vi.fn(async (_j: string, key: string, onDate: string) => {
      if (!state.limit) throw new real.LegalParameterUnavailableError('MX', key, onDate, 'no_row' as never, 'no vigencia');
      return state.limit;
    }),
  };
});


/** A client whose only query is the entity's row. */
function entity(functional: string, country = 'MX'): pg.PoolClient {
  return {
    query: vi.fn(async () => ({
      rows: [{ incorporation_country: country, accounting_standard: country === 'MX' ? 'mx_nif' : 'us_gaap', functional_currency: functional }],
      rowCount: 1,
    })),
  } as unknown as pg.PoolClient;
}

const DAY = '2026-08-15';
const pay = (amount: string, currency: string, rate?: string | null) =>
  ({ entityId: 'e-1053', billNumber: 'BILL-1053', amount, currency, onDate: DAY, source: 'vendor_payment' as const, rate });
const approve = (amount: string, currency: string, rate?: string | null) =>
  ({ ...pay(amount, currency, rate), source: 'bill_approve' as const });

beforeEach(() => {
  state.policy = 'signal';
  state.limit = { value: '2000.0000', sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf' };
});

describe('cashLimitFinding measures another currency in pesos (MNE-001-1053)', () => {
  it('USD 1,500.00 in cash at the payment rate 18.50 is 27,750.00 MXN, above 2,000.00', async () => {
    const out = await cashLimitFinding(entity('MXN'), pay('1500.00', 'USD', '18.50'));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      code: 'cash_over_limit_deductibility_at_risk',
      amount: '27750.00',
      limit: '2000.00',
      original: { amount: '1500.00', currency: 'USD', rate: '18.5' },
      messageKey: 'cash_limit.finding.at_payment_converted',
      messageParams: { bill: 'BILL-1053', original: '1500.00', currency: 'USD', rate: '18.5', amount: '27750.00', date: DAY, limit: '2000.00' },
    });
  });

  it('a bill at approval is measured at the rate it is booked at: USD 1,500.00 × 18.40 = 27,600.00', async () => {
    const out = await cashLimitFinding(entity('MXN'), approve('1500.00', 'USD', '18.40'));
    expect(out[0]).toMatchObject({ amount: '27600.00', messageKey: 'cash_limit.finding.at_approve_converted' });
  });

  it('the edge is measured in pesos: 100.00 × 20 = 2,000.00 is silent, 100.01 × 20 = 2,000.20 is not', async () => {
    expect(await cashLimitFinding(entity('MXN'), pay('100.00', 'USD', '20.00'))).toEqual([]);
    const over = await cashLimitFinding(entity('MXN'), pay('100.01', 'USD', '20.00'));
    expect(over[0]).toMatchObject({ amount: '2000.20' });
  });

  it('converts half-up at the cent: 108.11 × 18.4567 = 1,995.35 is under the limit', async () => {
    expect(await cashLimitFinding(entity('MXN'), pay('108.11', 'USD', '18.4567'))).toEqual([]);
  });

  it('with no rate to pesos the finding says so instead of staying silent', async () => {
    // Books in USD: the payment has no rate at all, and USD is not pesos.
    const usdBooks = await cashLimitFinding(entity('USD'), pay('1500.00', 'USD', null));
    expect(usdBooks).toEqual([expect.objectContaining({
      code: 'cash_limit_no_peso_rate',
      amount: null,
      limit: null,
      original: { amount: '1500.00', currency: 'USD', rate: null },
      messageKey: 'cash_limit.finding.no_peso_rate',
      messageParams: { bill: 'BILL-1053', amount: '1500.00', currency: 'USD', date: DAY, functional: 'USD' },
    })]);
    // Books in USD, EUR paid at a EUR→USD rate: still no rate to pesos.
    const eurOnUsd = await cashLimitFinding(entity('USD'), pay('1500.00', 'EUR', '1.08'));
    expect(eurOnUsd[0].code).toBe('cash_limit_no_peso_rate');
    // Peso books, but the 1.0 capture default is not a rate (ar-ap-posting refuses it too).
    const capturedDefault = await cashLimitFinding(entity('MXN'), pay('1500.00', 'USD', '1.0'));
    expect(capturedDefault[0].code).toBe('cash_limit_no_peso_rate');
  });

  it('a payment in pesos comes out exactly as before, with no `original`', async () => {
    const out = await cashLimitFinding(entity('MXN'), pay('2500.00', 'MXN'));
    expect(out).toEqual([{
      code: 'cash_over_limit_deductibility_at_risk',
      billNumber: 'BILL-1053',
      amount: '2500.00',
      // MNE-001-962: the mock answers every key with `signal`, so the measure falls to its default.
      measuredBy: 'operation',
      limit: '2000.00',
      onDate: DAY,
      sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
      source: 'vendor_payment',
      draftIds: [],
      messageKey: 'cash_limit.finding.at_payment',
      messageParams: { bill: 'BILL-1053', amount: '2500.00', date: DAY, limit: '2000.00' },
    }]);
  });

  it('a date with no vigencia still says so, with the amount in pesos', async () => {
    state.limit = null;
    const out = await cashLimitFinding(entity('MXN'), pay('1500.00', 'USD', '18.50'));
    expect(out[0]).toMatchObject({ code: 'cash_limit_unavailable', amount: '27750.00', limit: null });
  });

  it('"ignore" and a non-Mexican entity say nothing, whatever the currency', async () => {
    state.policy = 'ignore';
    expect(await cashLimitFinding(entity('USD'), pay('1500.00', 'USD', null))).toEqual([]);
    state.policy = 'signal';
    expect(await cashLimitFinding(entity('MXN', 'US'), pay('1500.00', 'USD', '18.50'))).toEqual([]);
  });
});
