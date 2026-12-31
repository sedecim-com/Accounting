import Decimal from 'decimal.js';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { parseAnnualFigure } from '../../../src/cli/annual-figure-command.js';
import { t } from '../../../src/i18n/index.js';
import { entityScope } from '../../../src/database/scope.js';
import { factorEntrePeriodos } from '../../../src/services/fiscal/inpc/inpc-service.js';
import {
  appliedUpdateFactor, factorFloorNote, inFull, pendingLossesFor, shareRounded, takeOldestFirst,
} from '../../../src/services/fiscal/pending-tax-losses.js';
import { settleProvisionalIncomeTax } from '../../../src/services/fiscal/provisional-income-tax.js';

vi.mock('../../../src/services/fiscal/inpc/inpc-service.js', async (original) => ({
  ...(await original<object>()), factorEntrePeriodos: vi.fn(),
}));

// MNE-001-921 (#1388) · which loss a profit takes first, by hand: 100,000.00 of
// 2016 and 50,000.00 of 2023, the oldest first.

const LOSSES = [{ lossYear: 2016, updated: '100000.00' }, { lossYear: 2023, updated: '50000.00' }];

describe('takeOldestFirst', () => {
  it.each<[string, string[][]]>([
    ['0', [['0.00', '100000.00'], ['0.00', '50000.00']]],
    ['80000', [['80000.00', '20000.00'], ['0.00', '50000.00']]],
    ['120000', [['100000.00', '0.00'], ['20000.00', '30000.00']]],
    ['150000', [['100000.00', '0.00'], ['50000.00', '0.00']]],
  ])('a profit that takes %s', (applied, expected) => {
    expect(takeOldestFirst(LOSSES, applied).map((l) => [l.applied, l.left])).toEqual(expected);
  });

  it('no loss gives no line', () => {
    expect(takeOldestFirst([], '0')).toEqual([]);
  });

  it('what is applied and what is left add up to each loss, whatever the profit has past the cent', () => {
    for (const profit of ['50.0049', '50.0050', '50.0051', '99.9950', '100.0050', '120.4950', '150.0000']) {
      const cents = new Decimal(profit).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const taken = takeOldestFirst([{ updated: '100.00' }, { updated: '50.00' }], profit);
      for (const l of taken) expect(new Decimal(l.applied).plus(l.left).toFixed(2), profit).toBe(l.updated);
      expect(taken.reduce((s, l) => s.plus(l.applied), new Decimal(0)).toFixed(2), profit).toBe(cents.toFixed(2));
    }
  });
});

describe('shareRounded', () => {
  it.each<[string, number, string[], string, string[]]>([
    ['the oldest takes the cent of a tie', 2, ['102.705', '102.705'], '205.41', ['102.71', '102.70']],
    ['the one cut the most takes it', 2, ['10.001', '10.009'], '20.01', ['10.00', '10.01']],
    ['three thirds of a cent are one cent', 2, ['1.0033333', '1.0033333', '1.0033334'], '3.01', ['1.00', '1.00', '1.01']],
    ['nothing to share', 2, ['100000', '50000'], '150000.00', ['100000.00', '50000.00']],
    ['no amount', 2, [], '0.00', []],
    ['at four decimals nothing of the first case is cut', 4, ['102.705', '102.705'], '205.4100', ['102.7050', '102.7050']],
    ['at four decimals the oldest takes the last one of a tie', 4, ['1.00005', '1.00005'], '2.0001', ['1.0001', '1.0000']],
    ['no amount at four decimals', 4, [], '0.0000', []],
  ])('%s', (_name, places, amounts, total, shares) => {
    expect(shareRounded(amounts, places)).toEqual({ total, shares });
  });

  it.each([2, 4])('at %i decimals the shares add up to the total, each less than a unit from its amount', (places) => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const amounts = Array.from({ length: (seed % 7) + 1 }, (_, i) => new Decimal((seed * 7919 + i * 104729) % 1000003).div(9973).toFixed(8));
      const { total, shares } = shareRounded(amounts, places);
      expect(shares.reduce((s, x) => s.plus(x), new Decimal(0)).toFixed(places)).toBe(total);
      expect(total).toBe(amounts.reduce((s, x) => s.plus(x), new Decimal(0)).toFixed(places, Decimal.ROUND_HALF_UP));
      shares.forEach((x, i) => expect(new Decimal(x).minus(amounts[i]).abs().lt(new Decimal(10).pow(-places))).toBe(true));
    }
  });
});

describe('inFull', () => {
  it.each<[string[], string[]]>([
    [['150000.0000', '50000'], ['150000.00', '50000.00']],
    [['101.4700', '101.4699'], ['101.4700', '101.4699']],
    [['47.0000', '47.0050'], ['47.0000', '47.0050']],
    [['47.0100', '47'], ['47.01', '47.00']],
    [['7000.0001'], ['7000.0001']],
    [[], []],
  ])('%j is told as %j', (figures, told) => {
    expect(inFull(...figures)).toEqual(told);
  });

  it('never prints two different captures alike, nor two equal ones apart', () => {
    for (let i = 0; i < 2000; i += 1) {
      const a = new Decimal((i * 7919) % 1000003).div(10000);
      const b = a.plus(new Decimal((i % 401) - 200).div(10000));
      const [x, y] = inFull(a, b);
      expect(x === y, `${a} and ${b}`).toBe(a.equals(b));
      expect([new Decimal(x).equals(a), new Decimal(y).equals(b)]).toEqual([true, true]);
    }
  });
});

