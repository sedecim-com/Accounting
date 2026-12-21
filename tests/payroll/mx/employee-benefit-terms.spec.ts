import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import Decimal from 'decimal.js';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
  getPolicyNumber: vi.fn(),
  // The floors of LFT arts. 87 and 80 as legal_parameters holds them for 2026.
  exigirPisoLegal: vi.fn((key: string, value: string) => {
    const floor = key === 'dias_aguinaldo' ? '15' : key === 'prima_vacacional_pct' ? '0.25' : null;
    if (floor !== null && new Decimal(value).lessThan(floor)) {
      return Promise.reject(new Error(`"${key}" vale ${value} y la ley fija un mínimo de ${floor}`));
    }
    return Promise.resolve(value);
  }),
}));
vi.mock('../../../src/services/payroll/mx/separation-isr.js', () => ({
  calculateSeparationIsr: vi.fn((input: { payments: string | null }) => Promise.resolve({ payments: input.payments })),
}));

import { calculateFiniquito } from '../../../src/services/payroll/mx/finiquito-calculator.js';
import {
  parseBenefitTermsInput,
  resolveBenefitTerms,
  type BenefitTermsInForce,
} from '../../../src/services/payroll/mx/employee-benefit-terms.js';
import { diasDeVacacionesPorAnio, LFT_ART_76_SCHEDULE } from '../../../src/services/payroll/mx/finiquito-math.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy, getPolicyNumber } from '../../../src/services/policy/policy-service.js';

// ============================================================
// DECISION REVIEW #1502 (15 Dec 2026): PER-EMPLOYEE BENEFIT TERMS, the
// setting `employee_benefit_terms`.
//
// LFT art. 87: an aguinaldo «equivalente a quince días de salario, por lo
// menos»; art. 80: a premium «no menor de veinticinco por ciento»; art. 25
// fr. IX: the contract carries «otras condiciones de trabajo, tales como días
// de descanso, vacaciones y demás que convengan el trabajador y el patrón».
// The settlement read the aguinaldo days and the premium from the entity's
// panel only, so a worker whose contract grants more was settled on the
// entity's figure.
//
// The issue's case, by hand: the entity answers 15 days; the worker is
// declared with 30 days from 2026-01-01; hired 2026-01-01, daily wage 500.00
// (182 500 / 365), leaves 2026-06-30.
//   · 2026-01-01 to 2026-06-30 inclusive = 31+28+31+30+31+30 = 181 days;
//   · 30 × 181 / 365 = 5 430 / 365 = 14.8767123… days;
//   · × 500 = 7 438.3562 (7 438.36), where develop pays
//     15 × 181 / 365 × 500 = 3 719.1781 (3 719.18).
// ============================================================

const mockQuery = query as unknown as Mock;
const mockGetPolicy = getPolicy as unknown as Mock;
const mockGetPolicyNumber = getPolicyNumber as unknown as Mock;
const PANEL: Record<string, string> = {
  prima_vacacional_pct: '0.25',
  usmo_isr_subsidy: 'gross_of_tariff',
  usmo_days_per_month: '30',
  vacation_days_schedule: 'lft_art_76',
  daily_salary_divisor: '365', // the issue's daily wage of 500.00 is 182 500 / 365
};

const OVERRIDE_30: BenefitTermsInForce = {
  id: 'bt-1',
  employee_id: 'emp1',
  effective_from: '2026-01-01',
  terms: 'employee_override',
  aguinaldo_days: 30,
  vacation_premium_rate: null,
  extra_vacation_days: null,
  source: 'Individual contract, clause 7',
};

let terms: BenefitTermsInForce[];

beforeEach(() => {
  mockQuery.mockReset();
  terms = [];
  mockGetPolicyNumber.mockResolvedValue(15);
  mockGetPolicy.mockImplementation((_ctx: unknown, key: string) =>
    Promise.resolve({ key, value: PANEL[key], defined: false, question: '', rationale: null })
  );
  mockQuery.mockImplementation((sql?: unknown) => {
    const q = typeof sql === 'string' ? sql : '';
    if (q.includes('tax_parameters')) {
      return Promise.resolve({ rows: [{ params: { salario_minimo_general_diario: 315.04 } }] });
    }
    if (q.includes('FROM employee_benefit_terms')) return Promise.resolve({ rows: terms });
    if (q.includes('FROM employees')) {
      return Promise.resolve({
        rows: [{ sbc: null, hire_date: '2026-01-01', annual_salary: '182500', entity_id: 'e1' }],
      });
    }
    if (q.includes('FROM paychecks')) return Promise.resolve({ rows: [{ amount: '0', paychecks: 0 }] });
    return Promise.resolve({ rows: [] });
  });
});

