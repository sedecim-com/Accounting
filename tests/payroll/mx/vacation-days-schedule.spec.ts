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

import {
  calcularFiniquito,
  diasDeVacacionesPorAnio,
  parseVacationDaysSchedule,
} from '../../../src/services/payroll/mx/finiquito-math.js';
import { calcularProvisionMensual } from '../../../src/services/accruals/provisions-math.js';
import { calculateFiniquito } from '../../../src/services/payroll/mx/finiquito-calculator.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy, getPolicyNumber } from '../../../src/services/policy/policy-service.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1509 (15 Dec 2026): VACATION DAYS ARE NO LONGER FIXED AT
// THE LFT MINIMUM.
//
// LFT art. 76 (reformed DOF 27-12-2022): a yearly vacation period «que en
// ningún caso podrá ser inferior a doce días laborables», two more a year to
// twenty, then two every five years. A floor, not a ceiling. The panel key
// `vacation_days_schedule` says what the firm grants: `lft_art_76` (default),
// `lft_art_76_plus_days:<n>` or `firm_table:<year 1>,<year 2>,…`.
//
// The issue's case, by hand: hire 2024-03-01, termination 2026-09-15, daily
// wage 500.00, premium 25 %, `lft_art_76_plus_days:2`.
//   · third service year: art. 76 gives 16, the firm 16 + 2 = 18 days;
//   · 2026-03-01 to 2026-09-15 inclusive: 199 days of a 365-day service year;
//   · 18 × 199 / 365 = 9.8136986… → 9.8137 days;
//   · vacation pay 9.8136986… × 500 = 4 906.8493;
//   · premium 4 906.8493… × 0.25 = 1 226.7123.
// The provision of September 2026, same worker: the service year runs from
// 2026-03-01 (365 days); 214 days elapsed by 30 September, 184 by 31 August.
//   · vacations 500 × 18 × 214/365 = 5 276.71 less 500 × 18 × 184/365 = 4 536.99
//     → 739.72 (each cumulative to the cent);
//   · premium 500 × 4.5 × 214/365 = 1 319.18 less × 184/365 = 1 134.25 → 184.93.
// ============================================================

const PLUS_TWO = 'lft_art_76_plus_days:2';

const CASE = {
  fecha_alta: '2024-03-01',
  fecha_baja: '2026-09-15',
  pagado_hasta: '2026-09-15',
  salario_diario: '500',
  dias_aguinaldo_por_anio: 15,
  prima_vacacional_pct: '0.25',
  motivo_baja: 'renuncia' as const,
};

function refusalKey(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    return (e as ValidationError).messageKey?.key;
  }
  return undefined;
}

describe('vacation_days_schedule — the answer', () => {
  it('reads the three answers, the figures after a colon', () => {
    expect(parseVacationDaysSchedule('lft_art_76')).toEqual({ kind: 'lft_art_76' });
    expect(parseVacationDaysSchedule(PLUS_TWO)).toEqual({ kind: 'lft_art_76_plus_days', extraDays: 2 });
    expect(parseVacationDaysSchedule('firm_table: 14, 16,18')).toEqual({ kind: 'firm_table', days: [14, 16, 18] });
  });

  it('refuses a firm table with 11 days for year 1: LFT art. 76 grants 12', () => {
    expect(refusalKey(() => parseVacationDaysSchedule('firm_table:11,14,16'))).toBe(
      'error.VALIDATION_ERROR.payroll.vacation_days_schedule.below_art_76'
    );
    // Any year, not only the first: year 6 is 22 under art. 76.
    expect(refusalKey(() => parseVacationDaysSchedule('firm_table:12,14,16,18,20,21'))).toBe(
      'error.VALIDATION_ERROR.payroll.vacation_days_schedule.below_art_76'
    );
  });

  it('refuses what is not an answer, naming why', () => {
    const key = (v: string): string | undefined => refusalKey(() => parseVacationDaysSchedule(v));
    expect(key('lft_art_76_plus_days')).toBe('error.VALIDATION_ERROR.payroll.vacation_days_schedule.extra_days');
    expect(key('lft_art_76_plus_days:-2')).toBe('error.VALIDATION_ERROR.payroll.vacation_days_schedule.extra_days');
    expect(key('lft_art_76_plus_days:1.5')).toBe('error.VALIDATION_ERROR.payroll.vacation_days_schedule.extra_days');
    expect(key('firm_table')).toBe('error.VALIDATION_ERROR.payroll.vacation_days_schedule.table_format');
    expect(key('firm_table:14,,16')).toBe('error.VALIDATION_ERROR.payroll.vacation_days_schedule.table_format');
    expect(key('lft_art_76:2')).toBe('error.VALIDATION_ERROR.payroll.vacation_days_schedule.no_parameter');
    expect(key('twenty_days')).toBe('error.VALIDATION_ERROR.payroll.vacation_days_schedule.unknown');
  });
});

