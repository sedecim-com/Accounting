import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

import {
  annualReturnDueOn,
  coefficientReturnsNotCaptured,
  incomeTaxInputForPayment,
  provisionalPaymentDueOn,
  recordIncomeTaxInput,
  recordNoProfitCoefficient,
  zeroCoefficientReturnsPassedOver,
  type IncomeTaxInputCapture,
} from '../../../src/services/fiscal/provisional-income-tax-inputs.js';
import { query } from '../../../src/database/connection.js';
import { entityScope } from '../../../src/database/scope.js';
import { NotFoundError, ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-115 · the capture rules said in words before Postgres says them as a
// constraint name, and the scope answered 404 in the SQL. The table's CHECKs,
// its trigger and the choice of return by due date are proven against
// Postgres in tests/integration/mne-001-115-provisional-income-tax-inputs.int.spec.ts.
// ============================================================

const mockQuery = query as unknown as Mock;
const scope = entityScope('tenant-1', 'entity-1');
const good: IncomeTaxInputCapture = {
  kind: 'profit_coefficient', value: '0.1234',
  sourceFiscalYear: 2025, sourceFiledOn: '2026-03-25', sourceDocument: 'Annual return 2025',
};
const losses: IncomeTaxInputCapture = {
  ...good, kind: 'pending_tax_losses', value: '150000.5', updatedThrough: '2025-12',
};

beforeEach(() => mockQuery.mockReset());

describe('recordIncomeTaxInput refuses what the law does not allow', () => {
  it.each<[string, Partial<IncomeTaxInputCapture>, string]>([
    ['an unknown kind', { kind: 'ptu_paid' as never }, 'kind'],
    ['a fractional year', { sourceFiscalYear: 2025.5 }, 'sourceFiscalYear'],
    ['a negative value', { value: '-0.1000' }, 'value'],
    ['five decimals', { value: '0.12345' }, 'value'],
    ['a blank source', { sourceDocument: '   ' }, 'sourceDocument'],
    ['a return filed inside its own year', { sourceFiledOn: '2025-12-31' }, 'sourceFiledOn'],
    ['a filing date that is not a date', { sourceFiledOn: '25/03/2026' }, 'sourceFiledOn'],
    ['a coefficient with an update month', { updatedThrough: '2025-12' }, 'updatedThrough'],
    ['a year outside the table\'s range', { sourceFiscalYear: 1999, sourceFiledOn: '2000-03-31' }, 'sourceFiscalYear'],
    ['a filing date that is not a real day', { sourceFiledOn: '2026-02-30' }, 'sourceFiledOn'],
    ['more integer digits than the column holds', { value: '1000000000000000' }, 'value'],
  ])('%s', async (_, change, field) => {
    const err = await recordIncomeTaxInput(scope, { ...good, ...change }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).field).toBe(field);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<IncomeTaxInputCapture>]>([
    ['losses that do not say how far they are updated', { updatedThrough: undefined }],
    ['losses updated through a day, not a month', { updatedThrough: '2025-12-31' }],
  ])('%s', async (_, change) => {
    const err = await recordIncomeTaxInput(scope, { ...losses, ...change }).catch((e: unknown) => e);
    expect((err as ValidationError).field).toBe('updatedThrough');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('accepts a coefficient above one: nominal income excludes the inflation adjustment', async () => {
    mockQuery.mockResolvedValue({ rows: [{ entityFound: true, id: 'x' }] });
    await expect(recordIncomeTaxInput(scope, { ...good, value: '1.2000' }))
      .resolves.toEqual({ id: 'x' });
    await recordIncomeTaxInput(scope, losses);
    const params = mockQuery.mock.calls[1][1] as unknown[];
    expect(params[7]).toBe('2025-12-01');
  });
});

describe('recordIncomeTaxInput bounds the entity and the user inside the statement', () => {
  it('sends the tenant with the entity and answers 404 when the entity is not the tenant\'s', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ entityFound: false, id: null }] }) };
    const err = await recordIncomeTaxInput(scope, good, client as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as Error).message).toMatch(/^Entity/);
    const [sql, params] = client.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/FROM legal_entities WHERE id = \$1 AND tenant_id = \$2/);
    expect(sql).toMatch(/FROM users WHERE id = \$9::uuid AND tenant_id = \$2/);
    expect(params.slice(0, 2)).toEqual(['entity-1', 'tenant-1']);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('answers 404 for a user who is not the tenant\'s, instead of signing the capture with them', async () => {
    mockQuery.mockResolvedValue({ rows: [{ entityFound: true, id: null }] });
    const err = await recordIncomeTaxInput(scope, { ...good, recordedBy: 'other-firm-user' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as Error).message).toMatch(/^User with id other-firm-user/);
  });
});

