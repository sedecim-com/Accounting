import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(), currentTenant: vi.fn(() => 'tenant-1') }));
vi.mock('../../src/services/audit/audit-log.js', () => ({
  registrarAuditoria: vi.fn(),
  tenantDe: vi.fn(async () => 'tenant-1'),
}));
vi.mock('../../src/services/accounting/fiscal-calendar-service.js', () => ({ ensureFiscalYear: vi.fn() }));
vi.mock('../../src/services/accounting/period-close.js', () => ({
  carryForwardBalances: vi.fn(async () => ({ carried: 2, periods: ['Year-end adjustments 2025', 'January 2026'], stopped_at_locked: null })),
  closeFiscalYearIfSealed: vi.fn(async () => 2025),
}));

import type pg from 'pg';
import { currentTenant, query } from '../../src/database/connection.js';
import { registrarAuditoria } from '../../src/services/audit/audit-log.js';
import { ensureFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { carryForwardBalances, closeFiscalYearIfSealed } from '../../src/services/accounting/period-close.js';
import {
  cutoffDayBefore,
  ensurePriorYear,
  priorYearFindings,
  sealYearOfOpening,
} from '../../src/services/accounting/opening-prior-year.js';
import { ConflictError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1216 (#1078) · the opening is the closing balance of the year before
// ============================================================

const mockQuery = query as unknown as Mock;
const mockEnsure = ensureFiscalYear as unknown as Mock;
const mockAudit = registrarAuditoria as unknown as Mock;

beforeEach(() => vi.clearAllMocks());

describe('cutoffDayBefore', () => {
  it('is the last day of the year before, by calendar arithmetic', () => {
    expect(cutoffDayBefore('2026-01-01')).toBe('2025-12-31');
    expect(cutoffDayBefore('2024-03-01')).toBe('2024-02-29');
  });
});

describe('priorYearFindings', () => {
  it('nothing when the entity does not keep the year: the load will create it', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await priorYearFindings('ent-1', '2025-12-31')).toEqual([]);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('fy.entity_id = le.id AND fy.end_date = $2::date');
    expect(sql).toContain("je.source_type IS DISTINCT FROM 'opening_balance'");
    expect(params).toEqual(['ent-1', '2025-12-31', 'tenant-1']);
  });

  it('outside a firm, where the row policies decide alone, it asks for none', async () => {
    vi.mocked(currentTenant).mockReturnValueOnce(undefined);
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await priorYearFindings('ent-1', '2025-12-31')).toEqual([]);
    expect(mockQuery.mock.calls[0][1]).toEqual(['ent-1', '2025-12-31', null]);
  });

  it("a year the entity does not keep is the load's to create, unless the company came after it (MNE-001-348)", async () => {
    const none = { year_number: null, sealed: false, entries: 0 };
    mockQuery.mockResolvedValueOnce({ rows: [{ ...none, incorporated_after: null }] });
    expect(await priorYearFindings('ent-1', '2025-12-31')).toEqual([]);
    mockQuery.mockResolvedValueOnce({ rows: [{ ...none, incorporated_after: '2026-01-01' }] });
    expect((await priorYearFindings('ent-1', '2025-12-31')).map((f) => [f.regla, f.severidad, f.messageKey])).toEqual([
      ['APE-ANTERIOR-A-LA-CONSTITUCION', 'bloquea',
        { key: 'migration.opening.before_incorporation', params: { date: '2025-12-31', incorporated: '2026-01-01' } }],
    ]);
  });

  it('nothing for a year still open and empty', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ year_number: 2025, sealed: false, entries: 0 }] });
    expect(await priorYearFindings('ent-1', '2025-12-31')).toEqual([]);
  });

  it('a sealed month and entries of this system each stop the load, by key', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ year_number: 2025, sealed: true, entries: 3 }] });
    const found = await priorYearFindings('ent-1', '2025-12-31');
    expect(found.map((f) => [f.regla, f.severidad, f.messageKey])).toEqual([
      ['APE-EJERCICIO-ANTERIOR-SELLADO', 'bloquea',
        { key: 'migration.opening.prior_year_sealed', params: { year: 2025, date: '2025-12-31' } }],
      ['APE-EJERCICIO-ANTERIOR-CON-MOVIMIENTOS', 'bloquea',
        { key: 'migration.opening.prior_year_has_entries', params: { year: 2025, count: 3, date: '2025-12-31' } }],
    ]);
    expect(found[0].mensaje).toBe('migration.opening.prior_year_sealed {"year":2025,"date":"2025-12-31"}');
  });
});

