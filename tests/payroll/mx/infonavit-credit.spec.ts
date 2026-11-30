import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// THE INFONAVIT CREDIT DISCOUNT COMES FROM THE LAW (#1076, MNE-001-925, part 1)
//
// Ley del INFONAVIT art. 35 and its Transitorio Sexto (DOF 06-01-1997): the
// discounts are paid by BIMESTER; Transitorio Décimo Primero (DOF 21-02-2025)
// speaks of the credit's «mensualidad». A fixed quota is a monthly amount, so
// a bimester owes two of them, spread over its days. A credit in «veces» needs
// the UMI, which could not be read from the Institute: it is refused by key,
// never deducted with the minimum wage × factor × days (71,829.12 a fortnight).
// Figures worked by hand; the tax_parameters row is the seeded 2026 one.
// ============================================================

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/services/policy/today.js', () => ({ todayFor: vi.fn(async () => '2026-11-30') }));

import { query } from '../../../src/database/connection.js';
import { MexicoInfonavitCreditCalculator } from '../../../src/services/payroll/mx/infonavit-calculator.js';
import { AppError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const calc = new MexicoInfonavitCreditCalculator();

/** The credit of one employee over a period: SBC 500.00 a day, the 2026 row. */
function credit(credit_type: 'factor' | 'vsm' | 'pesos', credit_value: number, period_start?: string, period_end?: string) {
  return calc.calculate({
    taxable_wages: 7500,
    pay_frequency: 'quincenal',
    tax_year: Number((period_start ?? '2026').slice(0, 4)),
    period_start,
    period_end,
    days_in_period: 15,
    sbc_daily: 500,
    credit_type,
    credit_value,
    employee_id: 'emp-925',
  } as Parameters<typeof calc.calculate>[0]);
}

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM tax_parameters/.test(sql)) {
      return { rows: [{ params: { uma_daily: 117.31, salario_minimo_general_diario: 315.04 } }] };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
});

describe('a fixed quota (pesos) is two monthly installments spread over the days of the bimester', () => {
  it('ACCEPTANCE: 1,650.00 a month, 1–15 Nov 2026 (bimester Nov–Dec, 61 days): 3,300 × 15 / 61 = 811.48', async () => {
    const out = await credit('pesos', 1650, '2026-11-01', '2026-11-15');
    expect(out.tax_amount).toBe(811.48);
  });

  it('16–31 Dec 2026 is sixteen days of the same bimester: 3,300 × 16 / 61 = 865.57', async () => {
    expect((await credit('pesos', 1650, '2026-12-16', '2026-12-31')).tax_amount).toBe(865.57);
  });

  it('a week across two bimesters, 25 Feb–3 Mar 2026: 3,300 × (4/59 + 3/61) = 386.02', async () => {
    expect((await credit('pesos', 1650, '2026-02-25', '2026-03-03')).tax_amount).toBe(386.02);
  });

  it('without the dates of the period the bimester is unknown: refused by key, nothing invented', async () => {
    const err = await credit('pesos', 1650).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('INFONAVIT_CREDIT_NEEDS_PERIOD');
    expect((err as AppError).messageKey?.key).toBe('error.INFONAVIT_CREDIT_NEEDS_PERIOD');
  });
});

describe('a credit in «veces» is refused until the UMI is a dated row', () => {
  it('ACCEPTANCE: 15.2 times, 1–15 Nov 2026 is refused by key, never 315.04 × 15.2 × 15 = 71,829.12', async () => {
    const err = await credit('vsm', 15.2, '2026-11-01', '2026-11-15').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(422);
    expect((err as AppError).code).toBe('INFONAVIT_CREDIT_IN_TIMES_NOT_COMPUTED');
    expect((err as AppError).messageKey).toEqual({
      key: 'error.INFONAVIT_CREDIT_IN_TIMES_NOT_COMPUTED',
      params: { employee: 'emp-925', value: '15.2' },
    });
    expect((err as AppError).message).toMatch(/emp-925/);
  });
});

describe('a percentage (factor) stays the SBC of art. 29 fr. II × rate × days', () => {
  it('20 % of an SBC of 500.00 for fifteen days is 1,500.00', async () => {
    expect((await credit('factor', 0.2, '2026-11-01', '2026-11-15')).tax_amount).toBe(1500);
  });
});
