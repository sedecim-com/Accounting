import { afterEach, describe, expect, it } from 'vitest';
import { parseWorkpaperItem } from '../../src/cli/annual-income-tax-workpaper-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// MNE-001-850 (#1422) · `annual income-tax record` and `annual
// income-tax show`: born with keys, the capture a write the agent cannot
// call, the paper a read it can, and every flag refused before any query.

afterEach(() => resetLanguage());

const OK = { year: '2026', kind: 'non_deductible_expenses', amount: '060000.5', source: ' non-deductibles 2026 ' };

describe('mnemosine annual income-tax record and show, help by key', () => {
  it('the lane finds no description without key', () => {
    expect(unkeyedInFamilies(['annual'])).toEqual([]);
  });

  it('both leaves show their description in Spanish', () => {
    expectSpanishHelp('annual income-tax record', 'help.annual.income_tax.record.description');
    expectSpanishHelp('annual income-tax record', 'help.annual.income_tax.record.option.amount');
    expectSpanishHelp('annual income-tax show', 'help.annual.income_tax.show.description');
  });

  it('the capture is a write the agent cannot call; the paper is a read it can', () => {
    expect(riskOf(node('annual income-tax record'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
    expect(riskOf(node('annual income-tax show'))).toMatchObject({ risk: 'lectura', agentAllowed: true });
  });
});

describe('parseWorkpaperItem', () => {
  it('normalizes the amount to four decimals and trims the source', () => {
    expect(parseWorkpaperItem(OK)).toEqual({ year: 2026, kind: 'non_deductible_expenses', amount: '60000.5000', source: 'non-deductibles 2026' });
  });

  it.each([
    [{ year: '26' }, '--year "26" is not valid'],
    [{ kind: 'depreciation' }, '--kind "depreciation" is not an item of the workpaper'],
    [{ amount: '-1' }, '--amount "-1" is not valid'],
    [{ amount: undefined }, '--amount "" is not valid'],
    [{ source: '  ' }, 'Missing --source'],
  ])('refuses %o in words', (change, message) => {
    expect(() => parseWorkpaperItem({ ...OK, ...change })).toThrow(message);
  });
});
