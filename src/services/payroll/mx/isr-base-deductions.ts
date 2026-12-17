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
// `rate`, as a fraction, so the 5 % is checked rather than assumed. The two
// differ in who chooses:
//
//   · the local tax is not optional: art. 96 says the withholder must deduct it. Up
//     to 5 % it lowers the base whether `is_pre_tax` is omitted or true, and
//     an explicit false is refused; over 5 % it never lowers the base, so
//     true is refused; with no rate it is refused, since nothing tells which;
//   · the RLISR art. 259 contribution is the worker's option (fr. I, a written
//     notice): it lowers the base only when `is_pre_tax` is true.
//
// Every other Mexican deduction sent with `is_pre_tax` true used to leave the
// base (a loan lowered the ISR of the fortnight); it is refused now, naming
// the article, before any paycheck is written. Omitted, `is_pre_tax` is false.
// ============================================================

/** The local salary tax of LISR art. 96, fourth paragraph. Persisted as `deduction_type`: never rename it. */
export const LOCAL_SALARY_TAX = 'local_salary_tax';
/** The voluntary retirement contribution of RLISR art. 259. Persisted as `deduction_type`: never rename it. */
export const VOLUNTARY_RETIREMENT_CONTRIBUTION = 'voluntary_retirement_contribution';

/** The 5 % ceiling of the local salary tax rate (LISR art. 96, fourth paragraph). */
const LOCAL_SALARY_TAX_MAX_RATE = new Decimal('0.05');

/** A deduction line as it was sent: `is_pre_tax` may be omitted, and `rate` is read only on the local salary tax. */
export interface IsrBaseDeductionLine {
  deduction_type: string;
  is_pre_tax?: boolean | null;
  is_employer_contribution?: boolean;
  amount: number;
  rate?: number;
}

/**
 * Why a line was refused: `type`, pre-tax but neither of the two types;
 * `rate`, a local tax with no rate, or over 5 % and sent as pre-tax;
 * `mandatory`, a local tax up to 5 % sent with is_pre_tax=false.
 */
type Refusal = 'type' | 'rate' | 'mandatory';

/** Whether the line comes off the ISR base, or why it is refused. */
function treatmentOf(d: IsrBaseDeductionLine): { preTax: boolean } | { refusal: Refusal } {
  const omitted = d.is_pre_tax === undefined || d.is_pre_tax === null;
  const said = Boolean(d.is_pre_tax);
  if (d.deduction_type === LOCAL_SALARY_TAX) {
    const rate = d.rate;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return { refusal: 'rate' };
    const deductible = new Decimal(rate).lte(LOCAL_SALARY_TAX_MAX_RATE);
    if (deductible) return omitted || said ? { preTax: true } : { refusal: 'mandatory' };
    return said ? { refusal: 'rate' } : { preTax: false };
  }
  if (d.deduction_type === VOLUNTARY_RETIREMENT_CONTRIBUTION) return { preTax: said };
  return said ? { refusal: 'type' } : { preTax: false };
}

/**
 * The worker's Mexican deductions with `is_pre_tax` settled as LISR art. 96
 * and RLISR art. 259 allow, or a refusal by key for the first one they do
 * not. What comes back pre-tax is what the paycheck subtracts from the ISR
 * base. An employer contribution is not the worker's and is not looked at.
 */
export function mexicanIsrBaseDeductions<T extends IsrBaseDeductionLine>(
  employee: string,
  deductions: readonly T[]
): Array<T & { is_pre_tax: boolean }> {
  return deductions.map((d) => {
    if (d.is_employer_contribution) return { ...d, is_pre_tax: Boolean(d.is_pre_tax) };
    const treatment = treatmentOf(d);
    if ('preTax' in treatment) return { ...d, is_pre_tax: treatment.preTax };
    const reason = treatment.refusal;
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.mx_pre_tax_deduction',
        params: { employee, type: d.deduction_type, reason },
      },
      'employee_inputs',
      { employee, deduction_type: d.deduction_type, reason }
    );
  });
}
