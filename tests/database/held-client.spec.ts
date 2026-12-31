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

  /** Each statement takes a turn of the clock; `log` has when it starts, when it ends and when the client goes back. */
  const slowly = (): string[] => {
    const log: string[] = [];
    clientQuery.mockImplementation(async (sql: string) => {
      log.push(sql);
      await new Promise((ok) => setTimeout(ok, 5));
      log.push(`end ${sql}`);
      return { rows: [], rowCount: 0 };
    });
    poolRelease.mockImplementation(() => log.push('release'));
    return log;
  };
  const wait = () => new Promise((ok) => setTimeout(ok, 40));

  it('a body refused by its first read does not send the others: the one running ends, and only then the ROLLBACK', async () => {
    const log = slowly();
    const own = new Error('refused by the first answer');
    const others: Array<Promise<unknown>> = [];
    await expect(withReadSnapshot(() => {
      others.push(query('SELECT 2').then(() => query('SELECT 2b')), query('SELECT 3'), query('SELECT 4'));
      return Promise.all([Promise.reject(own), ...others]);
    })).rejects.toBe(own);
    const outcomes = await Promise.allSettled(others);
    await wait();
    expect(log.slice(log.indexOf(`end ${MARK}`) + 1)).toEqual(['SELECT 2', 'end SELECT 2', 'ROLLBACK', 'end ROLLBACK', 'release']);
    expect(outcomes.map((o) => o.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(poolRelease).toHaveBeenCalledWith(undefined);
  });

  it('the refusal comes from the first of four reads, as the panel of the cash flow reads them', async () => {
    const log = slowly();
    const own = new Error('no such answer');
    const answered = (n: number) => query(`SELECT ${n}`).then(() => { if (n === 1) throw own; });
    await expect(withReadSnapshot(() => Promise.all([1, 2, 3, 4].map(answered)))).rejects.toBe(own);
    await wait();
    // The second had begun when the first was refused, or had not: it ends before the ROLLBACK, and nothing comes after it.
    const reads = log.filter((l) => l.startsWith('SELECT'));
    expect(log.slice(log.indexOf('ROLLBACK'))).toEqual(['ROLLBACK', 'end ROLLBACK', 'release']);
    expect(reads.map((l) => log.includes(`end ${l}`))).toEqual(reads.map(() => true));
    expect(reads).not.toContain('SELECT 4');
  });

  it('a body that ends well without waiting for its reads: they end before the COMMIT, and one asked later is refused', async () => {
    const log = slowly();
    let later!: Promise<unknown>;
    await withReadSnapshot(async () => {
      void query('SELECT 1');
      void query('SELECT 2');
      later = wait().then(() => query('SELECT late'));
    });
    await expect(later).rejects.toThrow(/has ended/);
    expect(log.slice(log.indexOf(`end ${MARK}`) + 1))
      .toEqual(['SELECT 1', 'end SELECT 1', 'SELECT 2', 'end SELECT 2', 'COMMIT', 'end COMMIT', 'release']);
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
