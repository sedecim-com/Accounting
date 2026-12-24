import { afterEach, describe, expect, it } from 'vitest';
import { parseAnnualAdjustment } from '../../src/cli/isr-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// MNE-001-934 (#1402), part 1 · `mnemosine isr annual-adjustment calculate`:
// born with keys, a read the agent may call, its flags refused before any query.

afterEach(() => resetLanguage());

const LEAF = 'isr annual-adjustment calculate';

describe(`mnemosine ${LEAF}`, () => {
  it('every description has its key, and the leaf prints it in Spanish', () => {
    expect(unkeyedInFamilies(['isr'])).toEqual([]);
    expectEveryKeyInFormat(describedIn(node('isr')), 'isr');
    expectSpanishHelp(LEAF, 'help.isr.annual_adjustment.calculate.description');
    expectSpanishHelp(LEAF, 'help.isr.annual_adjustment.calculate.option.own_return');
  });

  it('is a read the agent may call', () => {
    expect(riskOf(node(LEAF))).toMatchObject({ risk: 'lectura', agentAllowed: true });
  });
});

describe('parseAnnualAdjustment', () => {
  it('reads the year, one worker, and who files their own return, each named once', () => {
    expect(parseAnnualAdjustment({ year: '2026', employee: ' E1 ', ownReturn: 'E4, E19,,E4' })).toEqual({
      year: 2026, employee: 'E1', ownReturn: new Set(['E4', 'E19']),
    });
    expect(parseAnnualAdjustment({ year: '2026', employee: ' ' })).toEqual({ year: 2026, ownReturn: new Set() });
  });

  it.each([undefined, '26', '2013', '2201', '2026.5'])('refuses --year %s', (year) => {
    expect(() => parseAnnualAdjustment({ year })).toThrow(/^--year ".*" is not valid/);
  });
});
