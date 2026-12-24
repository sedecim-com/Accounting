import Decimal from 'decimal.js';
import { ValidationError } from '../../../utils/errors.js';

/**
 * The perception key of other wage income: its exempt amount is always 0.00
 * (MNE-001-1366). The SAT's filling guide of the payroll receipt says so since
 * its change 7, of 29 Dec 2025; src/ai/docs/payroll.md quotes it.
 */
export const OTHER_INCOME_KEY = '038';

/**
 * CONTRACT: a line keyed 038 has no exempt part, checked when the paycheck is
 * CALCULATED: an approved run is not calculated again, so a key found wrong at
 * the stamp has no way back. The stamp checks it too, for runs calculated before.
 */
export function checkOtherIncomeIsTaxed(
  employee: string,
  lines: readonly { earning_type: string; cfdi_clave_sat?: string | null; exempt: Decimal.Value }[]
): void {
  for (const line of lines) {
    const exempt = new Decimal(line.exempt).toFixed(2);
    if ((line.cfdi_clave_sat ?? '').trim() !== OTHER_INCOME_KEY || exempt === '0.00') continue;
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.payroll.other_income_exempt', params: { employee, type: line.earning_type, exempt } },
      'cfdi_clave_sat'
    );
  }
}
