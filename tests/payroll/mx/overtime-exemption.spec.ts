import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import Decimal from 'decimal.js';

// ============================================================
// OVERTIME IS EXEMPT BY LISR ART. 93 FR. I (#297, MNE-001-110)
//
// Overtime was taxed whole. Fraction I exempts 50 % of the double-paid hours
// within the LFT limit, up to 5 daily UMA per week of service, with the UMA
// of the payment date: 5 × 117.31 = 586.55 a week from February 2026. The
// panel key `overtime_isr_exemption` decides whether the firm applies it, and
// `overtime_exempt_weeks` how a period counts its weeks.
// ============================================================

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import {
  OVERTIME_EXEMPT_CAP_KEY,
  OVERTIME_EXEMPT_SHARE_KEY,
  OVERTIME_POLICY_KEY,
  OVERTIME_WEEKLY_HOURS_KEY,
  OVERTIME_WEEKS_POLICY_KEY,
  isrPartsOf,
} from '../../../src/services/payroll/mx/isr-exemption.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';

const mockQuery = query as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;

interface Law {
  policy?: string;
  weeks?: string;
  /** What other runs of the same pay period already used. */
  used?: { exempt: string; hours: string };
  /** The zone row `minimumWageZoneOf` reads (MNE-001-633); the entity's default when omitted. */
  zone?: { entity_zone: string; entity_declared: boolean; employee_zone: string | null };
  /** The border minimum of the year; `null` = not loaded. */
  border?: string | null;
}

/** The law as migration 164 seeds it; the LFT limit is dated by the reform of DOF 01-05-2026. */
function law({ policy = 'exempt_by_law', weeks = 'calendar_days_over_seven', used, zone, border = '440.87' }: Law = {}): void {
  mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
    key,
    value: key === OVERTIME_POLICY_KEY ? policy : key === OVERTIME_WEEKS_POLICY_KEY ? weeks : null,
  }));
  mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
    if (/FROM legal_parameters/.test(sql)) {
      const key = String(params[1]);
      const onDate = String(params[2]);
      const value =
        key === OVERTIME_EXEMPT_SHARE_KEY ? '0.5000'
        : key === OVERTIME_EXEMPT_CAP_KEY ? '5.0000'
        : key === OVERTIME_WEEKLY_HOURS_KEY ? (onDate >= '2028-01-01' ? '10.0000' : '9.0000')
        : null;
      if (value === null) return { rows: [] };
      return {
        rows: [{
          jurisdiction: 'MX', key, value, unit: 'x', effectiveFrom: '2016-01-28',
          sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf', sourceNote: null,
        }],
      };
    }
    if (/FROM tax_parameters/.test(sql)) {
      const params: Record<string, string> = { uma_daily: '117.31', salario_minimo_general_diario: '315.04' };
      if (border !== null) params.salario_minimo_frontera_diario = border;
      return { rows: [{ params }] };
    }
    if (/FROM paycheck_earnings/.test(sql)) return { rows: [used ?? { exempt: '0', hours: '0' }] };
    if (/FROM legal_entities/.test(sql)) {
      return { rows: [zone ?? { entity_zone: 'general', entity_declared: false, employee_zone: null }] };
    }
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  });
}

const WEEK = { tenantId: 't-1', employeeId: 'e-1', payRunId: 'r-1', payDate: '2026-07-15', entityId: 'n-1', periodDays: 7 };

/** 3 000.00 of overtime in the three weeks that a quincena of July 2026 touches (MNE-001-1318). */
const quincenaOf = (hours: number[]) => hours.map((h, i) => ({
  earning_type: 'overtime', amount: 1000, hours: h, overtime_week: ['2026-06-29', '2026-07-06', '2026-07-13'][i],
}));

beforeEach(() => {
  mockQuery.mockReset();
  mockPolicy.mockReset();
});

