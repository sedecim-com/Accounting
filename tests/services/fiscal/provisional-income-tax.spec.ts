import { describe, it, expect } from 'vitest';
import {
  lossesUpdateTarget,
  ptuDeductibleIn,
  settleProvisionalIncomeTax,
  type ProvisionalIncomeTaxFigures,
} from '../../../src/services/fiscal/provisional-income-tax.js';
import { applyUpdateFactor } from '../../../src/services/fiscal/pending-tax-losses.js';

// MNE-001-059 · the provisional ISR of a legal entity (LISR art. 14), by hand.
//
// August: nominal income 1 225 802.45, coefficient 0.0875, PTU 24 000 paid
// (4/8 deductible = 12 000), losses 30 600 updated, rate 30 %, prior payments
// 15 000.40, withheld 123.45.
//
//   cents: profit 107 257.71 · after PTU 95 257.71 · base 64 657.71
//          tax 19 397.31 · payable 4 273.46 → solo_el_pago 4 273
//   whole: income 1 225 802 · profit 107 258 (107 257.675) · base 64 658
//          tax 19 397 · payable 19 397 − 15 000 − 123 = 4 274 (cada_renglon)
const august: ProvisionalIncomeTaxFigures = {
  nominalIncome: '1225802.4500',
  profitCoefficient: '0.0875',
  ptuDeductible: '12000.0000',
  pendingLosses: '30600.0000',
  rate: '0.3000',
  priorProvisionalPayments: '15000.4000',
  withheldIncomeTax: '123.4500',
};

const line = (s: ReturnType<typeof settleProvisionalIncomeTax>, key: string) =>
  s.lines.find((l) => l.key === key);

describe('settleProvisionalIncomeTax', () => {
  it('cada_renglon adjusts every line to pesos and continues in whole numbers', () => {
    const s = settleProvisionalIncomeTax(august, 'cada_renglon');
    expect(line(s, 'nominal_income')).toEqual({ key: 'nominal_income', cents: '1225802.45', whole: '1225802' });
    expect(line(s, 'estimated_profit')).toEqual({ key: 'estimated_profit', cents: '107257.71', whole: '107258' });
    expect(line(s, 'pending_losses_applied')?.whole).toBe('30600');
    expect(line(s, 'taxable_base')).toEqual({ key: 'taxable_base', cents: '64657.71', whole: '64658' });
    expect(line(s, 'tax_caused')).toEqual({ key: 'tax_caused', cents: '19397.31', whole: '19397' });
    expect(line(s, 'withheld_income_tax')?.whole).toBe('123');
    expect(s.resultCents).toBe('4273.46');
    expect(s.resultWhole).toBe('4274');
  });

  it('solo_el_pago runs the chain in cents and adjusts only the payment', () => {
    const s = settleProvisionalIncomeTax(august, 'solo_el_pago');
    expect(s.resultCents).toBe('4273.46');
    expect(s.resultWhole).toBe('4273');
    // One payment on the paper: every line's pesos come from its own cents.
    expect(line(s, 'payable')?.whole).toBe(s.resultWhole);
    expect(line(s, 'estimated_profit')?.whole).toBe('107258');
    expect(line(s, 'tax_caused')?.whole).toBe('19397');
  });

  it('losses never exceed the profit left, and a payment is never negative', () => {
    const s = settleProvisionalIncomeTax({ ...august, pendingLosses: '999999' }, 'cada_renglon');
    expect(line(s, 'pending_losses_applied')?.whole).toBe('95258');
    expect(line(s, 'taxable_base')?.whole).toBe('0');
    expect(s.resultCents).toBe('0.00');
    expect(s.resultWhole).toBe('0');
  });

  it('a PTU larger than the profit leaves a zero base, not a negative one', () => {
    const s = settleProvisionalIncomeTax({ ...august, ptuDeductible: '200000', pendingLosses: '0' }, 'solo_el_pago');
    expect(line(s, 'taxable_base')?.cents).toBe('0.00');
  });
});

describe('the PTU deducted by month (LISR art. 14 fr. II)', () => {
  it('nothing until April, then one eighth more each month through December', () => {
    expect(ptuDeductibleIn(4, '24000').toFixed(2)).toBe('0.00');
    expect(ptuDeductibleIn(5, '24000').toFixed(2)).toBe('3000.00');
    expect(ptuDeductibleIn(8, '24000').toFixed(2)).toBe('12000.00');
    expect(ptuDeductibleIn(12, '24000').toFixed(2)).toBe('24000.00');
  });
});

