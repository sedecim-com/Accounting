import { describe, it, expect } from 'vitest';

import { checkOtherIncomeIsTaxed } from '../../../src/services/payroll/mx/other-income-key.js';
import { payrollPerceptionsNode, type StoredPerception } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-1366 (#1778) · KEY 038 IS NEVER EXEMPT, AND A LINE OF 0.00 IS NOT WRITTEN
//
// SAT, filling guide of the payroll receipt (change 7, 29 Dec 2025; read
// 2026-12-24): with 038 the exempt amount is always "0.00". The receipt of a
// rest day worked keyed 038 stated 256.89 exempt. Figures by hand.
// ============================================================

const stored = (earning_type: string, key: string | null, taxable: string, exempt: string): StoredPerception => ({
  earning_type, cfdi_clave_sat: key, description: null, hours: null, days: null, is_taxable_isr: true,
  amount: (Number(taxable) + Number(exempt)).toFixed(2), isr_exempt_amount: exempt, isr_taxable_amount: taxable,
});
const SALARY = stored('salary', null, '6000.00', '0.00');

function refusalOf(run: () => unknown): ValidationError {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    return e as ValidationError;
  }
  throw new Error('nothing was refused');
}

describe('MNE-001-1366 · when the paycheck is calculated', () => {
  it('ACCEPTANCE: 038 with an exempt part is refused, naming the employee, the type and the amount, en then es', () => {
    const err = refusalOf(() => checkOtherIncomeIsTaxed('E-7', [
      { earning_type: 'salary', cfdi_clave_sat: '001', exempt: 0 },
      { earning_type: 'rest_day_worked', cfdi_clave_sat: ' 038 ', exempt: '256.89' },
    ]));
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.other_income_exempt');
    expect(err.message).toMatch(/rest_day_worked of employee E-7 .*256\.89 .*054/);
    expect(err.localized('es')).toMatch(/rest_day_worked del empleado E-7 .*256\.89 .*054/);
  });

  it('038 taxed whole passes, and so does another key with an exempt part', () => {
    expect(() => checkOtherIncomeIsTaxed('E-7', [
      { earning_type: 'bonus', cfdi_clave_sat: '038', exempt: '0.00' },
      { earning_type: 'rest_day_worked', cfdi_clave_sat: '054', exempt: '500.00' },
      { earning_type: 'aguinaldo', exempt: '3519.30' },
    ])).not.toThrow();
  });
});

describe('MNE-001-1366 · when the receipt is written', () => {
  const node = (...rows: StoredPerception[]) => payrollPerceptionsNode('pc-1', 'E-1', rows, []);

  it('a run calculated before the rule is refused at the stamp', () => {
    const err = refusalOf(() => node(SALARY, stored('rest_day_worked', '038', '743.11', '256.89')));
    expect(err.details).toEqual({ refused: ['payroll.cfdi.perception.other_income_exempt'] });
  });

  it('ACCEPTANCE: a line of 0.00 is left out, with or without a key, and the totals stay', () => {
    const xml = node(SALARY, stored('bonus', null, '0.00', '0.00'), stored('rest_day_worked', '054', '500.00', '500.00'));
    expect([...xml.matchAll(/TipoPercepcion="(\d+)"/g)].map((m) => m[1])).toEqual(['001', '054']);
    expect(xml).toContain('TotalSueldos="7000.00" TotalGravado="6500.00" TotalExento="500.00"');
  });

  it('a receipt whose every line is 0.00 is refused', () => {
    const err = refusalOf(() => node(stored('salary', null, '0.00', '0.00')));
    expect(err.details).toEqual({ refused: ['payroll.cfdi.perception.nothing_paid'] });
  });
});
