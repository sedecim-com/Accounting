import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
}));
// The real reader, wrapped: the calculator tests below still read the law
// through the mocked `query`, and the excess-rule tests answer for it once.
vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async (original) => {
  const actual = await original<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>();
  return { ...actual, legalParameterAt: vi.fn(actual.legalParameterAt) };
});

import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { MexicoSubsidioEmpleoCalculator } from '../../../src/services/payroll/mx/isr-calculator.js';
import {
  EMPLOYMENT_SUBSIDY_ROUNDING_POLICY,
  EMPLOYMENT_SUBSIDY_SEPARATE_RUN_POLICY,
  employmentSubsidyForPeriod,
  readEmploymentSubsidyRounding,
  readEmploymentSubsidySeparateRun,
  isSeparatePaycheck,
  subsidyOfPaycheckInPeriod,
  otherPaychecksInPeriod,
  subsidyDaysInPeriod,
  EMPLOYMENT_SUBSIDY_EXCESS_LAW,
  applyEmploymentSubsidy,
  readEmploymentSubsidyExcessRule,
  subsidyWithinMonthlyCeiling,
  readEmploymentSubsidyEligibilityBase,
  EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY,
  type EmploymentSubsidyRounding,
} from '../../../src/services/payroll/mx/employment-subsidy.js';
import {
  legalParameterAt,
  LegalParameterUnavailableError,
} from '../../../src/services/jurisdiction/legal-parameters.js';
import { LEGAL_PARAMETERS_SEED } from '../../../src/services/jurisdiction/legal-parameters-seed.js';
import { AccountingError } from '../../../src/utils/errors.js';
import { POLICY_CATALOG } from '../../../src/services/policy/pending-catalog.js';
import type { PayFrequency, TaxInput } from '../../../src/services/payroll/tax-engine/tax-engine.interface.js';

/**
 * THE 2026 EMPLOYMENT SUBSIDY (#298, MNE-001-064).
 *
 * Since the decree of 1 May 2024 the subsidy is a share of the MONTHLY UMA,
 * not the bracket table migration 009 seeded. For 2026 (DOF 31-12-2025) it is
 * 15.59 % of the 2025 UMA in January and 15.02 % of the 2026 UMA from
 * February; a period shorter than a month gets the monthly amount / 30.4 ×
 * its days. The decree does not say how to round, so that is a policy
 * (`subsidio_al_empleo_redondeo`), and the figures below are the ones the
 * owner fixed when deciding it (MNE-001-004).
 */

const mockQuery = query as unknown as Mock;
const mockGetPolicy = getPolicy as unknown as Mock;
const mockLegalParameterAt = legalParameterAt as unknown as Mock;

/** The rows migration 095 loads, as `legal_parameters` returns them. */
const LAW: Array<{ key: string; from: string; value: string }> = [
  { key: 'uma.monthly', from: '2025-02-01', value: '3439.4600' },
  { key: 'uma.monthly', from: '2026-02-01', value: '3566.2200' },
  { key: 'employment_subsidy.uma_monthly_rate', from: '2026-01-01', value: '0.1559' },
  { key: 'employment_subsidy.uma_monthly_rate', from: '2026-02-01', value: '0.1502' },
  { key: 'employment_subsidy.monthly_income_cap', from: '2026-01-01', value: '11492.6600' },
  // The rows of 2027, as migration 429 and the seed hold them (MNE-001-638).
  ...LEGAL_PARAMETERS_SEED
    .filter((p) => p.key.startsWith('employment_subsidy.') && p.effectiveFrom.startsWith('2027-'))
    .map((p) => ({ key: p.key, from: p.effectiveFrom, value: String(p.value) })),
];

beforeEach(() => {
  mockQuery.mockReset();
  mockGetPolicy.mockReset();
  mockQuery.mockImplementation(async (sql: string, args: unknown[]) => {
    // Restoring the migration 009 bracket table is the defect this slice
    // closes: any read of it fails the test outright.
    if (sql.includes('tax_tables')) throw new Error('the subsidy read the repealed 009 table');
    if (sql.includes('FROM legal_parameters')) {
      const [, key, onDate] = args as [string, string, string | undefined];
      const rows = LAW.filter((r) => r.key === key).sort((a, b) => (a.from < b.from ? 1 : -1));
      // The second read `legalParameterAt` makes only after a miss: the
      // earliest entry into force of the key, to word the error.
      if (onDate === undefined) return { rows: [{ effectiveFrom: rows.at(-1)?.from ?? null }] };
      const row = rows.find((r) => r.from <= onDate);
      return {
        rows: row
          ? [{
              jurisdiction: 'MX', key, value: row.value, unit: 'rate', effectiveFrom: row.from,
              sourceUrl: 'https://dof.gob.mx/', sourceNote: null,
            }]
          : [],
      };
    }
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  });
});