describe('the update of pending losses (LISR art. 57, CFF art. 17-A)', () => {
  it('July to December update to June of the year; January to June to the previous December', () => {
    expect(lossesUpdateTarget(2026, 7)).toEqual({ anio: 2026, mes: 6 });
    expect(lossesUpdateTarget(2026, 12)).toEqual({ anio: 2026, mes: 6 });
    expect(lossesUpdateTarget(2026, 6)).toEqual({ anio: 2025, mes: 12 });
    expect(lossesUpdateTarget(2026, 1)).toEqual({ anio: 2025, mes: 12 });
  });

  it('a factor below 1 is taken as 1', () => {
    expect(applyUpdateFactor('30000', '1.0200').toFixed(2)).toBe('30600.00');
    expect(applyUpdateFactor('30000', '0.9950').toFixed(2)).toBe('30000.00');
  });
});

// #1486 · the LISR reform of DOF 13-11-2026: cumulative income 10 000 000.00,
// coefficient 0.0500, losses 400 000.00, 30 %, no PTU (the issue's hand figures).
const reform: ProvisionalIncomeTaxFigures = {
  nominalIncome: '10000000.0000',
  profitCoefficient: '0.0500',
  ptuDeductible: '0.0000',
  pendingLosses: '400000.0000',
  rate: '0.3000',
  priorProvisionalPayments: '0.0000',
  withheldIncomeTax: '0.0000',
};

describe('the coefficient factor and the loss cap (#1486)', () => {
  it('without them the paper is today\'s: 500 000, base 100 000, tax 30 000', () => {
    const s = settleProvisionalIncomeTax(reform, 'cada_renglon');
    expect(line(s, 'estimated_profit')?.cents).toBe('500000.00');
    expect(line(s, 'taxable_base')?.cents).toBe('100000.00');
    expect(line(s, 'tax_caused')?.cents).toBe('30000.00');
  });

  it('1.0658 and half: coefficient 0.05329 uncut, profit 532 900, losses 266 450, tax 79 935', () => {
    for (const rounding of ['cada_renglon', 'solo_el_pago'] as const) {
      const s = settleProvisionalIncomeTax({ ...reform, coefficientFactor: '1.0658', lossShare: '0.5000' }, rounding);
      expect(line(s, 'estimated_profit')).toEqual({ key: 'estimated_profit', cents: '532900.00', whole: '532900' });
      expect(line(s, 'pending_losses_applied')?.cents).toBe('266450.00');
      expect(line(s, 'taxable_base')?.cents).toBe('266450.00');
      expect(s.resultCents).toBe('79935.00');
      expect(s.resultWhole).toBe('79935');
    }
  });

  it('2.6162: coefficient 0.13081, profit 1 308 100, and the cap of 654 050 lets the 400 000 apply in full', () => {
    const s = settleProvisionalIncomeTax({ ...reform, coefficientFactor: '2.6162', lossShare: '0.5000' }, 'cada_renglon');
    expect(line(s, 'estimated_profit')?.cents).toBe('1308100.00');
    expect(line(s, 'pending_losses_applied')?.cents).toBe('400000.00');
    expect(s.resultCents).toBe('272430.00');
  });

  it('art. 78-D alone: the coefficient as captured, losses capped at 250 000, tax 75 000', () => {
    const s = settleProvisionalIncomeTax({ ...reform, lossShare: '0.5000' }, 'cada_renglon');
    expect(line(s, 'estimated_profit')?.cents).toBe('500000.00');
    expect(line(s, 'pending_losses_applied')?.cents).toBe('250000.00');
    expect(s.resultCents).toBe('75000.00');
  });

  it('the cap is a share of the profit AFTER the PTU (art. 14 fr. II a) and b)), and the pesos of the cap follow CFF art. 20', () => {
    const s = settleProvisionalIncomeTax(
      { ...reform, nominalIncome: '10000020.0000', ptuDeductible: '100000.0000', lossShare: '0.5000' }, 'cada_renglon');
    // 500 001 − 100 000 = 400 001 × 0.5 = 200 000.50: 50 centavos go down to 200 000 in pesos.
    expect(line(s, 'pending_losses_applied')).toEqual({ key: 'pending_losses_applied', cents: '200000.50', whole: '200000' });
  });
});
