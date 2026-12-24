import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import Decimal from 'decimal.js';

// ============================================================
// MNE-001-1273 (#1769) · THE FIVE READINGS OF A DISABILITY LEAVE
//
// What a leave does to the IMSS quotas (type 04), to the ISR base, to the
// exemption limit and to NumDiasPagados. The sources are quoted in
// src/ai/docs/payroll.md; tests/integration/mne-001-1273-leave-readings.int.spec.ts
// runs the same rules, and the quota sheet, against Postgres.
//
// THE ISR OF A FORTNIGHT, BY HAND. 8 250.00 for 15 days, 550.00 a day; five
// days of leave discounted are 2 750.00 and leave 5 500.00 earned. The figures
// are worked in the integration spec.
//
// THE YEARLY ROOM. 7 annual UMA are 7 × 42 794.64 = 299 562.48. With 260 000.00
// of wages the room is the floor, 42 794.64 (299 562.48 − 260 000.00 is less).
// With 20 000.00 of them discounted the income is 240 000.00 and the room
// 59 562.48.
// ============================================================

vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  return { query, withTransaction: (fn: (tx: unknown) => unknown) => fn({ query, on: vi.fn(), off: vi.fn() }) };
});
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import {
  disabilityLeavesOf,
  isrBaseLessLeave,
  leaveDiscount,
  leaveNotices,
  quotaFreeDates,
  readChildCancerLicenceQuotas,
} from '../../../src/services/payroll/mx/disability-leave.js';
import { payrollPaidDays } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { isrPartsOf } from '../../../src/services/payroll/mx/isr-exemption.js';
import { parseEmployeeInputs, payRunWarningText } from '../../../src/cli/pay-run-command.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { t } from '../../../src/i18n/index.js';
import { ValidationError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;

const PERIOD = { start: '2026-12-01', end: '2026-12-15' };
const FIVE_DAYS = ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08'];
const paid = (more: Record<string, unknown> = {}) => ({
  earning_type: 'social_welfare', amount: 1650, cfdi_clave_sat: '014',
  days: 5, disability_type: '02', disability_from: '2026-12-04', disability_imss_certified: true, ...more,
});
const taken = (more: Record<string, unknown> = {}) => ({
  deduction_type: 'disability_leave', is_pre_tax: false, amount: 2750, cfdi_clave_sat: '006',
  days: 5, disability_type: '02', disability_from: '2026-12-04', disability_imss_certified: true, ...more,
});
const leavesOf = (earnings: unknown[], deductions: unknown[] = []) =>
  disabilityLeavesOf('E-1273', earnings as never, deductions as never, PERIOD);

beforeEach(() => {
  mockQuery.mockReset();
  mockPolicy.mockReset();
});

describe('MNE-001-1273 · the quotas of a type 04 licence are the entity\'s answer', () => {
  const licence = () => leavesOf([paid({ disability_type: '04' })]);
  const ctx = { tenantId: 't', entityId: 'e' };

  it('ACCEPTANCE: by default its certified days leave the quotas; with charge_every_day they stay, and the notice says which', () => {
    expect(quotaFreeDates(licence(), 'as_a_disability_leave')).toEqual(FIVE_DAYS);
    expect(quotaFreeDates(licence(), 'charge_every_day')).toEqual([]);
    const said = (['as_a_disability_leave', 'charge_every_day'] as const).map((quotas) => {
      const notices = leaveNotices('E-1273', licence(), quotas);
      expect(notices).toEqual([{ reason: 'child_care_licence', employee: 'E-1273', from: '2026-12-04', to: '2026-12-08', days: 5, quotas }]);
      const { reason: _reason, ...params } = notices[0];
      return { shown: payRunWarningText(notices[0]), es: t('payrun.calculate.leave_child_care_licence', { ...params }, 'es') };
    });
    expect(said[0].shown).toContain('those days pay only the retirement quota and INFONAVIT');
    expect(said[0].es).toContain('esos días sólo pagan la cuota de retiro y el INFONAVIT');
    expect(said[1].shown).toContain('the IMSS quotas are charged on those days');
    expect(said[1].es).toContain('las cuotas del IMSS se cobran por esos días');
  });

  it('the key is read only for a type 04 the IMSS certified, and an answer it does not know is refused', async () => {
    for (const other of [paid(), paid({ disability_type: '04', disability_imss_certified: false })]) {
      expect(await readChildCancerLicenceQuotas(ctx, leavesOf([other]))).toBeNull();
    }
    expect(mockPolicy).not.toHaveBeenCalled();
    mockPolicy.mockResolvedValueOnce({ value: 'charge_every_day' });
    expect(await readChildCancerLicenceQuotas(ctx, licence())).toBe('charge_every_day');
    expect(mockPolicy).toHaveBeenLastCalledWith(ctx, 'child_cancer_licence_quotas', undefined);
    mockPolicy.mockResolvedValueOnce({ value: 'sometimes' });
    await expect(readChildCancerLicenceQuotas(ctx, licence())).rejects.toThrow(/child_cancer_licence_quotas/);
  });

  it('an uncertified type 04 keeps every day under both answers and gives only its own notice', () => {
    const own = leavesOf([paid({ disability_type: '04', disability_imss_certified: false })]);
    expect(quotaFreeDates(own, 'as_a_disability_leave')).toEqual([]);
    expect(leaveNotices('E-1273', own, null).map((n) => n.reason)).toEqual(['not_certified']);
  });
});

describe('MNE-001-1273 · a discounted leave (006) lowers the income the ISR is computed on', () => {
  it('ACCEPTANCE: 8 250.00 less 2 750.00 is 5 500.00; a leave the employer pays (014) lowers nothing', () => {
    expect(leaveDiscount(leavesOf([], [taken()])).toFixed(2)).toBe('2750.00');
    expect(isrBaseLessLeave(8250, leavesOf([], [taken()]))).toBe(5500);
    expect(isrBaseLessLeave(8250, leavesOf([paid()]))).toBe(8250);
    expect(leaveNotices('E-1273', leavesOf([], [taken()]), null)).toEqual([]);
  });

  it('two leaves add up, the base never goes below zero, and with no leave it comes back as it was', () => {
    const two = leavesOf([], [taken({ amount: 0.1, days: 1 }), taken({ amount: 0.2, days: 1, disability_from: '2026-12-10' })]);
    expect(isrBaseLessLeave(1, two)).toBe(0.7);
    expect(isrBaseLessLeave(2000, leavesOf([], [taken()]))).toBe(0);
    expect(isrBaseLessLeave(-5, [])).toBe(-5);
  });
});

/** The law and the year, as `socialWelfareRoom` reads them. */
function law(year: { income?: string; used?: string; discounted?: string } = {}): void {
  mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
    value: key === 'social_welfare_annual_uma' ? 'smaller_of_both' : 'greater_of_annual_salary_and_year_to_date',
  }));
  mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
    if (/FROM legal_parameters/.test(sql)) {
      const value = String(params[1]) === 'income_tax.social_welfare.income_limit_annual_uma' ? '7.0000' : '1.0000';
      return { rows: [{ jurisdiction: 'MX', key: params[1], value, unit: 'UMA', effectiveFrom: '2016-01-28', sourceUrl: 'dof', sourceNote: null }] };
    }
    if (/FROM tax_parameters/.test(sql)) return { rows: [{ params: { uma_daily: '117.31', uma_annual: '42794.64' } }] };
    if (/AS income/.test(sql)) return { rows: [{ income: '0', used: '0', discounted: '0', ...year }] };
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  });
}
const mx = (more: Record<string, unknown> = {}) => ({
  tenantId: 't', entityId: 'e', employeeId: 'emp', payRunId: 'run', payDate: '2026-12-15', taxYear: 2026,
  periodDays: 15, periodStart: '2026-12-01', annualSalary: null, ...more,
}) as never;
const split = async (earnings: unknown[], more: Record<string, unknown> = {}) =>
  (await isrPartsOf(earnings as never, mx(more))).map((p) => `${p.exempt.toFixed(2)} / ${p.taxable.toFixed(2)}`);