function input(
  wages: number,
  freq: PayFrequency,
  payDate: string,
  rounding: EmploymentSubsidyRounding = 'producto_al_centavo'
): TaxInput {
  return {
    taxable_wages: wages,
    pay_frequency: freq,
    tax_year: 2026,
    pay_date: payDate,
    employment_subsidy_rounding: rounding,
  };
}

const calc = new MexicoSubsidioEmpleoCalculator();

describe('the arithmetic of the two rounding modes', () => {
  const FEB = { umaMonthly: '3566.22', rate: '0.1502' };
  const JAN = { umaMonthly: '3439.46', rate: '0.1559' };

  const cases: Array<[string, typeof FEB, EmploymentSubsidyRounding, number | null, string]> = [
    ['producto, February to December, month', FEB, 'producto_al_centavo', null, '535.65'],
    ['producto, February to December, quincena', FEB, 'producto_al_centavo', 15, '264.30'],
    ['producto, February to December, week', FEB, 'producto_al_centavo', 7, '123.34'],
    ['producto, January, month', JAN, 'producto_al_centavo', null, '536.21'],
    ['producto, January, quincena', JAN, 'producto_al_centavo', 15, '264.58'],
    ['producto, January, week', JAN, 'producto_al_centavo', 7, '123.47'],
    ['diario, January, quincena', JAN, 'diario_al_centavo', 15, '264.60'],
    ['diario, February to December, quincena', FEB, 'diario_al_centavo', 15, '264.30'],
  ];
  for (const [name, law, rounding, days, expected] of cases) {
    it(`${name}: ${expected}`, () => {
      const r = employmentSubsidyForPeriod({ ...law, days, rounding });
      expect(r.period.toFixed(2)).toBe(expected);
    });
  }

  it('536.22 comes out of no mode: it is a rejected option, not a rounding', () => {
    for (const rounding of ['producto_al_centavo', 'diario_al_centavo'] as const) {
      expect(employmentSubsidyForPeriod({ ...JAN, days: null, rounding }).monthly.toFixed(2)).toBe('536.21');
      expect(employmentSubsidyForPeriod({ ...FEB, days: null, rounding }).monthly.toFixed(2)).toBe('535.65');
    }
  });

  it('the period derives from the ALREADY-ROUNDED monthly amount', () => {
    // A monthly figure on the half cent: 1000 × 0.100045 = 100.045, which
    // rounds half up to 100.05. Prorated from the unrounded 100.045 the
    // quincena would be 49.36; from the rounded 100.05 it is 49.37.
    const r = employmentSubsidyForPeriod({ umaMonthly: '1000', rate: '0.100045', days: 15, rounding: 'producto_al_centavo' });
    expect(r.monthly.toFixed(4)).toBe('100.0500');
    expect(r.period.toFixed(2)).toBe('49.37');
  });

  it('a monthly period is the monthly amount in both modes', () => {
    const d = employmentSubsidyForPeriod({ ...JAN, days: null, rounding: 'diario_al_centavo' });
    expect(d.period.toFixed(2)).toBe('536.21');
  });
});

describe('the days of each pay period', () => {
  it('seven for a week, fifteen for a quincena, none for a month', () => {
    expect(subsidyDaysInPeriod('weekly')).toBe(7);
    expect(subsidyDaysInPeriod('quincenal')).toBe(15);
    expect(subsidyDaysInPeriod('monthly')).toBeNull();
  });

  it('a period with no ISR tariff has no subsidy either: it is refused, not guessed', () => {
    for (const f of ['biweekly', 'semimonthly', 'annual'] as const) {
      expect(() => subsidyDaysInPeriod(f)).toThrow(/no employment subsidy rule/i);
    }
  });
});

