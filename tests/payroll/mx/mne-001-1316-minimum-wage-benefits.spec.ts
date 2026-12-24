import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import Decimal from 'decimal.js';

// ============================================================
// MNE-001-1316 · LISR art. 93 fr. I: the legal-minimum benefits and the legal
// overtime of a worker who earns the minimum wage are exempt whole.
//
// 2026: minimum wage 315.04 general, 440.87 at the northern border; UMA 117.31.
//   aguinaldo, 15 days (LFT art. 87):  15 × 315.04 = 4,725.60; 30 UMA = 3,519.30
//   vacation premium, 25 % (art. 80) of the days of art. 76, border, third
//     service year completed: 16 × 440.87 × 0.25 = 1,763.48; 15 UMA = 1,759.65
//   Sunday premium, 25 % (art. 71): 78.76; 1 UMA = 117.31
// ============================================================

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import { isrPartsOf, type IsrExemptionContext } from '../../../src/services/payroll/mx/isr-exemption.js';
import { fractionOneDetail, MINIMUM_WAGE_EXCESS_POLICY } from '../../../src/services/payroll/mx/minimum-wage-benefits.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';

const mockQuery = query as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;

const LAW: Record<string, string> = {
  'income_tax.exempt_cap.aguinaldo_uma': '30', 'income_tax.exempt_cap.vacation_premium_uma': '15',
  'income_tax.exempt_cap.ptu_uma': '15', 'income_tax.exempt_cap.sunday_premium_uma_per_sunday': '1',
  'income_tax.exempt_share.overtime': '0.5', 'income_tax.exempt_cap.overtime_uma_per_week': '5',
  'labor.overtime.double_hours_per_week': '9', 'aguinaldo.minimum_days': '15', 'vacation_premium.minimum_rate': '0.25',
};

function law(opts: { excess?: string; overtime?: string; used?: string; fractionOne?: string; zone?: string } = {}): void {
  mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
    key,
    value: key === MINIMUM_WAGE_EXCESS_POLICY ? (opts.excess ?? 'larger_of_the_two')
      : key === 'overtime_isr_exemption' ? (opts.overtime ?? 'exempt_by_law') : 'calendar_days_over_seven',
  }));
  mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
    if (/FROM legal_parameters/.test(sql)) {
      const value = LAW[String(params[1])];
      return { rows: value ? [{ jurisdiction: 'MX', key: params[1], value, unit: 'x', effectiveFrom: '2016-01-28', sourceUrl: '', sourceNote: null }] : [] };
    }
    if (/FROM tax_parameters/.test(sql)) {
      return { rows: [{ params: { uma_daily: '117.31', salario_minimo_general_diario: '315.04', salario_minimo_frontera_diario: '440.87' } }] };
    }
    if (/COUNT\(\*\) AS sundays/.test(sql)) return { rows: [{ sundays: '0' }] };
    if (/FILTER \(WHERE pe\.earning_type = 'overtime'\)/.test(sql)) return { rows: [{ exempt: '0', hours: '0' }] };
    if (/FROM paycheck_earnings/.test(sql)) return { rows: [{ used: opts.used ?? '0', fraction_one: opts.fractionOne ?? '0' }] };
    if (/FROM legal_entities/.test(sql)) return { rows: [{ entity_zone: opts.zone ?? 'general', entity_declared: true, employee_zone: null }] };
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  });
}

const paid = (daily: string, extra: Partial<IsrExemptionContext> = {}): IsrExemptionContext => ({
  tenantId: 't-1', employeeId: 'e-1', payRunId: 'r-1', payDate: '2026-12-15', entityId: 'n-1', periodDays: 15,
  periodStart: '2026-12-01', hireDate: '2020-03-01', annualSalary: new Decimal(daily).times(365).toFixed(2), ...extra,
});
const split = async (type: string, amount: number, ctx: IsrExemptionContext, hours?: number): Promise<string[]> => {
  const [p] = await isrPartsOf([{ earning_type: type, amount, ...(hours === undefined ? {} : { hours }) }], ctx);
  return [p.exempt.toFixed(2), p.taxable.toFixed(2)];
};
const readsTheKey = (): boolean => mockPolicy.mock.calls.some(([, key]) => key === MINIMUM_WAGE_EXCESS_POLICY);

beforeEach(() => {
  mockQuery.mockReset();
  mockPolicy.mockReset();
});

