import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const client = { query: vi.fn() };
/** Whether the US package keeps period 13: flipped by one test to read the package, not a constant. */
const pkg = vi.hoisted(() => ({ usAdjustmentPeriod: true }));

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(async (fn: (c: unknown) => unknown) => fn(client)),
  currentTenant: vi.fn(() => 'tenant-1'),
}));
vi.mock('../../../src/services/jurisdiction/jurisdiction.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/jurisdiction/jurisdiction.js')>();
  return {
    ...real,
    JURISDICTIONS: {
      MX: real.JURISDICTIONS.MX,
      US: {
        ...real.JURISDICTIONS.US,
        get fiscalYear() {
          return { ...real.JURISDICTIONS.US.fiscalYear, adjustmentPeriod: pkg.usAdjustmentPeriod };
        },
      },
    },
  };
});

import {
  ensureFiscalYear,
  fiscalYearBounds,
  fiscalYearNumberOn,
  currentFiscalYearNumber,
} from '../../../src/services/accounting/fiscal-calendar-service.js';
import { query } from '../../../src/database/connection.js';
import { AccountingError, NotFoundError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-330 (J0.6, #123). `legal_entities.fiscal_year_start_month` had no
// reader: every year was January to December. Now the calendar starts in the
// entity's month, the year is named by the year it ends in, and the package
// of the entity's fiscal authority says whether the month is free (US, IRC
// §441) or fixed (MX, CFF art. 11) and whether the year has period 13.
//
// Every figure below is written by hand from the calendar, not copied from
// output: 2027 is not a leap year (February has 28 days), 2028 is (29).
// ============================================================

const mockQuery = query as unknown as Mock;
const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

beforeEach(() => {
  mockQuery.mockReset();
  client.query.mockReset();
  client.query.mockResolvedValue({ rows: [{ id: 'fy1' }] });
  pkg.usAdjustmentPeriod = true;
});

/** The first two reads: the entity, and no year of that number yet. */
function entity(month: number, country = 'US', standard = 'us_gaap') {
  client.query.mockResolvedValueOnce({
    rows: [{
      fiscal_year_start_month: month, incorporation_country: country, accounting_standard: standard,
      tenant_id: 'tenant-1',
    }],
  }).mockResolvedValueOnce({ rows: [] });
}

/** The regular periods written, as [number, name, start, end, status]. */
const periodRows = () =>
  client.query.mock.calls
    .filter((call) => /INSERT INTO fiscal_periods/.test(String(call[0])))
    .map((call) => (call[1] as unknown[]).slice(2, 7));

describe('the year is named by the year it ends in', () => {
  it('fiscalYearBounds: July runs into the next calendar year; January is the calendar year', () => {
    expect(fiscalYearBounds(2027, 7)).toEqual({ start: '2026-07-01', end: '2027-06-30' });
    expect(fiscalYearBounds(2027, 12)).toEqual({ start: '2026-12-01', end: '2027-11-30' });
    expect(fiscalYearBounds(2026, 1)).toEqual({ start: '2026-01-01', end: '2026-12-31' });
    expect(fiscalYearBounds(2028, 3)).toEqual({ start: '2027-03-01', end: '2028-02-29' });
  });

  it('fiscalYearNumberOn: the fiscal year a day falls in', () => {
    expect(fiscalYearNumberOn(new Date(2026, 11, 1), 7)).toBe(2027);
    expect(fiscalYearNumberOn(new Date(2026, 6, 1), 7)).toBe(2027);
    expect(fiscalYearNumberOn(new Date(2026, 5, 30), 7)).toBe(2026);
    expect(fiscalYearNumberOn(new Date(2026, 11, 31), 1)).toBe(2026);
  });
});

describe('ensureFiscalYear reads fiscal_year_start_month', () => {
  it('reads the entity under its row lock, once, and then looks for the year', async () => {
    entity(7);
    await ensureFiscalYear(ENTITY, 2027, new Date('2026-12-01T12:00:00Z'));

    expect(mockQuery).not.toHaveBeenCalled();
    const [read, kept] = client.query.mock.calls.map((call) => String(call[0]).replace(/\s+/g, ' '));
    expect(read).toMatch(/le\.fiscal_year_start_month/);
    // MNE-001-1175: the tenant of the year's audit row comes from this read, with the entity.
    expect(read).toMatch(/le\.tenant_id/);
    // MNE-001-348: inside a firm, only its own entity is locked.
    expect(read).toMatch(/FROM legal_entities le WHERE le\.id = \$1 AND \(\$2::uuid IS NULL OR le\.tenant_id = \$2::uuid\) FOR NO KEY UPDATE$/);
    expect(client.query.mock.calls[0][1]).toEqual([ENTITY, 'tenant-1']);
    expect(kept).toMatch(/WHERE fy\.entity_id = \$1 AND fy\.year_number = \$2/);
    expect(client.query.mock.calls[1][1]).toEqual([ENTITY, 2027]);
  });

  it('a US entity that starts in July: FY2027 runs July 2026 to June 2027, not a calendar year', async () => {
    entity(7);
    const result = await ensureFiscalYear(ENTITY, 2027, new Date('2026-12-01T12:00:00Z'));

    expect(result).toMatchObject({ created: true, fiscalYearId: 'fy1', yearNumber: 2027, periods: 13 });
    expect(String(client.query.mock.calls[2][0])).toMatch(/INSERT INTO fiscal_years/);
    expect(client.query.mock.calls[2][1]).toEqual([ENTITY, 2027, '2026-07-01', '2027-06-30', false]);
    expect(periodRows()).toEqual([
      [1, 'July 2026', '2026-07-01', '2026-07-31', 'open'],
      [2, 'August 2026', '2026-08-01', '2026-08-31', 'open'],
      [3, 'September 2026', '2026-09-01', '2026-09-30', 'open'],
      [4, 'October 2026', '2026-10-01', '2026-10-31', 'open'],
      [5, 'November 2026', '2026-11-01', '2026-11-30', 'open'],
      // The month we are in.
      [6, 'December 2026', '2026-12-01', '2026-12-31', 'open'],
      [7, 'January 2027', '2027-01-01', '2027-01-31', 'future'],
      [8, 'February 2027', '2027-02-01', '2027-02-28', 'future'],
      [9, 'March 2027', '2027-03-01', '2027-03-31', 'future'],
      [10, 'April 2027', '2027-04-01', '2027-04-30', 'future'],
      [11, 'May 2027', '2027-05-01', '2027-05-31', 'future'],
      [12, 'June 2027', '2027-06-01', '2027-06-30', 'future'],
      // Period 13 on the year's last day, following June.
      [13, 'Year-end adjustments 2027', '2027-06-30', '2027-06-30', 'future'],
    ]);
    expect(String(client.query.mock.calls[15][0])).toMatch(/'adjustment'/);
  });

  it('February of a leap year has its 29th day', async () => {
    entity(7);
    await ensureFiscalYear(ENTITY, 2028, new Date('2026-12-01T12:00:00Z'));
    expect(periodRows()[7]).toEqual([8, 'February 2028', '2028-02-01', '2028-02-29', 'future']);
  });

  it('the fiscal axis decides: a Delaware entity keeping NIF books may start in July', async () => {
    entity(7, 'US', 'mx_nif');
    await ensureFiscalYear(ENTITY, 2027, new Date('2026-12-01T12:00:00Z'));
    expect(client.query.mock.calls[2][1]).toEqual([ENTITY, 2027, '2026-07-01', '2027-06-30', false]);
  });

  it('a Mexican entity stored with month 7 is refused (CFF art. 11) before anything is written', async () => {
    entity(7, 'MX', 'mx_nif');
    const err = await ensureFiscalYear(ENTITY, 2027).catch((e: unknown) => e as AccountingError);
    expect(err).toBeInstanceOf(AccountingError);
    expect((err as AccountingError).code).toBe('FISCAL_YEAR_START_FIXED_BY_LAW');
    expect(client.query).toHaveBeenCalledTimes(2);
  });

  it('an existing year is reported as it is, without judging the month again', async () => {
    client.query
      .mockResolvedValueOnce({ rows: [{ fiscal_year_start_month: 7, incorporation_country: 'MX', accounting_standard: 'mx_nif' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'fy0', n: '13' }] });
    expect(await ensureFiscalYear(ENTITY, 2026)).toEqual({ created: false, fiscalYearId: 'fy0', yearNumber: 2026, periods: 13 });
    expect(client.query).toHaveBeenCalledTimes(2);
  });

  it('an entity it cannot see is a 404, not a foreign-key error', async () => {
    client.query.mockResolvedValueOnce({ rows: [] });
    await expect(ensureFiscalYear(ENTITY, 2027)).rejects.toThrow(NotFoundError);
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it('period 13 is the package’s: a package without it gives twelve periods', async () => {
    pkg.usAdjustmentPeriod = false;
    entity(7);
    const result = await ensureFiscalYear(ENTITY, 2027, new Date('2026-12-01T12:00:00Z'));
    expect(result.periods).toBe(12);
    expect(periodRows().map((row) => row[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});

describe('currentFiscalYearNumber — the year the wizard builds', () => {
  it('reads the month of the entity and names the year containing the day', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ fiscal_year_start_month: 7 }] });
    expect(await currentFiscalYearNumber(ENTITY, new Date(2026, 11, 1))).toBe(2027);
    expect(String(mockQuery.mock.calls[0][0])).toMatch(/SELECT fiscal_year_start_month FROM legal_entities WHERE id = \$1/);
    expect(mockQuery.mock.calls[0][1]).toEqual([ENTITY]);
  });

  it('a January entity is the calendar year; an entity it cannot see is a 404', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ fiscal_year_start_month: 1 }] });
    expect(await currentFiscalYearNumber(ENTITY, new Date(2026, 11, 1))).toBe(2026);
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(currentFiscalYearNumber(ENTITY)).rejects.toThrow(NotFoundError);
  });
});