const BODY = {
  employee_id: 'emp1',
  termination_date: '2026-06-30',
  last_paid_through: '2026-06-30',
  termination_reason: 'renuncia' as const,
};
const CTX = { tenantId: 't1', entityId: 'e1' };

describe('Decision review #1502 — the settlement pays on the worker\'s own benefit terms', () => {
  it('the issue case: 30 days declared from 2026-01-01 pay 7 438.36 of proportional aguinaldo, not 3 719.18', async () => {
    terms = [OVERRIDE_30];
    const r = await calculateFiniquito(BODY, CTX);
    expect(r.basis.aguinaldo_days_worked).toBe(181);
    expect(r.aguinaldo_proportional_amount).toBe('7438.3562');
    expect(new Decimal(r.aguinaldo_amount).toFixed(2)).toBe('7438.36');
    expect(r.basis.aguinaldo_days_per_year).toBe(30);
    expect(r.basis.benefit_terms).toEqual({
      terms: 'employee_override',
      id: 'bt-1',
      effective_from: '2026-01-01',
      source: 'Individual contract, clause 7',
      extra_vacation_days: 0,
    });
  });

  it('reads the row in force on the termination date, for that worker, scoped by tenant and entity in the SQL', async () => {
    terms = [OVERRIDE_30];
    await calculateFiniquito(BODY, CTX);
    const call = mockQuery.mock.calls.find(([sql]) => typeof sql === 'string' && sql.includes('FROM employee_benefit_terms'));
    expect(call).toBeDefined();
    const [sql, params] = call as [string, unknown[]];
    expect(sql).toContain('e.tenant_id = $1');
    expect(sql).toContain('bt.entity_id = $2');
    expect(sql).toContain('bt.effective_from <= $3::date');
    expect(sql).toContain('ORDER BY bt.employee_id, bt.effective_from DESC, bt.seq DESC');
    expect(params).toEqual(['t1', 'e1', '2026-06-30', ['emp1']]);
  });

  it('with no row, and with inherit_entity, the figures are today\'s: 15 days, 3 719.18', async () => {
    const none = await calculateFiniquito(BODY, CTX);
    expect(none.aguinaldo_proportional_amount).toBe('3719.1781');
    expect(none.basis.benefit_terms).toEqual({
      terms: 'inherit_entity',
      id: null,
      effective_from: null,
      source: null,
      extra_vacation_days: 0,
    });

    terms = [{ ...OVERRIDE_30, id: 'bt-2', terms: 'inherit_entity', aguinaldo_days: null, source: 'Addendum' }];
    const inherit = await calculateFiniquito(BODY, CTX);
    expect(inherit.aguinaldo_proportional_amount).toBe('3719.1781');
    expect(inherit.total).toBe(none.total);
    expect(inherit.basis.aguinaldo_days_per_year).toBe(15);
    expect(inherit.basis.benefit_terms.terms).toBe('inherit_entity');
  });

  it('an override below 15 days is refused by the floor check, and no settlement is returned', async () => {
    terms = [{ ...OVERRIDE_30, aguinaldo_days: 10 }];
    await expect(calculateFiniquito(BODY, CTX)).rejects.toThrow(/dias_aguinaldo.*mínimo de 15/);
  });

  it('a premium below 25 % is refused by the floor check too', async () => {
    terms = [{ ...OVERRIDE_30, aguinaldo_days: null, vacation_premium_rate: '0.2000' }];
    await expect(calculateFiniquito(BODY, CTX)).rejects.toThrow(/prima_vacacional_pct.*mínimo de 0.25/);
  });

  it('the premium and the extra vacation days of the override reach the vacation concepts', async () => {
    const base = await calculateFiniquito(BODY, CTX);
    terms = [{ ...OVERRIDE_30, aguinaldo_days: null, vacation_premium_rate: '0.5000', extra_vacation_days: 4 }];
    const r = await calculateFiniquito(BODY, CTX);
    // Year 1: 12 days of LFT art. 76, plus 4 of the contract.
    expect(base.basis.vacation_days_art_76).toBe(12);
    expect(r.basis.vacation_days_art_76).toBe(16);
    expect(r.basis.prima_vacacional_pct).toBe('0.5000');
    expect(r.aguinaldo_proportional_amount).toBe('3719.1781'); // the entity's 15 days, not given
    // 16 × 181 / 365 = 7.9342 days; the premium at 50 % is twice its days' wage share at 25 %.
    expect(r.vacation_proportional_days).toBe('7.9342');
    expect(new Decimal(r.prima_vacacional_amount).toFixed(2)).toBe(
      new Decimal(r.vacation_proportional_amount).times('0.5').toFixed(2)
    );
  });
});