describe('the calculator reads the law of the payment date, not the 009 table', () => {
  it('a wage under the cap paid in MARCH 2026 uses the UMA in force since February 1st', async () => {
    const q = await calc.calculate(input(3000, 'quincenal', '2026-03-13'));
    expect(q.tax_amount).toBe(264.3);
    expect(q.is_credit).toBe(true);
    expect((await calc.calculate(input(1500, 'weekly', '2026-03-13'))).tax_amount).toBe(123.34);
    expect((await calc.calculate(input(6000, 'monthly', '2026-03-31'))).tax_amount).toBe(535.65);
  });

  it('the same wage paid in JANUARY 2026 uses the 2025 UMA and the January rate', async () => {
    expect((await calc.calculate(input(3000, 'quincenal', '2026-01-15'))).tax_amount).toBe(264.58);
    expect((await calc.calculate(input(1500, 'weekly', '2026-01-16'))).tax_amount).toBe(123.47);
    expect((await calc.calculate(input(6000, 'monthly', '2026-01-31'))).tax_amount).toBe(536.21);
  });

  it('diario_al_centavo gives 264.60 for the January quincena', async () => {
    const q = await calc.calculate(input(3000, 'quincenal', '2026-01-15', 'diario_al_centavo'));
    expect(q.tax_amount).toBe(264.6);
  });

  // Decree of DOF 28-12-2026. 3,566.22 × 17.82 % = 635.5004 = 635.50; × 15 / 30.4 = 313.5691;
  // × 7 / 30.4 = 146.3322; the daily amount to the cent, 20.90, × 15 = 313.50.
  it('paid in JANUARY 2027 it is 17.82 % of the 2026 UMA, up to 12,699.39 a month; on 31 December 2026, still 15.02 %', async () => {
    expect((await calc.calculate(input(6000, 'monthly', '2027-01-29'))).tax_amount).toBe(635.5);
    expect((await calc.calculate(input(3000, 'quincenal', '2027-01-15'))).tax_amount).toBe(313.57);
    expect((await calc.calculate(input(1500, 'weekly', '2027-01-08'))).tax_amount).toBe(146.33);
    expect((await calc.calculate(input(3000, 'quincenal', '2027-01-15', 'diario_al_centavo'))).tax_amount).toBe(313.5);
    expect((await calc.calculate(input(12699.39, 'monthly', '2027-01-29'))).tax_amount).toBe(635.5);
    expect((await calc.calculate(input(12699.4, 'monthly', '2027-01-29'))).tax_amount).toBe(0);
    expect((await calc.calculate(input(6000, 'monthly', '2026-12-31'))).tax_amount).toBe(535.65);
    expect((await calc.calculate(input(12699.39, 'monthly', '2026-12-31'))).tax_amount).toBe(0);
  });

  it('the note says which law and which rounding produced the figure', async () => {
    const q = await calc.calculate(input(3000, 'quincenal', '2026-01-15'));
    expect(q.notes).toMatch(/0\.1559/);
    expect(q.notes).toMatch(/3439\.46/);
    expect(q.notes).toMatch(/producto_al_centavo/);
  });

  it('above the monthly income cap there is no subsidy', async () => {
    // 5 800 a quincena is 11 600 a month, over 11 492.66.
    expect((await calc.calculate(input(5800, 'quincenal', '2026-03-13'))).tax_amount).toBe(0);
    // And exactly on the cap still receives it: the decree says «no exceda».
    expect((await calc.calculate(input(11492.66, 'monthly', '2026-03-31'))).tax_amount).toBe(535.65);
  });

  it('without a payment date or a rounding it refuses instead of assuming one', async () => {
    await expect(calc.calculate({ taxable_wages: 3000, pay_frequency: 'quincenal', tax_year: 2026,
      employment_subsidy_rounding: 'producto_al_centavo' })).rejects.toThrow(/payment date/);
    await expect(calc.calculate({ taxable_wages: 3000, pay_frequency: 'quincenal', tax_year: 2026,
      pay_date: '2026-03-13' })).rejects.toThrow(/subsidio_al_empleo_redondeo/);
  });

  it('a payment date before the 2026 law was loaded fails closed', async () => {
    await expect(calc.calculate(input(3000, 'quincenal', '2025-12-15'))).rejects.toThrow(/was not in force/);
  });
});

