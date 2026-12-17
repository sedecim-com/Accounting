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

import { calcularFiniquito } from '../../../src/services/payroll/mx/finiquito-math.js';
import { calculateFiniquito } from '../../../src/services/payroll/mx/finiquito-calculator.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy, getPolicyNumber } from '../../../src/services/policy/policy-service.js';

// ============================================================
// DECISION REVIEW #1502 (15 Dec 2026): THE SETTLEMENT PAID THE YEAR'S
// PROPORTIONAL AGUINALDO AGAIN WHEN THAT AGUINALDO WAS ALREADY PAID.
//
// LFT art. 87: «Los trabajadores tendrán derecho a un aguinaldo anual que
// deberá pagarse antes del día veinte de diciembre, equivalente a quince días
// de salario, por lo menos», and the proportional part for an incomplete
// year. One aguinaldo a year: what the year already paid comes off.
//
// Every figure by hand. The issue's case: daily wage 500.00, 15 days a year,
// 7 500.00 paid as aguinaldo on 2026-12-15, termination 2026-12-28.
//   · 2026-01-01 to 2026-12-28 inclusive = 362 days of a 365-day year;
//   · 15 × 362 / 365 = 5 430 / 365 = 14.8767123… days → 14.8767;
//   · proportional 14.8767123… × 500 = 7 438.3562 (7 438.36);
//   · already paid 7 500.00 ≥ 7 438.3562 → the concept is 0.00, and the
//     61.64 paid above it is not a negative line (LFT art. 110 fr. I).
// ============================================================

const CASE = {
  fecha_alta: '2023-01-01',
  fecha_baja: '2026-12-28',
  pagado_hasta: '2026-12-28',
  salario_diario: '500',
  dias_aguinaldo_por_anio: 15,
  prima_vacacional_pct: '0.25',
  motivo_baja: 'renuncia' as const,
};

describe('Decision review #1502 — one aguinaldo a year (LFT art. 87), the arithmetic', () => {
  it('nothing paid: the proportional aguinaldo is the concept, as before', () => {
    const r = calcularFiniquito(CASE);
    expect(r.aguinaldo_dias_trabajados).toBe(362);
    expect(r.aguinaldo_dias).toBe('14.8767');
    expect(r.aguinaldo_proportional_amount).toBe('7438.3562');
    expect(r.aguinaldo_paid_amount).toBe('0.0000');
    expect(r.aguinaldo_importe).toBe('7438.3562');
  });

  it('the issue case: 7 500.00 already paid leaves the concept at 0.00 and names both figures', () => {
    const without = calcularFiniquito(CASE);
    const r = calcularFiniquito({ ...CASE, aguinaldo_paid_in_year: '7500.00' });
    expect(r.aguinaldo_proportional_amount).toBe('7438.3562');
    expect(r.aguinaldo_paid_amount).toBe('7500.0000');
    expect(r.aguinaldo_importe).toBe('0.0000');
    // The total drops by exactly the 7 438.3562 develop added.
    expect(new Decimal(without.total).minus(r.total).toFixed(4)).toBe('7438.3562');
  });

  it('a partial payment comes off: 3 000.00 paid leaves 4 438.3562', () => {
    const r = calcularFiniquito({ ...CASE, aguinaldo_paid_in_year: '3000' });
    expect(r.aguinaldo_importe).toBe('4438.3562');
  });
});

