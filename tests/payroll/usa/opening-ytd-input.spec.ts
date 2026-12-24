import { describe, it, expect } from 'vitest';
import { parseOpeningYtdInput } from '../../../src/services/payroll/usa/opening-ytd.js';

// ============================================================
// Decision review #1515 · what `employee opening-ytd add` accepts, refused by
// key before anything is read or written. The year-to-date readers and the
// forms that refuse are proven against Postgres in
// tests/integration/issue-1515-opening-ytd.int.spec.ts.
// ============================================================

const base = { year: '2026', base: 'futa', wages: '7000', source: ' YTD register ', reason: ' moved here ' };
const refusal = (input: Parameters<typeof parseOpeningYtdInput>[0]) => {
  try {
    parseOpeningYtdInput(input);
  } catch (err) {
    return (err as { messageKey?: { key: string } }).messageKey?.key;
  }
  return undefined;
};

describe('parseOpeningYtdInput', () => {
  it('normalizes a valid figure: two decimals, trimmed source and reason, no state', () => {
    expect(parseOpeningYtdInput(base)).toEqual({
      year: 2026, base: 'futa', state: null, wages: '7000.00', source: 'YTD register', reason: 'moved here',
    });
  });

  it('a suta figure names its state, upper-cased', () => {
    expect(parseOpeningYtdInput({ ...base, base: 'suta', state: 'tx' })).toMatchObject({ base: 'suta', state: 'TX' });
  });

  it('a Mexican figure of the annual ISR is accepted, without a state (MNE-001-934)', () => {
    expect(parseOpeningYtdInput({ ...base, base: 'isr_withheld' })).toMatchObject({ base: 'isr_withheld', state: null });
    expect(refusal({ ...base, base: 'isr_withheld', state: 'TX' })).toBe('error.VALIDATION_ERROR.payroll.opening_ytd.state_for_suta');
  });

  it.each([
    [{ ...base, year: '26' }, 'year_invalid'],
    [{ ...base, year: 1999 }, 'year_invalid'],
    [{ ...base, base: 'sdi' }, 'base_invalid'],
    [{ ...base, base: 'suta' }, 'state_for_suta'],
    [{ ...base, state: 'TX' }, 'state_for_suta'],
    [{ ...base, base: 'suta', state: 'Texas' }, 'state_for_suta'],
    [{ ...base, wages: '-1' }, 'wages_invalid'],
    [{ ...base, wages: '7000.001' }, 'wages_invalid'],
    [{ ...base, source: '  ' }, 'source_missing'],
    [{ ...base, reason: '' }, 'reason_missing'],
  ])('refuses %o by key', (input, key) => {
    expect(refusal(input)).toBe(`error.VALIDATION_ERROR.payroll.opening_ytd.${key}`);
  });
});