describe('the policy and its reader', () => {
  it('the catalog declares the key with its two values and producto_al_centavo as default', () => {
    const spec = POLICY_CATALOG.find((p) => p.key === EMPLOYMENT_SUBSIDY_ROUNDING_POLICY);
    expect(spec?.options.map((o) => o.value)).toEqual(['producto_al_centavo', 'diario_al_centavo']);
    expect(spec?.defaultValue).toBe('producto_al_centavo');
  });

  it('reads the value of the entity', async () => {
    mockGetPolicy.mockResolvedValue({ key: EMPLOYMENT_SUBSIDY_ROUNDING_POLICY, value: 'diario_al_centavo', defined: true });
    await expect(readEmploymentSubsidyRounding({ tenantId: 't', entityId: 'e' })).resolves.toBe('diario_al_centavo');
    expect(mockGetPolicy).toHaveBeenCalledWith({ tenantId: 't', entityId: 'e' }, EMPLOYMENT_SUBSIDY_ROUNDING_POLICY, undefined);
  });

  it('an unknown value is named, not replaced by the first option', async () => {
    mockGetPolicy.mockResolvedValue({ key: EMPLOYMENT_SUBSIDY_ROUNDING_POLICY, value: 'truncar', defined: true });
    await expect(readEmploymentSubsidyRounding({ tenantId: 't' })).rejects.toThrow(/truncar/);
  });
});

