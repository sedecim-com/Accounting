import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));
// Only the row lookup is replaced; `contributionMonths` and `requiredParameter` stay real.
vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>()),
  getTaxParameters: vi.fn(async () => NOVEMBER_2026),
}));

import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import {
  MexicoImssEmployeeCalculator,
  MexicoImssEmployerCalculator,
} from '../../../src/services/payroll/mx/imss-calculator.js';
import { MexicoInfonavitEmployerCalculator } from '../../../src/services/payroll/mx/infonavit-calculator.js';
import {
  IMSS_QUOTA_ROUNDING_POLICY,
  readImssQuotaRounding,
  type ImssQuotaRounding,
} from '../../../src/services/payroll/mx/imss-quota-rounding.js';

/**
 * THE IMSS QUOTAS IN DECIMAL, ROUNDED AS THE ENTITY ANSWERS (#1076, MNE-001-945).
 *
 * No official text gives the rule by which the SUA takes each branch to the
 * cent (LSS art. 39 delegates the determination to the SUA; the «Pago Global»
 * manual lays out the cédula by branch with no rule; the SUA FAQ admits cent
 * differences). So the panel key `imss_quota_rounding` decides:
 *   · total_to_the_cent (default): the branches are added unrounded and the
 *     total goes half-up to the cent, today's figure;
 *   · per_branch_to_the_cent: each branch goes half-up to the cent first.
 *
 * Hand figures, 1–15 November 2026: UMA 117.31, 15 days, the 2026 rates
 * (the worker's sickness excess 0.4 % since migration 070), work risk 0.54355 %
 * (class I mean), old age 6.026 % up to 3.00 UMA and 7.513 % above 4.00 UMA.
 *
 *   SBC 330.57, worker: PD 12.396375, GMP 18.594563, IV 30.990938,
 *     CV 55.783688, no excess. Total 117.765563 → 117.77; by branch
 *     12.40 + 18.59 + 30.99 + 55.78 = 117.76.
 *   SBC 330.57, employer: CF 358.9686, PD 34.70985, GMP 52.064775,
 *     IV 86.774625, GPS 49.5855, RT 26.952199, CV 298.802223, Retiro 99.171.
 *     Total 1 007.028772 → 1 007.03; by branch 1 007.02.
 *   SBC 874.42, worker: Exc. 31.3494, PD 32.79075, GMP 49.186125,
 *     IV 81.976875, CV 147.558375. Total 342.861525 → 342.86; by branch
 *     31.35 + 32.79 + 49.19 + 81.98 + 147.56 = 342.87.
 *   SBC 874.42, employer: total 2 354.460218 → 2 354.46; by branch
 *     358.97 + 86.21 + 91.81 + 137.72 + 229.54 + 131.16 + 71.29 + 985.43 +
 *     262.33 = 2 354.46.
 *   INFONAVIT 5 %, one branch: 874.42 × 15 × 0.05 = 655.815 → 655.82;
 *     301.78 × 15 × 0.05 = 226.335, which `number` holds as
 *     226.33499999999998 and rounded to 226.33 → 226.34.
 */
const NOVEMBER_2026 = {
  uma_daily: 117.31,
  salario_minimo_general_diario: 315.04,
  salario_minimo_frontera_diario: 440.87,
  infonavit_employer_rate: 0.05,
  imss_employee: {
    enfermedades_maternidad: 0.004, prestaciones_dinero: 0.0025, gastos_medicos_pensionados: 0.00375,
    invalidez_vida: 0.00625, cesantia_vejez: 0.01125,
  },
  imss_employer: {
    enfermedades_maternidad_fija: 0.204, enfermedades_maternidad_excedente: 0.011, prestaciones_dinero: 0.007,
    gastos_medicos_pensionados: 0.0105, invalidez_vida: 0.0175, guarderias: 0.01, retiro: 0.02,
  },
};
const OLD_AGE: Record<string, string> = { uma_3_00: '0.06026', uma_above_4_00: '0.07513' };
const CLASS_I = {
  registration: 'A1234567890',
  windows: [{ seq: 1, kind: 'class_mean' as const, riskClass: 1, premiumPercent: '0.54355', from: '2026-03-01', to: '2027-02-28', source: 'synthetic' }],
};
const PERIOD = { pay_frequency: 'quincenal' as const, tax_year: 2026, taxable_wages: 0, period_start: '2026-11-01', period_end: '2026-11-15' };

