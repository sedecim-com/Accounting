import { beforeEach, describe, expect, it, vi } from 'vitest';

const client = { query: vi.fn() };
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(async (fn: (c: unknown) => unknown) => fn(client)),
  currentTenant: vi.fn(() => 'tenant-1'),
}));
vi.mock('../../../src/services/audit/audit-log.js', () => ({ registrarAuditoria: vi.fn() }));

import { registrarAuditoria } from '../../../src/services/audit/audit-log.js';
import { parseIncorporationDate } from '../../../src/services/entity/fiscal-identity.js';
import { checkEntityIncorporationDate, setEntityIncorporationDate } from '../../../src/services/entity/incorporation-date.js';
import type { AppError } from '../../../src/utils/errors.js';

// MNE-001-348 (#1444). The day a company was incorporated, as typed and as an
// existing entity takes it. Every RFC below is invented.
const COMPANY = 'SIN260515AB1';
const PERSON = 'SIPE800101AB1';
const AUDIT = { userId: 'u1', tenantId: 't1', reason: 'deed' };

const refusal = (work: () => unknown): Promise<AppError> =>
  Promise.resolve().then(work).then(() => { throw new Error('it was not refused'); }, (e: unknown) => e as AppError);

function stored(entity: object | null, years: object[] = [], updated = 1): void {
  client.query.mockReset();
  client.query.mockImplementation(async (sql: string) => {
    if (/FOR UPDATE/.test(sql)) return { rows: entity ? [{ tax_id: COMPANY, start_month: 1, incorporated_on: null, ...entity }] : [] };
    if (/FROM fiscal_years/.test(sql)) return { rows: years };
    return { rows: [], rowCount: updated };
  });
}
const wrote = () => client.query.mock.calls.some((c) => /UPDATE legal_entities/.test(String(c[0])));

beforeEach(() => vi.mocked(registrarAuditoria).mockClear());

describe('parseIncorporationDate', () => {
  it('takes a day of the calendar, trimmed, for a company and for an EIN', () => {
    expect(parseIncorporationDate(' 2026-05-15 ', COMPANY)).toBe('2026-05-15');
    expect(parseIncorporationDate('2024-02-29', '123456789')).toBe('2024-02-29');
  });

  it.each(['2026-02-30', '15/05/2026', '2026-5-15', '', 'mayo'])('refuses "%s" by key', async (value) => {
    const err = await refusal(() => parseIncorporationDate(value, COMPANY));
    expect(err.messageKey).toEqual({ key: 'error.VALIDATION_ERROR.entity.incorporation_date_unreadable', params: { value } });
    expect(err.statusCode).toBeLessThan(500);
  });

  it('refuses any day for a natural person, naming the law', async () => {
    const err = await refusal(() => parseIncorporationDate('2026-05-15', PERSON));
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.incorporation_date_natural_person');
    expect(err.localized('es')).toContain('LGSM art. 8o.-A, CFF art. 11');
  });
});

describe('setEntityIncorporationDate', () => {
  it('writes the day under the tenant and audits both', async () => {
    stored({}, [{ year_number: 2027, start_date: '2027-01-01' }]);
    expect(await setEntityIncorporationDate('e1', 't1', '2026-05-15', AUDIT)).toEqual({ incorporated_on: '2026-05-15', changed: true });
    for (const [sql, params] of client.query.mock.calls as Array<[string, unknown[]]>) {
      expect(sql).toMatch(/tenant_id = \$2/);
      expect(params.slice(0, 2)).toEqual(['e1', 't1']);
    }
    expect(registrarAuditoria).toHaveBeenCalledWith(client, expect.objectContaining({
      oldValues: { incorporated_on: null }, newValues: { incorporated_on: '2026-05-15' }, reason: 'deed', userId: 'u1',
    }));
  });

  it('the day it already had writes nothing', async () => {
    stored({ incorporated_on: '2026-05-15' });
    expect(await setEntityIncorporationDate('e1', 't1', '2026-05-15', AUDIT)).toEqual({ incorporated_on: '2026-05-15', changed: false });
    expect(wrote()).toBe(false);
    expect(registrarAuditoria).not.toHaveBeenCalled();
  });

  it.each([
    ['a whole year already kept from January', null, [{ year_number: 2026, start_date: '2026-01-01' }], '2026-05-15', 2026],
    ['a year that ended before the day', null, [{ year_number: 2025, start_date: '2025-01-01' }], '2026-05-15', 2025],
    ['the short year the earlier day gave, to a later day', '2026-05-15', [{ year_number: 2026, start_date: '2026-05-15' }], '2026-06-01', 2026],
    ['the short year the earlier day gave, to an earlier day', '2026-05-15', [{ year_number: 2026, start_date: '2026-05-15' }], '2026-05-01', 2026],
    ['the short year the earlier day gave, to a year before', '2026-05-15', [{ year_number: 2026, start_date: '2026-05-15' }], '2024-03-01', 2026],
  ])('%s is refused, naming the year, and nothing is written', async (_case, old, years, day, year) => {
    stored({ incorporated_on: old }, years);
    const err = await refusal(() => setEntityIncorporationDate('e1', 't1', day, AUDIT));
    expect(err.statusCode).toBe(409);
    expect(err.messageKey).toEqual({
      key: 'platform.entity.edit.incorporation_year_kept', params: { date: day, year, start: years[0].start_date },
    });
    expect(wrote()).toBe(false);
  });

  it('a year that already starts that day, and whole years after it, take the day', async () => {
    stored({}, [{ year_number: 2026, start_date: '2026-05-15' }, { year_number: 2027, start_date: '2027-01-01' }]);
    expect((await setEntityIncorporationDate('e1', 't1', '2026-05-15', AUDIT)).changed).toBe(true);
    // A year kept whole says nothing against a company older than it.
    stored({}, [{ year_number: 2026, start_date: '2026-01-01' }]);
    expect((await setEntityIncorporationDate('e1', 't1', '2019-03-04', AUDIT)).changed).toBe(true);
  });

  it('an entity of another tenant is a 404, and one that changed meanwhile a 409', async () => {
    stored(null);
    expect((await refusal(() => setEntityIncorporationDate('e1', 't2', '2026-05-15', AUDIT))).statusCode).toBe(404);
    stored({}, [], 0);
    expect((await refusal(() => setEntityIncorporationDate('e1', 't1', '2026-05-15', AUDIT))).statusCode).toBe(409);
    expect(registrarAuditoria).not.toHaveBeenCalled();
  });

  it('the check refuses the same and never writes', async () => {
    stored({}, [{ year_number: 2026, start_date: '2026-01-01' }]);
    expect((await refusal(() => checkEntityIncorporationDate('e1', 't1', '2026-05-15'))).statusCode).toBe(409);
    stored({});
    await checkEntityIncorporationDate('e1', 't1', '2026-05-15');
    expect(wrote()).toBe(false);
    expect(registrarAuditoria).not.toHaveBeenCalled();
  });

  it('a natural person is refused with the RFC of its own row', async () => {
    stored({ tax_id: PERSON });
    expect((await refusal(() => setEntityIncorporationDate('e1', 't1', '1980-01-01', AUDIT))).messageKey?.key)
      .toBe('error.VALIDATION_ERROR.entity.incorporation_date_natural_person');
    expect(wrote()).toBe(false);
  });
});
