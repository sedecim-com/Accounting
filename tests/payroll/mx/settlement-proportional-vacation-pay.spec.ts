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

import { calcularFiniquito } from '../../../src/services/payroll/mx/finiquito-math.js';
import { calculateFiniquito } from '../../../src/services/payroll/mx/finiquito-calculator.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy, getPolicyNumber } from '../../../src/services/policy/policy-service.js';
import { calculateSeparationIsr } from '../../../src/services/payroll/mx/separation-isr.js';

// ============================================================
// DECISION REVIEW #1509 (15 Dec 2026): THE SETTLEMENT PAYS THE PROPORTIONAL
// VACATION DAYS THEMSELVES, NOT ONLY THEIR PREMIUM.
//
// LFT art. 79 par. 2: «Si la relación de trabajo termina antes de que se
// cumpla el año de servicios, el trabajador tendrá derecho a una remuneración
// proporcionada al tiempo de servicios prestados»; art. 80: a premium «no
// menor de veinticinco por ciento sobre los salarios que les correspondan
// durante el período de vacaciones». The settlement priced the proportional
// days of the current service year only to compute the premium, and paid
// nothing for the days.
//
// Every figure by hand. The issue's case: hire 2024-03-01, termination
// 2026-09-15, daily wage 500.00, premium 25 %.
//   · two years completed on 2026-03-01: third service year, 16 days (art. 76);
//   · 2026-03-01 to 2026-09-15 inclusive: 31+30+31+30+31+31+15 = 199 days of a
//     365-day service year (2026-03-01 to 2027-03-01);
//   · 16 × 199 / 365 = 3 184 / 365 = 8.7232876… → 8.7233 days;
//   · vacation pay 8.7232876… × 500 = 4 361.6438 (4 361.64);
//   · premium 4 361.6438… × 0.25 = 1 090.4110 (1 090.41);
//   · aguinaldo 2026-01-01 to 2026-09-15 inclusive = 258 days:
//     15 × 258 / 365 × 500 = 5 301.3699;
//   · salary paid through the termination date: 0.
//   total = 5 301.3699 + 1 090.4110 + 4 361.6438 = 10 753.4247
// ============================================================

const CASE = {
  fecha_alta: '2024-03-01',
  fecha_baja: '2026-09-15',
  pagado_hasta: '2026-09-15',
  salario_diario: '500',
  dias_aguinaldo_por_anio: 15,
  prima_vacacional_pct: '0.25',
  motivo_baja: 'renuncia' as const,
};

describe('Decision review #1509 — the proportional vacation pay (LFT arts. 79 and 80)', () => {
  it('pays the proportional days of the current service year as their own concept, in the total', () => {
    const r = calcularFiniquito(CASE);
    expect(r.anio_de_servicio_en_curso).toBe(3);
    expect(r.dias_vacaciones_del_anio).toBe(16);
    expect(r.vacation_proportional_days).toBe('8.7233');
    expect(r.vacation_proportional_amount).toBe('4361.6438');
    expect(r.prima_vacacional_dias).toBe('8.7233');
    expect(r.prima_vacacional_importe).toBe('1090.4110');
    expect(r.aguinaldo_importe).toBe('5301.3699');
    // Without the vacation pay the total was 6 391.7809.
    expect(r.total).toBe('10753.4247');
  });

  it('subtracts the vacation days already taken in the current service year from the pay', () => {
    // 8.7232876… − 5 = 3.7232876… days → × 500 = 1 861.6438
    const r = calcularFiniquito({ ...CASE, vacation_days_taken_current_year: 5 });
    expect(r.vacation_proportional_days).toBe('3.7233');
    expect(r.vacation_proportional_amount).toBe('1861.6438');
    // The premium of those five days is owed unless it is stated paid.
    expect(r.prima_vacacional_importe).toBe('1090.4110');
    expect(r.total).toBe('8253.4247');
  });

  it('takes the premium of the days taken off only when it is stated paid', () => {
    // 3.7232876… × 500 × 0.25 = 465.4110
    const r = calcularFiniquito({
      ...CASE,
      vacation_days_taken_current_year: 5,
      taken_vacation_premium_paid: true,
    });
    expect(r.prima_vacacional_dias).toBe('3.7233');
    expect(r.prima_vacacional_importe).toBe('465.4110');
    expect(r.total).toBe('7628.4247');
  });

  it('never pays a negative vacation: days taken beyond the accrued ones leave it at zero', () => {
    const r = calcularFiniquito({
      ...CASE,
      vacation_days_taken_current_year: 10,
      taken_vacation_premium_paid: true,
    });
    expect(r.vacation_proportional_days).toBe('0.0000');
    expect(r.vacation_proportional_amount).toBe('0.0000');
    expect(r.prima_vacacional_importe).toBe('0.0000');
    expect(r.total).toBe('5301.3699');
  });

  it('pays the art. 80 premium of the pending days of completed years, apart and in the total', () => {
    // 4 pending days × 500 = 2 000.0000; their premium × 0.25 = 500.0000.
    const r = calcularFiniquito({ ...CASE, dias_vacaciones_pendientes: 4 });
    expect(r.vacaciones_pendientes_importe).toBe('2000.0000');
    expect(r.vacation_pending_premium_amount).toBe('500.0000');
    expect(r.total).toBe('13253.4247');
  });

  it('leaves out the premium of the pending days when it is stated paid', () => {
    const r = calcularFiniquito({
      ...CASE,
      dias_vacaciones_pendientes: 4,
      pending_vacation_premium_paid: true,
    });
    expect(r.vacaciones_pendientes_importe).toBe('2000.0000');
    expect(r.vacation_pending_premium_amount).toBe('0.0000');
    expect(r.total).toBe('12753.4247');
  });
});

