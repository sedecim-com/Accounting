/**
 * MNE-001-1433 (#329) · In the adjustment period every row of the deferred
 * revenue names the month the box asks about, the liability's too; in a month,
 * none does. The assets the run posts nothing for reach the query as left out.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn(), currentTenant: vi.fn(() => 'ten-1') }));
vi.mock('../../../src/services/accruals/prepaid-service.js', () => ({
  revisionDeAmortizacionAlCierre: vi.fn(() => Promise.resolve({ pendientes: [{ id: 's-1' }], settledLater: [] })),
  deferredRevenueBacking: vi.fn(() => Promise.resolve([
    { accountId: 'a-1', ledger: '-1000.0000', scheduled: '0.0000' }, { accountId: 'a-2', ledger: '5.0000', scheduled: '5.0000' },
  ])),
}));
vi.mock('../../../src/services/assets/depreciation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/assets/depreciation.js')>()),
  monthOfTheAssets: vi.fn(() => Promise.resolve({
    owingNothing: ['fa-0'], settled: new Map([['fa-2', { after: 'reversed', entry: 'JE-9', entry_date: '2026-01-15' }]]),
  })),
}));

import { query } from '../../../src/database/connection.js';
import { explainCloseCheck } from '../../../src/services/accounting/close-explain.js';

const answering = (month: string | null): void => {
  vi.mocked(query).mockImplementation((async (sql: string) => {
    if (sql.includes('AS month')) return { rows: month === null ? [] : [{ month }] };
    if (sql.includes('FROM fixed_assets')) return { rows: [{ id: 'fa-1', asset_number: 'AF-1', total_ofensores: '2' }, { id: 'fa-2', asset_number: 'AF-2', total_ofensores: '2' }] };
    return { rows: [{ id: 'p', end: '2025-12-31' }], rowCount: 1 };
  }) as never);
};

describe('closing explain', () => {
  it.each([[null, {}], ['December 2025', { month: 'December 2025' }]])('the month asked about, %s, is in every row', async (month, named) => {
    answering(month);
    expect((await explainCloseCheck('ent-1', 'p', 'deferred-revenue-recognized')).renglones).toEqual([
      { ...named, id: 's-1' }, { ...named, account_id: 'a-1', ledger: '-1000.0000', scheduled: '0.0000' },
    ]);
    expect((await explainCloseCheck('ent-1', 'p', 'depreciation-posted')).renglones).toEqual([
      { ...named, asset_number: 'AF-1' }, { ...named, asset_number: 'AF-2', after: 'reversed', entry: 'JE-9', entry_date: '2026-01-15' },
    ]);
    const asked = vi.mocked(query).mock.calls.filter(([sql]) => sql.includes('FROM fixed_assets'));
    expect(asked[asked.length - 1][1]?.slice(3)).toEqual([['fa-0'], ['fa-2']]);
  });
});
