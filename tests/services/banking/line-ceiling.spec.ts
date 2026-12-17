import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
}));

import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { lineCeilingReader } from '../../../src/services/banking/matching.js';

// ============================================================
// MNE-001-1082 (#1575): the pairing ceiling in the currency of the line.
//
// `cotejo_monto_maximo_auto` is read in the entity's legal currency and a
// bank line in its account's. The reader converts the first into the second
// at the rate `fuente_tipo_cambio` names for the line's day, and without one
// the ceiling is 0 and the missing rate is named. The database is mocked:
// the integration spec mne-001-1082-ceiling-in-account-currency holds the
// same against Postgres, through `bank match preview` and the REST route.
// ============================================================

const mockQuery = query as unknown as Mock;
const mockGetPolicy = getPolicy as unknown as Mock;
const ctx = { tenantId: 't', entityId: 'e' };
const rows = <T>(r: T[]) => ({ rows: r, rowCount: r.length });

/** The DOF published USD/MXN 20.00 on `day` and on no other day. */
function dofPublished(day: string) {
  mockGetPolicy.mockResolvedValue({ key: 'fuente_tipo_cambio', value: 'dof' });
  mockQuery.mockImplementation((sql: string, params: unknown[]) => {
    if (params[2] !== day) return Promise.resolve(rows([]));
    if (sql.includes('SELECT inverse_rate::text') && params[0] === 'MXN') return Promise.resolve(rows([{ inverse_rate: '0.0500000000' }]));
    if (sql.includes('SELECT rate::text') && params[0] === 'USD') return Promise.resolve(rows([{ rate: '20.0000000000' }]));
    return Promise.resolve(rows([]));
  });
}

beforeEach(() => {
  mockQuery.mockReset();
  mockGetPolicy.mockReset();
});

describe('lineCeilingReader', () => {
  it('a dollar account: 50,000 MXN are 2,500.00 USD at the rate of the line’s day', async () => {
    dofPublished('2026-04-10');
    const ceilingOf = lineCeilingReader(ctx, { amount: 50000, currency: 'MXN' }, 'USD');
    expect(await ceilingOf(new Date(2026, 3, 10))).toEqual({
      amount: 2500,
      currency: 'USD',
      converted: { amount: 50000, currency: 'MXN', rate: '0.0500000000', source: 'dof', date: '2026-04-10' },
    });
  });

  it('a day with no rate gives 0 and names the rate that is missing, never another day’s', async () => {
    dofPublished('2026-04-10');
    const ceilingOf = lineCeilingReader(ctx, { amount: 50000, currency: 'MXN' }, 'USD ');
    expect(await ceilingOf('2026-04-11')).toEqual({
      amount: 0,
      currency: 'USD',
      missingRate: { from: 'MXN', to: 'USD', date: '2026-04-11' },
    });
  });

  it('reads the rate once per day, not once per line', async () => {
    dofPublished('2026-04-10');
    const ceilingOf = lineCeilingReader(ctx, { amount: 50000, currency: 'MXN' }, 'USD');
    await Promise.all([ceilingOf('2026-04-10'), ceilingOf('2026-04-10'), ceilingOf(new Date(2026, 3, 10))]);
    expect(mockGetPolicy).toHaveBeenCalledTimes(1);
  });

  it('a dollar ceiling over a peso account converts the other way', async () => {
    dofPublished('2026-04-10');
    const ceilingOf = lineCeilingReader(ctx, { amount: 1000, currency: 'USD' }, 'MXN');
    expect(await ceilingOf('2026-04-10')).toMatchObject({ amount: 20000, currency: 'MXN', converted: { amount: 1000, currency: 'USD' } });
  });

  it('a peso account comes out identical, without reading a rate', async () => {
    for (const account of ['MXN', undefined, '']) {
      const ceilingOf = lineCeilingReader(ctx, { amount: 50000, currency: 'MXN' }, account);
      expect(await ceilingOf('2026-04-10')).toEqual({ amount: 50000, currency: 'MXN' });
    }
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockGetPolicy).not.toHaveBeenCalled();
  });

  it('a ceiling of 0 (ask every match) is 0 in any currency, with no rate to miss', async () => {
    const ceilingOf = lineCeilingReader(ctx, { amount: 0, currency: 'MXN' }, 'USD');
    expect(await ceilingOf('2026-04-10')).toEqual({ amount: 0, currency: 'USD' });
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
