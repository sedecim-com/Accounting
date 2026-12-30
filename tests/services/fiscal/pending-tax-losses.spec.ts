import { describe, expect, it } from 'vitest';
import { parseAnnualFigure } from '../../../src/cli/annual-figure-command.js';
import { t } from '../../../src/i18n/index.js';
import { takeOldestFirst } from '../../../src/services/fiscal/pending-tax-losses.js';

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
