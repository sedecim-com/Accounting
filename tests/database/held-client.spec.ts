import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

// ============================================================
// A CLIENT LENT BY connection.ts IS LISTENED TO WHILE HELD (MNE-001-764)
//
// The unit half of tests/integration/mne-001-764-held-connection-lost.int.spec.ts:
// with pg replaced by a client that is a real EventEmitter, it pins what the
// module does with the client it lends — a listener from checkout to release,
// the lost connection handed back to the pool, and the operation's own error
// kept when the ROLLBACK fails too.
// ============================================================

const clientQuery = vi.fn();
const poolRelease = vi.fn();
let client: EventEmitter & { query: typeof clientQuery; release: (err?: unknown) => void };
const connect = vi.fn(async () => {
  client = Object.assign(new EventEmitter(), { query: clientQuery, release: poolRelease });
  return client;
});

vi.mock('pg', () => {
  class Pool {
    query = vi.fn();
    connect = connect;
    on = vi.fn();
  }
  return { default: { Pool } };
});

type ConnectionModule = typeof import('../../src/database/connection.js');
let query: ConnectionModule['query'];
let withTransaction: ConnectionModule['withTransaction'];
let withTenant: ConnectionModule['withTenant'];
let getClient: ConnectionModule['getClient'];
let withReadSnapshot: ConnectionModule['withReadSnapshot'];

beforeAll(async () => {
  ({ query, withTransaction, withTenant, getClient, withReadSnapshot } = await import('../../src/database/connection.js'));
});

beforeEach(() => {
  clientQuery.mockReset().mockResolvedValue({ rows: [], rowCount: 0 });
  poolRelease.mockReset();
});

const lostConnection = (): Error => Object.assign(new Error('terminating connection'), { code: '57P01' });

describe('withTransaction', () => {
  it('listens while the body runs and stops on release, which hands back nothing on success', async () => {
    let whileHeld = 0;
    await withTransaction(async () => {
      whileHeld = client.listenerCount('error');
    });
    expect(whileHeld).toBe(1);
    expect(client.listenerCount('error')).toBe(0);
    expect(poolRelease).toHaveBeenCalledWith(undefined);
  });

  it('a lost connection does not throw out of the emitter, fails the body, and goes back with its error', async () => {
    const lost = lostConnection();
    const failed = new Error('Client has encountered a connection error and is not queryable');
    const outcome = withTransaction(async () => {
      // With no listener, EventEmitter throws an `error` event at the emitter.
      client.emit('error', lost);
      client.emit('error', new Error('Connection terminated unexpectedly'));
      throw failed;
    });
    await expect(outcome).rejects.toBe(failed);
    expect(poolRelease).toHaveBeenCalledWith(lost);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('a failed ROLLBACK keeps the operation error and discards the client', async () => {
    const own = lostConnection();
    const rollback = new Error('Connection terminated unexpectedly');
    clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockRejectedValueOnce(own) // the body's statement
      .mockRejectedValueOnce(rollback); // ROLLBACK
    await expect(withTransaction(async (c) => c.query('SELECT 1'))).rejects.toBe(own);
    expect(poolRelease).toHaveBeenCalledWith(rollback);
  });

  it('an ordinary failure, rolled back, keeps the client in the pool', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }))
      .mockResolvedValueOnce({ rows: [] }); // ROLLBACK
    await expect(withTransaction(async (c) => c.query('INSERT'))).rejects.toMatchObject({ code: '23505' });
    expect(poolRelease).toHaveBeenCalledWith(undefined);
  });
});

describe('query under a tenant', () => {
  it('listens while the statement runs, and a lost connection goes back with its error', async () => {
    const lost = lostConnection();
    let whileHeld = 0;
    clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [] }) // set_config
      .mockImplementationOnce(async () => {
        whileHeld = client.listenerCount('error');
        client.emit('error', lost);
        throw lost;
      })
      .mockRejectedValueOnce(new Error('not queryable')); // ROLLBACK
    await expect(withTenant('t', () => query('SELECT 1'))).rejects.toBe(lost);
    expect(whileHeld).toBe(1);
    expect(client.listenerCount('error')).toBe(0);
    expect(poolRelease).toHaveBeenCalledWith(lost);
  });
});

describe('withReadSnapshot (MNE-001-1301)', () => {
  const sent = () => clientQuery.mock.calls.map(([sql]) => sql as string);
  const OPENING = 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY';
  const MARK = 'SAVEPOINT before_the_reads';

  it('every query of the body runs on one connection, in one read-only snapshot, as the tenant', async () => {
    connect.mockClear();
    const [a, b] = await withTenant('t', () => withReadSnapshot(async () => {
      const first = await query('SELECT 1');
      return [first, await withTenant('t', () => withReadSnapshot(() => query('SELECT 2')))];
    }));
    expect([a.rows, b.rows]).toEqual([[], []]);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual([OPENING, 'SELECT set_config($1, $2, true)', MARK, 'SELECT 1', 'SELECT 2', 'COMMIT']);
    expect(poolRelease).toHaveBeenCalledWith(undefined);
  });

  it('two reads asked at once go one after the other, and one that fails is not held against the next', async () => {
    let running = 0;
    let most = 0;
    const failed = new Error('no such table');
    clientQuery.mockImplementation(async (sql: string) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((ok) => setTimeout(ok, 5));
      running -= 1;
      if (sql === 'SELECT bad') throw failed;
      return { rows: [], rowCount: 0 };
    });
    await withReadSnapshot(async () => {
      const [bad, good] = await Promise.allSettled([query('SELECT bad'), query('SELECT good')]);
      expect([bad.status, good.status]).toEqual(['rejected', 'fulfilled']);
    });
    expect(most).toBe(1);
    expect(sent()).toEqual([OPENING, MARK, 'SELECT bad', `ROLLBACK TO ${MARK}`, 'SELECT good', 'COMMIT']);
  });

  it('a body that fails is rolled back and keeps its own error', async () => {
    const own = new Error('refused');
    await expect(withReadSnapshot(async () => { throw own; })).rejects.toBe(own);
    expect(sent()).toEqual([OPENING, MARK, 'ROLLBACK']);
    expect(poolRelease).toHaveBeenCalledWith(undefined);
  });

  it('refuses a writing transaction inside it', async () => {
    await expect(withReadSnapshot(() => withTransaction(async () => undefined))).rejects.toThrow(/a snapshot only reads/);
    expect(sent()).toEqual([OPENING, MARK, 'ROLLBACK']);
  });
});

describe('getClient', () => {
  it("is listened to until the caller's release, which takes the listener off", async () => {
    const c = await getClient();
    expect(c.listenerCount('error')).toBe(1);
    c.release();
    expect(c.listenerCount('error')).toBe(0);
    expect(poolRelease).toHaveBeenCalledWith(undefined);
  });

  it("a lost connection is handed back with the caller's plain release, so the pool discards it", async () => {
    const lost = lostConnection();
    const c = await getClient();
    c.emit('error', lost);
    c.release();
    expect(poolRelease).toHaveBeenCalledWith(lost);
  });

  it("the caller's own destroy flag still reaches the pool", async () => {
    const c = await getClient();
    c.release(true);
    expect(poolRelease).toHaveBeenCalledWith(true);
  });
});
