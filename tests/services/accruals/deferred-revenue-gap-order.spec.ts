import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/database/connection.js')>()),
  query: vi.fn(),
  getClient: vi.fn(),
}));

import { getClient, query } from '../../../src/database/connection.js';
import { deferredRevenueGap } from '../../../src/services/accruals/deferred-revenue-queries.js';

// ============================================================
// MNE-001-852 (#1320) · The entries of the gap come out by day and, within a day, by the
// code points of their number: `F-20` before `F05`, as COLLATE "C" gives them. A database
// in en_US gives them the other way round, which is what the ledger's reader hands over
// here. What each entry leaves is held by the integration spec of the same task.
// ============================================================
describe('the order of the entries of the gap', () => {
  it('is the day and then the code point of the number, whatever order the database gives', async () => {
    const entry = (id: string, number: string, day: string) => ({
      journal_entry_id: id, entry_number: number, entry_date: new Date(`${day}T00:00:00`), description: null, amount: '-1.00',
    });
    const answers: Array<[string, unknown[]]> = [
      ['SELECT tenant_id', [{ tenant_id: 'tenant' }]],
      ['FROM account_roles', [{ account_id: 'liability' }]],
      ['AS adoptado', [{ adoptado: '0' }]],
      ['WITH RECURSIVE chain', ['c', 'a', 'b'].map((id) => ({
        id, restores: true, scheduled: '0', of_cancellation: false, cancelled_schedule: null, left_by_schedule: null,
      }))],
      ['AS journal_entry_id', [entry('a', 'F05', '2026-03-01'), entry('b', 'F-20', '2026-03-01'), entry('c', 'A1', '2026-03-02')]],
      ['jel.account_id', [{ account_id: 'liability', balance: '-3' }]],
    ];
    const answer = (sql: string) => Promise.resolve({ rows: answers.find(([says]) => sql.includes(says))?.[1] ?? [] }) as never;
    vi.mocked(query).mockImplementation(answer);
    vi.mocked(getClient).mockResolvedValue({ query: answer, release: () => undefined } as never);
    const gap = await deferredRevenueGap('entity');
    expect(gap?.entries.map((e) => e.entry_number)).toEqual(['F-20', 'F05', 'A1']);
  });
});
