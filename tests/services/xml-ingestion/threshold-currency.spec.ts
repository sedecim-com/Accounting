import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/services/fx/rate-service.js', () => ({
  tipoParaConversion: vi.fn(),
}));

import { thresholdInDocumentCurrency, thresholdsInDocumentCurrency } from '../../../src/services/xml-ingestion/threshold-currency.js';
import { tipoParaConversion } from '../../../src/services/fx/rate-service.js';
import { AccountingError } from '../../../src/utils/errors.js';

const mockRate = tipoParaConversion as unknown as Mock;

// ============================================================
// MNE-001-325 part 2a (#123): a threshold stated in a legal currency other
// than the peso is compared with a CFDI in the CFDI's own currency.
// MNE-001-1058: a peso threshold too. On develop 503fc3ac it compared the
// figure a USD CFDI states with 20,000 pesos as if both were pesos.
// ============================================================

beforeEach(() => {
  mockRate.mockReset();
});

describe('the classifier compares the threshold in the CFDI’s own currency', () => {
  const ctx = { tenantId: 't', entityId: 'e' };

  it('an MXN threshold on an MXN CFDI, or on one in XXX (no currency), needs no rate', async () => {
    for (const currency of ['MXN', 'XXX']) {
      expect(await thresholdInDocumentCurrency(ctx, { amount: 20000, currency: 'MXN' }, { currency, date: '2026-08-10' }))
        .toEqual({ amount: 20000, rate: null });
    }
    expect(mockRate).not.toHaveBeenCalled();
  });

  it('an MXN threshold on a USD CFDI is turned into dollars at the rate of the entity’s source (MNE-001-1058)', async () => {
    // The DOF publishes USD/MXN 20.00; the source answers MXN/USD with its inverse, 0.05.
    mockRate.mockResolvedValueOnce({ tasa: '0.0500000000', fuente: 'dof', politica: 'dof', invertida: true });
    // 20,000 × 0.05 = 1,000.00 dollars.
    expect(await thresholdInDocumentCurrency(ctx, { amount: 20000, currency: 'MXN' }, { currency: 'USD', date: '2026-08-10' }))
      .toEqual({ amount: 1000, rate: { rate: '0.0500000000', source: 'dof' } });
    expect(mockRate).toHaveBeenCalledWith('t', 'e', '2026-08-10', { de: 'MXN', a: 'USD' });
  });

  it('without that rate the MXN threshold is zero, so the classifier asks (MNE-001-1058)', async () => {
    mockRate.mockRejectedValueOnce(new AccountingError('FX_SIN_TIPO_DE_LA_FUENTE', 'no rate', { fuente: 'dof' }));
    expect(await thresholdInDocumentCurrency(ctx, { amount: 20000, currency: 'MXN' }, { currency: 'USD', date: '2026-08-10' }))
      .toEqual({ amount: 0, rate: null, missingRate: true });
  });

  it('a USD threshold on a USD CFDI needs no rate', async () => {
    expect(await thresholdInDocumentCurrency(ctx, { amount: 2500, currency: 'USD' }, { currency: 'USD', date: '2026-08-10' }))
      .toEqual({ amount: 2500, rate: null });
    expect(mockRate).not.toHaveBeenCalled();
  });

  it('a USD threshold on an MXN CFDI is turned into pesos at the rate of the entity’s source for the CFDI’s date', async () => {
    mockRate.mockResolvedValueOnce({ tasa: '18.2500000000', fuente: 'dof', politica: 'dof', invertida: false });
    // 2,500 × 18.25 = 45,625.00 pesos.
    expect(await thresholdInDocumentCurrency(ctx, { amount: 2500, currency: 'USD' }, { currency: 'MXN', date: '2026-08-10' }))
      .toEqual({ amount: 45625, rate: { rate: '18.2500000000', source: 'dof' } });
    expect(mockRate).toHaveBeenCalledWith('t', 'e', '2026-08-10', { de: 'USD', a: 'MXN' });
  });

  it('without that rate the threshold is zero, so the classifier asks, and the reason travels', async () => {
    mockRate.mockRejectedValueOnce(new AccountingError('FX_SIN_TIPO_DE_LA_FUENTE', 'no rate', { fuente: 'dof' }));
    expect(await thresholdInDocumentCurrency(ctx, { amount: 2500, currency: 'USD' }, { currency: 'MXN', date: '2026-08-10' }))
      .toEqual({ amount: 0, rate: null, missingRate: true });
  });

  it('two dollar thresholds on one MXN CFDI take one rate read (MNE-001-325 part 2b)', async () => {
    mockRate.mockResolvedValueOnce({ tasa: '18.2500000000', fuente: 'dof', politica: 'dof', invertida: false });
    // 2,500 × 18.25 = 45,625.00 and 1,000 × 18.25 = 18,250.00 pesos.
    expect(
      await thresholdsInDocumentCurrency(
        ctx,
        [{ amount: 2500, currency: 'USD' }, { amount: 1000, currency: 'USD' }],
        { currency: 'MXN', date: '2026-08-10' },
      ),
    ).toEqual([
      { amount: 45625, rate: { rate: '18.2500000000', source: 'dof' } },
      { amount: 18250, rate: { rate: '18.2500000000', source: 'dof' } },
    ]);
    expect(mockRate).toHaveBeenCalledTimes(1);
  });

  it('without the rate both are zero and both say so, after one read', async () => {
    mockRate.mockRejectedValueOnce(new AccountingError('FX_SIN_TIPO_DE_LA_FUENTE', 'no rate', { fuente: 'dof' }));
    expect(
      await thresholdsInDocumentCurrency(
        ctx,
        [{ amount: 2500, currency: 'USD' }, { amount: 1000, currency: 'USD' }],
        { currency: 'MXN', date: '2026-08-10' },
      ),
    ).toEqual([
      { amount: 0, rate: null, missingRate: true },
      { amount: 0, rate: null, missingRate: true },
    ]);
    expect(mockRate).toHaveBeenCalledTimes(1);
  });

  it('a zero dollar threshold needs no rate: zero is zero in any currency', async () => {
    expect(
      await thresholdsInDocumentCurrency(ctx, [{ amount: 0, currency: 'USD' }], { currency: 'MXN', date: '2026-08-10' }),
    ).toEqual([{ amount: 0, rate: null }]);
    expect(mockRate).not.toHaveBeenCalled();
  });

  it('any other failure is not swallowed', async () => {
    mockRate.mockRejectedValueOnce(new Error('connection lost'));
    await expect(
      thresholdInDocumentCurrency(ctx, { amount: 2500, currency: 'USD' }, { currency: 'MXN', date: '2026-08-10' }),
    ).rejects.toThrow('connection lost');
  });
});
