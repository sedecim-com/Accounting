import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>(
    '../../../src/services/payroll/tax-engine/tax-tables.js'
  );
  return { ...actual, getTaxParameters: vi.fn() };
});

import { UsStateSutaCalculator } from '../../../src/services/payroll/usa/state/state-tax-calculator.js';
import { getTaxParameters } from '../../../src/services/payroll/tax-engine/tax-tables.js';
import { AppError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-514 · SUTA REFUSES BY KEY INSTEAD OF USING A LITERAL (#662)
//
// The calculator read suta_wage_base and suta_default_rate from the state's
// tax_parameters row and fell back to 7,000 and 2.7 % when one was missing: a
// state row without its base charged on a base no law names. Now a missing key
// stops the paycheck and names it (TAX_PARAMETER_MISSING). The state figures
// themselves are part 2 of this task.
//
// Hand figures (a synthetic row, not law): base 9,000, rate 2.7 %;
//   2,000 with YTD 8,000 → 1,000 under the base × 0.027 = 27.00.
// ============================================================

const mockParams = getTaxParameters as unknown as Mock;
const input = { pay_frequency: 'biweekly' as const, tax_year: 2026, taxable_wages: 2000, ytd_wages: 8000 };

beforeEach(() => {
  mockParams.mockReset();
  mockParams.mockResolvedValue({ suta_wage_base: 9000, suta_default_rate: 0.027 });
});

describe('SUTA reads its two keys or refuses by key', () => {
  it('charges the default rate on what is left under the base: 27.00', async () => {
    const r = await new UsStateSutaCalculator('TX').calculate(input);
    expect(r.taxable_wages_used).toBe(1000);
    expect(r.tax_amount).toBe(27);
  });

  it('an experience rate replaces the default rate, and the row may then lack it', async () => {
    mockParams.mockResolvedValue({ suta_wage_base: 9000 });
    const r = await new UsStateSutaCalculator('TX').calculate({ ...input, experience_rate: 0.01 });
    expect(r.tax_amount).toBe(10);
  });

  it.each(['suta_wage_base', 'suta_default_rate'])('a row without %s refuses, naming it', async (missing) => {
    const row: Record<string, number> = { suta_wage_base: 9000, suta_default_rate: 0.027 };
    delete row[missing];
    mockParams.mockResolvedValue(row);
    const err = await new UsStateSutaCalculator('TX').calculate(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('TAX_PARAMETER_MISSING');
    expect((err as AppError).messageKey).toMatchObject({
      key: 'error.TAX_PARAMETER_MISSING',
      params: { parameter: missing, jurisdiction: 'US-TX', taxYear: 2026 },
    });
  });

  it('no SUTA literal is left in the calculator', () => {
    const code = readFileSync(join(process.cwd(), 'src/services/payroll/usa/state/state-tax-calculator.ts'), 'utf8');
    expect(code).not.toMatch(/suta_wage_base \|\||suta_default_rate \|\||\|\| 7000|\|\| 0\.027/);
  });
});
