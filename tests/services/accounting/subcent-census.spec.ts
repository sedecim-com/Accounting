import { describe, expect, it } from 'vitest';
import {
  buildSubcentCensus,
  buildSubcentParents,
  fractionsOnOneSide,
  planSubcentAdjustment,
  SUBCENT_ADJUSTMENT_PRODUCER,
  subcentAdjustmentReference,
  type AccountMonth,
  type CensusTreeAccount,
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

/**
 * MNE-001-1026 (#1066) · THE PARENT ACCOUNTS THE ANEXO 24 FILE DECLARES WITH
 * THEIR SUBACCOUNTS SUMMED, BY HAND.
 *
 * 6000 > 6100 > 6110, 6120, 6130. The SAT rounds Debe and Haber apart: two
 * subaccounts at +0.0040 and one at −0.0040 square one by one, and 6100 adds
 * 20.0080 to the debit (20.01) and 5.0040 to the credit (5.00) against a
 * SaldoFin of 15.0040 (15.00): 15.01 is not 15.00.
 */
describe('MNE-001-1026 · the parent accounts', () => {
  const node = (code: string, parent: string | null): CensusTreeAccount => ({
    account_id: `id-${code}`, parent_id: parent && `id-${parent}`, account_code: code, account_name: `Account ${code}`, normal_balance: 'debit',
  });
  const TREE = [node('6000', null), node('6100', '6000'), node('6110', '6100'), node('6120', '6100'), node('6130', '6100')];
  const BOTH_SIDES = [
    month('6110', 'debit', '2026-01', '10.0040', '0'),
    month('6120', 'debit', '2026-01', '10.0040', '0'),
    month('6130', 'debit', '2026-01', '0', '5.0040'),
  ];
  const code = (x: { account_code: string; unsquared_months: string[] }) => [x.account_code, x.unsquared_months];

  it('fractions on both sides: every subaccount squares, and 6100 and 6000 are named for January', () => {
    expect(buildSubcentCensus(BOTH_SIDES, 2).map((x) => x.unsquared_months)).toEqual([[], [], []]);
    expect(buildSubcentParents(BOTH_SIDES, TREE).map(code)).toEqual([['6000', ['2026-01']], ['6100', ['2026-01']]]);
  });

  it('fractions on one side, 0.0040 three times across a cent: the parents square and none is named', () => {
    // 6100: 0 + 30.01 (30.0120) − 0 = 30.01.
    const oneSide = ['6110', '6120', '6130'].map((c) => month(c, 'debit', '2026-01', '10.0040', '0'));
    expect(buildSubcentParents(oneSide, TREE)).toEqual([]);
    // And after the adjustment that credits 0.0040 to each: 30.01 + 0 − 0.01 (0.0120) = 30.00.
    const adjusted = [...oneSide, ...['6110', '6120', '6130'].map((c) => month(c, 'debit', '2026-02', '0', '0.0040'))];
    expect(buildSubcentParents(adjusted, TREE)).toEqual([]);
  });

  it('after the adjustment, February is named too: 15.00 + 0.00 (0.0040) − 0.01 (0.0080) = 14.99 against 15.00', () => {
    const adjusted = [
      ...BOTH_SIDES,
      month('6110', 'debit', '2026-02', '0', '0.0040'),
      month('6120', 'debit', '2026-02', '0', '0.0040'),
      month('6130', 'debit', '2026-02', '0.0040', '0'),
    ];
    expect(buildSubcentCensus(adjusted, 2)).toEqual([]);
    expect(buildSubcentParents(adjusted, TREE).map(code)).toEqual([['6000', ['2026-01', '2026-02']], ['6100', ['2026-01', '2026-02']]]);
  });

  // MNE-001-1165 · one side: 6130 at −5.0040 is credited 0.0060 instead of debited 0.0040.
  // February of 6100: 15.00 (15.0040) − 0.01 (0.0140) = 14.99 = 14.9900.
  const oneSided = (rows: AccountMonth[], monthOf = '2026-02') =>
    fractionsOnOneSide(rows, TREE, buildSubcentCensus(rows, 2), monthOf, 2).map((x) => [x.account_code, x.fraction]);

  it('on one side, the credit moves one account a cent past its nearest and the debit two, so the credit is taken', () => {
    expect(oneSided(BOTH_SIDES)).toEqual([['6110', '0.0040'], ['6120', '0.0040'], ['6130', '0.0060']]);
  });

  it('mirrored, two credits and one debit, the fractions go to the debit', () => {
    const mirrored = BOTH_SIDES.map((m) => ({ ...m, debit: m.credit, credit: m.debit }));
    expect(oneSided(mirrored)).toEqual([['6110', '-0.0040'], ['6120', '-0.0040'], ['6130', '-0.0060']]);
  });

  it('dated in the month that broke, the nearest cents already square it and nothing moves', () => {
    // 6100 in January: 20.01 (20.0120) − 5.01 (5.0120) = 15.00.
    expect(oneSided(BOTH_SIDES, '2026-01')).toEqual([['6110', '0.0040'], ['6120', '0.0040'], ['6130', '-0.0040']]);
  });

  it('two broken parents under one grandparent go to the same side, and the grandparent squares too', () => {
    const tree = [...TREE, node('6200', '6000'), node('6210', '6200'), node('6220', '6200'), node('6230', '6200')];
    const rows = [
      ...BOTH_SIDES,
      month('6210', 'debit', '2026-01', '0', '10.0040'),
      month('6220', 'debit', '2026-01', '0', '10.0040'),
      month('6230', 'debit', '2026-01', '5.0040', '0'),
    ];
    const placed = fractionsOnOneSide(rows, tree, buildSubcentCensus(rows, 2), '2026-02', 2);
    const sums = (under: string) => placed.filter((x) => x.account_code.startsWith(under)).map((x) => Math.sign(Number(x.fraction)));
    expect(new Set(sums('61')).size).toBe(1);
    expect(new Set(sums('62')).size).toBe(1);
    const after = [...rows, ...placed.map((x) => month(x.account_code, 'debit', '2026-02',
      x.fraction.startsWith('-') ? x.fraction.slice(1) : '0', x.fraction.startsWith('-') ? '0' : x.fraction))]
      .sort((a, b) => (a.account_code + a.month < b.account_code + b.month ? -1 : 1));
    expect(buildSubcentCensus(after, 2)).toEqual([]);
    expect(buildSubcentParents(after, tree).filter((p) => p.unsquared_months.includes('2026-02'))).toEqual([]);
  });

  it('a month a subaccount already fails is that subaccount\'s, not its parent\'s', () => {
    // G01: 1120 fails February on its own figures; 1100 above it fails with it and is not named.
    const tree = [node('1100', null), { ...node('1120', '1100'), normal_balance: 'debit' }];
    expect(buildSubcentParents([G01[0], G01[1]], tree)).toEqual([]);
  });

  it('a hand-edited parent cycle ends: each account is walked once', () => {
    const cycle = [node('6100', '6110'), node('6110', '6100')];
    expect(buildSubcentParents([month('6110', 'debit', '2026-01', '10.0040', '0')], cycle)).toEqual([]);
  });
});