// The provisional paper multiplied the single figure and kept four decimals
// before MNE-001-921. Its settlement rounds them again, to the peso or to the
// cent, so a figure cut to the cent first gives another payment.
describe('the provisional payment, against the figure of four decimals', () => {
  const capture = { sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20', sourceDocument: 'return', updatedThrough: '2025-12' };
  /** The reader over captures given by hand: one figure, or the losses of several years. */
  const read = async (values: string[], factor: string, paper: 'annual' | 'provisional') => {
    vi.mocked(factorEntrePeriodos).mockResolvedValue({ factor } as Awaited<ReturnType<typeof factorEntrePeriodos>>);
    const client = { query: async (sql: string) => ({
      rows: sql.includes('income_tax_pending_losses')
        ? (values.length === 1 ? [] : values.map((value, i) => ({ ...capture, lossYear: 2018 + i, value, seq: String(i + 1) })))
        : (values.length === 1 ? [{ id: 'x', kind: 'pending_tax_losses', value: values[0], recordedAt: '2026-03-21', ...capture }] : [{ id: null }]),
    }) } as unknown as pg.PoolClient;
    const reading = await pendingLossesFor(entityScope('t', 'e'), 2026, { anio: 2026, mes: 6 }, paper, client);
    if (reading.kind !== 'losses') throw new Error(reading.kind);
    return reading.losses;
  };
  const payment = (pendingLosses: string, nominalIncome: string, rounding: 'cada_renglon' | 'solo_el_pago') => {
    const s = settleProvisionalIncomeTax({
      nominalIncome, profitCoefficient: '0.1000', ptuDeductible: '0', pendingLosses, rate: '0.3000',
      priorProvisionalPayments: '0', withheldIncomeTax: '0',
    }, rounding);
    return { cents: s.resultCents, whole: s.resultWhole, lines: s.lines };
  };

  // 114.00 - 103 = 11, and 30 % of it 3.3. And 110.02 - 102.51 = 7.51, and 30 % of it 2.253.
  it.each<['cada_renglon' | 'solo_el_pago', string, 'whole' | 'cents', string]>([
    ['cada_renglon', '1140', 'whole', '3'],
    ['solo_el_pago', '1100.20', 'cents', '2.25'],
  ])('by hand, %s: 101.47 at 1.0102 is 102.5050, one capture or two', async (rounding, income, column, expected) => {
    for (const values of [['101.4700'], ['100.0000', '1.4700']]) {
      const losses = await read(values, '1.0102', 'provisional');
      expect(losses.updated).toBe('102.5050');
      expect(payment(losses.updated, income, rounding)[column]).toBe(expected);
      expect((await read(values, '1.0102', 'annual')).updated).toBe('102.50');
    }
  });

  // 3,000 points, 500 for each factor.
  const factors = ['0.9900', '1.0000', '1.0102', '1.0250', '1.0375', '1.1234'];
  it.each(factors)('a sweep of amounts and incomes at %s gives every line of the settlement as it was, in both options', async (factor) => {
    let points = 0;
    for (let i = factors.indexOf(factor) || factors.length; i <= 3000; i += factors.length) {
      points += 1;
      const value = new Decimal((i * 7919) % 1000003).div(i % 2 ? 100 : 10000).toFixed(4);
      const income = new Decimal(value).times(10).plus((i * 104729) % 5000).toFixed(2);
      const was = new Decimal(value).times(Decimal.max(factor, 1)).toFixed(4);
      const older = new Decimal(value).times('0.37').toFixed(4);
      for (const values of [[value], [older, new Decimal(value).minus(older).toFixed(4)]]) {
        const now = (await read(values, factor, 'provisional')).updated;
        for (const rounding of ['cada_renglon', 'solo_el_pago'] as const) {
          expect(payment(now, income, rounding), `${values.join(' + ')} x ${factor}, income ${income}, ${rounding}`).toEqual(payment(was, income, rounding));
        }
      }
    }
    expect(points).toBe(500);
  });
});

describe('the factor applied (CFF art. 17-A, fifth paragraph)', () => {
  it.each([['0.9900', '1.0000', 'INPC 0.9900 < 1, CFF 17-A'], ['1.0000', '1.0000', ''], ['1.0250', '1.0250', '']])(
    'a quotient of %s applies %s', (quotient, applied, note) => {
      expect([appliedUpdateFactor(quotient), factorFloorNote(quotient)]).toEqual([applied, note]);
    });
});

describe('annual figure record --loss-year', () => {
  const flags = { kind: 'pending_tax_losses', value: '50000', year: '2025', filedOn: '2026-03-20', source: 'operation 1', updatedThrough: '2025-12' };

  it('is one more figure of the capture, and is absent when nobody gave it', () => {
    expect(parseAnnualFigure({ ...flags, lossYear: '2023' })).toMatchObject({ value: '50000.0000', lossYear: 2023 });
    expect(parseAnnualFigure({ ...flags, lossYear: '2025' })).toMatchObject({ lossYear: 2025 });
    expect(parseAnnualFigure(flags)).not.toHaveProperty('lossYear');
  });

  it('goes only with the pending tax losses', () => {
    expect(() => parseAnnualFigure({ ...flags, kind: 'accumulable_income', updatedThrough: undefined, lossYear: '2023' })).toThrow(/--loss-year does not go/);
  });
});

describe('the warnings, in both languages', () => {
  it('say what art. 78-C changes only from the year it rules', () => {
    const say = (limited: string, language: 'en' | 'es') => t('income_tax.losses.finding.last_year', { year: 2026, losses: '2016: 1.00', limited }, language);
    expect(say('no', 'en')).toMatch(/does not take of it lapses\.$/);
    expect(say('yes', 'en')).toContain('art. 78-C');
    expect(say('no', 'es')).toMatch(/no tome de ella se pierde\.$/);
    expect(say('yes', 'es')).toContain('art. 78-C');
  });
});