describe('the legal-minimum benefits of a worker who earns the minimum wage', () => {
  it('ACCEPTANCE: the 15-day aguinaldo, 4,725.60, is exempt whole, and the key is not read', async () => {
    law();
    expect(await split('aguinaldo', 4725.6, paid('315.04'))).toEqual(['4725.60', '0.00']);
    expect(readsTheKey()).toBe(false);
  });

  it('one cent above the minimum wage, the same aguinaldo keeps the 30 UMA of everyone else', async () => {
    law();
    expect(await split('aguinaldo', 4725.6, paid('315.05'))).toEqual(['3519.30', '1206.30']);
  });

  it('above the legal minimum the key decides: 40 days, 12,601.60, taxed on 7,876.00 or on 4,356.70', async () => {
    law();
    expect(await split('aguinaldo', 12601.6, paid('315.04'))).toEqual(['4725.60', '7876.00']);
    expect(readsTheKey()).toBe(true);
    law({ excess: 'general_cap_on_the_excess' });
    expect(await split('aguinaldo', 12601.6, paid('315.04'))).toEqual(['8244.90', '4356.70']);
    law({ excess: 'something_else' });
    await expect(split('aguinaldo', 12601.6, paid('315.04'))).rejects.toMatchObject({ code: 'POLICY_VALUE_UNKNOWN' });
  });

  it('who has not completed the year has the proportional minimum (LFT art. 87): hired 1 July, 184 of 365 days', async () => {
    // 15 × 184 / 365 × 315.04 = 2,382.22: below 30 UMA, so by the default the larger one, 3,519.30, is exempt.
    law({ excess: 'general_cap_on_the_excess' });
    expect(await split('aguinaldo', 7000, paid('315.04', { hireDate: '2026-07-01' }))).toEqual(['5901.52', '1098.48']);
    law();
    expect(await split('aguinaldo', 7000, paid('315.04', { hireDate: '2026-07-01' }))).toEqual(['3519.30', '3480.70']);
  });

  it('who left during the year has the minimum up to that day: 30 June, 181 of 365 days', async () => {
    law({ excess: 'general_cap_on_the_excess' });
    // 15 × 181 / 365 × 315.04 = 2,343.38; + 3,519.30 = 5,862.68
    expect(await split('aguinaldo', 7000, paid('315.04', { terminationDate: '2026-06-30', payDate: '2026-07-15' })))
      .toEqual(['5862.68', '1137.32']);
  });

  it('the vacation premium: 25 % of the 16 days of the third year at the border minimum, 1,763.48, exempt whole', async () => {
    law({ zone: 'northern_border' });
    const third = { hireDate: '2023-06-01', payDate: '2026-06-15' };
    expect(await split('prima_vacacional', 1763.48, paid('440.87', third))).toEqual(['1763.48', '0.00']);
    // The same person one year earlier in service: 14 days, 1,543.05, so 15 UMA is the larger.
    expect(await split('prima_vacacional', 1763.48, paid('440.87', { ...third, hireDate: '2024-06-01' }))).toEqual(['1759.65', '3.83']);
  });

  it('the Sunday premium: the key only moves what passes 25 % of the day (LFT art. 71)', async () => {
    law();
    expect(await split('sunday_premium', 78.76, paid('315.04'))).toEqual(['78.76', '0.00']);
    expect(readsTheKey()).toBe(false);
    expect(await split('sunday_premium', 250, paid('315.04'))).toEqual(['117.31', '132.69']);
    law({ excess: 'general_cap_on_the_excess' });
    expect(await split('sunday_premium', 250, paid('315.04'))).toEqual(['196.07', '53.93']);
  });

  it('the PTU is no legal minimum on the wage: it keeps its 15 UMA', async () => {
    law();
    expect(await split('ptu', 5000, paid('315.04'))).toEqual(['1759.65', '3240.35']);
  });
});

describe('the year of a worker whose wage changes', () => {
  it('what fr. I exempted is recorded per benefit, and what fr. XIV exempted is not', async () => {
    law({ excess: 'general_cap_on_the_excess' });
    const earnings = [{ earning_type: 'aguinaldo', amount: 3000 }, { earning_type: 'aguinaldo', amount: 9601.6 }, { earning_type: 'ptu', amount: 100 }];
    const parts = await isrPartsOf(earnings, paid('315.04'));
    expect(parts.map((p) => p.exempt.toFixed(2))).toEqual(['3000.00', '5244.90', '100.00']);
    expect(fractionOneDetail(earnings, parts)).toEqual({ aguinaldo: '4725.60' });
    expect(fractionOneDetail(earnings, await isrPartsOf(earnings, paid('500.00')))).toBeNull();
  });

  it('after a raise, the room of fr. XIV is whole: fr. I did not use it', async () => {
    law({ used: '4725.60', fractionOne: '4725.60' });
    expect(await split('aguinaldo', 5000, paid('500.00'))).toEqual(['3519.30', '1480.70']);
    law({ used: '4725.60' });
    expect(await split('aguinaldo', 5000, paid('500.00'))).toEqual(['0.00', '5000.00']);
  });

  it('at the minimum wage, two payments of the year share one minimum', async () => {
    law({ used: '4000.00', fractionOne: '4000.00' });
    expect(await split('aguinaldo', 1000, paid('315.04'))).toEqual(['725.60', '274.40']);
  });
});

describe('the legal overtime when the firm answers taxed_in_full', () => {
  it('ACCEPTANCE: four double hours, 315.04, of a minimum-wage worker are exempt; everyone else is taxed whole', async () => {
    law({ overtime: 'taxed_in_full' });
    expect(await split('overtime', 315.04, paid('315.04'), 4)).toEqual(['315.04', '0.00']);
    expect(await split('rest_day_worked', 630.08, paid('315.04'))).toEqual(['630.08', '0.00']);
    expect(await split('overtime', 315.04, paid('315.05'), 4)).toEqual(['0.00', '315.04']);
    expect(await split('overtime', 315.04, paid('315.05'))).toEqual(['0.00', '315.04']);
  });

  it('the LFT limit is checked for that worker, so the hours are asked', async () => {
    law({ overtime: 'taxed_in_full' });
    await expect(split('overtime', 315.04, paid('315.04'))).rejects.toThrow(/has no valid hours/);
    await expect(split('overtime', 1800, paid('315.04', { periodDays: 7 }), 10)).rejects.toThrow(/could have 10; the limit of LFT art\. 66 is 9 hours a week/);
  });
});