describe('Decision review #1502 — POST /v1/payroll/finiquito reads the aguinaldo already paid', () => {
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
  let posted: { amount: string; paychecks: number };

  beforeEach(() => {
    mockQuery.mockReset();
    posted = { amount: '0', paychecks: 0 };
    mockGetPolicyNumber.mockResolvedValue(15);
    mockGetPolicy.mockImplementation((_ctx: unknown, key: string) =>
      Promise.resolve({ key, value: PANEL[key], defined: false, question: '', rationale: null })
    );
    mockQuery.mockImplementation((sql?: unknown) => {
      const q = typeof sql === 'string' ? sql : '';
      if (q.includes('tax_parameters')) {
        return Promise.resolve({ rows: [{ params: { salario_minimo_general_diario: 315.04 } }] });
      }
      if (q.includes('FROM employees')) {
        // 182 500 / 365 = 500.0000 a day.
        return Promise.resolve({
          rows: [{ sbc: null, hire_date: '2023-01-01', annual_salary: '182500', entity_id: 'e1' }],
        });
      }
      if (q.includes('FROM paychecks')) return Promise.resolve({ rows: [posted] });
      return Promise.resolve({ rows: [] });
    });
  });

  const BODY = {
    employee_id: 'emp1',
    termination_date: '2026-12-28',
    last_paid_through: '2026-12-28',
    termination_reason: 'renuncia' as const,
  };
  const CTX = { tenantId: 't1', entityId: 'e1' };

  it('the issue case: the posted 7 500.00 of 2026-12-15 leaves the aguinaldo at 0.00, and the breakdown names it', async () => {
    const before = await calculateFiniquito(BODY, CTX);
    posted = { amount: '7500.00', paychecks: 1 };
    const r = await calculateFiniquito(BODY, CTX);
    expect(r.aguinaldo_proportional_amount).toBe('7438.3562');
    expect(r.aguinaldo_amount).toBe('0.0000');
    expect(r.aguinaldo_paid).toEqual({
      amount: '7500.0000',
      posted_amount: '7500.0000',
      posted_paychecks: 1,
      declared_amount: null,
      declared_source: null,
      taken_from: 'posted_payroll',
    });
    expect(before.aguinaldo_amount).toBe('7438.3562');
    expect(new Decimal(before.total).minus(r.total).toFixed(4)).toBe('7438.3562');
  });

  it('reads the posted aguinaldo lines of the employee in the termination year, scoped by tenant and entity in the SQL', async () => {
    await calculateFiniquito(BODY, CTX);
    const call = mockQuery.mock.calls.find(([sql]) => typeof sql === 'string' && sql.includes('FROM paychecks'));
    expect(call).toBeDefined();
    const [sql, params] = call as [string, unknown[]];
    expect(sql).toContain("je.status = 'posted'");
    expect(sql).toContain('je.reversed_by_entry_id IS NULL');
    expect(sql).toContain('je.entity_id = $5');
    expect(params).toEqual(['t1', 'emp1', ['aguinaldo'], 2026, 'e1']);
  });

  it('nothing paid: the concept is the proportional one and the breakdown says none', async () => {
    const r = await calculateFiniquito(BODY, CTX);
    expect(r.aguinaldo_amount).toBe('7438.3562');
    expect(r.aguinaldo_paid.taken_from).toBe('none');
    expect(r.aguinaldo_paid.amount).toBe('0.0000');
  });

  it('a declared total with its source comes off when the posted payroll does not show it', async () => {
    const r = await calculateFiniquito(
      { ...BODY, aguinaldo_paid_declared: '7500.00', aguinaldo_paid_declared_source: 'CFDI de nómina del 2026-12-15' },
      CTX
    );
    expect(r.aguinaldo_amount).toBe('0.0000');
    expect(r.aguinaldo_paid).toMatchObject({
      amount: '7500.0000',
      posted_amount: '0.0000',
      declared_amount: '7500.0000',
      declared_source: 'CFDI de nómina del 2026-12-15',
      taken_from: 'declared',
    });
  });

  it('the declared total and the posted lines are never added: the larger comes off', async () => {
    posted = { amount: '7500.00', paychecks: 1 };
    const r = await calculateFiniquito(
      { ...BODY, aguinaldo_paid_declared: 3000, aguinaldo_paid_declared_source: 'old payroll' },
      CTX
    );
    expect(r.aguinaldo_paid.amount).toBe('7500.0000');
    expect(r.aguinaldo_paid.taken_from).toBe('posted_payroll');
    expect(r.aguinaldo_amount).toBe('0.0000');
  });

  it('refuses a declared figure without its source, by key', async () => {
    await expect(calculateFiniquito({ ...BODY, aguinaldo_paid_declared: 7500 }, CTX)).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.payroll.aguinaldo_paid_declared_source' },
    });
  });

  it('refuses a negative or non-numeric declared figure, by key', async () => {
    for (const value of [-1, 'abc']) {
      await expect(
        calculateFiniquito({ ...BODY, aguinaldo_paid_declared: value, aguinaldo_paid_declared_source: 'x' }, CTX)
      ).rejects.toMatchObject({
        messageKey: { key: 'error.VALIDATION_ERROR.payroll.aguinaldo_paid_declared', params: { value: String(value) } },
      });
    }
  });
});