const worker = (sbc: number, rounding?: ImssQuotaRounding) =>
  new MexicoImssEmployeeCalculator().calculate({ ...PERIOD, sbc_daily: sbc, imss_quota_rounding: rounding });
const employer = (sbc: number, rounding?: ImssQuotaRounding) =>
  new MexicoImssEmployerCalculator().calculate({
    ...PERIOD, sbc_daily: sbc, imss_quota_rounding: rounding, imss_old_age_band_edge: 'above_upper_edge',
    imss_minimum_wage_area: { zone: 'general', rule: 'employer_registration_area', declared: true },
    imss_risk_premiums: CLASS_I,
  });
const cents = (branches: Record<string, number> | undefined): string =>
  Object.values(branches ?? {}).reduce((sum, v) => sum + Math.round(v * 100), 0).toString();

beforeEach(() => {
  vi.mocked(query).mockImplementation((async (sql: string, args: unknown[]) => {
    if (!sql.includes('FROM legal_parameters')) throw new Error(`unexpected query: ${sql}`);
    if (sql.includes('MIN(effective_from)')) return { rows: [{ effectiveFrom: '2023-01-01' }] };
    const key = String((args as unknown[])[1]).replace('imss.old_age.employer_rate.', '');
    const value = OLD_AGE[key];
    return { rows: value ? [{ key, value, unit: 'rate', effectiveFrom: '2026-01-01', sourceUrl: 'dof' }] : [] };
  }) as unknown as typeof query);
});

describe('total_to_the_cent: the branches are added unrounded and the total goes half-up to the cent', () => {
  it('ACCEPTANCE · SBC 330.57: worker 117.77, employer 1,007.03 (today\'s figures)', async () => {
    expect((await worker(330.57, 'total_to_the_cent')).tax_amount).toBe(117.77);
    expect((await employer(330.57, 'total_to_the_cent')).tax_amount).toBe(1007.03);
  });

  it('ACCEPTANCE · SBC 874.42: worker 342.86, employer 2,354.46', async () => {
    expect((await worker(874.42, 'total_to_the_cent')).tax_amount).toBe(342.86);
    expect((await employer(874.42, 'total_to_the_cent')).tax_amount).toBe(2354.46);
  });

  it('the branches are kept unrounded, and the notes say the total was rounded once', async () => {
    const out = await worker(330.57, 'total_to_the_cent');
    expect(out.breakdown).toEqual({
      em_excedente: 0, prestaciones_dinero: 12.396375, gmp: 18.5945625, invalidez_vida: 30.9909375, cesantia_vejez: 55.7836875,
    });
    expect(out.notes).toMatch(/Branches \(total_to_the_cent\): .*prestaciones_dinero 12\.3964.* = 117\.7656 → 117\.77$/);
  });
});

