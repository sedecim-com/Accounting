import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import { atMinorUnit, finerThanMinorUnit } from '../../../src/services/fx/conversion.js';
import { ivaToReclassify, ISSUED_RELEASE_DECIMALS } from '../../../src/services/accounting/iva-cash-basis.js';
import { heldIepsShare } from '../../../src/services/accounting/ieps-cash-basis.js';
import { shareBy, takeFromAdvance } from '../../../src/services/payments/customer-advance.js';

// MNE-001-862 part 2e (#1066) · what the customer side posts is in cents. Every figure here is by hand.

const sum = (parts: readonly string[]): string => parts.reduce((s, p) => s.plus(p), new Decimal(0)).toFixed(4);

describe('atMinorUnit', () => {
  it('half a cent goes up, and `down` never gives more than there is', () => {
    expect(atMinorUnit('53.3338').toFixed(4)).toBe('53.3300');
    expect(atMinorUnit('0.125').toFixed(4)).toBe('0.1300');
    expect(atMinorUnit('106.6662', 'down').toFixed(4)).toBe('106.6600');
    expect(atMinorUnit('0.0099', 'down').toFixed(4)).toBe('0.0000');
  });

  it('the cut is the currency\'s own: a yen has no cents, a Kuwaiti dinar has three decimals', () => {
    expect(atMinorUnit('53.5', 'half-up', 'JPY').toFixed(4)).toBe('54.0000');
    expect(atMinorUnit('53.3338', 'half-up', 'KWD').toFixed(4)).toBe('53.3340');
  });
});

describe('finerThanMinorUnit, what a door refuses', () => {
  it('names the first amount finer than the currency\'s minor unit; zeros after the cent are not finer', () => {
    expect(finerThanMinorUnit('MXN', ['100.00', '100.005', '0.505'])).toBe('100.005');
    expect(finerThanMinorUnit('MXN', ['100.0000', '0.5', '1314.94'])).toBeUndefined();
    expect(finerThanMinorUnit('MXN', ['100.0050'])).toBe('100.0050');
  });

  it('skips what was not stated, and reads each currency\'s own unit: a yen has no cents', () => {
    expect(finerThanMinorUnit('MXN', [undefined, null, '5.33'])).toBeUndefined();
    expect(finerThanMinorUnit('JPY', ['100', '100.5'])).toBe('100.5');
    expect(finerThanMinorUnit('KWD', ['1.125'])).toBeUndefined();
  });
});

describe('the IVA a collection releases, in cents', () => {
  // A PPD invoice of 1,000.00 + 160.00 collected in 386.67, 386.67 and 386.66.
  const invoice = { ivaTotal: '160.0000', documentTotal: '1160.0000' };
  const parts = (decimals?: number): string[] => [
    ivaToReclassify({ ...invoice, priorApplied: '0', appliedNow: '386.67' }, decimals),
    ivaToReclassify({ ...invoice, priorApplied: '386.67', appliedNow: '386.67' }, decimals),
    ivaToReclassify({ ...invoice, priorApplied: '773.34', appliedNow: '386.66' }, decimals),
  ];

  it('the issued side cuts at the peso\'s two decimals', () => {
    expect(ISSUED_RELEASE_DECIMALS).toBe(2);
  });

  it('160 × 386.67 / 1,160 = 53.3338 → 53.33; 160 × 773.34 / 1,160 = 106.6676 → 106.67; the parts are 53.33, 53.34, 53.33', () => {
    expect(parts(ISSUED_RELEASE_DECIMALS)).toEqual(['53.3300', '53.3400', '53.3300']);
    expect(sum(parts(ISSUED_RELEASE_DECIMALS))).toBe('160.0000');
  });

  it('with no decimals given it is as before: the received side (part 2d) still releases 53.3338, 53.3338, 53.3324', () => {
    expect(parts()).toEqual(['53.3338', '53.3338', '53.3324']);
  });

  it('IEPS of 80.00 on 1,252.80: 400.00 moves 80 × 400 / 1,252.80 = 25.5428 → 25.54 and the rest 54.46', () => {
    const ieps = { ivaTotal: '80.0000', documentTotal: '1252.8000' };
    expect(ivaToReclassify({ ...ieps, priorApplied: '0', appliedNow: '400.00' }, 2)).toBe('25.5400');
    expect(ivaToReclassify({ ...ieps, priorApplied: '400.00', appliedNow: '852.80' }, 2)).toBe('54.4600');
  });

  it('an invoice that parked 13.7931 before releases 13.79 when it is collected whole: 0.0031 stays parked', () => {
    expect(ivaToReclassify({ ivaTotal: '13.7931', documentTotal: '100.00', priorApplied: '0', appliedNow: '100.00' }, 2)).toBe('13.7900');
    // And a first half of it: 13.7931 × 50 / 100 = 6.8966 → 6.90, then 13.79 − 6.90 = 6.89.
    expect(ivaToReclassify({ ivaTotal: '13.7931', documentTotal: '100.00', priorApplied: '0', appliedNow: '50.00' }, 2)).toBe('6.9000');
    expect(ivaToReclassify({ ivaTotal: '13.7931', documentTotal: '100.00', priorApplied: '50.00', appliedNow: '50.00' }, 2)).toBe('6.8900');
  });
});

describe('the shares of an advance, in cents', () => {
  it('a 16 % advance of 100.00 (IVA 13.79): 0.50 takes 13.79 × 0.5 / 100 = 0.0690 → 0.07 and the other 99.50 the rest, 13.72', () => {
    const advance = { total: '100.00', iva: '13.79', plain: '0' };
    const first = takeFromAdvance({ ...advance, consumed: '0', cancelled: '0', applied: '0.50' });
    const rest = takeFromAdvance({ ...advance, consumed: '0.50', cancelled: first.iva, applied: '99.50' });
    expect(first).toEqual({ plain: '0.0000', base: '0.4300', iva: '0.0700' });
    expect(rest).toEqual({ plain: '0.0000', base: '85.7800', iva: '13.7200' });
  });

  it('a held cheque\'s release of 160.00 over rows of 386.67, 386.67 and 386.66: 53.33, 53.33 and the rest, 53.34', () => {
    // 160 × 386.67 / 1,160 = 53.3338 → 53.33, twice; 160 − 106.66 = 53.34.
    expect(shareBy(['386.67', '386.67', '386.66'], new Decimal('160'))).toEqual(['53.3300', '53.3300', '53.3400']);
  });

  it('the IEPS a held marker carries is never more than the cents parked: 80.0041 parked gives 80.00', () => {
    expect(heldIepsShare({ parked: '80.0041', marked: '172.80', tax: '172.80' })).toBe('80.0000');
  });
});
