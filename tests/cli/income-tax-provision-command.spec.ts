import { afterEach, describe, expect, it } from 'vitest';
import { parseIncomeTaxClose } from '../../src/cli/income-tax-provision-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// MNE-001-300 (#111) · `mnemosine annual income-tax close`: born with keys,
// a write the agent cannot call, and every flag refused before any query.

afterEach(() => resetLanguage());

const OK = { year: '2026', taxableResult: '710000', provisionalPayments: '0150000.5', source: ' annual computation 2026 ' };

describe('mnemosine annual income-tax close, help by key', () => {
  it('the lane finds no description without key', () => {
    expect(unkeyedInFamilies(['annual'])).toEqual([]);
  });

  it('the leaf shows its description and its --source in Spanish', () => {
    expectSpanishHelp('annual income-tax close', 'help.annual.income_tax.close.description');
    expectSpanishHelp('annual income-tax close', 'help.annual.income_tax.close.option.source');
  });

  it('the leaf is a write the agent cannot call', () => {
    expect(riskOf(node('annual income-tax close'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
  });
});

describe('parseIncomeTaxClose', () => {
  it('normalizes the figures to four decimals and trims the source', () => {
    expect(parseIncomeTaxClose(OK)).toEqual({
      year: 2026,
      figures: { taxableResult: '710000.0000', provisionalPayments: '150000.5000', source: 'annual computation 2026' },
    });
  });

  it.each([
    [{ year: '26' }, '--year "26" is not valid'],
    [{ taxableResult: '-1' }, '--taxable-result "-1" is not valid'],
    [{ taxableResult: undefined }, '--taxable-result "" is not valid'],
    [{ provisionalPayments: '1,000' }, '--provisional-payments "1,000" is not valid'],
    [{ source: '  ' }, 'Missing --source'],
  ])('refuses %o in words', (change, message) => {
    expect(() => parseIncomeTaxClose({ ...OK, ...change })).toThrow(message);
  });
});
