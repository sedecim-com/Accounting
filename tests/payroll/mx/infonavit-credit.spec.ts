import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// THE INFONAVIT CREDIT DISCOUNT COMES FROM THE LAW (#1076, MNE-001-925)
//
// Part 1. Ley del INFONAVIT art. 35 and its Transitorio Sexto (DOF 06-01-1997):
// the discounts are paid by BIMESTER; Transitorio Décimo Primero (DOF
// 21-02-2025) speaks of the credit's «mensualidad». A fixed quota is a monthly
// amount, so a bimester owes two of them, spread over its days. A credit in
// «veces» needed the UMI, which could not be read from an official source: it
// was refused by key, never deducted with the minimum wage × factor × days
// (computed since part 3, below).
//
// Part 2, read on 2026-12-02:
//   · the damage insurance, a fixed amount a bimester the SUA adds to every
//     amortization (IMSS, SUA manual «Pago Global» p. 15; SUA FAQ: $15.00),
//     withheld «por la parte proporcional» of each payment: 15 × days / days
//     of its bimester, a row of legal_parameters (migration 360);
//   · a percentage is on the SBC «sin límite superior salarial» (RIPAED art. 42);
//   · who earns one general minimum wage of the zone is discounted at most
//     «veinte por ciento del mismo» (RIPAED art. 47; LFT art. 97 fr. III).
// Part 3, read on 2026-12-15: a credit in «veces» is a MONTHLY factor of the
// UMI (IMSS, SUA manual «Trabajadores», p. 32: «Factor de Descuento
// (Mensual)»), so a month owes factor × UMI and a bimester two of them, spread
// over its days like a fixed quota, with the insurance and under the same
// ceiling. The UMI is the «Valor INFONAVIT» table of the IMSS's SUA 3.7.1:
// 100.81 a day from 2024-01-01, 2025-01-01 and 2026-01-01 (migration 378) and,
// by the law that froze the installment, from 2027-01-01 (migration 428). It is
// a value OF ITS YEAR: a day of 2028 with only the 2027 row refuses by key.
// Figures worked by hand; the tax_parameters row is the seeded 2026 one.
// ============================================================

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/today.js', () => ({ todayFor: vi.fn(async () => '2026-11-30') }));

