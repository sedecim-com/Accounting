import { afterEach, describe, expect, it } from 'vitest';
import { parseInventoryClose } from '../../src/cli/annual-inventory-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// MNE-001-884 (#1464) · `mnemosine annual inventory close`: born with keys,
// a write the agent cannot call, and every flag refused before any query.

afterEach(() => resetLanguage());

const OK = { year: '2026', counted: '0120000.5', source: ' count sheet 31 December ' };

describe('mnemosine annual inventory close, help by key', () => {
  it('no description without key, and its Spanish help', () => {
    expect(unkeyedInFamilies(['annual'])).toEqual([]);
    expectSpanishHelp('annual inventory close', 'help.annual.inventory.close.description');
    expectSpanishHelp('annual inventory close', 'help.annual.inventory.close.option.counted');
  });

  it('is a write the agent cannot call', () => {
    expect(riskOf(node('annual inventory close'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
  });
});

describe('parseInventoryClose', () => {
  it('normalizes the count to two decimals and trims the source; zero is a count', () => {
    expect(parseInventoryClose(OK)).toEqual({ year: 2026, counted: '120000.50', source: 'count sheet 31 December' });
    expect(parseInventoryClose({ ...OK, counted: '0' }).counted).toBe('0.00');
  });

  it.each([
    [{ year: '26' }, '--year "26" is not valid'],
    [{ counted: '-1' }, '--counted "-1" is not valid'],
    [{ counted: undefined }, '--counted "" is not valid'],
    [{ counted: '120,000' }, '--counted "120,000" is not valid'],
    [{ counted: '1.005' }, '--counted "1.005" is not valid'],
    [{ source: '  ' }, 'Missing --source'],
  ])('refuses %o in words', (change, message) => {
    expect(() => parseInventoryClose({ ...OK, ...change })).toThrow(message);
  });
});
