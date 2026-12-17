import { describe, it, expect } from 'vitest';
import {
  mexicanIsrBaseDeductions,
  LOCAL_SALARY_TAX,
  VOLUNTARY_RETIREMENT_CONTRIBUTION,
  type IsrBaseDeductionLine,
} from '../../../src/services/payroll/mx/isr-base-deductions.js';
import { ValidationError } from '../../../src/utils/errors.js';

// Decision review #1509: LISR art. 96 lets only the local salary tax of up to
// 5 % (fourth paragraph, «deberán deducir»: not optional) and the RLISR
// art. 259 contribution (the worker's option) off the ISR base.

/** The settled is_pre_tax of the one line, or the reason it was refused. */
const outcome = (line: IsrBaseDeductionLine): boolean | string => {
  try {
    return mexicanIsrBaseDeductions('E-1', [line])[0].is_pre_tax;
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    const key = (err as ValidationError).messageKey;
    expect(key?.key).toBe('error.VALIDATION_ERROR.payroll.mx_pre_tax_deduction');
    return String(key?.params?.reason);
  }
};

const local = (rate: number | undefined, is_pre_tax?: boolean): IsrBaseDeductionLine => ({
  deduction_type: LOCAL_SALARY_TAX, amount: 100,
  ...(rate === undefined ? {} : { rate }),
  ...(is_pre_tax === undefined ? {} : { is_pre_tax }),
});

describe('which Mexican deductions lower the ISR base (decision review #1509)', () => {
  it('a local salary tax up to 5 %, 5 % itself included, is pre-tax whether is_pre_tax is omitted or true', () => {
    expect(outcome(local(0.03))).toBe(true);
    expect(outcome(local(0.03, true))).toBe(true);
    expect(outcome(local(0.05))).toBe(true);
  });

  it('a local salary tax up to 5 % sent with is_pre_tax=false is refused: art. 96 says «deberán deducir»', () => {
    expect(outcome(local(0.03, false))).toBe('mandatory');
    expect(outcome(local(0.05, false))).toBe('mandatory');
  });

  it('over 5 % it never lowers the base: refused as pre-tax, accepted omitted or false', () => {
    expect(outcome(local(0.0501, true))).toBe('rate');
    expect(outcome(local(0.0501))).toBe(false);
    expect(outcome(local(0.09, false))).toBe(false);
  });

  it('with no rate, a zero or a non-number one, a local salary tax is refused whatever its flag', () => {
    expect(outcome(local(undefined))).toBe('rate');
    expect(outcome(local(undefined, false))).toBe('rate');
    expect(outcome(local(0, true))).toBe('rate');
    expect(outcome(local(Number.NaN))).toBe('rate');
  });

  it('the RLISR art. 259 contribution is the worker\'s option: pre-tax only when it says so', () => {
    const contribution = { deduction_type: VOLUNTARY_RETIREMENT_CONTRIBUTION, amount: 500 };
    expect(outcome({ ...contribution, is_pre_tax: true })).toBe(true);
    expect(outcome(contribution)).toBe(false);
  });

  it('any other type is post-tax when omitted and refused when sent as pre-tax, naming the employee and the type', () => {
    expect(outcome({ deduction_type: 'loan_repayment', amount: 1000 })).toBe(false);
    expect(outcome({ deduction_type: 'loan_repayment', is_pre_tax: null, amount: 1000 })).toBe(false);
    let refusal: unknown;
    try {
      mexicanIsrBaseDeductions('E-1', [{ deduction_type: 'loan_repayment', is_pre_tax: true, amount: 1000 }]);
    } catch (err) {
      refusal = err;
    }
    expect((refusal as ValidationError).messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.payroll.mx_pre_tax_deduction',
      params: { employee: 'E-1', type: 'loan_repayment', reason: 'type' },
    });
  });

  it('an employer contribution is not the worker\'s and is not looked at', () => {
    expect(outcome({ deduction_type: 'savings_fund', is_pre_tax: true, is_employer_contribution: true, amount: 50 })).toBe(true);
    expect(outcome({ ...local(0.03, false), is_employer_contribution: true })).toBe(false);
  });
});
