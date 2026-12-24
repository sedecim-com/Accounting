import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, findLegalParametersAt: vi.fn() };
});

import { annualFiguresAt, lastDueOnOrBefore } from '../../../src/services/jurisdiction/annual-figures.js';
import { findLegalParametersAt } from '../../../src/services/jurisdiction/legal-parameters.js';

// MNE-001-1116 (#1302): legal_parameters has no end date, so the row in force may be last year's.

const rows = vi.mocked(findLegalParametersAt);

function hold(since: Record<string, string>): void {
  rows.mockResolvedValue(new Map(Object.entries(since).map(([key, effectiveFrom]) => [
    key, { key, value: '1', effectiveFrom } as never,
  ])));
}

/** `missedDue` of `key`, whose last row rules from `since`, on `onDate`. */
async function missed(key: string, dueEachYear: string, since: string, onDate: string): Promise<string | null | undefined> {
  hold({ [key]: since });
  return (await annualFiguresAt('US', [{ key, dueEachYear }], onDate)).get(key)?.missedDue;
}

beforeEach(() => rows.mockReset());

describe('a figure that takes a new value every year', () => {
  it('is of its year from its due day to the last day before the next one', async () => {
    expect(await missed('k', '01-01', '2026-01-01', '2026-01-01')).toBeNull();
    expect(await missed('k', '01-01', '2026-01-01', '2026-12-31')).toBeNull();
    expect(await missed('k', '01-01', '2026-01-01', '2027-01-01')).toBe('2027-01-01');
    expect(await missed('k', '01-01', '2026-01-01', '2028-06-30')).toBe('2028-01-01');
  });

  it('a row that starts later in the year is of that year', async () => {
    expect(await missed('k', '01-01', '2026-07-01', '2026-12-31')).toBeNull();
  });

  it('each key goes by its own due day, in one read', async () => {
    hold({ january: '2026-01-01', february: '2026-02-01' });
    const read = await annualFiguresAt('US', [
      { key: 'january', dueEachYear: '01-01' }, { key: 'february', dueEachYear: '02-01' }, { key: 'none', dueEachYear: '01-01' },
    ], '2027-01-15');
    expect(read.get('january')?.missedDue).toBe('2027-01-01');
    expect(read.get('february')?.missedDue).toBeNull();
    expect(read.has('none')).toBe(false);
    expect(rows).toHaveBeenCalledTimes(1);
  });

  it('a due day later in the year than the date is last year’s', () => {
    expect(lastDueOnOrBefore('02-01', '2027-01-31')).toBe('2026-02-01');
  });
});