describe('MNE-001-1273 · the yearly limit of social welfare (LISR art. 93)', () => {
  const welfare = (amount: number) => ({ earning_type: 'social_welfare', amount });

  it('wages a leave discounts are not income of the year, on this paycheck and on the others', async () => {
    law();
    const own = [{ earning_type: 'salary', amount: 260000 }, welfare(50000)];
    expect(await split(own)).toEqual(['0.00 / 260000.00', '42794.64 / 7205.36']);
    expect(await split(own, { leaveDiscount: new Decimal(20000) })).toEqual(['0.00 / 260000.00', '50000.00 / 0.00']);
    law({ income: '260000', discounted: '20000' });
    expect(await split([welfare(50000)])).toEqual(['50000.00 / 0.00']);
  });

  it('ACCEPTANCE: an indemnity of 50 000.00, over the room of 42 794.64, is exempt whole and leaves the room whole', async () => {
    law();
    const indemnity = { ...paid({ amount: 50000 }), disability_indemnity_due_by: 'law' };
    expect(await split([indemnity, welfare(45000)], { annualSalary: '600000.00' })).toEqual(['50000.00 / 0.00', '42794.64 / 2205.36']);
    // Without the statement the same line is a subsidy, under the limit as before.
    expect(await split([paid({ amount: 50000 }), welfare(45000)], { annualSalary: '600000.00' }))
      .toEqual(['42794.64 / 7205.36', '0.00 / 45000.00']);
  });
});