describe('per_branch_to_the_cent: each branch goes half-up to the cent, and the total is their sum', () => {
  it('ACCEPTANCE · SBC 330.57: worker 117.76, employer 1,007.02', async () => {
    const ee = await worker(330.57, 'per_branch_to_the_cent');
    expect(ee.tax_amount).toBe(117.76);
    expect(ee.breakdown).toEqual({
      em_excedente: 0, prestaciones_dinero: 12.4, gmp: 18.59, invalidez_vida: 30.99, cesantia_vejez: 55.78,
    });
    const er = await employer(330.57, 'per_branch_to_the_cent');
    expect(er.tax_amount).toBe(1007.02);
    expect(er.breakdown).toEqual({
      em_fija: 358.97, em_excedente: 0, prestaciones_dinero: 34.71, gmp: 52.06, invalidez_vida: 86.77,
      guarderias: 49.59, riesgo_trabajo: 26.95, cesantia_vejez: 298.8, retiro: 99.17,
    });
  });

  it('ACCEPTANCE · SBC 874.42: worker 342.87, employer 2,354.46', async () => {
    const ee = await worker(874.42, 'per_branch_to_the_cent');
    expect(ee.tax_amount).toBe(342.87);
    expect(ee.breakdown).toEqual({
      em_excedente: 31.35, prestaciones_dinero: 32.79, gmp: 49.19, invalidez_vida: 81.98, cesantia_vejez: 147.56,
    });
    const er = await employer(874.42, 'per_branch_to_the_cent');
    expect(er.tax_amount).toBe(2354.46);
    expect(er.breakdown).toEqual({
      em_fija: 358.97, em_excedente: 86.21, prestaciones_dinero: 91.81, gmp: 137.72, invalidez_vida: 229.54,
      guarderias: 131.16, riesgo_trabajo: 71.29, cesantia_vejez: 985.43, retiro: 262.33,
    });
  });

  it('the branches stated add up to the total to the cent, and the notes list them', async () => {
    for (const sbc of [330.57, 874.42, 5000]) {
      const ee = await worker(sbc, 'per_branch_to_the_cent');
      const er = await employer(sbc, 'per_branch_to_the_cent');
      expect(cents(ee.breakdown), `worker ${sbc}`).toBe(String(Math.round(ee.tax_amount * 100)));
      expect(cents(er.breakdown), `employer ${sbc}`).toBe(String(Math.round(er.tax_amount * 100)));
    }
    expect((await worker(330.57, 'per_branch_to_the_cent')).notes).toMatch(
      /Branches \(per_branch_to_the_cent\): em_excedente 0\.00, prestaciones_dinero 12\.40, gmp 18\.59, invalidez_vida 30\.99, cesantia_vejez 55\.78 = 117\.76$/
    );
  });
});

describe('the rule is the entity\'s, never the engine\'s', () => {
  it('both IMSS engines refuse to compute without it', async () => {
    await expect(worker(330.57)).rejects.toThrow(/imss_quota_rounding/);
    await expect(employer(330.57)).rejects.toThrow(/imss_quota_rounding/);
  });

  it('a worker with no SBC owes nothing and needs no rule', async () => {
    expect((await worker(0)).tax_amount).toBe(0);
  });

  it('the reader returns the entity\'s answer and refuses a value it does not know', async () => {
    const answer = (value: string) =>
      vi.mocked(getPolicy).mockResolvedValueOnce({ key: IMSS_QUOTA_ROUNDING_POLICY, value, defined: true, question: 'q', rationale: null } as never);
    answer('per_branch_to_the_cent');
    expect(await readImssQuotaRounding({ tenantId: 't', entityId: 'e' })).toBe('per_branch_to_the_cent');
    expect(getPolicy).toHaveBeenLastCalledWith({ tenantId: 't', entityId: 'e' }, 'imss_quota_rounding', undefined);
    answer('total_to_the_cent');
    expect(await readImssQuotaRounding({ tenantId: 't', entityId: 'e' })).toBe('total_to_the_cent');
    answer('to_the_peso');
    await expect(readImssQuotaRounding({ tenantId: 't', entityId: 'e' })).rejects.toThrow(/to_the_peso/);
  });
});

describe('INFONAVIT 5 % in Decimal, half-up: one branch, the same under both answers', () => {
  const infonavit = async (sbc: number) =>
    (await new MexicoInfonavitEmployerCalculator().calculate({ ...PERIOD, sbc_daily: sbc })).tax_amount;

  it('ACCEPTANCE · 874.42 × 15 × 5 % = 655.815 → 655.82', async () => {
    expect(await infonavit(874.42)).toBe(655.82);
  });

  it('301.78 × 15 × 5 % = 226.335 → 226.34, where binary floating point gave 226.33', async () => {
    expect(Math.round(301.78 * 0.05 * 15 * 100) / 100).toBe(226.33);
    expect(await infonavit(301.78)).toBe(226.34);
  });
});
