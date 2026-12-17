import { describe, it, expect } from 'vitest';
import {
  checkMexicanIsrBaseDeductions,
  LOCAL_SALARY_TAX,
  VOLUNTARY_RETIREMENT_CONTRIBUTION,
  type IsrBaseDeductionLine,
} from '../../../src/services/payroll/mx/isr-base-deductions.js';
import { ValidationError } from '../../../src/utils/errors.js';

// Decision review #1509: LISR art. 96 lets only the local salary tax of up to
// 5 % (fourth paragraph) and the RLISR art. 259 contribution off the ISR base.

const refusalOf = (lines: IsrBaseDeductionLine[]): unknown => {
  try {
    checkMexicanIsrBaseDeductions('E-1', lines);
    return null;
  } catch (err) {
    return err;
  }
};

const reasonOf = (lines: IsrBaseDeductionLine[]): string | null => {
  const err = refusalOf(lines);
  if (err === null) return null;
  expect(err).toBeInstanceOf(ValidationError);
  const key = (err as ValidationError).messageKey;
  expect(key?.key).toBe('error.VALIDATION_ERROR.payroll.mx_pre_tax_deduction');
  return String(key?.params?.reason);
};

const local = (rate: number | undefined): IsrBaseDeductionLine =>
  ({ deduction_type: LOCAL_SALARY_TAX, is_pre_tax: true, amount: 100, ...(rate === undefined ? {} : { rate }) });

describe('which Mexican deductions may lower the ISR base (decision review #1509)', () => {
  it('a local salary tax up to 5 % passes, 5 % itself included', () => {
    expect(reasonOf([local(0.03)])).toBeNull();
    expect(reasonOf([local(0.05)])).toBeNull();
  });

  it('a local salary tax over 5 %, at zero or with no rate is refused for its rate', () => {
    expect(reasonOf([local(0.0501)])).toBe('rate');
    expect(reasonOf([local(0)])).toBe('rate');
    expect(reasonOf([local(undefined)])).toBe('rate');
    expect(reasonOf([local(Number.NaN)])).toBe('rate');
  });

  it('the RLISR art. 259 contribution passes', () => {
    expect(reasonOf([{ deduction_type: VOLUNTARY_RETIREMENT_CONTRIBUTION, is_pre_tax: true, amount: 500 }])).toBeNull();
  });

  it('any other type sent as pre-tax is refused for its type, naming the employee and the type', () => {
    const err = refusalOf([{ deduction_type: 'loan_repayment', is_pre_tax: true, amount: 1000 }]);
    expect((err as ValidationError).messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.payroll.mx_pre_tax_deduction',
      params: { employee: 'E-1', type: 'loan_repayment', reason: 'type' },
    });
  });

  it('a line that is not pre-tax, or is the employer\'s, is not looked at', () => {
    expect(reasonOf([{ deduction_type: 'loan_repayment', is_pre_tax: false, amount: 1000 }])).toBeNull();
    expect(reasonOf([{ deduction_type: 'savings_fund', is_pre_tax: true, is_employer_contribution: true, amount: 50 }])).toBeNull();
    expect(reasonOf([{ ...local(0.09), is_pre_tax: false }])).toBeNull();
  });
});