// #430 · MNE-001-398: one subsidy per pay period, whatever the number of runs.
describe('the subsidy of a later paycheck of the same period', () => {
  it('the catalog declares the key with its two values and the recomputation as default', () => {
    const spec = POLICY_CATALOG.find((p) => p.key === EMPLOYMENT_SUBSIDY_SEPARATE_RUN_POLICY);
    expect(spec?.options.map((o) => o.value)).toEqual(['recompute_on_combined_income', 'none_on_separate_paycheck']);
    expect(spec?.defaultValue).toBe('recompute_on_combined_income');
  });

  it('reads the value of the entity, and names a value it does not know', async () => {
    mockGetPolicy.mockResolvedValue({ key: EMPLOYMENT_SUBSIDY_SEPARATE_RUN_POLICY, value: 'none_on_separate_paycheck' });
    await expect(readEmploymentSubsidySeparateRun({ tenantId: 't', entityId: 'e' })).resolves.toBe('none_on_separate_paycheck');
    expect(mockGetPolicy).toHaveBeenCalledWith({ tenantId: 't', entityId: 'e' }, EMPLOYMENT_SUBSIDY_SEPARATE_RUN_POLICY, undefined);
    mockGetPolicy.mockResolvedValue({ key: EMPLOYMENT_SUBSIDY_SEPARATE_RUN_POLICY, value: 'twice' });
    await expect(readEmploymentSubsidySeparateRun({ tenantId: 't' })).rejects.toThrow(/twice/);
  });

  it('recomputing credits only the difference, never a second subsidy and never below zero', () => {
    const later = (onCombinedIncome: string, alreadyCaused: string): string =>
      subsidyOfPaycheckInPeriod({
        treatment: 'recompute_on_combined_income', separate: true, own: '264.30', onCombinedIncome, alreadyCaused,
      }).toFixed(2);
    expect(later('264.30', '264.30')).toBe('0.00');
    expect(later('264.30', '0')).toBe('264.30');
    expect(later('0', '264.30')).toBe('0.00');
  });

  it('"none_on_separate_paycheck" zeroes the separate paycheck and leaves the regular one its own subsidy', () => {
    const none = (separate: boolean, alreadyCaused: string): string =>
      subsidyOfPaycheckInPeriod({
        treatment: 'none_on_separate_paycheck', separate, own: '264.30', onCombinedIncome: '0', alreadyCaused,
      }).toFixed(2);
    expect(none(true, '0')).toBe('0.00');
    // The regular fortnight calculated AFTER the aguinaldo run keeps its own.
    expect(none(false, '0')).toBe('264.30');
    // A second regular paycheck of the period still does not get it twice.
    expect(none(false, '264.30')).toBe('0.00');
  });

  it('the separate paycheck is told by what it is, not by when it was calculated', () => {
    const yearEndBonus = { earning_type: 'aguinaldo' };
    const salary = { earning_type: 'salary' };
    expect(isSeparatePaycheck('bonus', [yearEndBonus])).toBe(true);
    expect(isSeparatePaycheck('off_cycle', [salary])).toBe(true);
    expect(isSeparatePaycheck('regular', [yearEndBonus])).toBe(true);
    expect(isSeparatePaycheck('regular', [salary, yearEndBonus])).toBe(false);
    expect(isSeparatePaycheck('regular', [])).toBe(false);
  });

  it('reads the other runs of the period inside the tenant, leaving out the run being calculated', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        paychecks: 1, taxable: '1500.00', subsidy: '264.30',
        imss_employee: '35.63', imss_employer: '400.10', infonavit_employer: '75.00', infonavit_credit: '600.00',
        contribution_base: '1500.00', certified_leave_dates: ['2026-10-20'],
      }],
    });
    const r = await otherPaychecksInPeriod({
      tenantId: 't', employeeId: 'emp', payRunId: 'run', payPeriodId: 'per', payDate: '2026-10-30',
    });
    // MNE-001-1258: and the days of a leave the IMSS certified that their lines state.
    expect(r.certifiedLeaveDates).toEqual(['2026-10-20']);
    expect([r.paychecks, r.taxableIsr.toFixed(2), r.subsidy.toFixed(2)]).toEqual([1, '1500.00', '264.30']);
    // MNE-001-658: the same read brings what those paychecks charged of IMSS and INFONAVIT.
    expect([r.imssEmployee, r.imssEmployer, r.infonavitEmployer, r.infonavitCredit, r.contributionBase].map((d) => d.toFixed(2)))
      .toEqual(['35.63', '400.10', '75.00', '600.00', '1500.00']);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, args] = mockQuery.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toMatch(/SUM\(p\.imss_employee\)[\s\S]*SUM\(p\.imss_employer\)[\s\S]*SUM\(p\.infonavit_employer\)[\s\S]*SUM\(p\.infonavit_withheld\)/);
    expect(sql).toMatch(/p\.tenant_id = \$1/);
    expect(sql).toMatch(/pr\.id <> \$4/);
    expect(sql).toMatch(/pr\.status IN \('calculated', 'approved', 'paid'\)/);
    expect(args).toEqual([
      't', 'emp', 'per', 'run', 'imss_worker_quota_absorbed', '2026-10-30',
      'minimum_wage_isr_exemption', 'not_withheld', 'subsidy_credited_from_paychecks_not_withheld', 'imss_certified_leave',
      'employment_subsidy_recovery',
    ]);
  });

  // MNE-001-1009 (#1076). The same read tells the subsidy of the paychecks art. 96 spared from
  // what later paychecks already credited of it, from each paycheck's own details.
  it('brings the subsidy the paychecks art. 96 spared caused, and what later runs credited of it', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ paychecks: 2, subsidy: '264.30', subsidy_not_withheld: '264.30', subsidy_not_withheld_credited: '264.30' }],
    });
    const r = await otherPaychecksInPeriod({
      tenantId: 't', employeeId: 'emp', payRunId: 'run', payPeriodId: 'per', payDate: '2026-11-15',
    });
    expect([r.subsidyNotWithheld.toFixed(2), r.subsidyNotWithheldCredited.toFixed(2)]).toEqual(['264.30', '264.30']);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql] = mockQuery.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toMatch(/SUM\(p\.subsidio_empleo\) FILTER \(WHERE p\.calculation_details -> \$7 ->> 'treatment' = \$8\)/);
    expect(sql).toMatch(/SUM\(\(p\.calculation_details -> \$7 ->> \$9\)::numeric\)/);
    // A period with none of them reads zero.
    mockQuery.mockResolvedValueOnce({ rows: [{ paychecks: 0 }] });
    const none = await otherPaychecksInPeriod({
      tenantId: 't', employeeId: 'emp', payRunId: 'run', payPeriodId: 'per', payDate: '2026-11-15',
    });
    expect([none.subsidyNotWithheld.toFixed(2), none.subsidyNotWithheldCredited.toFixed(2)]).toEqual(['0.00', '0.00']);
  });

  // MNE-001-924 (LSS art. 36). The worker's quota an earlier paycheck's employer paid is stored on
  // the employer's side (1 007.03 + 117.77 = 1 124.80): it counts as the worker's quota already charged.
  it('counts a worker\'s quota the employer absorbed on the worker\'s side, read from the paycheck\'s own details', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        paychecks: 1, taxable: '4725.60', subsidy: '264.30', imss_employee: '0.00', imss_employer: '1124.80',
        imss_quota_absorbed: '117.77', infonavit_employer: '247.93', infonavit_credit: '0', contribution_base: '4958.55',
      }],
    });
    const r = await otherPaychecksInPeriod({
      tenantId: 't', employeeId: 'emp', payRunId: 'run', payPeriodId: 'per', payDate: '2026-11-15',
    });
    expect([r.imssEmployee.toFixed(2), r.imssEmployer.toFixed(2)]).toEqual(['117.77', '1007.03']);
    const [sql] = mockQuery.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toMatch(/SUM\(\(p\.calculation_details ->> \$5\)::numeric\)/);
  });
});

