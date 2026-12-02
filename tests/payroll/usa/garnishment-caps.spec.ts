import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-984 (#127) · AN ORDINARY CREDITOR DOES NOT TAKE ABOVE SUPPORT, AND
// AN ORDER STOPS AT WHAT IS OWED
//
// CCPA §303(a) (WH Publication 1280, dol.gov, read 2026-12-02): «the maximum
// part of the AGGREGATE disposable earnings of an individual for any workweek
// which is subjected to garnishment may not exceed (1) 25 per centum … or (2)
// the amount by which his disposable earnings for that week exceed thirty
// times the Federal minimum hourly wage … whichever is less.» Fact Sheet No.
// 30: with 140.00 of support on 370.00 a week, «no additional garnishment for
// the defaulted consumer debt may be made»; DCIA/HEA withholding «is also
// subject to the wage garnishment provisions of the CCPA».
//
// Hand figures, written before the code (weekly; 30 × 7.25 = 217.50):
//   370.00, support 140.00, creditor 200.00 → min(92.50, 152.50) − 140.00 < 0 → 0.00
//   1,000.00, support 40 % = 400.00, creditor 300.00 → 250.00 − 400.00 < 0 → 0.00; total 400.00
//   1,000.00, support 100.00, creditor 300.00 → min(250.00, 782.50) − 100.00 = 150.00
//   1,000.00, two student loans at 15 % → 150.00 + min(150.00, 250.00 − 150.00) = 100.00
//   250.00, one student loan 15 % = 37.50 → min(62.50, 32.50) = 32.50
//   1,000.00, creditor 300.00, owed 1,000.00, withheld 970.00 → 30.00; withheld 1,000.00 → 0.00
// ============================================================

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

import { calculateGarnishments, type GarnishmentLaw } from '../../../src/services/payroll/usa/garnishments/garnishment-engine.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

/** The rows of migration 358 (MNE-001-327), handed over as the run does. */
const law = async (): Promise<GarnishmentLaw> => ({
  federalMinimumHourly: 7.25,
  weeklyMinimumWageMultiple: 30,
  creditor: 0.25,
  support: { supporting: 0.5, notSupporting: 0.6, supportingArrears: 0.55, notSupportingArrears: 0.65 },
});

type Row = Record<string, unknown>;
const support = (amount_type: string, amount_value: string, extra: Row = {}): Row => ({
  id: 'cs', type: 'child_support', amount_type, amount_value, priority: 1,
  supports_second_family: false, arrears_over_12_weeks: false, exempt_amount: null,
  total_owed: null, withheld_to_date: '0', ...extra,
});
const creditor = (amount_value: string, extra: Row = {}): Row => ({
  id: 'cr', type: 'creditor', amount_type: 'fixed', amount_value, priority: 5,
  supports_second_family: null, arrears_over_12_weeks: null, exempt_amount: null,
  total_owed: null, withheld_to_date: '0', ...extra,
});
const studentLoan = (id: string, extra: Row = {}): Row => ({
  id, type: 'student_loan', amount_type: 'percent_disposable', amount_value: '15', priority: 6,
  supports_second_family: null, arrears_over_12_weeks: null, exempt_amount: null,
  total_owed: null, withheld_to_date: '0', ...extra,
});

const weekly = (disposable: number) => ({
  employee_id: 'e1', disposable_earnings: disposable, gross_wages: disposable, pay_frequency: 'weekly' as const,
  pay_date: '2026-07-31', law,
});
const amounts = (r: { per_order: Array<{ amount: number }> }) => r.per_order.map((o) => o.amount);

describe('MNE-001-984 · support counts against the ordinary creditor\'s 25 %', () => {
  beforeEach(() => mockQuery.mockReset());

  it('Fact Sheet No. 30: 370.00 a week with 140.00 of support leaves the creditor nothing', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [support('fixed', '140'), creditor('200')] });
    const r = await calculateGarnishments(weekly(370));
    expect(amounts(r)).toEqual([140, 0]);
    expect(r.total_withheld).toBe(140);
    expect(r.per_order[1].cap_applied).toBe('CCPA 25% / 30×FMW less 140.00 already garnished');
  });

  it('the acceptance case: 1,000.00, support 40 % and a creditor of 300.00 withhold 400.00, not 650.00', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [support('percent_disposable', '40'), creditor('300')] });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([400, 0]);
    expect(r.total_withheld).toBe(400);
  });

  it('support below 25 % leaves the creditor the rest of the 25 %: 250.00 − 100.00 = 150.00', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [support('fixed', '100'), creditor('300')] });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([100, 150]);
    expect(r.total_withheld).toBe(250);
    expect(r.per_order[1].cap_applied).toBe('CCPA 25% / 30×FMW less 100.00 already garnished');
  });

  it('CONTROL: with no other order the creditor keeps the plain 25 % and its old label', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [creditor('300')] });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([250]);
    expect(r.per_order[0].cap_applied).toBe('CCPA 25% / 30×FMW');
  });
});