describe('isrPartsOf: overtime (LISR art. 93 fr. I)', () => {
  it('ACCEPTANCE (#297): half of the overtime is exempt, and only the other half is taxed', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 8 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('500.00');
    expect(p.taxable.toFixed(2)).toBe('500.00');
    expect(mockPolicy).toHaveBeenCalledWith({ tenantId: 't-1', entityId: 'n-1' }, OVERTIME_POLICY_KEY);
  });

  it('the half is capped at 5 UMA of the payment date per week: 586.55 in a weekly period', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 2000, hours: 9 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('586.55');
    expect(p.taxable.toFixed(2)).toBe('1413.45');
  });

  it('a 15-day period has 15/7 weeks of service: 5 × 117.31 × 15/7 = 1 256.89', async () => {
    law();
    const parts = await isrPartsOf(quincenaOf([9, 9, 1]), { ...WEEK, periodDays: 15 });
    expect(Decimal.sum(...parts.map((p) => p.exempt)).toFixed(2)).toBe('1256.89');
    expect(Decimal.sum(...parts.map((p) => p.taxable)).toFixed(2)).toBe('1743.11');
  });

  it('overtime_exempt_weeks=whole_weeks_of_period counts a quincena as 2 weeks: 1 173.10, and moves no limit of hours (MNE-001-1318)', async () => {
    law({ weeks: 'whole_weeks_of_period' });
    const quincena = { ...WEEK, periodDays: 15 };
    const parts = await isrPartsOf(quincenaOf([9, 9, 1]), quincena);
    expect(Decimal.sum(...parts.map((p) => p.exempt)).toFixed(2)).toBe('1173.10');
    await expect(isrPartsOf(quincenaOf([10, 5, 1]), quincena)).rejects.toThrow(/10 hours of overtime .* is 9 hours a week/);
    expect(mockPolicy).toHaveBeenCalledWith({ tenantId: 't-1', entityId: 'n-1' }, OVERTIME_WEEKS_POLICY_KEY);
  });

  it('an overtime_exempt_weeks answer the reader does not know fails closed as a configuration error', async () => {
    law({ weeks: 'something_else' });
    await expect(
      isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 8 }], WEEK)
    ).rejects.toMatchObject({ code: 'OVERTIME_EXEMPT_WEEKS_UNKNOWN', statusCode: 422 });
  });

  it('two overtime lines of one paycheck share the period cap', async () => {
    law();
    const parts = await isrPartsOf(
      [{ earning_type: 'overtime', amount: 800, hours: 4 }, { earning_type: 'overtime', amount: 800, hours: 4 }],
      WEEK
    );
    expect(parts.map((p) => p.exempt.toFixed(2))).toEqual(['400.00', '186.55']);
    expect(mockPolicy).toHaveBeenCalledTimes(2);
  });

  it('the hours of the lines of one paycheck ADD UP against the limit: two lines of 9 h in a week are refused', async () => {
    law();
    await expect(
      isrPartsOf(
        [{ earning_type: 'overtime', amount: 500, hours: 9 }, { earning_type: 'overtime', amount: 500, hours: 9 }],
        WEEK
      )
    ).rejects.toThrow(/could have 18; the limit of LFT art\. 66 is 9 hours a week/);
  });

  it('what other runs of the same period used comes off the cap and the hours', async () => {
    law({ used: { exempt: '400.00', hours: '5.00' } });
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 4 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('186.55');
    const [sql, params] = mockQuery.mock.calls.find(([s]) => /FROM paycheck_earnings/.test(String(s))) as [string, unknown[]];
    expect(String(sql)).toMatch(/own\.id = \(SELECT pay_period_id FROM pay_runs WHERE id = \$3 AND tenant_id = \$1\)/);
    expect(String(sql)).toMatch(/SUM\(pe\.isr_exempt_amount\) FILTER \(WHERE pr\.pay_period_id = own\.id\)/);
    expect(String(sql)).toMatch(/pr\.id <> \$3/);
    expect(params).toEqual(['t-1', 'e-1', 'r-1', []]);
    await expect(
      isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 5 }], WEEK)
    ).rejects.toThrow(/could have 10;/);
  });

  it('an overtime line without valid hours is refused: it cannot be checked against the LFT limit', async () => {
    law();
    for (const hours of [undefined, null, Number.NaN, -1]) {
      await expect(
        isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: hours as number }], WEEK)
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', field: 'hours' });
    }
  });

  it('triple-paid hours, in an earning of their own, are taxed whole', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'overtime_triple', amount: 900 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('0.00');
    expect(mockPolicy).not.toHaveBeenCalled();
  });

  it('an overtime line beyond the LFT weekly limit fails closed instead of exempting triple pay', async () => {
    law();
    await expect(
      isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 10, overtime_week: '2026-07-06' }], WEEK)
    ).rejects.toThrow(/over the limit: 1; they are paid triple/);
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 900, hours: 9 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('450.00');
  });

  it('the limit is read on the payment date: 10 hours a week are within it in 2028', async () => {
    law();
    const [p] = await isrPartsOf(
      [{ earning_type: 'overtime', amount: 1000, hours: 10 }],
      { ...WEEK, payDate: '2028-03-15' }
    );
    expect(p.exempt.toFixed(2)).toBe('500.00');
  });

  it('overtime_isr_exemption=taxed_in_full taxes it whole, needs no hours and reads no law', async () => {
    law({ policy: 'taxed_in_full' });
    const [p, q] = await isrPartsOf(
      [{ earning_type: 'overtime', amount: 1000, hours: 20 }, { earning_type: 'overtime', amount: 500 }],
      WEEK
    );
    expect(p.exempt.toFixed(2)).toBe('0.00');
    expect(p.taxable.toFixed(2)).toBe('1000.00');
    expect(q.taxable.toFixed(2)).toBe('500.00');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('an overtime_isr_exemption answer the reader does not know fails closed as a configuration error', async () => {
    law({ policy: 'something_else' });
    await expect(
      isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 8 }], WEEK)
    ).rejects.toMatchObject({ code: 'OVERTIME_ISR_EXEMPTION_UNKNOWN', statusCode: 422 });
  });

  it('outside Mexico, overtime keeps the all-or-nothing flag and reads no policy', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 1000 }], null);
    expect(p.taxable.toFixed(2)).toBe('1000.00');
    expect(mockPolicy).not.toHaveBeenCalled();
  });
});

