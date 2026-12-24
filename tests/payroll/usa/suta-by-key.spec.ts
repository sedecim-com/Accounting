import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, findLegalParametersAt: vi.fn() };
});

import {
  UsStateSdiCalculator, UsStateSitCalculator, UsStateSutaCalculator,
} from '../../../src/services/payroll/usa/state/state-tax-calculator.js';
import { findLegalParametersAt } from '../../../src/services/jurisdiction/legal-parameters.js';
import { AppError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-514 · A STATE TAX REFUSES BY KEY INSTEAD OF USING A LITERAL (#662)
//
// SUTA fell back to 7,000 and 2.7 % when its row lacked one of the two: a state without
// its base charged on a base no law names. Now a missing figure stops the paycheck and
// names it, and every figure is the state's row of legal_parameters on the PAY date
// (part 2): US_STATE_FIGURES_NOT_LOADED names the state, the year and the keys.
//
// Hand figures (synthetic rows, not law): base 9,000, rate 2.7 %;
//   2,000 with YTD 8,000 → 1,000 under the base × 0.027 = 27.00.
//   A flat 5 % with an exemption of 2,600: (2,000 × 26 − 2,600) × 0.05 ÷ 26 = 95.00.
// ============================================================

const mockRows = findLegalParametersAt as unknown as Mock;
const input = {
  pay_frequency: 'biweekly' as const, tax_year: 2026, pay_date: '2026-06-19', taxable_wages: 2000, ytd_wages: 8000,
};

/** Rows of legal_parameters by key, in force since 1 January 2026. */
function hold(rows: Record<string, string | null>): void {
  mockRows.mockResolvedValue(new Map(Object.entries(rows).map(([key, value]) => [key, { key, value, effectiveFrom: '2026-01-01' }])));
}

async function refusal(calculation: Promise<unknown>): Promise<AppError> {
  const err = await calculation.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe('US_STATE_FIGURES_NOT_LOADED');
  return err as AppError;
}

beforeEach(() => {
  mockRows.mockReset();
  hold({ 'suta.wage_base.TX': '9000', 'suta.new_employer_rate.TX': '0.0270' });
});

describe('SUTA reads its two keys or refuses by key', () => {
  it('charges the default rate on what is left under the base: 27.00', async () => {
    const r = await new UsStateSutaCalculator('TX').calculate(input);
    expect(r.taxable_wages_used).toBe(1000);
    expect(r.tax_amount).toBe(27);
  });

  it('an experience rate replaces the default rate, and the row may then lack it', async () => {
    hold({ 'suta.wage_base.TX': '9000' });
    const r = await new UsStateSutaCalculator('TX').calculate({ ...input, experience_rate: 0.01 });
    expect(r.tax_amount).toBe(10);
  });

  it.each(['suta.wage_base.TX', 'suta.new_employer_rate.TX'])('a state without %s refuses, naming it, the state and the year', async (missing) => {
    const rows: Record<string, string> = { 'suta.wage_base.TX': '9000', 'suta.new_employer_rate.TX': '0.0270' };
    delete rows[missing];
    hold(rows);
    const err = await refusal(new UsStateSutaCalculator('TX').calculate(input));
    expect(err.messageKey).toMatchObject({ key: 'error.US_STATE_FIGURES_NOT_LOADED', params: { missing, state: 'TX', year: '2026' } });
  });

  it.each([null, '', 'pending'])('a row whose value is %j is no figure, never a zero', async (value) => {
    hold({ 'suta.wage_base.TX': value, 'suta.new_employer_rate.TX': '0.0270' });
    expect((await refusal(new UsStateSutaCalculator('TX').calculate(input))).message).toContain('suta.wage_base.TX');
  });

  it('reads the figures of the PAY date, not of the period label, and not at all when the run brings them', async () => {
    await new UsStateSutaCalculator('TX').calculate({ ...input, tax_year: 2025 });
    expect(mockRows).toHaveBeenCalledTimes(1);
    expect(mockRows.mock.calls[0][2]).toBe('2026-06-19');
    mockRows.mockClear();
    const us_state = {
      state: 'TX', onDate: '2026-06-19', values: { sutaWageBase: 9000, sutaNewEmployerRate: 0.01 }, needed: [], since: {},
    };
    expect((await new UsStateSutaCalculator('TX').calculate({ ...input, us_state })).tax_amount).toBe(10);
    expect(mockRows).not.toHaveBeenCalled();
  });

  it('a figure of the year before the pay date is not used: the refusal names it and since when it rules', async () => {
    const error = await refusal(new UsStateSutaCalculator('TX').calculate({ ...input, pay_date: '2027-01-02' }));
    expect(error.messageKey?.params).toMatchObject({
      state: 'TX', year: '2027', missing: 'suta.wage_base.TX (the last one loaded rules from 2026-01-01)',
    });
  });

  it('no figure is left in the calculators', () => {
    const code = readFileSync(join(process.cwd(), 'src/services/payroll/usa/state/state-tax-calculator.ts'), 'utf8');
    expect(code).not.toMatch(/\|\| 0\)|\|\| 7000|\|\| 0\.027|getTaxParameters/);
  });
});

describe('the disability contribution (SDI)', () => {
  it.each(['TX', 'FL', 'IL'])('%s has none: 0 with no row', async (state) => {
    expect((await new UsStateSdiCalculator(state).calculate(input)).tax_amount).toBe(0);
  });

  it.each(['CA', 'NY', 'NJ'])('%s without its rate refuses instead of withholding 0.00', async (state) => {
    expect((await refusal(new UsStateSdiCalculator(state).calculate(input))).message).toContain(`sdi.employee_rate.${state}`);
  });

  it('a loaded rate of 0 is an answer: a state somebody loaded as having none', async () => {
    hold({ 'sdi.employee_rate.CO': '0' });
    expect((await new UsStateSdiCalculator('CO').calculate(input)).tax_amount).toBe(0);
  });
});

describe('the income tax of a state with one rate (SIT)', () => {
  it('withholds the flat rate over the exemption: 95.00', async () => {
    hold({ 'sit.flat_rate.IL': '0.05', 'sit.personal_exemption.IL': '2600' });
    expect((await new UsStateSitCalculator('IL').calculate(input)).tax_amount).toBe(95);
  });

  it.each(['IL', 'PA'])('%s with a rate and no exemption refuses: a missing exemption is not an exemption of zero', async (state) => {
    hold({ [`sit.flat_rate.${state}`]: '0.05' });
    expect((await refusal(new UsStateSitCalculator(state).calculate(input))).message).toContain(`sit.personal_exemption.${state}`);
  });

  it('Illinois without its rate refuses naming it, and looks for no table', async () => {
    expect((await refusal(new UsStateSitCalculator('IL').calculate(input))).message).toContain('sit.flat_rate.IL');
  });
});
