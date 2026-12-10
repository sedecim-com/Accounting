import { describe, it, expect, vi, beforeEach } from 'vitest';
import type pg from 'pg';
import { cashLimitFinding, CASH_MEASURE_KEY } from '../../../src/services/ap/cash-deductibility.js';
import { DECISIONS, type LawFigures } from '../../../src/services/xml-ingestion/cfdi-decisions.js';
import type { CfdiFacts } from '../../../src/services/xml-ingestion/cfdi-facts.js';
import { getPolicySpec } from '../../../src/services/policy/policy-service.js';

/**
 * MNE-001-962 · Cash over the LISR art. 27 fr. III limit («los pagos cuyo monto
 * exceda de $2,000.00», https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf)
 * measured per operation or per payment, as `cash_limit_measured_by` says.
 *
 * Hand figures, limit 2,000.00:
 *   operation, 1,900.00 paid on a 5,000.00 bill  → max(1,900.00, 5,000.00) = 5,000.00 → signalled
 *   payment,   1,900.00 paid on a 5,000.00 bill  → 1,900.00 → silent
 *   operation, USD 100.00 paid on a USD 300.00 bill at 18.50 → 300.00 × 18.50 = 5,550.00 MXN → signalled
 *   operation, 1,000.00 paid on two bills of 600.00 and 1,400.00 → 2,000.00 → not above → silent
 */

const state = vi.hoisted(() => ({
  policies: {} as Record<string, string>,
  billsTotal: '0',
}));

