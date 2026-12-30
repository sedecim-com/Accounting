import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { parseAnnualFigure } from '../../../src/cli/annual-figure-command.js';
import { t } from '../../../src/i18n/index.js';
import { appliedUpdateFactor, factorFloorNote, shareCents, takeOldestFirst } from '../../../src/services/fiscal/pending-tax-losses.js';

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

describe('shareCents', () => {
  it.each<[string, string[], string, string[]]>([
    ['the oldest takes the cent of a tie', ['102.705', '102.705'], '205.41', ['102.71', '102.70']],
    ['the one cut the most takes it', ['10.001', '10.009'], '20.01', ['10.00', '10.01']],
    ['three thirds of a cent are one cent', ['1.0033333', '1.0033333', '1.0033334'], '3.01', ['1.00', '1.00', '1.01']],
    ['nothing to share', ['100000', '50000'], '150000.00', ['100000.00', '50000.00']],
    ['no amount', [], '0.00', []],
  ])('%s', (_name, amounts, total, shares) => {
    expect(shareCents(amounts)).toEqual({ total, shares });
  });

  it('the shares add up to the total, each less than a cent from its amount', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const amounts = Array.from({ length: (seed % 7) + 1 }, (_, i) => new Decimal((seed * 7919 + i * 104729) % 1000003).div(9973).toFixed(8));
      const { total, shares } = shareCents(amounts);
      expect(shares.reduce((s, x) => s.plus(x), new Decimal(0)).toFixed(2)).toBe(total);
      expect(total).toBe(amounts.reduce((s, x) => s.plus(x), new Decimal(0)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
      shares.forEach((x, i) => expect(new Decimal(x).minus(amounts[i]).abs().lt('0.01')).toBe(true));
    }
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