describe('vacation_days_schedule — the days of a service year', () => {
  it('the art. 76 table is the default, and the plus-days answer adds to every year', () => {
    expect(diasDeVacacionesPorAnio(3)).toBe(16);
    expect(diasDeVacacionesPorAnio(3, parseVacationDaysSchedule(PLUS_TWO))).toBe(18);
    expect(diasDeVacacionesPorAnio(11, parseVacationDaysSchedule(PLUS_TWO))).toBe(26);
  });

  it('a firm table rules its rows; past them the last row carries on, never below art. 76', () => {
    const table = parseVacationDaysSchedule('firm_table:15,17,19,21,23,25');
    expect([1, 2, 6].map((y) => diasDeVacacionesPorAnio(y, table))).toEqual([15, 17, 25]);
    expect(diasDeVacacionesPorAnio(10, table)).toBe(25); // art. 76: 22
    expect(diasDeVacacionesPorAnio(21, table)).toBe(28); // art. 76 overtakes the last row
  });
});

describe('vacation_days_schedule — the settlement and the provision read the same days', () => {
  it('the settlement of the third service year pays on 18 days with lft_art_76_plus_days:2', () => {
    const r = calcularFiniquito({ ...CASE, vacation_days_schedule: parseVacationDaysSchedule(PLUS_TWO) });
    expect(r.anio_de_servicio_en_curso).toBe(3);
    expect(r.dias_vacaciones_del_anio).toBe(18);
    expect(r.vacation_proportional_days).toBe('9.8137');
    expect(r.vacation_proportional_amount).toBe('4906.8493');
    expect(r.prima_vacacional_importe).toBe('1226.7123');
  });

  it('the provision of that worker accrues on 18 days too', () => {
    const p = calcularProvisionMensual({
      fecha_alta: '2024-03-01',
      periodo: { inicio: '2026-09-01', fin: '2026-09-30' },
      salario_diario: '500',
      dias_aguinaldo_por_anio: 15,
      prima_vacacional_pct: '0.25',
      vacation_days_schedule: parseVacationDaysSchedule(PLUS_TWO),
    });
    expect(p.tramos.map((t) => [t.anio_de_servicio, t.dias_vacaciones_del_anio])).toEqual([[3, 18]]);
    expect(p.vacaciones).toBe('739.7200');
    expect(p.prima_vacacional).toBe('184.9300');
  });
});

// ── The shell reads the key from the panel ──

const mockQuery = query as unknown as Mock;
const mockGetPolicy = getPolicy as unknown as Mock;
const mockGetPolicyNumber = getPolicyNumber as unknown as Mock;

function panel(answers: Record<string, string>): void {
  const values: Record<string, string> = {
    prima_vacacional_pct: '0.25',
    usmo_isr_subsidy: 'gross_of_tariff',
    usmo_days_per_month: '30',
    vacation_days_schedule: 'lft_art_76',
    daily_salary_divisor: '365', // the case's 500.00 a day is 182 500 ÷ 365
    ...answers,
  };
  mockGetPolicy.mockImplementation((_ctx: unknown, key: string) =>
    Promise.resolve({ key, value: values[key], defined: key in answers, question: '', rationale: null })
  );
}

describe('vacation_days_schedule — calculateFiniquito reads it from the panel', () => {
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
          rows: [{ sbc: null, hire_date: '2024-03-01', annual_salary: '182500', entity_id: 'e1', employee_number: 'A-1', employee_name: 'Ana' }],
        });
      }
      return Promise.resolve({ rows: [] });
    });
  });

  const settle = () =>
    calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-15', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      { tenantId: 't1', entityId: 'e1' }
    );

  it('with lft_art_76_plus_days:2 the basis names 18 days and the answer they came from', async () => {
    panel({ vacation_days_schedule: PLUS_TWO });
    const r = await settle();
    expect(r.basis.vacation_days_art_76).toBe(18);
    expect(r.basis.vacation_days_schedule).toBe(PLUS_TWO);
    expect(r.vacation_proportional_amount).toBe('4906.8493');
  });

  it('a firm table below art. 76 filed another way is refused, never computed', async () => {
    panel({ vacation_days_schedule: 'firm_table:11,14,16' });
    await expect(settle()).rejects.toBeInstanceOf(ValidationError);
  });
});