describe('MNE-001-1273 · who may state an indemnity', () => {
  const refused = (earnings: unknown[], deductions: unknown[] = []): unknown => {
    try {
      leavesOf(earnings, deductions);
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).localized('es')).not.toBe((e as ValidationError).message);
      return (e as ValidationError).details?.refused;
    }
    return null;
  };

  it('a 014 line of type 01 or 02, due by law, a collective contract or a law-contract', () => {
    for (const disability_type of ['01', '02']) {
      for (const by of ['law', 'collective_contract', 'law_contract']) {
        expect(refused([paid({ disability_type, disability_indemnity_due_by: by })])).toBeNull();
      }
    }
  });

  it('anything else is refused by key', () => {
    expect(refused([paid({ disability_type: '03', disability_indemnity_due_by: 'law' })])).toEqual(['payroll.leave.indemnity']);
    expect(refused([paid({ disability_type: '04', disability_indemnity_due_by: 'law' })])).toEqual(['payroll.leave.indemnity']);
    expect(refused([paid({ disability_indemnity_due_by: 'custom' })])).toEqual(['payroll.leave.indemnity']);
    expect(refused([], [taken({ disability_indemnity_due_by: 'law' })])).toEqual(['payroll.leave.indemnity']);
    expect(refused([{ earning_type: 'salary', amount: 1, disability_indemnity_due_by: 'law' }])).toEqual(['payroll.leave.wrong_line']);
  });

  it('the file of pay-run calculate takes it', () => {
    const file = JSON.stringify([{
      employee_id: '3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17', earnings: [paid({ disability_indemnity_due_by: 'law_contract' })],
    }]);
    expect(parseEmployeeInputs(file, 'f.json')[0].earnings[0]).toMatchObject({ disability_indemnity_due_by: 'law_contract' });
  });
});

describe('MNE-001-1273 · NumDiasPagados', () => {
  const row = (amount: string, days: number) => ({ cfdi_clave_sat: '006', amount, description: null, deduction_type: 'disability_leave', days, disability_type: '02' });
  const days = (received: string, deductions: unknown[], periodDays = 15): number =>
    payrollPaidDays({ paycheckId: 'pc-1', employee: 'E-1273', periodDays, received: new Decimal(received), deductions: deductions as never });

  it('ACCEPTANCE: 10, 15 and 1', () => {
    expect(days('8250.00', [row('2750.00', 5)])).toBe(10);
    expect(days('8250.00', [])).toBe(15);
    // The whole fortnight on leave, and 800.00 of something else still paid.
    expect(days('9050.00', [row('8250.00', 15)])).toBe(1);
    expect(days('8250.00', [row('1100.00', 2), row('550.00', 1)])).toBe(12);
  });

  it('ACCEPTANCE: when the leave takes all that was paid, the receipt is refused by key, with question 3 of the guide', () => {
    let err: unknown;
    try { days('8250.00', [row('8250.00', 15)]); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ValidationError);
    const refusal = err as ValidationError;
    expect(refusal.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_nothing_paid');
    expect(refusal.message).toMatch(/E-1273.*question 3/s);
    expect(refusal.localized('es')).toMatch(/E-1273.*pregunta 3/s);
  });

  it('a loan that takes the net to zero is still a payment: the days are the period\'s', () => {
    expect(days('8250.00', [{ cfdi_clave_sat: '004', amount: '8250.00', description: null, deduction_type: 'loan' }])).toBe(15);
  });
});
