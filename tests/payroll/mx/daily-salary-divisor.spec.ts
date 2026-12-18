import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import Decimal from 'decimal.js';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
  getPolicyNumber: vi.fn(),
  exigirPisoLegal: vi.fn((_k: string, value: string) => Promise.resolve(value)),
}));
vi.mock('../../../src/services/payroll/mx/separation-isr.js', () => ({
  calculateSeparationIsr: vi.fn((input: { payments: string | null }) => Promise.resolve({ payments: input.payments })),
}));

import {
  dailyWageFromAnnualSalary,
  indemnityDailyWage,
  salarioDiarioDesdeSueldoAnual,
} from '../../../src/services/payroll/mx/finiquito-math.js';
import { calcularProvisionMensual } from '../../../src/services/accruals/provisions-math.js';
import { calculateFiniquito } from '../../../src/services/payroll/mx/finiquito-calculator.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy, getPolicyNumber } from '../../../src/services/policy/policy-service.js';
import { AccountingError } from '../../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1509 (15 Dec 2026): THE DAILY WAGE NO LONGER DIVIDES THE
// ANNUAL SALARY BY 365.
//
// LFT art. 89, third paragraph: «Cuando el salario se fije por semana o por
// mes, se dividirá entre siete o entre treinta, según el caso, para determinar
// el salario diario.» Twelve months of thirty days: the panel key
// `daily_salary_divisor` answers 360 by default, or 365.
//
// The issue's case, by hand: annual salary 120 000.00.
//   · ÷ 360 = 333.3333 a day (÷ 365 gave 328.7671);
//   · a whole year of aguinaldo, 15 days: 15 × 333.3333 = 4 999.9995, which is
//     5 000.00 to the cent (÷ 365: 4 931.5065, that is 4 931.51).
// The indemnity base ignores the key: ÷ 12 ÷ 30 = 333.3333, or for a worker
// paid by week ÷ 52 ÷ 7 = 329.6703.
// ============================================================

const ANNUAL = '120000.00';

const cents = (x: string): string => new Decimal(x).toFixed(2);

describe('daily_salary_divisor — the arithmetic', () => {
  it('the annual salary ÷ 360 is 333.3333, and ÷ 365 the old 328.7671', () => {
    expect(dailyWageFromAnnualSalary(ANNUAL, '360')).toBe('333.3333');
    expect(dailyWageFromAnnualSalary(ANNUAL, '365')).toBe('328.7671');
  });

  it('the indemnity base divides by thirty, or by seven by the week, never by the key', () => {
    expect(indemnityDailyWage(ANNUAL, 'quincenal')).toBe('333.3333');
    expect(indemnityDailyWage(ANNUAL, null)).toBe('333.3333');
    expect(indemnityDailyWage(ANNUAL, 'weekly')).toBe('329.6703');
  });

  it('the minimum-wage test is left alone: still ÷ 365, reviewed apart', () => {
    expect(salarioDiarioDesdeSueldoAnual(ANNUAL)).toBe('328.7671');
  });

  it('a whole year of provision accrues 15 days of aguinaldo as 5 000.00', () => {
    const p = calcularProvisionMensual({
      fecha_alta: '2020-01-01',
      periodo: { inicio: '2026-01-01', fin: '2026-12-31' },
      salario_diario: dailyWageFromAnnualSalary(ANNUAL, '360'),
      dias_aguinaldo_por_anio: 15,
      prima_vacacional_pct: '0.25',
    });
    expect(p.aguinaldo).toBe('5000.0000');
  });
});

// ── The settlement reads it from the panel ──

const mockQuery = query as unknown as Mock;
const mockGetPolicy = getPolicy as unknown as Mock;
const mockGetPolicyNumber = getPolicyNumber as unknown as Mock;

function panel(answers: Record<string, string> = {}): void {
  const values: Record<string, string> = {
    prima_vacacional_pct: '0.25',
    usmo_isr_subsidy: 'gross_of_tariff',
    usmo_days_per_month: '30',
    vacation_days_schedule: 'lft_art_76',
    daily_salary_divisor: '360',
    ...answers,
  };
  mockGetPolicy.mockImplementation((_ctx: unknown, key: string) =>
    Promise.resolve({ key, value: values[key], defined: key in answers, question: '', rationale: null })
  );
}

describe('daily_salary_divisor — calculateFiniquito reads it from the panel', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockGetPolicy.mockReset();
    mockGetPolicyNumber.mockReset();
    mockGetPolicyNumber.mockResolvedValue(15);
    mockQuery.mockImplementation((sql?: unknown) => {
      const q = typeof sql === 'string' ? sql : '';
      if (q.includes('tax_parameters')) {
        return Promise.resolve({ rows: [{ params: { salario_minimo_general_diario: 315.04, uma_daily: 117.31 } }] });
      }
      if (q.includes('FROM employees')) {
        return Promise.resolve({
          rows: [{ sbc: null, hire_date: '2020-01-01', annual_salary: ANNUAL, entity_id: 'e1', employee_number: 'A-1', employee_name: 'Ana' }],
        });
      }
      return Promise.resolve({ rows: [] });
    });
  });

  const settle = (reason: 'renuncia' | 'despido' = 'renuncia') =>
    calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-12-31', last_paid_through: '2026-12-31', termination_reason: reason },
      { tenantId: 't1', entityId: 'e1' }
    );

  it('by default the daily wage is 333.3333 and the year\'s aguinaldo 5 000.00', async () => {
    panel();
    const r = await settle();
    expect(r.basis.daily_wage).toBe('333.3333');
    expect(r.basis.daily_salary_divisor).toBe('360');
    expect(r.aguinaldo_days).toBe('15.0000');
    expect(cents(r.aguinaldo_amount)).toBe('5000.00');
  });

  it('answered 365, it is 328.7671 and 4 931.51', async () => {
    panel({ daily_salary_divisor: '365' });
    const r = await settle();
    expect(r.basis.daily_wage).toBe('328.7671');
    expect(cents(r.aguinaldo_amount)).toBe('4931.51');
  });

  it('the seniority premium keeps the ÷ 30 base whatever the key', async () => {
    panel({ daily_salary_divisor: '365' });
    const r = await settle('despido');
    expect(r.basis.indemnity_daily_wage).toBe('333.3333');
    // Under the 2 × 315.04 cap, so the base is the ÷ 30 wage itself: 6 years × 12 days.
    expect(r.seniority_premium_daily_base).toBe('333.3333');
    expect(r.seniority_premium_amount).toBe('23999.9976');
  });

  it('a value it does not know is refused, never read as 360', async () => {
    panel({ daily_salary_divisor: '30' });
    const refused = await settle().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(AccountingError);
    expect((refused as AccountingError).messageKey?.params).toMatchObject({ policy: 'daily_salary_divisor', value: '30' });
  });
});
