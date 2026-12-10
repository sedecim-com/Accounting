import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-927 (#1076) · THE WORK-RISK PREMIUM IS THE EMPLOYER REGISTRATION'S
//
// LSS arts. 72 to 74: after registering, the premium is the employer's, revised
// each year; RACERF art. 32 fr. III: in force from 1 March to the last day of
// the next February. The employer quota took the class mean of the EMPLOYEE's
// `riesgo_puesto` and, with none, class I in silence (imss-calculator.ts:44-52).
// Each contribution day now pays the premium of the registration in force that
// day, and a day without one is refused, never filled with a class mean.
//
// Figures by hand. SBC 874.42, 1-15 Nov 2026: 874.42 × 15 = 13,116.30; at
// 1.50000 % that is 196.7445 (class I's 0.54355 % gave 71.29). The week 25 Feb
// to 3 Mar 2026: 4 days × 874.42 × 1.50000 % = 52.4652 and 3 days × 874.42 ×
// 2.50000 % = 65.5815, together 118.0467. Synthetic registration; the entity's
// tax id is the SAT's published test RFC.
// ============================================================

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));
// Every other employer rate is zero and so is the old-age table, so the quota is the work-risk line.
vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>()),
  getTaxParameters: vi.fn(async () => ({
    uma_daily: 117.31,
    salario_minimo_general_diario: 315.04,
    salario_minimo_frontera_diario: 440.87,
    imss_employer: {
      enfermedades_maternidad_fija: 0, enfermedades_maternidad_excedente: 0, prestaciones_dinero: 0,
      gastos_medicos_pensionados: 0, invalidez_vida: 0, guarderias: 0, retiro: 0,
      // The class means stay in the table for `--class`; the quota no longer reads them.
      riesgo_trabajo_clase_1: 0.0054355, riesgo_trabajo_clase_2: 0.0113065, riesgo_trabajo_clase_3: 0.025984,
      riesgo_trabajo_clase_4: 0.0465325, riesgo_trabajo_clase_5: 0.0758875,
    },
  })),
}));

import { query } from '../../../src/database/connection.js';
import { MexicoImssEmployerCalculator } from '../../../src/services/payroll/mx/imss-calculator.js';
import {
  parseRiskPremiumInput,
  readEmployerRiskPremiums,
  type EmployerRiskPremiums,
  type RiskPremiumWindow,
} from '../../../src/services/payroll/mx/risk-premium.js';
import { ValidationError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const REGISTRATION = 'Y5412345108';

const window = (over: Partial<RiskPremiumWindow>): RiskPremiumWindow => ({
  seq: 1, kind: 'annual_determination', riskClass: null, premiumPercent: '1.50000',
  from: '2026-03-01', to: '2027-02-28', source: 'Determinación anual 2025', ...over,
});
const premiums = (...windows: RiskPremiumWindow[]): EmployerRiskPremiums => ({ registration: REGISTRATION, windows });
const MARCH_2025 = window({ from: '2025-03-01', to: '2026-02-28', source: 'Determinación anual 2024' });
const MARCH_2026 = window({ premiumPercent: '2.50000' });

const quota = (start: string, end: string, risk?: EmployerRiskPremiums, jobRiskClass?: string) =>
  new MexicoImssEmployerCalculator().calculate({
    pay_frequency: 'quincenal', tax_year: Number(end.slice(0, 4)), taxable_wages: 0,
    sbc_daily: 874.42, period_start: start, period_end: end, riesgo_puesto: jobRiskClass,
    imss_old_age_band_edge: 'above_upper_edge', imss_quota_rounding: 'total_to_the_cent',
    imss_minimum_wage_area: { zone: 'general', rule: 'general_zone', declared: true },
    imss_risk_premiums: risk,
  });

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string, args: unknown[]) => {
    if (sql.includes('FROM legal_parameters')) {
      if (sql.includes('MIN(effective_from)')) return { rows: [{ effectiveFrom: '2023-01-01' }] };
      const [, key] = args as [string, string];
      return { rows: [{ key, value: '0', unit: 'rate', effectiveFrom: '2026-01-01', sourceUrl: 'dof' }] };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
});