// ============================================================
// THE MINIMUM-WAGE WORKER (#196, MNE-001-633)
//
// The 50 % and the 5-UMA cap are those of «los demás trabajadores» (the
// sentence migration 164 quotes); the worker who earns the minimum wage of
// their zone has the overtime exempt in full (normas/fiscal-mx.md:97,
// docs/historical-documents.md). Earning
// it = annual_salary / 365 at most the daily minimum of the zone on the
// payment date: 315.04 general, 440.87 border in 2026.
// ============================================================

/** A contractual daily wage stored as its annual salary (÷ 365, as the finiquito reads it). */
const paidDaily = (daily: string) => ({ ...WEEK, annualSalary: new Decimal(daily).times(365).toFixed(2) });

describe('isrPartsOf: overtime of a worker who earns the minimum wage of their zone (fr. I, first sentence)', () => {
  it('ACCEPTANCE: at the general minimum the overtime is exempt in full, beyond the 5 UMA cap', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 2000, hours: 9 }], paidDaily('315.04'));
    expect(p.exempt.toFixed(2)).toBe('2000.00');
    expect(p.taxable.toFixed(2)).toBe('0.00');
    const [sql, params] = mockQuery.mock.calls.find(([s]) => /FROM legal_entities/.test(String(s))) as [string, unknown[]];
    expect(String(sql)).toMatch(/le\.tenant_id = \$2/);
    expect(params).toEqual(['n-1', 't-1', 'e-1']);
  });

  it('ACCEPTANCE: at the border minimum, in the border zone, the overtime is exempt in full', async () => {
    law({ zone: { entity_zone: 'general', entity_declared: true, employee_zone: 'northern_border' } });
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 991.96, hours: 9 }], paidDaily('440.87'));
    expect(p.exempt.toFixed(2)).toBe('991.96');
  });

  it('the border minimum in an entity of the general zone is above the minimum: 50 %', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 991.96, hours: 9 }], paidDaily('440.87'));
    expect(p.exempt.toFixed(2)).toBe('495.98');
  });

  it('a declared border entity gives its worker at the border minimum the full exemption', async () => {
    law({ zone: { entity_zone: 'northern_border', entity_declared: true, employee_zone: null } });
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 991.96, hours: 9 }], paidDaily('440.87'));
    expect(p.exempt.toFixed(2)).toBe('991.96');
  });

  it('below the minimum counts as the minimum; one cent above it keeps the 50 %', async () => {
    law();
    const [below] = await isrPartsOf([{ earning_type: 'overtime', amount: 600, hours: 9 }], paidDaily('300.00'));
    expect(below.exempt.toFixed(2)).toBe('600.00');
    const [above] = await isrPartsOf([{ earning_type: 'overtime', amount: 600, hours: 9 }], paidDaily('315.05'));
    expect(above.exempt.toFixed(2)).toBe('300.00');
  });

  it('above every zone\'s minimum, or with no annual salary, the zone is not even read', async () => {
    law();
    await isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 8 }], paidDaily('500.00'));
    await isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 8 }], { ...WEEK, annualSalary: null });
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 1000, hours: 8 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('500.00');
    expect(mockQuery.mock.calls.some(([s]) => /FROM legal_entities/.test(String(s)))).toBe(false);
  });

  it('a border zone whose minimum is not loaded is not read as the general one: 50 %', async () => {
    law({ border: null, zone: { entity_zone: 'northern_border', entity_declared: true, employee_zone: null } });
    // Another payment date: `getTaxParameters` caches the parameters by date.
    const [p] = await isrPartsOf(
      [{ earning_type: 'overtime', amount: 600, hours: 9 }],
      { ...paidDaily('315.04'), payDate: '2026-07-22' }
    );
    expect(p.exempt.toFixed(2)).toBe('300.00');
  });

  it('the LFT limit still binds, and triple-paid hours stay taxed whole', async () => {
    law();
    await expect(
      isrPartsOf([{ earning_type: 'overtime', amount: 800, hours: 10, overtime_week: '2026-07-06' }], paidDaily('315.04'))
    ).rejects.toThrow(/over the limit: 1;/);
    const parts = await isrPartsOf(
      [{ earning_type: 'overtime', amount: 708.84, hours: 9 }, { earning_type: 'overtime_triple', amount: 354.42 }],
      paidDaily('315.04')
    );
    expect(parts.map((q) => q.exempt.toFixed(2))).toEqual(['708.84', '0.00']);
  });

  it('overtime_isr_exemption=taxed_in_full does not reach the minimum-wage worker (MNE-001-1316)', async () => {
    law({ policy: 'taxed_in_full' });
    const [p] = await isrPartsOf([{ earning_type: 'overtime', amount: 708.84, hours: 9 }], paidDaily('315.04'));
    expect(p.exempt.toFixed(2)).toBe('708.84');
    const [other] = await isrPartsOf([{ earning_type: 'overtime', amount: 708.84, hours: 9 }], paidDaily('315.05'));
    expect(other.taxable.toFixed(2)).toBe('708.84');
  });
});

