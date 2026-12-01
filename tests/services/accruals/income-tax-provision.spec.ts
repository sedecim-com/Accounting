import { describe, expect, it } from 'vitest';
import { currentIncomeTax, incomeTaxAdjustment } from '../../../src/services/accruals/income-tax-provision.js';
import {
  INCOME_TAX_DRAFT_PRODUCER,
  incomeTaxProvisionReference,
  yearOfIncomeTaxDraft,
} from '../../../src/services/accruals/income-tax-provision-link.js';

// MNE-001-300 (#111), part 1 · the arithmetic of the year's current income tax.
// Hand figures of the plan: a fiscal result of 710,000.00 at 30 % (LISR art. 9)
// causes 213,000.00; less 150,000.00 already charged in the year the close
// books 63,000.00; less 230,000.00 it takes 17,000.00 back.

describe('the current income tax of the year', () => {
  it('is the fiscal result at the rate, to the cent half up', () => {
    expect(currentIncomeTax('710000.0000', '0.3000').toFixed(2)).toBe('213000.00');
    // 710,000.55 × 0.30 = 213,000.165
    expect(currentIncomeTax('710000.5500', '0.3000').toFixed(2)).toBe('213000.17');
    expect(currentIncomeTax('0.0000', '0.3000').toFixed(2)).toBe('0.00');
  });

  it('the close books what the year has not charged yet, and takes back an excess', () => {
    expect(incomeTaxAdjustment('213000.00', '0').toFixed(2)).toBe('213000.00');
    expect(incomeTaxAdjustment('213000.00', '150000.0000').toFixed(2)).toBe('63000.00');
    expect(incomeTaxAdjustment('213000.00', '230000.0000').toFixed(2)).toBe('-17000.00');
    expect(incomeTaxAdjustment('213000.00', '213000.0000').isZero()).toBe(true);
  });
});

describe('which draft is the year-end income tax', () => {
  const draft = (ai_model: string, reference?: string) => ({ ai_model, payload: { reference } });

  it('the producer and the reference must both say so', () => {
    expect(yearOfIncomeTaxDraft(draft(INCOME_TAX_DRAFT_PRODUCER, incomeTaxProvisionReference(2026)))).toBe(2026);
    expect(yearOfIncomeTaxDraft(draft('some-model', incomeTaxProvisionReference(2026)))).toBeNull();
    expect(yearOfIncomeTaxDraft(draft(INCOME_TAX_DRAFT_PRODUCER, 'income-tax-provision:26'))).toBeNull();
    expect(yearOfIncomeTaxDraft(draft(INCOME_TAX_DRAFT_PRODUCER))).toBeNull();
  });
});
