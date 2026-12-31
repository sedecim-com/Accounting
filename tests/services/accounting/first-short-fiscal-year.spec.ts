import { describe, it, expect, vi, beforeEach } from 'vitest';

const client = { query: vi.fn() };
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(async (fn: (c: unknown) => unknown) => fn(client)),
  currentTenant: vi.fn(() => 'tenant-1'),
}));

import { createFiscalYear, ensureFiscalYear, entityFiscalYearBounds } from '../../../src/services/accounting/fiscal-calendar-service.js';
import type { AccountingError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-348 (#1444). A company incorporated after the first day of its
// fiscal year opens that year on the day it was incorporated (LGSM art. 8o.-A;
// CFF art. 11; a short tax year in IRS Pub. 538). Nothing existed before it,
// so no month before it is created. The calendars below are written by hand.
// ============================================================

const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const NOW = new Date('2026-08-10T12:00:00Z');

beforeEach(() => {
  client.query.mockReset();
  let n = 0;
  client.query.mockImplementation(async (sql: string) =>
    ({ rows: /INSERT INTO fiscal_periods/.test(sql) ? [{ id: `fp${++n}` }] : /INSERT INTO fiscal_years/.test(sql) ? [{ id: 'fy1' }] : [] }));
});

function incorporated(on: string | null, month = 1, country = 'MX'): void {
  client.query.mockResolvedValueOnce({
    rows: [{
      fiscal_year_start_month: month, incorporation_country: country,
      accounting_standard: country === 'MX' ? 'mx_nif' : 'us_gaap', tenant_id: 'tenant-1', incorporated_on: on,
    }],
  }).mockResolvedValueOnce({ rows: [] }); // No year of that number yet.
}

const yearRow = () => client.query.mock.calls.find((c) => /INSERT INTO fiscal_years/.test(String(c[0])))![1] as unknown[];
const wrote = () => client.query.mock.calls.some((c) => /INSERT|UPDATE \w/.test(String(c[0]).replace('FOR NO KEY UPDATE', '')));
const rows = () =>
  client.query.mock.calls
    .filter((c) => /INSERT INTO fiscal_periods/.test(String(c[0])))
    .map((c) => (c[1] as unknown[]).slice(2, 7));

describe('entityFiscalYearBounds', () => {
  it('starts on the day it was incorporated when the year holds it, and is null when the year ended before', () => {
    expect(entityFiscalYearBounds(2026, 1, '2026-05-15')).toEqual({ start: '2026-05-15', end: '2026-12-31' });
    expect(entityFiscalYearBounds(2027, 7, '2026-10-15')).toEqual({ start: '2026-10-15', end: '2027-06-30' });
    expect(entityFiscalYearBounds(2025, 1, '2026-05-15')).toBeNull();
    for (const day of [null, undefined, '2026-01-01', '2019-03-04']) {
      expect(entityFiscalYearBounds(2026, 1, day)).toEqual({ start: '2026-01-01', end: '2026-12-31' });
    }
  });
});

describe('the first fiscal year of a company', () => {
  it('incorporated on 15 May 2026: nine periods, the first from the 15th, and not a calendar year', async () => {
    incorporated('2026-05-15');
    const year = await createFiscalYear(ENTITY, 2026, NOW);
    expect(year).toMatchObject({ created: true, periods: 9, calendar: { start: '2026-05-15', months: 8 } });
    expect(yearRow()).toEqual([ENTITY, 2026, '2026-05-15', '2026-12-31', false]);
    expect(rows()).toEqual([
      [5, 'May 2026', '2026-05-15', '2026-05-31', 'open'],
      [6, 'June 2026', '2026-06-01', '2026-06-30', 'open'],
      [7, 'July 2026', '2026-07-01', '2026-07-31', 'open'],
      [8, 'August 2026', '2026-08-01', '2026-08-31', 'open'],
      [9, 'September 2026', '2026-09-01', '2026-09-30', 'future'],
      [10, 'October 2026', '2026-10-01', '2026-10-31', 'future'],
      [11, 'November 2026', '2026-11-01', '2026-11-30', 'future'],
      [12, 'December 2026', '2026-12-01', '2026-12-31', 'future'],
      [13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'future'],
    ]);
  });

  it('incorporated on 31 December: that day alone, and the adjustment period', async () => {
    incorporated('2026-12-31');
    expect(await ensureFiscalYear(ENTITY, 2026, NOW)).toMatchObject({ periods: 2, calendar: { start: '2026-12-31', months: 1 } });
    expect(rows()).toEqual([
      [12, 'December 2026', '2026-12-31', '2026-12-31', 'future'],
      [13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'future'],
    ]);
  });

  it('on the last day of a month, that month has one day and the next is whole', async () => {
    incorporated('2026-05-31');
    await ensureFiscalYear(ENTITY, 2026, NOW);
    expect(rows().slice(0, 2)).toEqual([
      [5, 'May 2026', '2026-05-31', '2026-05-31', 'open'],
      [6, 'June 2026', '2026-06-01', '2026-06-30', 'open'],
    ]);
  });

  it.each([['on 1 January', '2026-01-01'], ['in an earlier year', '2019-03-04'], ['on no stated day', null]])(
    'incorporated %s: the whole year, thirteen periods', async (_when, day) => {
      incorporated(day);
      expect(await ensureFiscalYear(ENTITY, 2026, NOW)).toMatchObject({ periods: 13, calendar: { start: '2026-01-01', months: 12 } });
      expect(yearRow()).toEqual([ENTITY, 2026, '2026-01-01', '2026-12-31', true]);
    });

  it('the year after it is whole', async () => {
    incorporated('2026-05-15');
    expect(await ensureFiscalYear(ENTITY, 2027, NOW)).toMatchObject({ periods: 13, calendar: { start: '2027-01-01' } });
    expect(yearRow()).toEqual([ENTITY, 2027, '2027-01-01', '2027-12-31', true]);
  });

  it('a year that ended before the company existed is refused by key, naming the day, and nothing is written', async () => {
    incorporated('2026-05-15');
    const err = await ensureFiscalYear(ENTITY, 2025, NOW).catch((e: unknown) => e as AccountingError) as AccountingError;
    expect(err.code).toBe('FISCAL_YEAR_BEFORE_INCORPORATION');
    expect(err.messageKey).toEqual({ key: 'error.FISCAL_YEAR_BEFORE_INCORPORATION', params: { year: 2025, end: '2025-12-31', date: '2026-05-15' } });
    expect(err.localized('en')).toContain('before the company was incorporated on 2026-05-15');
    expect(err.localized('es')).toContain('antes de que la sociedad se constituyera el 2026-05-15');
    expect(wrote()).toBe(false);
  });

  it('a US entity that starts in July, incorporated on 15 October 2026: FY2027 from that day to 30 June 2027', async () => {
    incorporated('2026-10-15', 7, 'US');
    expect(await ensureFiscalYear(ENTITY, 2027, NOW)).toMatchObject({ periods: 10 });
    expect(yearRow()).toEqual([ENTITY, 2027, '2026-10-15', '2027-06-30', false]);
    expect(rows()[0]).toEqual([4, 'October 2026', '2026-10-15', '2026-10-31', 'future']);
    expect(rows().at(-1)).toEqual([13, 'Year-end adjustments 2027', '2027-06-30', '2027-06-30', 'future']);
  });

  it('reads the day under the row lock of the entity, before it looks for the year (MNE-001-348)', async () => {
    incorporated('2026-05-15');
    await ensureFiscalYear(ENTITY, 2026, NOW);
    const [entity, kept, insert] = client.query.mock.calls.map((c) => String(c[0]).replace(/\s+/g, ' '));
    expect(entity).toMatch(/le\.incorporated_on::text AS incorporated_on FROM legal_entities le WHERE le\.id = \$1 AND \(.*\) FOR NO KEY UPDATE$/);
    expect(kept).toMatch(/FROM fiscal_years fy .* WHERE fy\.entity_id = \$1 AND fy\.year_number = \$2/);
    expect(insert).toMatch(/^INSERT INTO fiscal_years/);
  });
});
