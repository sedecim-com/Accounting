import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

import { query } from '../../../src/database/connection.js';
import { contributionMonths } from '../../../src/services/payroll/tax-engine/tax-tables.js';
import {
  MexicoImssEmployeeCalculator,
  MexicoImssEmployerCalculator,
} from '../../../src/services/payroll/mx/imss-calculator.js';
import { MexicoInfonavitEmployerCalculator } from '../../../src/services/payroll/mx/infonavit-calculator.js';
import { MexicoIsrCalculator, MexicoSubsidioEmpleoCalculator } from '../../../src/services/payroll/mx/isr-calculator.js';
import { computeNextPeriod } from '../../../src/services/payroll/common/pay-period-service.js';

/**
 * THE DATE OF THE ACT IN PAYROLL IS FIXED BY LAW (#242, MNE-001-067).
 *
 * ISR and subsidy go by the PAYMENT date; IMSS and INFONAVIT by the
 * contribution days of each month. Every figure below is synthetic: two UMAs a
 * month apart and two tariffs a year apart, chosen so that the wrong date gives
 * a different number.
 */

const UMA_JAN = 113.14;
const UMA_FEB = 117.31;
const RATE = 0.01;

function params(uma: number): Record<string, unknown> {
  return {
    uma_daily: uma,
    salario_minimo_general_diario: 315.04,
    infonavit_employer_rate: 0.05,
    imss_employee: {
      enfermedades_maternidad: RATE, prestaciones_dinero: RATE, gastos_medicos_pensionados: RATE,
      invalidez_vida: RATE, cesantia_vejez: RATE,
    },
    // Every employer rate, since a missing one throws (#296); zero is a value.
    imss_employer: {
      enfermedades_maternidad_fija: 0, enfermedades_maternidad_excedente: 0,
      prestaciones_dinero: RATE, gastos_medicos_pensionados: 0, invalidez_vida: 0,
      guarderias: 0, riesgo_trabajo_clase_1: 0, riesgo_trabajo_clase_2: 0,
      riesgo_trabajo_clase_3: 0, riesgo_trabajo_clase_4: 0, riesgo_trabajo_clase_5: 0,
      retiro: 0,
    },
  };
}

// A tariff per YEAR: 2025 withholds 10 %, 2026 withholds 20 %.
// The subsidy no longer has a table (#298): a read of one is the defect.
function bracketRow(taxType: string, year: number) {
  if (taxType !== 'isr') throw new Error(`unexpected ${taxType} table read`);
  return {
    bracket_order: 1, bracket_low: '0.01', bracket_high: null,
    rate: year === 2026 ? '0.20' : '0.10',
    base_tax: '0',
    data: {},
  };
}

beforeAll(() => {
  // A clock in September: the old default ("today") would read February's UMA
  // for the whole week, whatever the week.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-15T12:00:00Z'));
  vi.mocked(query).mockImplementation(((sql: string, args: unknown[]) => {
    if (sql.includes('FROM tax_parameters')) {
      const day = String(args[1]);
      return Promise.resolve({ rows: [{ params: params(day >= '2026-02-01' ? UMA_FEB : UMA_JAN) }] });
    }
    if (sql.includes('FROM legal_parameters')) {
      // The subsidy's law (#298), as migration 095 loads it: the rate is the
      // January one and the monthly UMA the 2025 one until February 1st.
      const [, key, day] = args as [string, string, string];
      const feb = String(day) >= '2026-02-01';
      const value: Record<string, string> = {
        'uma.monthly': feb ? '3566.2200' : '3439.4600',
        'employment_subsidy.uma_monthly_rate': feb ? '0.1502' : '0.1559',
        'employment_subsidy.monthly_income_cap': '11492.6600',
        // The employer old-age rate of the top band (#661): SBC 5,000 is above 4 UMA.
        'imss.old_age.employer_rate.uma_above_4_00': '0.07513',
      };
      return Promise.resolve({ rows: [{ key, value: value[key], unit: 'MXN', effectiveFrom: '2026-01-01', sourceUrl: 'x' }] });
    }
    if (sql.includes('FROM tax_tables')) {
      return Promise.resolve({ rows: [bracketRow(String(args[1]), Number(args[2]))] });
    }
    throw new Error(`unexpected query: ${sql}`);
  }) as unknown as typeof query);
});

afterAll(() => {
  vi.useRealTimers();
});

