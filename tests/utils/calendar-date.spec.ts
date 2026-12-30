import { afterEach, describe, it, expect } from 'vitest';
import { toCalendarDate, calendarDateIn, daysRunningAt } from '../../src/utils/calendar-date.js';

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

describe('daysRunningAt — the days running somewhere at an instant (MNE-001-1378)', () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it.each([
    ['2026-12-30T04:00:00Z', '2026-12-29', '2026-12-30'],
    ['2026-12-30T09:59:59Z', '2026-12-29', '2026-12-30'],
    ['2026-12-30T10:00:00Z', '2026-12-29', '2026-12-31'],
    ['2026-12-30T11:59:59Z', '2026-12-29', '2026-12-31'],
    ['2026-12-30T12:00:00Z', '2026-12-30', '2026-12-31'],
    ['2028-02-29T12:00:00Z', '2028-02-29', '2028-03-01'],
  ])('at %s they go from %s to %s, whatever the zone of the process, and hold the day of every zone', (instant, first, last) => {
    const now = new Date(instant);
    for (const tz of ['UTC', 'America/Mexico_City', 'Pacific/Kiritimati']) {
      process.env.TZ = tz;
      expect(daysRunningAt(now)).toEqual({ first, last });
    }
    for (const zone of Intl.supportedValuesOf('timeZone')) {
      const day = calendarDateIn(zone, now);
      expect(day >= first && day <= last, `${zone}: ${day}`).toBe(true);
    }
  });
});