// ============================================================
// THE REST DAY WORKED (MNE-001-937, #1466)
//
// Fr. I exempts «la prestación de servicios que se realice en los días de
// descanso sin disfrutar de otros en sustitución» with the very words of the
// overtime: 50 %, and «sin que esta exención exceda» 5 UMA per week of
// service. One exemption, so one room: the rest day and the overtime share
// the 586.55 of a week in July 2026. It was taxed whole (FIXME(#125)).
// ============================================================

describe('isrPartsOf: the rest day worked with no substitute day (LISR art. 93 fr. I)', () => {
  it('ACCEPTANCE: half of 1 000.00 of rest day worked is exempt, where it was taxed whole', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'rest_day_worked', amount: 1000 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('500.00');
    expect(p.taxable.toFixed(2)).toBe('500.00');
    expect(mockPolicy).toHaveBeenCalledWith({ tenantId: 't-1', entityId: 'n-1' }, OVERTIME_POLICY_KEY);
  });

  it('it shares the 5 UMA of the week with the overtime: 500.00 + 86.55 = 586.55', async () => {
    law();
    const parts = await isrPartsOf(
      [{ earning_type: 'overtime', amount: 1000, hours: 8 }, { earning_type: 'rest_day_worked', amount: 800 }],
      WEEK
    );
    expect(parts.map((p) => p.exempt.toFixed(2))).toEqual(['500.00', '86.55']);
    expect(parts[1].taxable.toFixed(2)).toBe('713.45');
  });

  it('it needs no hours and takes none from the LFT limit of the overtime', async () => {
    law();
    const parts = await isrPartsOf(
      [{ earning_type: 'overtime', amount: 400, hours: 9 }, { earning_type: 'rest_day_worked', amount: 600 }],
      WEEK
    );
    expect(parts.map((p) => p.exempt.toFixed(2))).toEqual(['200.00', '300.00']);
  });

  it('what other runs of the period exempted, overtime or rest day, comes off the same room; only overtime counts hours', async () => {
    law({ used: { exempt: '400.00', hours: '9.00' } });
    const [p] = await isrPartsOf([{ earning_type: 'rest_day_worked', amount: 1000 }], WEEK);
    expect(p.exempt.toFixed(2)).toBe('186.55');
    const [sql] = mockQuery.mock.calls.find(([s]) => /FROM paycheck_earnings/.test(String(s))) as [string, unknown[]];
    expect(String(sql)).toMatch(/pe\.earning_type IN \('overtime', 'rest_day_worked'\)/);
    expect(String(sql)).toMatch(/SUM\(pe\.hours\) FILTER \(WHERE pe\.earning_type = 'overtime'\)/);
  });

  it('overtime_isr_exemption=taxed_in_full taxes it whole and reads no law', async () => {
    law({ policy: 'taxed_in_full' });
    const [p] = await isrPartsOf([{ earning_type: 'rest_day_worked', amount: 1000 }], WEEK);
    expect(p.taxable.toFixed(2)).toBe('1000.00');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('a worker who earns the minimum wage of their zone has it exempt in full (fr. I, first sentence)', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'rest_day_worked', amount: 1260.16 }], paidDaily('315.04'));
    expect(p.exempt.toFixed(2)).toBe('1260.16');
  });

  it('outside Mexico it keeps the all-or-nothing flag', async () => {
    law();
    const [p] = await isrPartsOf([{ earning_type: 'rest_day_worked', amount: 1000 }], null);
    expect(p.taxable.toFixed(2)).toBe('1000.00');
    expect(mockPolicy).not.toHaveBeenCalled();
  });
});