/**
 * THE SUBSIDY IN EXCESS OF THE ISR FOLLOWS THE LAW OF THE PAYMENT DATE
 * (#600, MNE-001-440, part 1 of 3).
 *
 * Until 30 April 2024 the employer handed the worker the part of the subsidy
 * the ISR did not absorb; from 1 May 2024 nothing is handed over. The rule is
 * a dated row of `legal_parameters`: the share of that excess paid in cash.
 */
describe('the subsidy in excess of the ISR, by the rule of the payment date', () => {
  const figures = (isr: number, subsidy: number, paidShare: 0 | 1) => {
    const r = applyEmploymentSubsidy(isr, subsidy, { paidShare });
    return [r.isrWithheld, r.subsidyCredited, r.paidInCash, r.excessNotPaid];
  };

  it('T1 · share 1 hands the excess to the worker in cash', () => {
    expect(figures(158.57, 406.62, 1)).toEqual(['0.0000', '158.5700', '248.0500', '0.0000']);
  });

  it('T2 · share 0 hands over nothing, and the excess is named instead of lost', () => {
    expect(figures(158.57, 406.62, 0)).toEqual(['0.0000', '158.5700', '0.0000', '248.0500']);
  });

  it('T2 · with the ISR above the subsidy both shares give the same result', () => {
    const absorbed = ['500.0000', '300.0000', '0.0000', '0.0000'];
    expect(figures(800, 300, 1)).toEqual(absorbed);
    expect(figures(800, 300, 0)).toEqual(absorbed);
  });

  it('a negative ISR or subsidy counts as zero under both shares', () => {
    expect(figures(100, -50, 0)).toEqual(['100.0000', '0.0000', '0.0000', '0.0000']);
    expect(figures(-10, 50, 1)).toEqual(['0.0000', '0.0000', '50.0000', '0.0000']);
  });

  const row = (value: string, effectiveFrom: string) => ({
    jurisdiction: 'MX', key: EMPLOYMENT_SUBSIDY_EXCESS_LAW, value, unit: 'rate', effectiveFrom,
    sourceUrl: 'https://dof.gob.mx/x', sourceNote: 'the decree',
  });

  it('T3 · reads 1.0000 and 0.0000 on the payment date, with the row that says so', async () => {
    mockLegalParameterAt.mockResolvedValueOnce(row('1.0000', '2014-01-01'));
    expect(await readEmploymentSubsidyExcessRule('2024-04-30')).toEqual({
      paidShare: 1, effectiveFrom: '2014-01-01', sourceUrl: 'https://dof.gob.mx/x', sourceNote: 'the decree',
    });
    const client = {} as never;
    mockLegalParameterAt.mockResolvedValueOnce(row('0.0000', '2024-05-01'));
    const rule = await readEmploymentSubsidyExcessRule('2024-05-01', client);
    expect([rule.paidShare, rule.effectiveFrom]).toEqual([0, '2024-05-01']);
    expect(mockLegalParameterAt).toHaveBeenLastCalledWith('MX', EMPLOYMENT_SUBSIDY_EXCESS_LAW, '2024-05-01', client);
  });

  it('T3 · refuses a share that is neither 0 nor 1, naming the key and the date', async () => {
    mockLegalParameterAt.mockResolvedValueOnce(row('0.5000', '2024-05-01'));
    const refused = await readEmploymentSubsidyExcessRule('2026-03-15').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(AccountingError);
    const e = refused as AccountingError;
    expect(e.code).toBe('EMPLOYMENT_SUBSIDY_EXCESS_RULE_UNKNOWN');
    for (const named of [EMPLOYMENT_SUBSIDY_EXCESS_LAW, '2026-03-15', '0.5000', '2024-05-01']) {
      expect(e.message).toContain(named);
      expect(e.localized('es')).toContain(named);
    }
    expect(e.localized('es')).not.toBe(e.message);
  });

  it('T3 · a missing row lets the error of the table through: no default lives in code', async () => {
    // Through the real reader and the mocked table, which holds no row of the key.
    const refused = await readEmploymentSubsidyExcessRule('2013-12-31').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(LegalParameterUnavailableError);
    expect((refused as LegalParameterUnavailableError).key).toBe(EMPLOYMENT_SUBSIDY_EXCESS_LAW);
  });

  it('T4 · the seed carries both rows, each with its official source', () => {
    const rows = LEGAL_PARAMETERS_SEED.filter((p) => p.key === EMPLOYMENT_SUBSIDY_EXCESS_LAW);
    expect(rows.map((p) => [p.jurisdiction, p.effectiveFrom, p.value, p.unit])).toEqual([
      ['MX', '2014-01-01', '1.0000', 'rate'],
      ['MX', '2024-05-01', '0.0000', 'rate'],
    ]);
    const [handedOver, notHandedOver] = rows;
    expect(handedOver.sourceUrl).toBe('https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf');
    expect(handedOver.sourceNote).toMatch(/DOF 11-12-2013/);
    expect(notHandedOver.sourceUrl).toBe('https://dof.gob.mx/nota_detalle.php?codigo=5725287&fecha=01/05/2024');
    expect(notHandedOver.sourceNote).toMatch(/DOF 01-05-2024/);
  });

  it('T4 · migration 329 loads the same two rows, word for word, and never overwrites', () => {
    const sql = readFileSync(
      'src/database/migrations/329_the_employment_subsidy_excess_follows_the_payment_date.sql',
      'utf8'
    ).replace(/\s+/g, ' ');
    for (const p of LEGAL_PARAMETERS_SEED.filter((r) => r.key === EMPLOYMENT_SUBSIDY_EXCESS_LAW)) {
      expect(sql).toContain(
        `('MX', '${p.key}', '${p.effectiveFrom}', '${p.value}', 'rate', '${p.sourceUrl}', '${p.sourceNote}')`
      );
    }
    expect(sql).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(sql).not.toMatch(/DO UPDATE|DELETE|ALTER|CREATE/);
  });
});