describe('each contribution day pays the premium of the registration in force that day', () => {
  it('R1 · 1-15 Nov 2026 at the registration\'s 1.50000 %: 196.74, not class I\'s 71.29', async () => {
    const out = await quota('2026-11-01', '2026-11-15', premiums(window({})));
    expect(out.breakdown?.riesgo_trabajo).toBeCloseTo(196.7445, 9);
    expect(out.tax_amount).toBe(196.74);
    expect(out.notes).toContain(
      `Work risk premium 1.50000 % of registration ${REGISTRATION} (annual_determination in force 2026-03-01 to 2027-02-28), 15 days`
    );
    expect(out.notes).not.toMatch(/Work risk class/);
  });

  it('R2 · the employee\'s class does not choose the premium: a class IV worker pays the same 196.74', async () => {
    expect((await quota('2026-11-01', '2026-11-15', premiums(window({})), '04')).tax_amount).toBe(196.74);
  });

  it('R3 · a week across 1 March pays four days at 1.50000 % and three at 2.50000 %: 118.05', async () => {
    const out = await quota('2026-02-25', '2026-03-03', premiums(MARCH_2025, window({ seq: 2, premiumPercent: '2.50000' })));
    expect(out.breakdown?.riesgo_trabajo).toBeCloseTo(52.4652 + 65.5815, 9);
    expect(out.tax_amount).toBe(118.05);
    expect(out.notes).toContain('Work risk premium 1.50000 %');
    expect(out.notes).toContain('2.50000 %');
  });

  it('R4 · where two rows cover a day, the one recorded last is in force: a rectification of 1.40000 %', async () => {
    const out = await quota('2026-11-01', '2026-11-15', premiums(
      window({ seq: 7, kind: 'imss_rectification', premiumPercent: '1.40000', source: 'Resolución IMSS folio 1' }),
      window({ seq: 3 })
    ));
    expect(out.tax_amount).toBe(183.63); // 13,116.30 × 1.4 % = 183.6282
  });

  it('R5 · without the registration\'s premium the quota is not calculated, and no class mean is taken', async () => {
    await expect(quota('2026-11-01', '2026-11-15')).rejects.toThrow(/work-risk premium of the employer registration/);
  });

  it('R6 · a day no row covers stops the quota and is named', async () => {
    await expect(quota('2026-02-25', '2026-03-03', premiums(MARCH_2026))).rejects.toThrow(
      new RegExp(`registration ${REGISTRATION}.*2026-02-25`)
    );
  });
});

describe('readEmployerRiskPremiums: one read per run, refused by key', () => {
  const ARGS = { tenantId: 't-1', entityId: 'e-1', payRunId: 'run-9', from: '2026-02-25', to: '2026-03-03' };
  const row = (over: Record<string, unknown>) => ({
    tax_id: 'EKU9003173C9', registration: REGISTRATION, seq: null, kind: null, risk_class: null,
    premium_percent: null, effective_from: null, effective_to: null, source: null, ...over,
  });
  const answer = (...rows: Array<Record<string, unknown>>): void => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/FROM legal_entities/.test(sql) && /imss_risk_premiums/.test(sql)) return { rows };
      throw new Error(`unexpected query: ${sql}`);
    });
  };
  const refusal = async (): Promise<ValidationError> => {
    const err = await readEmployerRiskPremiums(ARGS).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    return err as ValidationError;
  };

  it('R7 · reads the windows of the registration that touch the period, in one query bounded by entity and tenant', async () => {
    answer(
      row({ seq: 1, kind: 'annual_determination', premium_percent: '1.50000', effective_from: '2025-03-01', effective_to: '2026-02-28', source: 'a' }),
      row({ seq: 2, kind: 'annual_determination', premium_percent: '2.50000', effective_from: '2026-03-01', effective_to: '2027-02-28', source: 'b' })
    );
    const read = await readEmployerRiskPremiums(ARGS);
    expect(read.registration).toBe(REGISTRATION);
    expect(read.windows.map((w) => [w.seq, w.premiumPercent, w.from, w.to])).toEqual([
      [1, '1.50000', '2025-03-01', '2026-02-28'],
      [2, '2.50000', '2026-03-01', '2027-02-28'],
    ]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/le\.id = \$1 AND le\.tenant_id = \$2/);
    expect(sql).toMatch(/p\.employer_registration = le\.imss_registro_patronal/);
    expect(params).toEqual(['e-1', 't-1', '2026-02-25', '2026-03-03']);
  });

  it('R8 · a day without a premium refuses the run by key, naming the registration, the day and the command', async () => {
    answer(row({ seq: 2, kind: 'annual_determination', premium_percent: '2.50000', effective_from: '2026-03-01', effective_to: '2027-02-28', source: 'b' }));
    const err = await refusal();
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.risk_premium_missing');
    expect(err.details).toEqual({ registration: REGISTRATION, date: '2026-02-25' });
    expect(err.message).toMatch(/^Pay run run-9 was not calculated/);
    expect(err.message).toContain(`employer registration ${REGISTRATION} of EKU9003173C9 on 2026-02-25`);
    expect(err.message).toContain('`mnemosine entity risk-premium add EKU9003173C9');
    expect(err.message).toMatch(/No paycheck was written\.$/);
    expect(err.localized('es')).toMatch(/^La corrida run-9 no se calculó/);
    expect(err.localized('es')).toContain(`registro patronal ${REGISTRATION} de EKU9003173C9 el 2026-02-25`);
    expect(err.localized('es')).toContain('`mnemosine entity risk-premium add EKU9003173C9');
  });

  it('R9 · with no row at all, the first day of the period is the one named', async () => {
    answer(row({}));
    expect((await refusal()).details).toEqual({ registration: REGISTRATION, date: '2026-02-25' });
  });

  it('R10 · an entity without a registration is refused with the item the payroll CFDI uses (MNE-001-278)', async () => {
    answer(row({ registration: null }));
    const err = await refusal();
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.risk_premium_registration_missing');
    expect(err.details).toEqual({ missing: ['payroll.entity.imss_registration_missing'] });
    expect(err.message).toContain('`mnemosine entity edit EKU9003173C9 --imss-registration <number>`');
    expect(err.localized('es')).toContain('`mnemosine entity edit EKU9003173C9 --imss-registration <número>`');
  });
});

