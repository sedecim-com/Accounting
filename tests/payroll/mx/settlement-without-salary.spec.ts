import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
  getPolicyNumber: vi.fn(),
  exigirPisoLegal: vi.fn((_k: string, value: string) => Promise.resolve(value)),
}));
vi.mock('../../../src/services/payroll/mx/separation-isr.js', () => ({
  calculateSeparationIsr: vi.fn((input: { payments: string | null }) => Promise.resolve({ payments: input.payments })),
}));

import { calculateFiniquito } from '../../../src/services/payroll/mx/finiquito-calculator.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy, getPolicyNumber } from '../../../src/services/policy/policy-service.js';
import { ValidationError, type AppError } from '../../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1502 (15 Dec 2026): THE SETTLEMENT NEVER COMPUTES ON A
// DAILY WAGE OF ZERO.
//
// LFT art. 89 par. 1: the base of the indemnities is «el salario
// correspondiente al día en que nazca el derecho»; LFT art. 33: a waiver of
// earned wages and indemnities is void. With no `annual_salary` and no `sbc`
// the shell used a daily wage of '0.0000' and answered a settlement of 0.00,
// and `if (e.annual_salary)` let a captured '0.00' through the same way. The
// monthly accrual refuses the same worker (provisions-run.ts).
//
// The SBC fallback stays, as a NAMED estimate: the SBC is capped at 25 UMA
// (LSS art. 28), so an SBC at the ceiling hides the real wage and is refused.
// The 2026 UMA from 1 February is 117.31: the ceiling is 25 × 117.31 = 2 932.75.
// ============================================================

const mockQuery = query as unknown as Mock;
const mockGetPolicy = getPolicy as unknown as Mock;
const mockGetPolicyNumber = getPolicyNumber as unknown as Mock;

const PANEL: Record<string, string> = {
  prima_vacacional_pct: '0.25',
  usmo_isr_subsidy: 'gross_of_tariff',
  usmo_days_per_month: '30',
  vacation_days_schedule: 'lft_art_76', // decision review #1509
  daily_salary_divisor: '365', // decision review #1509: these figures were built on ÷ 365
};

const WORKER = {
  employee_number: 'E-1502',
  employee_name: 'Ada Lovelace',
  hire_date: '2024-03-01',
  entity_id: 'e1',
};

function employeeRow(row: { annual_salary: string | null; sbc: string | null }): void {
  mockQuery.mockImplementation((sql?: unknown) => {
    const q = typeof sql === 'string' ? sql : '';
    if (q.includes('tax_parameters')) {
      return Promise.resolve({ rows: [{ params: { salario_minimo_general_diario: 315.04, uma_daily: 117.31 } }] });
    }
    if (q.includes('FROM employees')) return Promise.resolve({ rows: [{ ...WORKER, ...row }] });
    return Promise.resolve({ rows: [] });
  });
}

const BODY = {
  employee_id: 'emp1',
  termination_date: '2026-09-15',
  last_paid_through: '2026-09-15',
  termination_reason: 'renuncia' as const,
};
const CTX = { tenantId: 't1', entityId: 'e1' };

async function refusal(): Promise<AppError> {
  const err = await calculateFiniquito(BODY, CTX).then(
    () => undefined,
    (e: unknown) => e
  );
  expect(err, 'the settlement answered instead of refusing').toBeInstanceOf(ValidationError);
  return err as AppError;
}

describe('Decision review #1502 — no settlement on a daily wage of zero (LFT arts. 89 and 33)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockGetPolicyNumber.mockResolvedValue(15);
    mockGetPolicy.mockImplementation((_ctx: unknown, key: string) =>
      Promise.resolve({ key, value: PANEL[key], defined: false, question: '', rationale: null })
    );
  });

  it('refuses an employee with no annual_salary and no sbc, naming the employee and annual_salary', async () => {
    employeeRow({ annual_salary: null, sbc: null });
    const err = await refusal();
    expect(err.field).toBe('annual_salary');
    expect(err.messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.payroll.settlement_salary_missing',
      params: { employee: 'Ada Lovelace', number: 'E-1502' },
    });
    expect(err.localized('en')).toMatch(/Ada Lovelace \(E-1502\).*annual_salary/);
    expect(err.localized('es')).toMatch(/Ada Lovelace \(E-1502\).*annual_salary/);
  });

  it('refuses an annual_salary of 0.00 even with an SBC captured: a zero wage is not a wage', async () => {
    employeeRow({ annual_salary: '0.00', sbc: '528.7671' });
    const err = await refusal();
    expect(err.field).toBe('annual_salary');
    expect(err.messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.payroll.settlement_salary_zero',
      params: { employee: 'Ada Lovelace', number: 'E-1502', value: '0.00' },
    });
    expect(err.localized('en')).toMatch(/Ada Lovelace \(E-1502\).*annual_salary.*0\.00/);
    expect(err.localized('es')).toMatch(/Ada Lovelace \(E-1502\).*annual_salary.*0\.00/);
  });

  it('refuses a negative annual_salary the same way', async () => {
    employeeRow({ annual_salary: '-182500.00', sbc: null });
    const err = await refusal();
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.settlement_salary_zero');
  });

  it('refuses an SBC of zero with no annual_salary: there is nothing to estimate from', async () => {
    employeeRow({ annual_salary: null, sbc: '0.0000' });
    const err = await refusal();
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.settlement_salary_missing');
  });

  it('keeps the SBC fallback as a named estimate in the basis', async () => {
    // 528.7671 / ((365 + 15 + 16 × 0.25) / 365) = 502.6... → the third
    // service year has 16 days (art. 76); the figure itself is the fallback's
    // own spec (finiquito.spec.ts). What this case asserts is the label.
    employeeRow({ annual_salary: null, sbc: '528.7671' });
    const r = await calculateFiniquito(BODY, CTX);
    expect(r.basis.daily_wage_source).toBe('sbc_desintegrado');
    expect(r.basis.daily_wage_estimate).toBe(true);
    expect(Number(r.total)).toBeGreaterThan(0);
  });

  it('says the contracted wage is not an estimate', async () => {
    employeeRow({ annual_salary: '182500.00', sbc: null });
    const r = await calculateFiniquito(BODY, CTX);
    expect(r.basis.daily_wage_source).toBe('annual_salary');
    expect(r.basis.daily_wage_estimate).toBe(false);
  });

  it('refuses the SBC fallback when the SBC is the LSS art. 28 ceiling at the date (25 × 117.31 = 2 932.75)', async () => {
    employeeRow({ annual_salary: null, sbc: '2932.7500' });
    const err = await refusal();
    expect(err.field).toBe('annual_salary');
    expect(err.messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.payroll.settlement_sbc_at_ceiling',
      params: { employee: 'Ada Lovelace', number: 'E-1502', sbc: '2932.75', ceiling: '2932.75', date: '2026-09-15' },
    });
    expect(err.localized('en')).toMatch(/Ada Lovelace \(E-1502\).*2932\.75.*annual_salary/);
    expect(err.localized('es')).toMatch(/Ada Lovelace \(E-1502\).*2932\.75.*annual_salary/);
  });

  it('accepts an SBC one cent under the ceiling, as an estimate', async () => {
    employeeRow({ annual_salary: null, sbc: '2932.7400' });
    const r = await calculateFiniquito(BODY, CTX);
    expect(r.basis.daily_wage_estimate).toBe(true);
  });
});
