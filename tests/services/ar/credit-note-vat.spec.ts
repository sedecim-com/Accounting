import { describe, it, expect } from 'vitest';
import { proportionalNoteVat, vatOffProportion } from '../../../src/services/ar/credit-note-vat.js';

// #1513 · LIVA art. 7o.: a credit note gives back the VAT of the price it lowers, read off its invoice.
describe('proportionalNoteVat', () => {
  const invoice = { subtotal: '1000.00', taxAmount: '160.00' };

  it('a note of 500.00 on 1,000.00 + 160.00 carries 80.00, by its subtotal or by its total of 580.00', () => {
    expect(proportionalNoteVat({ subtotal: '500' }, invoice).toFixed(2)).toBe('80.00');
    expect(proportionalNoteVat({ total: '580' }, invoice).toFixed(2)).toBe('80.00');
  });

  it('a mixed invoice (1,000.00 at 16 % + 500.00 at 0 %) lowers each rate in the note\'s share: 300.00 carries 32.00', () => {
    expect(proportionalNoteVat({ subtotal: '300' }, { subtotal: '1500.00', taxAmount: '160.00' }).toFixed(2)).toBe('32.00');
  });

  it('an invoice with no VAT, or no subtotal, gives none back', () => {
    expect(proportionalNoteVat({ subtotal: '300' }, { subtotal: '1000.00', taxAmount: '0' }).toFixed(2)).toBe('0.00');
    expect(proportionalNoteVat({ subtotal: '300' }, { subtotal: '0', taxAmount: '0' }).toFixed(2)).toBe('0.00');
  });
});

describe('vatOffProportion', () => {
  it('a cent off is kept, more than a cent off is refused', () => {
    expect(vatOffProportion('80.01', '80')).toBe(false);
    expect(vatOffProportion('79.99', '80')).toBe(false);
    expect(vatOffProportion('80.02', '80')).toBe(true);
    expect(vatOffProportion('0', '80')).toBe(true);
  });
});