import { query } from '../../../src/database/connection.js';
import { MexicoInfonavitCreditCalculator } from '../../../src/services/payroll/mx/infonavit-calculator.js';
import { AppError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const calc = new MexicoInfonavitCreditCalculator();

const INSURANCE = 'infonavit.damage_insurance_per_bimester';
const CEILING = 'infonavit.minimum_wage_discount_ceiling';
const UMI = 'infonavit.umi_daily';

interface Row { value: string; unit: string; effectiveFrom: string }
/** The rows migrations 360, 378 and 428 load, by key, oldest first. */
let law: Record<string, Row[] | undefined>;
const umiOf = (year: number): Row => ({ value: '100.8100', unit: 'MXN', effectiveFrom: `${year}-01-01` });

/** The credit of one employee over a period: SBC 500.00 a day unless said, the 2026 row. */
function credit(
  credit_type: 'factor' | 'vsm' | 'pesos',
  credit_value: number,
  period_start?: string,
  period_end?: string,
  extra: { sbc_daily?: number; minimum_wage_daily?: string } = {}
) {
  return calc.calculate({
    taxable_wages: 7500,
    pay_frequency: 'quincenal',
    tax_year: Number((period_start ?? '2026').slice(0, 4)),
    period_start,
    period_end,
    days_in_period: 15,
    sbc_daily: extra.sbc_daily ?? 500,
    credit_type,
    credit_value,
    employee_id: 'emp-925',
    minimum_wage_daily: extra.minimum_wage_daily,
  } as Parameters<typeof calc.calculate>[0]);
}

beforeEach(() => {
  law = {
    [INSURANCE]: [{ value: '15.0000', unit: 'MXN', effectiveFrom: '2006-01-01' }],
    [CEILING]: [{ value: '0.2000', unit: 'rate', effectiveFrom: '2012-02-11' }],
    [UMI]: [umiOf(2024), umiOf(2025), umiOf(2026), umiOf(2027)],
  };
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
    if (/FROM tax_parameters/.test(sql)) {
      return { rows: [{ params: { uma_daily: 117.31, salario_minimo_general_diario: 315.04 } }] };
    }
    if (/FROM legal_parameters/.test(sql)) {
      const [jurisdiction, key, onDate] = params as string[];
      const rows = jurisdiction === 'MX' ? law[key] ?? [] : [];
      // The row in force is the latest that starts on or before the day; the second probe of a
      // refusal (the earliest row of the key) asks with two parameters.
      const row = onDate === undefined ? rows[0] : rows.filter((r) => r.effectiveFrom <= onDate).at(-1);
      if (!row) return { rows: [] };
      return {
        rows: [{
          jurisdiction, key, value: row.value, unit: row.unit, effectiveFrom: row.effectiveFrom,
          sourceUrl: 'https://www.imss.gob.mx/', sourceNote: 'test',
        }],
      };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
});

describe('a fixed quota (pesos) is two monthly installments and the damage insurance, spread over the days of the bimester', () => {
  it('ACCEPTANCE: 1,650.00 a month, 1–15 Nov 2026 (bimester Nov–Dec, 61 days): (3,300 + 15) × 15 / 61 = 815.16', async () => {
    const out = await credit('pesos', 1650, '2026-11-01', '2026-11-15');
    // Part 1 gave 811.48: the quota alone.
    expect(out.tax_amount).toBe(815.16);
    expect(out.notes).toMatch(/damage insurance 3\.69/);
  });

  it('16–31 Dec 2026 is sixteen days of the same bimester: 3,315 × 16 / 61 = 869.51', async () => {
    expect((await credit('pesos', 1650, '2026-12-16', '2026-12-31')).tax_amount).toBe(869.51);
  });

  it('a week across two bimesters, 25 Feb–3 Mar 2026: 3,315 × (4/59 + 3/61) = 387.78', async () => {
    expect((await credit('pesos', 1650, '2026-02-25', '2026-03-03')).tax_amount).toBe(387.78);
  });

  it('without the dates of the period the bimester is unknown: refused by key, nothing invented', async () => {
    for (const type of ['pesos', 'factor'] as const) {
      const err = await credit(type, type === 'pesos' ? 1650 : 0.2).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('INFONAVIT_CREDIT_NEEDS_PERIOD');
      expect((err as AppError).messageKey?.key).toBe('error.INFONAVIT_CREDIT_NEEDS_PERIOD');
    }
  });
});

describe('a percentage (factor) is the SBC with no upper limit × rate × days, plus the insurance', () => {
  it('ACCEPTANCE: 20 % of an SBC of 500.00 for fifteen days is 1,500.00 + 15 × 15 / 61 = 1,503.69', async () => {
    expect((await credit('factor', 0.2, '2026-11-01', '2026-11-15')).tax_amount).toBe(1503.69);
  });

  it('an SBC of 3,500.00 is over 25 UMA (2,932.75) and is not capped: 3,500 × 0.25 × 15 + 3.6885 = 13,128.69', async () => {
    // Develop capped it: 2,932.75 × 0.25 × 15 = 10,997.81 (RIPAED art. 42: «sin límite superior salarial»).
    expect((await credit('factor', 0.25, '2026-11-01', '2026-11-15', { sbc_daily: 3500 })).tax_amount).toBe(13128.69);
  });
});

describe('a credit in «veces» is a monthly factor of the UMI, two a bimester spread over its days, plus the insurance', () => {
  it('ACCEPTANCE: 15.2 times, 1–15 Nov 2026: (2 × 15.2 × 100.81 + 15) × 15 / 61 = 757.28, never 315.04 × 15.2 × 15 = 71,829.12', async () => {
    // 15.2 × 100.81 = 1,532.312 a month; the bimester Nov–Dec owes 3,064.624 and 15.00 of insurance in 61 days.
    const out = await credit('vsm', 15.2, '2026-11-01', '2026-11-15');
    expect(out.tax_amount).toBe(757.28);
    expect(out.notes).toMatch(/damage insurance 3\.69/);
    expect(out.notes).toMatch(/UMI 100\.81 a day from 2026-01-01/);
  });

  it('16–31 Dec 2026 is sixteen days of the same bimester: 3,079.624 × 16 / 61 = 807.77', async () => {
    expect((await credit('vsm', 15.2, '2026-12-16', '2026-12-31')).tax_amount).toBe(807.77);
  });

  it('a week across two bimesters, 25 Feb–3 Mar 2026: 3,079.624 × (4/59 + 3/61) = 360.24', async () => {
    expect((await credit('vsm', 15.2, '2026-02-25', '2026-03-03')).tax_amount).toBe(360.24);
  });

  it('each year reads its own row: 1–15 Nov 2025 is the 2025 row (100.81, the 0 % update), 757.28', async () => {
    const out = await credit('vsm', 15.2, '2025-11-01', '2025-11-15');
    expect(out.tax_amount).toBe(757.28);
    expect(out.notes).toMatch(/from 2025-01-01/);
  });

  it('the UMI follows its row: a different value of the year is the one used', async () => {
    law[UMI] = [umiOf(2024), umiOf(2025), { value: '110.0000', unit: 'MXN', effectiveFrom: '2026-01-01' }];
    // (2 × 15.2 × 110 + 15) × 15 / 61 = 3,359 × 15 / 61 = 825.98
    expect((await credit('vsm', 15.2, '2026-11-01', '2026-11-15')).tax_amount).toBe(825.98);
  });

  it('ACCEPTANCE: 1–15 Jan 2027 is the 2027 row, in a bimester of 59 days: 3,079.624 × 15 / 59 = 782.96', async () => {
    const out = await credit('vsm', 15.2, '2027-01-01', '2027-01-15');
    expect(out.tax_amount).toBe(782.96);
    expect(out.notes).toMatch(/from 2027-01-01/);
  });

  it('a fortnight across the new year takes each day with its row: 3,079.624 × (7/61 + 8/59) = 770.98', async () => {
    expect((await credit('vsm', 15.2, '2026-12-25', '2027-01-08')).tax_amount).toBe(770.98);
  });

  it('a day of 2028 with no 2028 row refuses by key, never the 2027 value: LEGAL_PARAMETER_NOT_IN_FORCE', async () => {
    const err = await credit('vsm', 15.2, '2028-01-01', '2028-01-15').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(422);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey?.params).toMatchObject({
      key: UMI, jurisdiction: 'MX', date: '2028-01-01', gap: 'never_loaded',
    });
  });

  it('a fortnight into a year with no row refuses too: its January days have no UMI of their year', async () => {
    const err = await credit('vsm', 15.2, '2027-12-25', '2028-01-08').catch((e: unknown) => e);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey?.params).toMatchObject({ key: UMI, date: '2028-01-01' });
  });

  it('before the first row loaded it refuses by key, naming the day that row starts', async () => {
    const err = await credit('vsm', 15.2, '2023-11-01', '2023-11-15').catch((e: unknown) => e);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey?.params).toMatchObject({ key: UMI, date: '2023-11-01', from: '2024-01-01' });
  });

  it('a fixed quota and a percentage never read the UMI: with no UMI row they compute as before', async () => {
    law[UMI] = undefined;
    expect((await credit('pesos', 1650, '2026-11-01', '2026-11-15')).tax_amount).toBe(815.16);
    expect((await credit('factor', 0.2, '2026-11-01', '2026-11-15')).tax_amount).toBe(1503.69);
  });
});

