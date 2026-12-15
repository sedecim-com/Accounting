import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/services/jurisdiction/legal-parameters.js', () => ({ legalParameterAt: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));
vi.mock('../../../src/services/fiscal/provisional-income-tax-inputs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/fiscal/provisional-income-tax-inputs.js')>();
  return { ...real, annualReturnTotalOf: vi.fn(), lastFiledAnnualReturnYear: vi.fn() };
});

import { legalParameterAt } from '../../../src/services/jurisdiction/legal-parameters.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { annualReturnTotalOf, lastFiledAnnualReturnYear } from '../../../src/services/fiscal/provisional-income-tax-inputs.js';
import { deductionControlFor, readDeductionControlExclusion } from '../../../src/services/fiscal/deduction-control.js';
import { entityScope } from '../../../src/database/scope.js';
import { AccountingError } from '../../../src/utils/errors.js';
import type { Hallazgo } from '../../../src/services/sat/diot/index.js';

// ============================================================
// #1486 · which rule of the LISR reform reaches a payment, and what blocks it.
// The law is read from mocked rows as legal_parameters holds them (migration 378).
// ============================================================

const scope = entityScope('t-1486', 'e-1486');
const LAW_2026 = { within: '1.0000', above: '1.0000', share: '1.0000' };
const LAW_2027 = { within: '1.0658', above: '2.6162', share: '0.5000' };
const LAW_2028 = { within: '1.0000', above: '1.0000', share: '0.5000' };

function law(rows: { within: string; above: string; share: string }): void {
  (legalParameterAt as Mock).mockImplementation(async (_j: string, key: string) => ({
    value: {
      'income_tax.provisional_2027.coefficient_factor.within_share': rows.within,
      'income_tax.provisional_2027.coefficient_factor.above_share': rows.above,
      'income_tax.deduction_control.loss_share_of_profit': rows.share,
      'income_tax.provisional_2027.deduction_test_share': '0.9667',
      'income_tax.deduction_control.income_threshold': '50000000.00',
    }[key],
  }));
}

/** The totals captured per return year. */
function totals(byYear: Record<number, { accumulable_income?: string; authorized_deductions?: string }>): void {
  (annualReturnTotalOf as Mock).mockImplementation(async (_s: unknown, kind: 'accumulable_income' | 'authorized_deductions', year: number) => {
    const value = byYear[year]?.[kind];
    return value === undefined ? null : { value, sourceFiscalYear: year };
  });
}

let findings: Hallazgo[];
const run = (year: number, losses: { sourceFiscalYear: number; amount: string } | null = { sourceFiscalYear: year - 1, amount: '400000.0000' }) =>
  deductionControlFor({ scope, payment: { fiscalYear: year, month: 1 }, through: `${year}-01-31`, losses, findings });

beforeEach(() => {
  vi.clearAllMocks();
  findings = [];
  (getPolicy as Mock).mockResolvedValue({ value: 'none', defined: false });
  (lastFiledAnnualReturnYear as Mock).mockResolvedValue(2026);
});

describe('deductionControlFor', () => {
  it('before 2027 the law is art. 14 alone: nothing else is read, no panel, no figure', async () => {
    law(LAW_2026);
    expect(await run(2026)).toBeNull();
    expect(getPolicy).not.toHaveBeenCalled();
    expect(annualReturnTotalOf).not.toHaveBeenCalled();
    expect(findings).toEqual([]);
  });

  it('when both rules apply the cap is one share, and the 78-D figure is not asked for', async () => {
    law(LAW_2027);
    totals({ 2026: { accumulable_income: '60000000.0000', authorized_deductions: '57000000.0000' } });
    const c = await run(2027);
    expect(c).toMatchObject({ lossShare: '0.5000', art78D: null, decree2027: { coefficientFactor: '1.0658' } });
    expect((annualReturnTotalOf as Mock).mock.calls.map((call: unknown[]) => call[1] as string)).toEqual(['accumulable_income', 'authorized_deductions']);
  });

  it('the decree reads the last return FILED; art. 78-D the previous year, so a 2027 January can take 78-D alone', async () => {
    law(LAW_2027);
    (lastFiledAnnualReturnYear as Mock).mockResolvedValue(2025);
    totals({ 2025: { accumulable_income: '40000000.0000' }, 2026: { accumulable_income: '60000000.0000' } });
    const c = await run(2027);
    expect(c).toMatchObject({ decree2027: null, art78D: { returnYear: 2026 }, lossShare: '0.5000' });
  });

  it('above the threshold with no deductions captured: blocked by key, and the losses are still capped', async () => {
    law(LAW_2027);
    totals({ 2026: { accumulable_income: '60000000.0000' } });
    const c = await run(2027);
    expect(c).toMatchObject({ lossShare: '0.5000', decree2027: { coefficientFactor: null } });
    expect(findings).toEqual([expect.objectContaining({
      codigo: 'ISR-WP-NO-AUTHORIZED-DEDUCTIONS', severidad: 'bloqueante',
      mensaje: { key: 'isr_workpaper.finding.no_authorized_deductions', params: { year: 2026 } },
    })]);
  });

  it('no capture says a return was filed: blocked by key, naming the payment\'s due date', async () => {
    law(LAW_2027);
    (lastFiledAnnualReturnYear as Mock).mockResolvedValue(null);
    await run(2027);
    expect(findings[0]).toMatchObject({ codigo: 'ISR-WP-NO-ACCUMULABLE-INCOME',
      mensaje: { key: 'isr_workpaper.finding.no_return_filed', params: { dueOn: '2027-02-17', payment: 2027 } } });
  });

  it('2028: art. 78-D needs the income of the losses\' return only when there are losses', async () => {
    law(LAW_2028);
    totals({});
    expect(await run(2028, { sourceFiscalYear: 2027, amount: '0.0000' })).toMatchObject({ lossShare: null });
    expect(findings).toEqual([]);
    await run(2028);
    expect(findings[0]).toMatchObject({ codigo: 'ISR-WP-NO-ACCUMULABLE-INCOME',
      mensaje: { key: 'isr_workpaper.finding.no_accumulable_income_previous', params: { year: 2027 } } });
  });

  it('exactly 50 million is not above it', async () => {
    law(LAW_2028);
    totals({ 2027: { accumulable_income: '50000000.0000' } });
    expect(await run(2028)).toMatchObject({ art78D: null, lossShare: null });
  });
});

describe('readDeductionControlExclusion', () => {
  it('a value it does not know is refused by key, naming the known ones', async () => {
    (getPolicy as Mock).mockResolvedValue({ value: 'fr_v_immediate_deduction', defined: true });
    const err = await readDeductionControlExclusion({ tenantId: 't', entityId: 'e' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountingError);
    expect((err as AccountingError).code).toBe('DEDUCTION_CONTROL_EXCLUSION_UNKNOWN');
    expect((err as AccountingError).messageKey).toMatchObject({
      key: 'error.POLICY_VALUE_UNKNOWN.fiscal_reader',
      params: { policy: 'isr_deduction_control_exclusion', value: 'fr_v_immediate_deduction' },
    });
  });
});
