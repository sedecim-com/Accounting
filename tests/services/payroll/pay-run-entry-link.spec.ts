import { describe, it, expect } from 'vitest';
import {
  PAYROLL_DRAFT_PRODUCER,
  payRunOfDraft,
  payRunPaymentOfDraft,
  payRunPaymentReference,
  payRunReference,
  referenceKey,
} from '../../../src/services/payroll/common/pay-run-entry-link.js';

const RUN = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d';

describe('payRunOfDraft: which drafts are a pay run entry', () => {
  it('the payroll engine draft with the run reference books that run', () => {
    expect(payRunOfDraft({ ai_model: PAYROLL_DRAFT_PRODUCER, payload: { reference: payRunReference(RUN) } })).toBe(RUN);
  });

  it('the same reference from another producer is not the run entry', () => {
    expect(payRunOfDraft({ ai_model: 'some-model', payload: { reference: payRunReference(RUN) } })).toBeNull();
  });

  it('a payroll draft without a well-formed run reference is not linked', () => {
    expect(payRunOfDraft({ ai_model: PAYROLL_DRAFT_PRODUCER, payload: {} })).toBeNull();
    expect(payRunOfDraft({ ai_model: PAYROLL_DRAFT_PRODUCER, payload: { reference: `pay-run:${RUN} x` } })).toBeNull();
  });

  // MNE-001-1434: a draft kept the id as it was typed.
  it.each([['in capitals', RUN.toUpperCase()], ['without hyphens', RUN.replaceAll('-', '')], ['in braces', `{${RUN}}`]])(
    'the id %s is the same run, answered as the database writes it', (_name, written) => {
      const draft = (reference: string, ai_model = PAYROLL_DRAFT_PRODUCER) => ({ ai_model, payload: { reference } });
      expect(payRunOfDraft(draft(payRunReference(written)))).toBe(RUN);
      expect(payRunPaymentOfDraft(draft(payRunPaymentReference(written)))).toBe(RUN);
      expect(referenceKey(payRunReference(written))).toBe(referenceKey(payRunReference(RUN)));
      // The accrual is not the payment, a producer other than the engine is nobody, and an id with a digit more or less is none.
      expect([payRunOfDraft(draft(payRunPaymentReference(written))), payRunPaymentOfDraft(draft(payRunReference(written)))]).toEqual([null, null]);
      expect([payRunOfDraft(draft(payRunReference(written), 'some-model')), payRunPaymentOfDraft(draft(payRunPaymentReference(written), 'some-model'))]).toEqual([null, null]);
      expect([`${written}0`, written.replace(/^(\{?)./, '$1'), written.replace(/9/, 'x')].map((x) => payRunOfDraft(draft(payRunReference(x))))).toEqual([null, null, null]);
    }
  );
});