describe('who earns the minimum wage is discounted at most 20 % of it (RIPAED art. 47, LFT art. 97 fr. III)', () => {
  it('ACCEPTANCE: 2,500.00 a month is 5,015 × 15 / 61 = 1,233.20, capped at 0.20 × 315.04 × 15 = 945.12', async () => {
    const out = await credit('pesos', 2500, '2026-11-01', '2026-11-15', { sbc_daily: 330.57, minimum_wage_daily: '315.04' });
    expect(out.tax_amount).toBe(945.12);
    expect(out.notes).toMatch(/capped at 945\.12/);
    expect(out.notes).toMatch(/1233\.20/);
  });

  it('under the ceiling nothing changes: 1,650.00 a month is 815.16, below 945.12', async () => {
    const out = await credit('pesos', 1650, '2026-11-01', '2026-11-15', { sbc_daily: 330.57, minimum_wage_daily: '315.04' });
    expect(out.tax_amount).toBe(815.16);
    expect(out.notes).not.toMatch(/capped/);
  });

  it('a credit in «veces» is capped the same: 20 times is 4,047.40 × 15 / 61 = 995.26, capped at 945.12', async () => {
    const out = await credit('vsm', 20, '2026-11-01', '2026-11-15', { sbc_daily: 330.57, minimum_wage_daily: '315.04' });
    expect(out.tax_amount).toBe(945.12);
    expect(out.notes).toMatch(/995\.26 capped at 945\.12/);
  });

  it('someone above the minimum is never capped: 2,500.00 a month is 1,233.20', async () => {
    expect((await credit('pesos', 2500, '2026-11-01', '2026-11-15')).tax_amount).toBe(1233.2);
  });
});

describe('the two figures are rows of the law: without them the paycheck refuses by key, with no constant behind', () => {
  it('no damage insurance in force on the day → LEGAL_PARAMETER_NOT_IN_FORCE naming the key', async () => {
    law[INSURANCE] = undefined;
    const err = await credit('pesos', 1650, '2026-11-01', '2026-11-15').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey?.params).toMatchObject({ key: INSURANCE, jurisdiction: 'MX', date: '2026-11-01' });
  });

  it('no ceiling in force for a minimum-wage worker → LEGAL_PARAMETER_NOT_IN_FORCE; above the minimum it is not read', async () => {
    law[CEILING] = undefined;
    const err = await credit('pesos', 2500, '2026-11-01', '2026-11-15', { minimum_wage_daily: '315.04' }).catch((e: unknown) => e);
    expect((err as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((err as AppError).messageKey?.params).toMatchObject({ key: CEILING });
    expect((await credit('pesos', 2500, '2026-11-01', '2026-11-15')).tax_amount).toBe(1233.2);
  });

  it('the insurance follows its row: a later value is read on the days it rules', async () => {
    law[INSURANCE] = [{ value: '30.0000', unit: 'MXN', effectiveFrom: '2006-01-01' }];
    // (3,300 + 30) × 15 / 61 = 818.85
    expect((await credit('pesos', 1650, '2026-11-01', '2026-11-15')).tax_amount).toBe(818.85);
  });
});
