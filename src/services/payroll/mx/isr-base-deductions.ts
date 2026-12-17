import Decimal from 'decimal.js';
import { ValidationError } from '../../../utils/errors.js';

// ============================================================
// MX · WHICH DEDUCTIONS COME OFF THE ISR BASE (decision review #1509)
//
// LISR art. 96, second paragraph: the withholding is computed on the whole
// income of the calendar month. Two things come off that whole income, and
// nothing else (the text, quoted, is in src/ai/docs/payroll.md):
//
//   · the local salary tax the employer withheld in the month, fourth
//     paragraph, provided its rate does not exceed 5 %;
//   · the worker's voluntary retirement contribution, RLISR art. 259, which
//     the worker may deduct from the income that is the base of the art. 96
//     withholding.
//
// A deduction is typed by its `deduction_type`, the code the paycheck already
// stores (and writes as the key of its CFDI line). The local tax also states its
// `rate`, as a fraction, so the 5 % is checked rather than assumed. Every other
// Mexican deduction sent with `is_pre_tax` true used to leave the base (a loan
// lowered the ISR of the fortnight); it is refused now, naming the article,
// before any paycheck is written. Omitted, `is_pre_tax` is false.
// ============================================================

/** The local salary tax of LISR art. 96, fourth paragraph. Persisted as `deduction_type`: never rename it. */
export const LOCAL_SALARY_TAX = 'local_salary_tax';
/** The voluntary retirement contribution of RLISR art. 259. Persisted as `deduction_type`: never rename it. */
export const VOLUNTARY_RETIREMENT_CONTRIBUTION = 'voluntary_retirement_contribution';

/** The 5 % ceiling of the local salary tax rate (LISR art. 96, fourth paragraph). */
const LOCAL_SALARY_TAX_MAX_RATE = new Decimal('0.05');

/** What a deduction line says about itself; `rate` is read only on the local salary tax. */
export interface IsrBaseDeductionLine {
  deduction_type: string;
  is_pre_tax: boolean;
  is_employer_contribution?: boolean;
  amount: number;
  rate?: number;
}

/** Why a pre-tax line was refused: a type the law does not let off, or a local tax over 5 % (or with no rate). */
type Refusal = 'type' | 'rate';

function refusalOf(d: IsrBaseDeductionLine): Refusal | null {
  if (d.deduction_type === VOLUNTARY_RETIREMENT_CONTRIBUTION) return null;
  if (d.deduction_type !== LOCAL_SALARY_TAX) return 'type';
  const rate = d.rate;
  const withinFivePercent =
    typeof rate === 'number' && Number.isFinite(rate) && rate > 0 && new Decimal(rate).lte(LOCAL_SALARY_TAX_MAX_RATE);
  return withinFivePercent ? null : 'rate';
}

/**
 * Refuses, by key, the first Mexican deduction the worker pays that says
 * `is_pre_tax` and is neither a local salary tax of up to 5 % nor an RLISR
 * art. 259 contribution. What passes is what the paycheck subtracts from the
 * ISR base. An employer contribution is not the worker's and is not looked at.
 */
export function checkMexicanIsrBaseDeductions(employee: string, deductions: readonly IsrBaseDeductionLine[]): void {
  for (const d of deductions) {
    if (!d.is_pre_tax || d.is_employer_contribution) continue;
    const reason = refusalOf(d);
    if (reason === null) continue;
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.mx_pre_tax_deduction',
        params: { employee, type: d.deduction_type, reason },
      },
      'employee_inputs',
      { employee, deduction_type: d.deduction_type, reason }
    );
  }
}