describe('Decision review #1509 — POST /v1/payroll/finiquito carries the new inputs', () => {
  const mockQuery = query as unknown as Mock;
  const mockGetPolicy = getPolicy as unknown as Mock;
  const mockGetPolicyNumber = getPolicyNumber as unknown as Mock;
  const mockSeparationIsr = calculateSeparationIsr as unknown as Mock;
  const PANEL: Record<string, string> = {
    prima_vacacional_pct: '0.25',
    usmo_isr_subsidy: 'gross_of_tariff',
    usmo_days_per_month: '30',
    vacation_days_schedule: 'lft_art_76', // decision review #1509
    daily_salary_divisor: '365', // decision review #1509: these figures were built on ÷ 365
  };

  beforeEach(() => {
    mockQuery.mockReset();
    mockSeparationIsr.mockClear();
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
          rows: [{ sbc: null, hire_date: '2024-03-01', annual_salary: '182500', entity_id: 'e1' }],
        });
      }
      return Promise.resolve({ rows: [] });
    });
  });

  const BODY = {
    employee_id: 'emp1',
    termination_date: '2026-09-15',
    last_paid_through: '2026-09-15',
    termination_reason: 'renuncia' as const,
  };

  it('answers the issue figures: vacation pay 4 361.64 and premium 1 090.41, both in the total', async () => {
    const r = await calculateFiniquito(BODY, { tenantId: 't1', entityId: 'e1' });
    expect(r.vacation_proportional_days).toBe('8.7233');
    expect(r.vacation_proportional_amount).toBe('4361.6438');
    expect(r.prima_vacacional_amount).toBe('1090.4110');
    expect(r.total).toBe('10753.4247');
    expect(r.basis.vacation_days_taken_current_year).toBe(0);
  });

  it('subtracts the days taken and states the paid premiums it was told', async () => {
    const r = await calculateFiniquito(
      {
        ...BODY,
        pending_vacation_days: 4,
        vacation_days_taken_current_year: 5,
        taken_vacation_premium_paid: true,
        pending_vacation_premium_paid: true,
      },
      { tenantId: 't1', entityId: 'e1' }
    );
    expect(r.vacation_proportional_amount).toBe('1861.6438');
    expect(r.prima_vacacional_amount).toBe('465.4110');
    expect(r.vacation_pending_amount).toBe('2000.0000');
    expect(r.vacation_pending_premium_amount).toBe('0.0000');
    expect(r.basis.vacation_days_taken_current_year).toBe(5);
    // 5 301.3699 + 465.4110 + 1 861.6438 + 2 000.0000 = 9 628.4247
    expect(r.total).toBe('9628.4247');
  });

  it('refuses a negative count of days taken by key: it would pay days nobody accrued', async () => {
    await expect(
      calculateFiniquito({ ...BODY, vacation_days_taken_current_year: -3 }, { tenantId: 't1', entityId: 'e1' })
    ).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.payroll.vacation_days_taken', params: { value: '-3' } },
    });
  });

  it('keeps the new concepts out of the separation ISR: they are ordinary income (LISR art. 93 fr. XIV is the premium only)', async () => {
    await calculateFiniquito({ ...BODY, pending_vacation_days: 4 }, { tenantId: 't1', entityId: 'e1' });
    // Two years and a resignation: no seniority premium, so the separation payments are zero.
    const handed = mockSeparationIsr.mock.calls[0][0] as { payments: string | null };
    expect(handed.payments).toBe('0.0000');
  });
});