describe('Decision review #1502 — resolving the terms', () => {
  const ENTITY = { aguinaldo_days: 20, vacation_premium_rate: '0.30', vacation_days_schedule: LFT_ART_76_SCHEDULE };

  it('a figure the override leaves null is the entity\'s', async () => {
    const r = await resolveBenefitTerms(
      ENTITY,
      { ...OVERRIDE_30, aguinaldo_days: null, extra_vacation_days: 2 },
      '2026-06-30'
    );
    expect(r).toMatchObject({ terms: 'employee_override', aguinaldo_days: 20, vacation_premium_rate: '0.30', extra_vacation_days: 2 });
    expect(diasDeVacacionesPorAnio(3, r.vacation_days_schedule)).toBe(18);
    expect(diasDeVacacionesPorAnio(3, ENTITY.vacation_days_schedule)).toBe(16);
  });

  it('extra days go on top of a firm table, past its last row too', () => {
    const table = { kind: 'firm_table' as const, days: [14, 16] };
    expect(diasDeVacacionesPorAnio(2, { ...table, employeeExtraDays: 3 })).toBe(19);
    // Past the table: max(16, art. 76 year 6 = 22) + 3.
    expect(diasDeVacacionesPorAnio(6, { ...table, employeeExtraDays: 3 })).toBe(25);
  });
});

describe('Decision review #1502 — what `employee benefit-terms set` accepts', () => {
  const OK = { terms: 'employee_override', effectiveFrom: '2026-01-01', yearEndBonusDays: '30', source: 'Contract' };
  const refusal = (input: Parameters<typeof parseBenefitTermsInput>[0]): string | undefined => {
    try {
      parseBenefitTermsInput(input);
      return undefined;
    } catch (err) {
      return (err as { messageKey?: { key: string } }).messageKey?.key;
    }
  };
  const key = (k: string) => `error.VALIDATION_ERROR.payroll.benefit_terms.${k}`;

  it('takes an override with its figures, the premium as a fraction', () => {
    expect(parseBenefitTermsInput({ ...OK, vacationPremium: '0.3', extraVacationDays: 2 })).toEqual({
      terms: 'employee_override',
      effective_from: '2026-01-01',
      aguinaldo_days: 30,
      vacation_premium_rate: '0.3000',
      extra_vacation_days: 2,
      source: 'Contract',
    });
  });

  it('refuses by key what it cannot file', () => {
    expect(refusal({ ...OK, terms: 'mine' })).toBe(key('terms_invalid'));
    expect(refusal({ ...OK, effectiveFrom: '01/01/2026' })).toBe(key('date_invalid'));
    expect(refusal({ ...OK, source: '  ' })).toBe(key('source_missing'));
    expect(refusal({ ...OK, yearEndBonusDays: '30.5' })).toBe(key('days_invalid'));
    expect(refusal({ ...OK, vacationPremium: '30' })).toBe(key('premium_invalid'));
    expect(refusal({ terms: 'employee_override', effectiveFrom: '2026-01-01', source: 'x' })).toBe(key('override_needs_a_figure'));
    expect(refusal({ ...OK, terms: 'inherit_entity' })).toBe(key('inherit_takes_no_figure'));
  });
});
