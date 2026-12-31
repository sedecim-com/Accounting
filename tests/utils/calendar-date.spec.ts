import { describe, it, expect } from 'vitest';
import { readCalendarDate, toCalendarDate } from '../../src/utils/calendar-date.js';

/**
 * The timezone is switched INSIDE each case and restored in `finally`, and the
 * switch is verified first: on a machine without timezone data it would
 * silently stay put and every assertion would pass for the wrong reason.
 */
function inTimezone(tz: string, expectedOffsetMinutes: number, run: () => void): void {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try {
    expect(new Date('2026-03-01T12:00:00Z').getTimezoneOffset(), `did not switch to ${tz}`).toBe(expectedOffsetMinutes);
    run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

const ZONES: Array<[string, number]> = [
  ['America/Mexico_City', 360],
  ['UTC', 0],
  ['Asia/Tokyo', -540],
];

describe('readCalendarDate', () => {
  it.each([
    ['2026-07-01', '2026-07-01'], ['2026-7-1', '2026-07-01'], ['2026-7-31', '2026-07-31'], ['2026-10-5', '2026-10-05'],
    [' 2026-7-1 ', '2026-07-01'], ['2026-07-31T23:30:00-06:00', '2026-07-31'],
    ['2026-07-01T12:00', '2026-07-01'], ['2026-07-01 12:00:00.123Z', '2026-07-01'], ['2026-07-01T12:00:00 06:00', '2026-07-01'], ['2028-2-29', '2028-02-29'],
  ])('%s is %s', (text, day) => expect(readCalendarDate(text)).toBe(day));

  it.each(['2026-2-29', '2026-13-1', '2026-0-1', '2026-07-311', '2026-07-31x', '2026-07-31Tx', '2026-07-01T12:00:00Z,2026-08-01', '2026-07-01T12:00 2026-08-01', '2026-07-01T25:00', '2026-07-01T12:00x', '26-7-1', '7/1/2026', '20260701', 'today', ''])(
    '"%s" is no day', (text) => expect(readCalendarDate(text)).toBeNull());
});

describe('toCalendarDate', () => {
  for (const [tz, offset] of ZONES) {
    describe(`in ${tz}`, () => {
      it('keeps a YYYY-MM-DD string as that very day — never reparsed through Date', () => {
        inTimezone(tz, offset, () => {
          expect(toCalendarDate('2026-03-01')).toBe('2026-03-01');
          expect(toCalendarDate('2026-01-01')).toBe('2026-01-01');
        });
      });

      it('cuts an ISO string that carries a time, instead of reinterpreting it', () => {
        inTimezone(tz, offset, () => {
          expect(toCalendarDate('2026-03-01T23:30:00-06:00')).toBe('2026-03-01');
          expect(toCalendarDate('2026-03-01T12:00:00')).toBe('2026-03-01');
        });
      });

      it('reads a Date by its LOCAL fields — the day pg would send for it', () => {
        inTimezone(tz, offset, () => {
          // Local midnight, as pg parses a DATE column: the stored day, in every zone.
          expect(toCalendarDate(new Date(2026, 2, 1))).toBe('2026-03-01');
          // A local evening: still that local day, whatever the UTC day is.
          expect(toCalendarDate(new Date(2026, 6, 1, 19, 0, 0))).toBe('2026-07-01');
        });
      });
    });
  }

  it('is idempotent', () => {
    expect(toCalendarDate(toCalendarDate('2026-12-31'))).toBe('2026-12-31');
  });

  it('refuses what it cannot read, and names it', () => {
    expect(() => toCalendarDate('01/03/2026')).toThrow(/Unreadable date/);
    expect(() => toCalendarDate('2026-02-30')).toThrow(/does not exist/);
    expect(() => toCalendarDate(new Date('not a date'))).toThrow(/Invalid date/);
  });
});
