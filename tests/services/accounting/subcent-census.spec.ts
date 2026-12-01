import { describe, expect, it } from 'vitest';
import {
  buildSubcentCensus,
  planSubcentAdjustment,
  SUBCENT_ADJUSTMENT_PRODUCER,
  subcentAdjustmentReference,
  type AccountMonth,
} from '../../../src/services/accounting/subcent-census.js';

/**
 * MNE-001-863 (#1066) · THE CENSUS OF SUB-CENT BALANCES, BY HAND.
 *
 * The case of the standards review of 27 Nov 2026 (report 01, G01): the
 * receivable holds 570.7552 of January and 100.0058 of February. February's
 * Anexo 24 trial balance declares 570.76 + 100.01 = 670.77 against a SaldoFin
 * of 670.76 (670.7610 rounded): it does not square. The fraction is 0.0010.
 */

const month = (code: string, normal: 'debit' | 'credit', m: string, debit: string, credit: string, fine = true): AccountMonth => ({
  account_id: `id-${code}`, account_code: code, account_name: `Account ${code}`, normal_balance: normal,
  month: m, debit, credit, fine,
});

const G01 = [
  month('1120', 'debit', '2026-01', '570.7552', '0'),
  month('1120', 'debit', '2026-02', '100.0058', '0'),
  month('4100', 'credit', '2026-01', '0', '570.7552'),
  month('4100', 'credit', '2026-02', '0', '100.0058'),
];

describe('MNE-001-863 · the census', () => {
  it('names the receivable with 0.0010 and February, the month that no longer squares', () => {
    const [receivable, revenue] = buildSubcentCensus(G01, 2);
    expect(receivable).toMatchObject({
      account_code: '1120', balance: '670.7610', fraction: '0.0010', unsquared_months: ['2026-02'], last_fine_month: '2026-02',
    });
    // The revenue account is of credit nature: 570.76 + 100.01 = 670.77 against 670.76 too.
    expect(revenue).toMatchObject({ account_code: '4100', balance: '-670.7610', fraction: '-0.0010', unsquared_months: ['2026-02'] });
  });

  it('leaves out an account whose balance is whole cents, whatever its months held', () => {
    const rows = [month('1120', 'debit', '2026-01', '570.7552', '0'), month('1120', 'debit', '2026-02', '0.0048', '0')];
    expect(buildSubcentCensus(rows, 2)).toEqual([]);
  });

  it('a fraction with every month squared is still named, with no month', () => {
    // 0 + 10.00 − 0 = 10.00: January squares; the balance still holds 0.0040.
    const [expense] = buildSubcentCensus([month('6100', 'debit', '2026-01', '10.0040', '0')], 2);
    expect(expense).toMatchObject({ balance: '10.0040', fraction: '0.0040', unsquared_months: [] });
  });

  it('half a cent rounds away from zero, as the file declares it', () => {
    const census = buildSubcentCensus(
      [month('1140', 'debit', '2026-01', '0.0050', '0'), month('2110', 'credit', '2026-01', '0', '0.0050')], 2
    );
    expect(census.map((x) => [x.account_code, x.fraction])).toEqual([['1140', '-0.0050'], ['2110', '0.0050']]);
  });

  it('weighs the fraction at the minor unit of the functional currency', () => {
    expect(buildSubcentCensus([month('1120', 'debit', '2026-01', '100.4000', '0')], 0)[0].fraction).toBe('0.4000');
    expect(buildSubcentCensus([month('1120', 'debit', '2026-01', '100.4000', '0')], 2)).toEqual([]);
  });

  it('the last month with a line finer than the minor unit is the latest one flagged', () => {
    const rows = [month('1120', 'debit', '2026-01', '0.0040', '0'), month('1120', 'debit', '2026-03', '5.00', '0', false)];
    expect(buildSubcentCensus(rows, 2)[0].last_fine_month).toBe('2026-01');
  });
});

describe('MNE-001-863 · the adjusting entry', () => {
  it('one line per account, each for its fraction: the case needs no other line', () => {
    const plan = planSubcentAdjustment(buildSubcentCensus(G01, 2));
    expect(plan.lines).toEqual([
      { account_id: 'id-1120', debit_amount: null, credit_amount: '0.0010' },
      { account_id: 'id-4100', debit_amount: '0.0010', credit_amount: null },
    ]);
    expect(plan.counter).toBeNull();
  });

  it('what the fractions do not cancel is whole cents: a loss when it is a debit', () => {
    // 10.0040 + 20.0040 − 30.0080 = 0. The credit balance rounds to −30.01 and leaves +0.0020.
    const census = buildSubcentCensus([
      month('1140', 'debit', '2026-01', '0', '30.0080'),
      month('5100', 'debit', '2026-01', '20.0040', '0'),
      month('6100', 'debit', '2026-01', '10.0040', '0'),
    ], 2);
    const plan = planSubcentAdjustment(census);
    expect(plan.lines.map((l) => [l.account_id, l.debit_amount, l.credit_amount])).toEqual([
      ['id-1140', null, '0.0020'], ['id-5100', null, '0.0040'], ['id-6100', null, '0.0040'],
    ]);
    expect(plan.counter).toEqual({ side: 'debit', amount: '0.0100', largestAccountId: 'id-5100' });
  });

  it('and a gain when it is a credit', () => {
    // 0.0060 + 0.0060 − 0.0120 = 0: each debit balance rounds up to 0.01, the credit one to −0.01.
    const plan = planSubcentAdjustment(buildSubcentCensus([
      month('1140', 'debit', '2026-01', '0.0060', '0'),
      month('1150', 'debit', '2026-01', '0.0060', '0'),
      month('2110', 'credit', '2026-01', '0', '0.0120'),
    ], 2));
    expect(plan.lines.map((l) => [l.debit_amount, l.credit_amount])).toEqual([['0.0040', null], ['0.0040', null], ['0.0020', null]]);
    expect(plan.counter).toEqual({ side: 'credit', amount: '0.0100', largestAccountId: 'id-1140' });
  });

  it('after it is posted the census is empty', () => {
    // February with the adjusting lines: the census query sums a month into one row.
    const summed = [
      G01[0], month('1120', 'debit', '2026-02', '100.0058', '0.0010'),
      G01[2], month('4100', 'credit', '2026-02', '0.0010', '100.0058'),
    ];
    expect(buildSubcentCensus(summed, 2)).toEqual([]);
  });

  it('its producer and its reference are fixed: a later exception can name them', () => {
    expect(SUBCENT_ADJUSTMENT_PRODUCER).toBe('mnemosine/subcent-adjustment');
    expect(subcentAdjustmentReference('E1')).toBe('subcent-adjust:E1');
  });
});