vi.mock('../../../src/services/policy/policy-service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/policy/policy-service.js')>();
  return {
    ...real,
    getPolicy: vi.fn(async (_ctx: unknown, key: string) => ({ value: state.policies[key] ?? real.getPolicySpec(key)?.defaultValue })),
  };
});
vi.mock('../../../src/services/audit/audit-log.js', () => ({
  tenantDe: vi.fn(async () => 'tenant-962'),
}));
vi.mock('../../../src/ai/draft-service.js', () => ({
  createDraft: vi.fn(),
  DraftValidationError: class extends Error { errors: string[] = []; },
}));
vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>();
  return {
    ...real,
    legalParameterAt: vi.fn(async () => ({ value: '2000.0000', sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf' })),
  };
});

/** A Mexican entity with peso books; the bills' total answers the sum query. */
function client(): pg.PoolClient & { query: ReturnType<typeof vi.fn> } {
  return {
    query: vi.fn(async (sql: string) => {
      if (/FROM legal_entities/.test(sql)) {
        return { rows: [{ incorporation_country: 'MX', accounting_standard: 'mx_nif', functional_currency: 'MXN' }], rowCount: 1 };
      }
      if (/FROM bills/.test(sql)) return { rows: [{ total: state.billsTotal }], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    }),
  } as unknown as pg.PoolClient & { query: ReturnType<typeof vi.fn> };
}

const DAY = '2026-08-15';
const payment = (amount: string, billIds: string[], currency = 'MXN', rate: string | null = null) => ({
  entityId: 'e-962', billNumber: 'BILL-962', amount, currency, rate, onDate: DAY,
  source: 'vendor_payment' as const, billIds,
});

beforeEach(() => {
  state.policies = {};
  state.billsTotal = '0';
});

describe('the panel key', () => {
  it('is Mexican, fiscal, with operation as its default and payment as the other answer', () => {
    const spec = getPolicySpec(CASH_MEASURE_KEY);
    expect(CASH_MEASURE_KEY).toBe('cash_limit_measured_by');
    expect(spec?.defaultValue).toBe('operation');
    expect(spec?.options.map((o) => o.value)).toEqual(['operation', 'payment']);
    expect(spec?.category).toBe('fiscal');
    expect(spec?.impact).toMatch(/cash-deductibility\.ts/);
  });
});

describe('cashLimitFinding measures per operation or per payment (MNE-001-962)', () => {
  it('operation: 1,900.00 paid on a 5,000.00 bill is measured as 5,000.00 and names both figures', async () => {
    state.billsTotal = '5000.0000';
    const c = client();
    const out = await cashLimitFinding(c, payment('1900.00', ['b-1']));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      code: 'cash_over_limit_deductibility_at_risk',
      amount: '5000.00',
      paid: '1900.00',
      measuredBy: 'operation',
      limit: '2000.00',
      messageKey: 'cash_limit.finding.at_payment_operation',
      messageParams: { bill: 'BILL-962', amount: '5000.00', paid: '1900.00', date: DAY, limit: '2000.00' },
    });
    const sql = String(c.query.mock.calls[1][0]);
    expect(sql, 'the bills are read inside the entity').toMatch(/entity_id = \$1/);
    expect(c.query.mock.calls[1][1]).toEqual(['e-962', ['b-1']]);
  });

  it('payment: the same 1,900.00 is measured by itself, under the limit, and the bills are not read', async () => {
    state.policies[CASH_MEASURE_KEY] = 'payment';
    state.billsTotal = '5000.0000';
    const c = client();
    expect(await cashLimitFinding(c, payment('1900.00', ['b-1']))).toEqual([]);
    expect(c.query).toHaveBeenCalledTimes(1);
  });

  it('payment: a payment above the limit is signalled as before, measured by itself', async () => {
    state.policies[CASH_MEASURE_KEY] = 'payment';
    const out = await cashLimitFinding(client(), payment('2500.00', ['b-1']));
    expect(out[0]).toMatchObject({ amount: '2500.00', measuredBy: 'payment', messageKey: 'cash_limit.finding.at_payment' });
    expect(out[0]).not.toHaveProperty('paid');
  });

  it('operation: an advance with no bill is measured by the payment', async () => {
    const c = client();
    const out = await cashLimitFinding(c, payment('3000.00', []));
    expect(out[0]).toMatchObject({ amount: '3000.00', measuredBy: 'operation', messageKey: 'cash_limit.finding.at_payment' });
    expect(c.query).toHaveBeenCalledTimes(1);
  });

  it('operation: never less than the payment, so it signals all that payment signals', async () => {
    state.billsTotal = '1500.0000';
    const out = await cashLimitFinding(client(), payment('2500.00', ['b-1']));
    expect(out[0]).toMatchObject({ amount: '2500.00', messageKey: 'cash_limit.finding.at_payment' });
  });

  it('operation: two bills of 600.00 and 1,400.00 total exactly the limit and stay silent', async () => {
    state.billsTotal = '2000.0000';
    expect(await cashLimitFinding(client(), payment('1000.00', ['b-1', 'b-2']))).toEqual([]);
  });

  it('operation in another currency: USD 300.00 at the payment rate 18.50 is 5,550.00 MXN', async () => {
    state.billsTotal = '300.0000';
    const out = await cashLimitFinding(client(), payment('100.00', ['b-1'], 'USD', '18.50'));
    expect(out[0]).toMatchObject({
      amount: '5550.00',
      paid: '1850.00',
      original: { amount: '300.00', currency: 'USD', rate: '18.5' },
      messageKey: 'cash_limit.finding.at_payment_operation_converted',
      messageParams: { bill: 'BILL-962', original: '300.00', currency: 'USD', rate: '18.5', amount: '5550.00', paid: '1850.00', date: DAY, limit: '2000.00' },
    });
  });
});

describe('the ingestion measures the same 5,000.00 under either answer', () => {
  it('a CFDI with FormaPago 01 and a total of 5,000.00 is asked efectivo_no_deducible on that total', () => {
    const decision = DECISIONS.find((d) => d.id === 'efectivo_no_deducible')!;
    const law: LawFigures = {
      cashLimit: { value: '2000.0000', key: 'income_tax.cash_payment_deduction_limit', effectiveFrom: '2014-01-01', sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf' },
    };
    const facts = { direction: 'recibido', pagadoEnEfectivo: true, moneda: 'MXN', total: 5000 } as unknown as CfdiFacts;
    expect(decision.applies(facts, undefined, law)).toBe(true);
  });
});
