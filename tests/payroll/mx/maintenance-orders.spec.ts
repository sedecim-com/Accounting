import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import {
  MAINTENANCE_DEDUCTION_SAT_KEY,
  withholdMaintenance,
  type MaintenanceOrder,
} from '../../../src/services/payroll/mx/maintenance-orders.js';
import type { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-307 · the Mexican maintenance order on the paycheck, by hand.
//
// A fortnight of 6 000.00 with 475.71 of ISR and 145.38 of IMSS withheld:
// 5 378.91 after the taxes withheld by law, and 5 378.91 to pay before the order.
// ============================================================

const order = (amount_type: string, amount_value: string, id = 'o-1', case_number: string | null = '123/2026'): MaintenanceOrder => ({
  id, amount_type, amount_value, case_number,
});
const PAYCHECK = { employee: 'E-307', runType: 'regular', gross: 6000, taxesWithheld: '621.09', available: '5378.91' };

describe('the base is the one the judge wrote, filed with the order', () => {
  it('20 % «previas deducciones de ley»: of the perceptions less the ISR and the IMSS, 5 378.91 → 1 075.78', () => {
    const r = withholdMaintenance([order('percent_disposable', '20.0000')], PAYCHECK);
    expect(r.total.toFixed(2)).toBe('1075.78');
    expect(r.perOrder).toEqual([
      { order_id: 'o-1', case_number: '123/2026', amount_type: 'percent_disposable', amount_value: '20.0000', base: '5378.91', amount: '1075.78' },
    ]);
  });

  it('20 % of the total of perceptions: 6 000.00 → 1 200.00', () => {
    const r = withholdMaintenance([order('percent_gross', '20')], PAYCHECK);
    expect(r.perOrder[0]).toMatchObject({ base: '6000.00', amount: '1200.00' });
  });

  it('a fixed amount is the amount, in the regular run, and nothing in a bonus run of the same period', () => {
    expect(withholdMaintenance([order('fixed', '2500')], PAYCHECK).total.toFixed(2)).toBe('2500.00');
    const bonus = withholdMaintenance([order('fixed', '2500'), order('percent_gross', '30', 'o-2')], { ...PAYCHECK, runType: 'bonus' });
    expect(bonus.perOrder.map((o) => [o.order_id, o.amount])).toEqual([['o-2', '1800.00']]);
  });

  it('half a cent rounds up: 12.5 % of 100.04 is 12.505 → 12.51', () => {
    const r = withholdMaintenance([order('percent_gross', '12.5')], { ...PAYCHECK, gross: '100.04', available: '100.04' });
    expect(r.total.toFixed(2)).toBe('12.51');
  });
});

describe('the deduction line the CFDI declares', () => {
  it('is post-tax, keyed 007 with the catalogue description, and points at its order', () => {
    const r = withholdMaintenance([order('percent_disposable', '20'), order('fixed', '100', 'o-2', null)], PAYCHECK);
    expect(MAINTENANCE_DEDUCTION_SAT_KEY).toBe('007');
    expect(r.lines).toEqual([
      { deduction_type: 'pension_alimenticia', is_pre_tax: false, amount: 1075.78, garnishment_id: 'o-1', cfdi_clave_sat: '007', description: 'Pensión alimenticia' },
      { deduction_type: 'pension_alimenticia', is_pre_tax: false, amount: 100, garnishment_id: 'o-2', cfdi_clave_sat: '007', description: 'Pensión alimenticia' },
    ]);
    expect(r.total.toFixed(2)).toBe('1175.78');
  });

  it('no order, no line and nothing withheld', () => {
    const r = withholdMaintenance([], PAYCHECK);
    expect({ total: r.total.toFixed(2), lines: r.lines, perOrder: r.perOrder }).toEqual({ total: '0.00', lines: [], perOrder: [] });
  });
});

describe('more than the paycheck has is refused, never trimmed', () => {
  it('a fixed 6 000.00 against 5 378.91 names the worker, both figures and the order', () => {
    let err: ValidationError | null = null;
    try {
      withholdMaintenance([order('fixed', '6000')], PAYCHECK);
    } catch (e) {
      err = e as ValidationError;
    }
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.maintenance_above_net');
    expect(err?.message).toContain('E-307');
    expect(err?.message).toContain('6000.00');
    expect(err?.message).toContain('5378.91');
    expect(err?.message).toContain('o-1 (123/2026)');
    expect(err?.localized('es')).toContain('pensión alimenticia');
    expect(err?.message).toContain('Check the amount filed against the order of the court');
  });

  // MNE-001-1437: with nothing earned the order is not what is wrong.
  it('a fixed order against a period with no wages says to leave the worker out, not to touch the order', () => {
    let err: ValidationError | null = null;
    try {
      withholdMaintenance([order('fixed', '1500')], { ...PAYCHECK, gross: 0, taxesWithheld: 0, available: 0 });
    } catch (e) {
      err = e as ValidationError;
    }
    expect(err?.message).toMatch(/Leave the worker out of the run's file/);
    expect(err?.message).not.toMatch(/archive the order/);
    expect(err?.localized('es')).toMatch(/Déjalo fuera del archivo de la corrida/);
    expect(err?.localized('es')).not.toMatch(/archiva la orden/);
  });

  it('exactly what there is is withheld, to a net of zero: the minimum wage is no floor for it (LFT art. 97 fr. I)', () => {
    expect(withholdMaintenance([order('fixed', '5378.91')], PAYCHECK).total.toFixed(2)).toBe('5378.91');
  });

  it('an amount type no basis computes is refused, not read as zero', () => {
    expect(() => withholdMaintenance([order('percent_net', '20')], PAYCHECK)).toThrow(/which no basis computes/);
  });
});
