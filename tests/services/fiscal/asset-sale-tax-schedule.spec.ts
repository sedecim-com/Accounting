import { describe, it, expect } from 'vitest';
import { settleAssetSale, useInYearOfSale } from '../../../src/services/fiscal/asset-sale-tax-schedule.js';
import { ultimoMesDeLaPrimeraMitad } from '../../../src/services/fiscal/inpc/factor.js';

// MNE-001-1045 · the two pure steps of the schedule, by hand.

describe('useInYearOfSale — the period of use in the year of the sale (LISR art. 31)', () => {
  it('by default runs from January through the month before the sale', () => {
    const use = useInYearOfSale('2026-06-15', '2025-01-10', false);
    expect(use).toEqual({ from: { anio: 2026, mes: 1 }, through: { anio: 2026, mes: 5 } });
    // Five months, odd: the month before the half, February.
    expect(ultimoMesDeLaPrimeraMitad(use!.from, use!.through).mes).toEqual({ anio: 2026, mes: 2 });
  });

  it('takes in the month of the sale when the panel depreciates it, which moves the half to March', () => {
    const use = useInYearOfSale('2026-06-15', '2025-01-10', true);
    expect(use?.through).toEqual({ anio: 2026, mes: 6 });
    expect(ultimoMesDeLaPrimeraMitad(use!.from, use!.through).mes).toEqual({ anio: 2026, mes: 3 });
  });

  it('starts at the month the asset started to depreciate when that is in the year', () => {
    expect(useInYearOfSale('2026-11-02', '2026-04-20', false))
      .toEqual({ from: { anio: 2026, mes: 4 }, through: { anio: 2026, mes: 10 } });
  });

  it('has no month for a sale in January by default, nor for one in the month the asset started', () => {
    expect(useInYearOfSale('2026-01-20', '2024-03-01', false)).toBeNull();
    expect(useInYearOfSale('2026-05-20', '2026-05-01', false)).toBeNull();
    expect(useInYearOfSale('2026-05-20', '2026-05-01', true)).not.toBeNull();
  });
});

describe('settleAssetSale — pending, updated and result, at the cent', () => {
  it('30,000.00 pending × 1.0500 = 31,500.00; sold for 50,000.00 it gains 18,500.00 (decision review #1507)', () => {
    expect(settleAssetSale({ originalInvestment: '60000.0000', deducted: '30000.0000', factor: '1.0500', proceeds: '50000.00' }))
      .toEqual({ pending: '30000.00', updated: '31500.00', result: '18500.00' });
  });

  it('a sale below the updated pending is a loss, signed', () => {
    expect(settleAssetSale({ originalInvestment: '60000', deducted: '30000', factor: '1.0500', proceeds: '20000.00' }).result)
      .toBe('-11500.00');
  });

  it('a factor below 1 is taken as 1 (CFF art. 17-A), and the product is rounded to the cent', () => {
    expect(settleAssetSale({ originalInvestment: '1000', deducted: '0', factor: '0.9950', proceeds: '1000.00' }))
      .toEqual({ pending: '1000.00', updated: '1000.00', result: '0.00' });
    expect(settleAssetSale({ originalInvestment: '333.33', deducted: '0', factor: '1.0015', proceeds: '400' }).updated)
      .toBe('333.83');
  });

  it('MNE-001-1353: a partially deductible investment is not updated: 87,500.00 pending, sold for 200,000.00, gains 112,500.00', () => {
    const car = { originalInvestment: '175000.00', deducted: '87500.00', proceeds: '200000.00' };
    expect(settleAssetSale({ ...car, factor: null })).toEqual({ pending: '87500.00', updated: '87500.00', result: '112500.00' });
    // The same figures on a fully deductible asset keep the factor.
    expect(settleAssetSale({ ...car, factor: '1.0500' }).result).toBe('108125.00');
  });

  it('a fully deducted asset gains its whole price', () => {
    expect(settleAssetSale({ originalInvestment: '60000', deducted: '60000', factor: '1.2000', proceeds: '5000.00' }))
      .toEqual({ pending: '0.00', updated: '0.00', result: '5000.00' });
  });
});