describe('MNE-001-984 · student loans share the ordinary ceiling and its 30 × FMW floor', () => {
  beforeEach(() => mockQuery.mockReset());

  it('two loans at 15 % on 1,000.00 take 150.00 + 100.00, not 300.00', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [studentLoan('sl1'), studentLoan('sl2')] });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([150, 100]);
    expect(r.per_order[0].cap_applied).toBe('AWG 15%');
    expect(r.per_order[1].cap_applied).toBe('CCPA 25% / 30×FMW less 150.00 already garnished');
  });

  it('on 250.00 a week a loan takes the excess over 217.50 (32.50), not 15 % (37.50)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [studentLoan('sl1')] });
    const r = await calculateGarnishments(weekly(250));
    expect(amounts(r)).toEqual([32.5]);
    expect(r.per_order[0].cap_applied).toBe('CCPA 25% / 30×FMW');
  });

  it('a loan after support above 25 % takes nothing', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [support('fixed', '300'), studentLoan('sl1')] });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([300, 0]);
  });
});

describe('MNE-001-984 · an order stops at what is owed', () => {
  beforeEach(() => mockQuery.mockReset());

  it('30.00 left on a cheque whose cap is 250.00 withholds 30.00 and names the balance', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [creditor('300', { total_owed: '1000.00', withheld_to_date: '970.00' })] });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([30]);
    expect(r.per_order[0].cap_applied).toBe('Balance owed 30.00');
    expect(r.per_order[0].owed_remaining).toBe(30);
  });

  it('paid in full, the order withholds nothing', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [creditor('300', { total_owed: '1000.00', withheld_to_date: '1000.00' })] });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([0]);
    expect(r.total_withheld).toBe(0);
    expect(r.per_order[0].cap_applied).toBe('Balance owed 0.00');
    expect(r.per_order[0].owed_remaining).toBe(0);
  });

  it('a balance above the cap leaves the CCPA cap in charge', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [creditor('300', { total_owed: '1000.00', withheld_to_date: '500.00' })] });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([250]);
    expect(r.per_order[0].cap_applied).toBe('CCPA 25% / 30×FMW');
    expect(r.per_order[0].owed_remaining).toBe(500);
  });

  it('a levy stops at its balance too', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 'tl', type: 'tax_levy_federal', amount_type: 'fixed', amount_value: '0', priority: 1,
        supports_second_family: null, arrears_over_12_weeks: null, exempt_amount: '300',
        total_owed: '2500.00', withheld_to_date: '2400.00',
      }],
    });
    const r = await calculateGarnishments(weekly(1000));
    expect(amounts(r)).toEqual([100]);
    expect(r.per_order[0].cap_applied).toBe('Balance owed 100.00');
  });

  it('an order with no total owed (ongoing support) has no balance, and says so with null', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [support('fixed', '140')] });
    const r = await calculateGarnishments(weekly(370));
    expect(amounts(r)).toEqual([140]);
    expect(r.per_order[0].owed_remaining).toBeNull();
  });

  it('the run being calculated is named to the query, so its own earlier lines do not count', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await calculateGarnishments({ ...weekly(1000), pay_run_id: 'run-1' });
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual(['e1', 'run-1']);
    expect(sql).toMatch(/paycheck_deductions/);
    expect(sql).toMatch(/status <> 'voided'/);
  });
});