/**
 * ONE MONTHLY AMOUNT A CALENDAR MONTH, AND THE MONTHLY INCOME OF A SHORTER
 * PERIOD (#1076, MNE-001-942).
 *
 * Decree DOF 31-12-2025, Artículo Segundo, fourth paragraph: with periods
 * shorter than a month the subsidy «no podrá exceder el monto mensual
 * máximo». The decree does not say how a weekly or fortnightly wage becomes
 * the monthly income the cap is measured on: that is the panel key
 * `employment_subsidy_eligibility_base`.
 */
describe('the monthly ceiling (decree art. Segundo, fourth paragraph)', () => {
  it('the fifth weekly paycheck of October 2026 causes only what the month has left: 42.29', () => {
    // 535.65 × 7 / 30.4 = 123.3404 → 123.34; four of them are 493.36.
    const fifth = subsidyWithinMonthlyCeiling({ subsidy: '123.34', monthly: '535.65', causedInMonth: '493.36' });
    expect(fifth.toFixed(2)).toBe('42.29');
  });

  it('a month already at its amount causes nothing more, and never a negative figure', () => {
    expect(subsidyWithinMonthlyCeiling({ subsidy: '123.34', monthly: '535.65', causedInMonth: '535.65' }).toFixed(2)).toBe('0.00');
    expect(subsidyWithinMonthlyCeiling({ subsidy: '123.34', monthly: '535.65', causedInMonth: '616.70' }).toFixed(2)).toBe('0.00');
  });

  it('a month with room leaves the subsidy as it is: two fortnights are 528.60', () => {
    expect(subsidyWithinMonthlyCeiling({ subsidy: '264.30', monthly: '535.65', causedInMonth: '264.30' }).toFixed(2)).toBe('264.30');
  });

  it('the period read brings the subsidy of the calendar month of the payment date, in the same statement', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ paychecks: 0, subsidy_in_month: '493.36' }] });
    const r = await otherPaychecksInPeriod({
      tenantId: 't', employeeId: 'emp', payRunId: 'run', payPeriodId: 'per', payDate: '2026-10-30',
    });
    expect(r.subsidyInMonth.toFixed(2)).toBe('493.36');
    expect(r.subsidy.toFixed(2)).toBe('0.00');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql] = mockQuery.mock.calls.at(-1) as [string, unknown[]];
    const month = sql.slice(sql.indexOf('subsidy_in_month') - 700, sql.indexOf('subsidy_in_month'));
    expect(month).toMatch(/SUM\(m\.subsidio_empleo\)/);
    expect(month).toMatch(/m\.tenant_id = \$1/);
    expect(month).toMatch(/m\.employee_id = \$2/);
    expect(month).toMatch(/mr\.id <> \$4/);
    expect(month).toMatch(/mr\.status IN \('calculated', 'approved', 'paid'\)/);
    expect(month).toMatch(/mp\.pay_date >= date_trunc\('month', \$6::date\)/);
    expect(month).toMatch(/mp\.pay_date < date_trunc\('month', \$6::date\) \+ interval '1 month'/);
  });
});