describe('parseRiskPremiumInput: what `entity risk-premium add` accepts', () => {
  const keyOf = (input: Parameters<typeof parseRiskPremiumInput>[0]): string | undefined => {
    try {
      parseRiskPremiumInput(input);
    } catch (e) {
      return (e as ValidationError).messageKey?.key;
    }
    return undefined;
  };

  it('R11 · a yearly premium runs 1 March to the last day of the next February, leap year included', () => {
    expect(parseRiskPremiumInput({ kind: 'annual_determination', premium: '1.5', from: '2027-03-01', source: ' Determinación 2026 ' }))
      .toEqual({ kind: 'annual_determination', premiumPercent: '1.50000', riskClass: null, from: '2027-03-01', to: '2028-02-29', source: 'Determinación 2026' });
    expect(parseRiskPremiumInput({ kind: 'imss_rectification', premium: '0.75', from: '2026-03-01', to: '2027-02-28', source: 'folio 9' }).to)
      .toBe('2027-02-28');
  });

  it('R12 · a class mean takes its class and an explicit --to ending in February', () => {
    expect(parseRiskPremiumInput({ kind: 'class_mean', riskClass: 'II', from: '2026-11-10', to: '2028-02-29', source: 'Alta' }))
      .toEqual({ kind: 'class_mean', premiumPercent: null, riskClass: 2, from: '2026-11-10', to: '2028-02-29', source: 'Alta' });
    expect(keyOf({ kind: 'class_mean', riskClass: '2', from: '2026-11-10', source: 'Alta' }))
      .toBe('error.VALIDATION_ERROR.payroll.risk_premium.class_mean_window');
    expect(keyOf({ kind: 'class_mean', riskClass: '2', from: '2026-11-10', to: '2027-03-31', source: 'Alta' }))
      .toBe('error.VALIDATION_ERROR.payroll.risk_premium.class_mean_window');
  });

  it('R13 · refused: an unknown kind, a yearly premium not from 1 March, a premium outside 0.5-15 % or of six decimals, a typed class mean, no source', () => {
    expect(keyOf({ kind: 'prima', premium: '1.5', from: '2026-03-01', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.kind_invalid');
    expect(keyOf({ kind: 'annual_determination', premium: '1.5', from: '2026-03-02', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.yearly_window');
    expect(keyOf({ kind: 'annual_determination', premium: '1.5', from: '2026-03-01', to: '2027-03-01', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.yearly_window');
    expect(keyOf({ kind: 'annual_determination', premium: '15.00001', from: '2026-03-01', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.premium_invalid');
    expect(keyOf({ kind: 'annual_determination', premium: '0.4', from: '2026-03-01', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.premium_invalid');
    expect(keyOf({ kind: 'annual_determination', premium: '1.500001', from: '2026-03-01', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.premium_invalid');
    expect(keyOf({ kind: 'annual_determination', from: '2026-03-01', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.premium_or_class');
    expect(keyOf({ kind: 'class_mean', premium: '0.54355', riskClass: 'I', from: '2026-11-10', to: '2028-02-29', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.premium_or_class');
    expect(keyOf({ kind: 'class_mean', riskClass: 'VI', from: '2026-11-10', to: '2028-02-29', source: 's' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.premium_or_class');
    expect(keyOf({ kind: 'annual_determination', premium: '1.5', from: '2026-03-01', source: '  ' })).toBe('error.VALIDATION_ERROR.payroll.risk_premium.source_missing');
  });
});
