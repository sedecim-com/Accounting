import { describe, it, expect } from 'vitest';
import { inLedgerFrame } from '../../../src/services/banking/statement-sign.js';
import { enMarcoDelMayor } from '../../../src/services/banking/reconciliation-service.js';

// MNE-001-1177: the one rule for the sign of a statement amount, shared by the
// reconciliation's balance, the matcher and the CLI's match gates.
describe('inLedgerFrame', () => {
  it('negates a credit-card amount: the statement is stored debt positive', () => {
    expect(inLedgerFrame('credit-card', '1160.00').toFixed(2)).toBe('-1160.00');
    expect(inLedgerFrame('credit-card', '-250.00').toFixed(2)).toBe('250.00');
  });

  it.each(['checking', 'savings', 'petty-cash', 'escrow', undefined, null])(
    'leaves a %s amount as it is',
    (type) => {
      expect(inLedgerFrame(type, '1160.00').toFixed(2)).toBe('1160.00');
      expect(inLedgerFrame(type, '-1160.00').toFixed(2)).toBe('-1160.00');
    }
  );

  it('is the rule enMarcoDelMayor applies to the balance', () => {
    expect(enMarcoDelMayor('credit-card', '492.50')).toBe(inLedgerFrame('credit-card', '492.50').toFixed(2));
    expect(enMarcoDelMayor('checking', '492.50')).toBe(inLedgerFrame('checking', '492.50').toFixed(2));
  });
});
