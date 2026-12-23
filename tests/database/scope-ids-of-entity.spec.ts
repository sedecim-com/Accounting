import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn(), currentTenant: () => 'tenant-1' }));

import { query } from '../../src/database/connection.js';
import { requireIdsOfEntity } from '../../src/database/scope.js';

const ENTITY = '11111111-1111-4111-8111-111111111111';
const ONE = 'aaaaaaaa-1111-4111-8111-111111111111';
const TWO = 'aaaaaaaa-2222-4222-8222-222222222222';
const clientWith = (...ids: string[]) => ({ query: vi.fn(async () => ({ rows: ids.map((id) => ({ id })) })) }) as never;
const callsOf = (client: never): unknown[][] => (client as { query: { mock: { calls: unknown[][] } } }).query.mock.calls;

describe('requireIdsOfEntity', () => {
  it('asks once for the whole set, bounded by the entity in the SQL', async () => {
    const client = clientWith(ONE, TWO);
    await requireIdsOfEntity('accounts', [ONE, TWO.toUpperCase(), ONE, null, undefined, ''], ENTITY, client);
    expect(callsOf(client)).toHaveLength(1);
    const [sql, params] = callsOf(client)[0];
    expect(sql).toMatch(/FROM accounts WHERE entity_id = \$1 AND id = ANY\(\$2::uuid\[\]\)/);
    expect(params).toEqual([ENTITY, [ONE, TWO.toUpperCase()]]);
  });

  it('an id the entity does not have is not found, and is named', async () => {
    await expect(requireIdsOfEntity('vendors', [ONE, TWO], ENTITY, clientWith(ONE)))
      .rejects.toMatchObject({ statusCode: 404, message: expect.stringContaining(TWO) as string });
  });

  it('what is not an id is not found either, without a query', async () => {
    const client = clientWith();
    await expect(requireIdsOfEntity('customers', ['1100'], ENTITY, client)).rejects.toMatchObject({ statusCode: 404 });
    expect(callsOf(client)).toHaveLength(0);
  });

  it('naming nothing asks nothing; outside a transaction it uses the pool', async () => {
    await requireIdsOfEntity('accounts', [null, undefined], ENTITY);
    expect(query).not.toHaveBeenCalled();
    vi.mocked(query).mockResolvedValueOnce({ rows: [{ id: ONE }] } as never);
    await requireIdsOfEntity('accounts', [ONE], ENTITY);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