// A week that straddles the UMA change: 3 days of January, 4 of February.
const straddling = {
  taxable_wages: 30000,
  pay_frequency: 'weekly' as const,
  tax_year: 2026,
  sbc_daily: 5000, // above 25 UMA in both months, so the cap shows the UMA used
  imss_quota_rounding: 'total_to_the_cent' as const,
  days_in_period: 7,
  period_start: '2026-01-29',
  period_end: '2026-02-04',
  pay_date: '2026-02-06',
};
const CAPPED_DAYS = 25 * UMA_JAN * 3 + 25 * UMA_FEB * 4;

describe('contributionMonths — the contribution days of each month', () => {
  it('splits a period that straddles two months, and two years', () => {
    expect(contributionMonths({ tax_year: 2026, period_start: '2025-12-16', period_end: '2026-01-15' }, 15)).toEqual([
      { tax_year: 2025, date: '2025-12-16', days: 16 },
      { tax_year: 2026, date: '2026-01-01', days: 15 },
    ]);
  });

  it('without the range, keeps the single undated stretch callers had before', () => {
    expect(contributionMonths({ tax_year: 2026, days_in_period: 7 }, 15)).toEqual([{ tax_year: 2026, days: 7 }]);
  });
});

describe('IMSS and INFONAVIT go by the contribution days of each month', () => {
  it('the employee quota caps January days at January UMA and February days at February UMA', async () => {
    const out = await new MexicoImssEmployeeCalculator().calculate(straddling);
    // Before: one lookup for "today" and 7 days at February's UMA (20 529.25).
    expect(out.taxable_wages_used).toBeCloseTo(CAPPED_DAYS, 6);
    expect(out.breakdown?.invalidez_vida).toBeCloseTo(CAPPED_DAYS * RATE, 6);
  });

  it('the employer quota too', async () => {
    const out = await new MexicoImssEmployerCalculator().calculate({
      ...straddling,
      imss_old_age_band_edge: 'above_upper_edge', imss_minimum_wage_area: { zone: 'general', rule: 'general_zone', declared: true }, imss_quota_rounding: 'total_to_the_cent',
      imss_risk_premiums: { registration: 'A1234567890', windows: [{ seq: 1, kind: 'class_mean', riskClass: 1, premiumPercent: '0.50000', from: '2020-01-01', to: '2030-02-28', source: 'synthetic' }] },
    });
    expect(out.taxable_wages_used).toBeCloseTo(CAPPED_DAYS, 6);
    expect(out.breakdown?.prestaciones_dinero).toBeCloseTo(CAPPED_DAYS * RATE, 6);
    expect(out.breakdown?.cesantia_vejez).toBeCloseTo(CAPPED_DAYS * 0.07513, 6);
  });

  it('and the INFONAVIT employer contribution', async () => {
    const out = await new MexicoInfonavitEmployerCalculator().calculate(straddling);
    expect(out.taxable_wages_used).toBeCloseTo(CAPPED_DAYS, 6);
    expect(out.tax_amount).toBeCloseTo(CAPPED_DAYS * 0.05, 2);
  });
});

describe('ISR and subsidy go by the payment date', () => {
  // Labelled 2025 by its end, paid on January 5th, 2026.
  const paidInJanuary = {
    taxable_wages: 10000,
    pay_frequency: 'monthly' as const,
    tax_year: 2025,
    pay_date: '2026-01-05',
  };

  it('ISR withholds with the tariff of the payment year', async () => {
    const out = await new MexicoIsrCalculator().calculate(paidInJanuary);
    expect(out.rate_applied).toBe(0.2);
    expect(out.tax_amount).toBeCloseTo((10000 - 0.01) * 0.2, 2);
  });

  it('the subsidy with the law in force on the payment date', async () => {
    // A period labelled 2025 and paid on January 5th, 2026 takes January
    // 2026's law: 15.59 % of the 2025 monthly UMA (#298).
    const out = await new MexicoSubsidioEmpleoCalculator().calculate({
      ...paidInJanuary,
      taxable_wages: 6000,
      employment_subsidy_rounding: 'producto_al_centavo',
    });
    expect(out.tax_amount).toBe(536.21);
  });

  it('and a generated period paid in the new year is labelled with the new year', () => {
    const p = computeNextPeriod('monthly', new Date(Date.UTC(2025, 10, 30)), 5);
    expect(p).toMatchObject({ period_end: '2025-12-31', pay_date: '2026-01-05', tax_year: 2026 });
  });
});
