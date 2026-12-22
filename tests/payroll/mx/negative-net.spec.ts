import { describe, it, expect } from 'vitest';
import { refuseNegativeNet, type TakenFromPay } from '../../../src/services/payroll/mx/negative-net.js';
import { textIn, type ValidationError } from '../../../src/utils/errors.js';

// MNE-001-1221 · the refusal of a Mexican net below zero, by hand: a fortnight
// of 6 000.00 with 475.71 of ISR and 145.38 of IMSS leaves 5 378.91.

const TAXES: TakenFromPay[] = [{ type: 'isr', amount: '475.71' }, { type: 'imss_employee', amount: '145.38' }];

function attempt(income: string, taken: TakenFromPay[]): ValidationError | null {
  try {
    refuseNegativeNet({ employee: 'MX-1', income, taken });
    return null;
  } catch (e) {
    return e as ValidationError;
  }
}

describe('MNE-001-1221 · refuseNegativeNet', () => {
  it('lets a positive net and a net of exactly 0.00 through', () => {
    expect(attempt('6000', TAXES)).toBeNull();
    expect(attempt('6000', [...TAXES, { type: 'loan', amount: '5378.91' }])).toBeNull();
  });

  it('judges the net as it is stored, to the cent: half a cent short is one, less than that is none', () => {
    expect(attempt('6000', [...TAXES, { type: 'loan', amount: '5378.9149' }])).toBeNull();
    expect(attempt('6000', [...TAXES, { type: 'loan', amount: '5378.915' }])?.details?.net).toBe('-0.01');
  });

  it('names every deduction, the largest first and the zeros left out, in both languages', () => {
    const err = attempt('6000', [...TAXES, { type: 'infonavit_credit', amount: 0 }, { type: 'loan', amount: 6000 }]);
    expect(err?.statusCode).toBe(422);
    expect(err?.details).toEqual({
      employee: 'MX-1',
      net: '-621.09',
      deductions: [
        { type: 'loan', amount: '6000.00' }, { type: 'isr', amount: '475.71' }, { type: 'imss_employee', amount: '145.38' },
      ],
    });
    expect(err?.message).toContain("Deductions, the largest first: loan 6000.00, ISR 475.71, IMSS quota of the worker 145.38.");
    expect(textIn(err!.messageKey!, 'es')).toContain('Descuentos, del mayor al menor: loan 6000.00, ISR 475.71, cuota obrera del IMSS 145.38.');
  });

  it('with no deduction at all, says so instead of printing an empty list', () => {
    const err = attempt('-500', [{ type: 'isr', amount: 0 }]);
    expect(err?.message).toContain('it pays -500.00 and it takes no deduction, so its net would be -500.00. A paycheck');
    expect(textIn(err!.messageKey!, 'es')).toContain('no lleva ningún descuento, así que su neto sería -500.00. Un recibo');
  });
});