describe('incomeTaxInputForPayment', () => {
  it('answers 404 for an entity outside the tenant, and null only when nothing was captured', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(incomeTaxInputForPayment(scope, 'profit_coefficient', { fiscalYear: 2026, month: 1 }))
      .rejects.toBeInstanceOf(NotFoundError);
    mockQuery.mockResolvedValueOnce({ rows: [{ id: null }] });
    await expect(incomeTaxInputForPayment(scope, 'profit_coefficient', { fiscalYear: 2026, month: 1 }))
      .resolves.toBeNull();
  });

  it('passes the payment\'s due date, the window and asOf to the SQL', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ id: 'x', value: '0.1' }] }) };
    await incomeTaxInputForPayment(scope, 'pending_tax_losses', { fiscalYear: 2026, month: 3 },
      { asOf: '2026-04-01T00:00:00Z' }, client as never);
    const params = client.query.mock.calls[0][1] as unknown[];
    expect(params).toEqual(['entity-1', 'tenant-1', 'pending_tax_losses', 2026, 5, '2026-04-17',
      '2026-04-01T00:00:00Z']);
  });
});

describe('provisionalPaymentDueOn', () => {
  it('is the 17th of the next month, and December is due in January', () => {
    expect(provisionalPaymentDueOn({ fiscalYear: 2026, month: 1 })).toBe('2026-02-17');
    expect(provisionalPaymentDueOn({ fiscalYear: 2026, month: 12 })).toBe('2027-01-17');
  });

  it.each([0, 13, 1.5])('refuses month %s', (month) => {
    expect(() => provisionalPaymentDueOn({ fiscalYear: 2026, month })).toThrow(ValidationError);
  });
});

describe('#1507 · the returns between the coefficient and the last one filed or due', () => {
  const lastFiled = (year: number | null) => ({ rows: [{ year }] });

  it('the annual return is due on 31 March of the next year (LISR art. 76 fr. V)', () => {
    expect(annualReturnDueOn(2026)).toBe('2027-03-31');
  });

  it('April 2027 (due 17 May) reads 2026: a 2025 coefficient names 2026', async () => {
    mockQuery.mockResolvedValueOnce(lastFiled(2025)).mockResolvedValueOnce({ rows: [] });
    await expect(coefficientReturnsNotCaptured(scope, { fiscalYear: 2027, month: 4 }, 2025)).resolves.toEqual([2026]);
    expect(mockQuery.mock.calls[1][1]).toEqual(['entity-1', 'tenant-1', 2025, 2026]);
  });

  it('February 2027 (due 17 March) still reads 2025, unless 2026 was already filed', async () => {
    mockQuery.mockResolvedValueOnce(lastFiled(2025));
    await expect(coefficientReturnsNotCaptured(scope, { fiscalYear: 2027, month: 2 }, 2025)).resolves.toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    mockQuery.mockResolvedValueOnce(lastFiled(2026)).mockResolvedValueOnce({ rows: [] });
    await expect(coefficientReturnsNotCaptured(scope, { fiscalYear: 2027, month: 2 }, 2025)).resolves.toEqual([2026]);
  });

  it('a year captured as giving none is passed over; every other year in between is named, newest first', async () => {
    mockQuery.mockResolvedValueOnce(lastFiled(null)).mockResolvedValueOnce({ rows: [{ year: 2026 }] });
    await expect(coefficientReturnsNotCaptured(scope, { fiscalYear: 2027, month: 6 }, 2023)).resolves.toEqual([2025, 2024]);
    mockQuery.mockResolvedValueOnce(lastFiled(null)).mockResolvedValueOnce({ rows: [{ year: 2026 }] });
    await expect(coefficientReturnsNotCaptured(scope, { fiscalYear: 2027, month: 6 }, 2025)).resolves.toEqual([]);
  });

  it('a return captured as giving none is refused as a coefficient would be, before any query', async () => {
    const { kind: _k, value: _v, ...source } = good;
    const err = await recordNoProfitCoefficient(scope, { ...source, sourceFiledOn: '2025-12-31' }).catch((e: unknown) => e);
    expect((err as ValidationError).field).toBe('sourceFiledOn');
    expect(mockQuery).not.toHaveBeenCalled();
    mockQuery.mockResolvedValue({ rows: [{ entityFound: false, id: null }] });
    await expect(recordNoProfitCoefficient(scope, source)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('MNE-001-913 · a profit coefficient of zero is not captured (LISR art. 14 fr. I)', () => {
  it.each(['0', '0.0000', '00.00'])('refuses a coefficient of %s by key, before any query', async (value) => {
    const err = await recordIncomeTaxInput(scope, { ...good, value }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).field).toBe('value');
    expect((err as ValidationError).messageKey?.key).toBe('income_tax_input.coefficient_zero');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('zero pending losses, the smallest coefficient and a return that gave none are still captured', async () => {
    mockQuery.mockResolvedValue({ rows: [{ entityFound: true, id: 'x' }] });
    await expect(recordIncomeTaxInput(scope, { ...losses, value: '0' })).resolves.toEqual({ id: 'x' });
    await expect(recordIncomeTaxInput(scope, { ...good, value: '0.0001' })).resolves.toEqual({ id: 'x' });
    const { kind: _k, value: _v, ...source } = good;
    await expect(recordNoProfitCoefficient(scope, source)).resolves.toEqual({ id: 'x' });
  });

  it('the paper asks which zeros were passed over, after the coefficient used and by the payment\'s due date', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ year: 2025 }] });
    await expect(zeroCoefficientReturnsPassedOver(scope, { fiscalYear: 2026, month: 1 }, 2024)).resolves.toEqual([2025]);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/z\.value = 0/);
    expect(params).toEqual(['entity-1', 'tenant-1', 2024, 2026, '2026-02-17']);
  });
});