describe('ensurePriorYear', () => {
  it('asks the calendar for the year, signed by the user who loads', async () => {
    await ensurePriorYear('ent-1', 2025, 'user-1');
    const [entityId, yearNumber, now, opts] = mockEnsure.mock.calls[0] as [string, number, Date, { actor: () => Promise<string> }];
    expect([entityId, yearNumber, now instanceof Date]).toEqual(['ent-1', 2025, true]);
    expect(await opts.actor()).toBe('user-1');
  });

  it('a failure goes out: a load racing it to the same year is not one, the calendar waits for it', async () => {
    const other = Object.assign(new Error('dup'), { code: '23505', constraint: 'fiscal_periods_fiscal_year_id_period_number_key' });
    mockEnsure.mockRejectedValueOnce(other);
    await expect(ensurePriorYear('ent-1', 2025, 'user-1')).rejects.toBe(other);
  });
});

describe('sealYearOfOpening', () => {
  function client(steps: { rows: unknown[]; rowCount?: number }[]) {
    const q = vi.fn();
    for (const s of steps) q.mockResolvedValueOnce({ rowCount: s.rows.length, ...s });
    return { c: { query: q } as unknown as pg.PoolClient, q };
  }

  it('an opening dated on the first day of its year (a load before MNE-001-1216) seals nothing', async () => {
    const { c, q } = client([{ rows: [] }]);
    expect(await sealYearOfOpening(c, 'ent-1', 'je-1', 'user-1')).toBeNull();
    const [sql, params] = q.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('je.entry_date = fy.end_date');
    expect(sql).toContain("je.status = 'posted'");
    expect(params).toEqual(['je-1', 'ent-1']);
    expect(q).toHaveBeenCalledTimes(1);
    expect(carryForwardBalances).not.toHaveBeenCalled();
  });

  it('hard-closes what is open, carries from its month, closes the year and leaves the row', async () => {
    const { c, q } = client([
      { rows: [{ year_id: 'fy-2025', year_number: 2025, period_id: 'p-12' }] },
      { rows: [
        { period_name: 'Year-end adjustments 2025', start_date: '2025-12-01', period_number: 13 },
        { period_name: 'January 2025', start_date: '2025-01-01', period_number: 1 },
        { period_name: 'December 2025', start_date: '2025-12-01', period_number: 12 },
      ] },
    ]);
    const seal = await sealYearOfOpening(c, 'ent-1', 'je-1', 'user-1');
    expect(seal).toEqual({
      yearNumber: 2025,
      periods: ['January 2025', 'December 2025', 'Year-end adjustments 2025'],
      carriedInto: ['Year-end adjustments 2025', 'January 2026'],
    });
    const [sql, params] = q.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain("SET status = 'hard_close'");
    expect(sql).toContain("WHERE entity_id = $1 AND fiscal_year_id = $2 AND status NOT IN ('hard_close', 'locked')");
    expect(params).toEqual(['ent-1', 'fy-2025', 'user-1']);
    expect(carryForwardBalances).toHaveBeenCalledWith(c, 'ent-1', 'p-12');
    expect(closeFiscalYearIfSealed).toHaveBeenCalledWith(c, 'ent-1', 'p-12');
    expect(mockAudit).toHaveBeenCalledWith(c, expect.objectContaining({
      tenantId: 'tenant-1',
      action: 'close',
      entityType: 'fiscal_year',
      entityId: 'fy-2025',
      newValues: expect.objectContaining({ status: 'closed', fiscal_year: 2025, sealed_by_opening: 'je-1' }),
    }));
  });

  it('none left to seal means the year changed under the load: it refuses, by key', async () => {
    const { c } = client([
      { rows: [{ year_id: 'fy-2025', year_number: 2025, period_id: 'p-12' }] },
      { rows: [], rowCount: 0 },
    ]);
    const refused = await sealYearOfOpening(c, 'ent-1', 'je-1', 'user-1').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ConflictError);
    expect(refused).toMatchObject({ messageKey: { key: 'migration.opening.prior_year_not_sealed', params: { year: 2025 } } });
    expect(carryForwardBalances).not.toHaveBeenCalled();
  });
});