describe('the monthly income of a period shorter than a month is the panel key employment_subsidy_eligibility_base', () => {
  const withBase = (wages: number, base: unknown): TaxInput => ({
    ...input(wages, 'quincenal', '2026-11-15'),
    employment_subsidy_eligibility_base: base as TaxInput['employment_subsidy_eligibility_base'],
  });

  it('5,700.00 a fortnight: 11,552.00 by the default, over the cap; 11,400.00 by the periods, under it', async () => {
    expect((await calc.calculate(withBase(5700, 'period_wage_over_days_times_30_4'))).tax_amount).toBe(0);
    expect((await calc.calculate(withBase(5700, 'period_wage_times_periods_per_month'))).tax_amount).toBe(264.3);
  });

  it('the note names the answer and the income it measured', async () => {
    const out = await calc.calculate(withBase(5700, 'period_wage_over_days_times_30_4'));
    expect(out.notes).toMatch(/11552\.00/);
    expect(out.notes).toMatch(/\[period_wage_over_days_times_30_4\]/);
  });

  it('the key is asked only when its two answers fall on different sides of the cap', async () => {
    const reader = vi.fn(async () => 'period_wage_over_days_times_30_4' as const);
    // 3,000.00: 6,000.00 and 6,080.00, both under; 5,800.00: 11,600.00 and 11,754.67, both over.
    expect((await calc.calculate(withBase(3000, reader))).tax_amount).toBe(264.3);
    expect((await calc.calculate(withBase(5800, reader))).tax_amount).toBe(0);
    expect(reader).not.toHaveBeenCalled();
    expect((await calc.calculate(withBase(5700, reader))).tax_amount).toBe(0);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('asked and not given, the engine refuses instead of choosing', async () => {
    await expect(calc.calculate(input(5700, 'quincenal', '2026-11-15'))).rejects.toThrow(/employment_subsidy_eligibility_base/);
  });

  it('the eligible output carries the monthly amount the ceiling is measured against', async () => {
    const out = await calc.calculate(input(2000, 'weekly', '2026-10-30'));
    expect(out.tax_amount).toBe(123.34);
    expect(out.breakdown?.monthly).toBe(535.65);
  });

  it('the reader is closed on declaring: an unknown value is named', async () => {
    mockGetPolicy.mockResolvedValueOnce({ key: EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY, value: 'period_wage_times_periods_per_month' });
    await expect(readEmploymentSubsidyEligibilityBase({ tenantId: 't', entityId: 'e' })).resolves.toBe('period_wage_times_periods_per_month');
    mockGetPolicy.mockResolvedValueOnce({ key: EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY, value: 'by_the_month' });
    await expect(readEmploymentSubsidyEligibilityBase({ tenantId: 't', entityId: 'e' })).rejects.toThrow(AccountingError);
  });

  it('the catalog declares it for Mexico only, with the conservative default', () => {
    const s = POLICY_CATALOG.find((p) => p.key === EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY);
    expect(s?.defaultValue).toBe('period_wage_over_days_times_30_4');
    expect(s?.options.map((o) => o.value)).toEqual(['period_wage_over_days_times_30_4', 'period_wage_times_periods_per_month']);
    expect(s?.jurisdictions?.US?.applies).toBe(false);
  });
});
