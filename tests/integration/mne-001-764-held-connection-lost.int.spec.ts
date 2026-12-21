import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import {
  closeDatabase,
  getClient,
  getPool,
  query,
  withTenant,
  withTransaction,
} from '../../src/database/connection.js';

// ============================================================
// A CONNECTION CUT UNDER A HELD CLIENT FAILS THE OPERATION, NOT THE PROCESS
// (MNE-001-764 · #1345)
//
// pg-pool takes its own `error` listener off a client when it hands it out,
// and pg emits `error` on that client when its backend dies. With nobody
// listening, Node ends the process: one connection lost mid-transaction (a
// restart, a failover, an idle-in-transaction timeout) took the whole REST
// server down. Reproduced here with pg_terminate_backend on the backend of
// an open transaction, against the migrated Postgres.
//
// The first case runs in a child process, because on develop it is the
// process that dies; the rest run here and read what the pool did with the
// client: listened to while held, discarded once its connection was lost.
// ============================================================

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CHILD = path.join(__dirname, 'helpers', 'held-connection-child.ts');

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

afterAll(async () => {
  await closeDatabase();
});

function runChild(): Promise<{ status: number; stdout: string; stderr: string }> {
  const child = spawn(TSX, [CHILD], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
  child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
  return new Promise((resolve) => {
    child.on('close', (code) => resolve({ status: code ?? -1, stdout, stderr }));
  });
}

async function terminate(pid: number): Promise<void> {
  await getPool().query('SELECT pg_terminate_backend($1)', [pid]);
}

/** Clients the pool removes from now on: a removed client is never lent again. */
function watchRemovals(): { removed: pg.PoolClient[]; stop: () => void } {
  const removed: pg.PoolClient[] = [];
  const onRemove = (c: pg.PoolClient): void => {
    removed.push(c);
  };
  getPool().on('remove', onRemove);
  return { removed, stop: () => getPool().off('remove', onRemove) };
}

async function until(cond: () => boolean): Promise<boolean> {
  for (let i = 0; i < 100 && !cond(); i++) await pause(20);
  return cond();
}

/** The backend running a statement that carries `marker`, once it is running. */
async function backendRunning(marker: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const r = await getPool().query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'active'
          AND query LIKE '%' || $1 || '%' AND pid <> pg_backend_pid()`,
      [marker]
    );
    if (r.rows[0]) return r.rows[0].pid;
    await pause(20);
  }
  throw new Error(`no backend is running ${marker}`);
}

describe('MNE-001-764 · a held connection that Postgres cuts', () => {
  it('fails the transaction and the process goes on serving', async () => {
    const r = await runChild();
    expect(r.stderr).not.toMatch(/Unhandled 'error' event/);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}') as {
      failure?: { message: string };
      after?: number;
    };
    expect(out.failure?.message).toBeTruthy();
    expect(out.after).toBe(1);
  }, 60_000);

  it('a client held by withTransaction or getClient is listened to, and the listener comes off on release', async () => {
    let held: pg.PoolClient | undefined;
    let whileHeld = -1;
    await withTransaction(async (tx) => {
      held = tx;
      whileHeld = tx.listenerCount('error');
    });
    expect(whileHeld).toBe(1);
    // Back in the pool: only pg-pool's idle listener.
    expect(held?.listenerCount('error')).toBe(1);

    const client = await getClient();
    expect(client.listenerCount('error')).toBe(1);
    client.release();
    expect(client.listenerCount('error')).toBe(1);
  });

  it('withTransaction cut mid-statement rejects with the server error and the pool discards the client', async () => {
    const watch = watchRemovals();
    let held: pg.PoolClient | undefined;
    try {
      const outcome = withTransaction(async (tx) => {
        held = tx;
        const pid = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const sleeping = tx.query('SELECT pg_sleep(5)');
        // Handled now, awaited below: it may reject before the kill returns.
        sleeping.catch(() => undefined);
        await pause(100);
        await terminate(pid);
        await sleeping;
      });
      // The operation fails with ITS error (the server's FATAL), not with the
      // ROLLBACK's that came after it on a dead socket.
      await expect(outcome).rejects.toMatchObject({ code: '57P01' });
      expect(await until(() => watch.removed.includes(held as pg.PoolClient))).toBe(true);
    } finally {
      watch.stop();
    }
    expect((await query<{ n: number }>('SELECT 1 AS n')).rows[0].n).toBe(1);
  });

  it('withTransaction cut while idle rejects, and the client does not go back to the pool', async () => {
    const watch = watchRemovals();
    let held: pg.PoolClient | undefined;
    try {
      const outcome = withTransaction(async (tx) => {
        held = tx;
        const pid = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        await terminate(pid);
        await pause(200);
        await tx.query('SELECT 1');
      });
      await expect(outcome).rejects.toBeInstanceOf(Error);
      expect(await until(() => watch.removed.includes(held as pg.PoolClient))).toBe(true);
    } finally {
      watch.stop();
    }
  });

  it('a query under a tenant cut mid-statement rejects with the server error and its client is discarded', async () => {
    const watch = watchRemovals();
    const acquired: pg.PoolClient[] = [];
    const onAcquire = (c: pg.PoolClient): void => {
      acquired.push(c);
    };
    getPool().on('acquire', onAcquire);
    const marker = `mne764_${uuidv4().slice(0, 8)}`;
    try {
      // Settled into a value at once: it rejects while this test is still
      // looking for its backend, before any `expect` is awaiting it.
      const outcome = withTenant(uuidv4(), () => query(`SELECT pg_sleep(5), '${marker}'`)).then(
        () => undefined,
        (error: unknown) => error
      );
      await terminate(await backendRunning(marker));
      expect(await outcome).toMatchObject({ code: '57P01' });
      expect(await until(() => acquired.some((c) => watch.removed.includes(c)))).toBe(true);
    } finally {
      getPool().off('acquire', onAcquire);
      watch.stop();
    }
  });

  it('a getClient caller whose connection is cut releases it as usual, and the pool discards it', async () => {
    const watch = watchRemovals();
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await terminate(pid);
      await pause(200);
      await expect(client.query('SELECT 1')).rejects.toBeInstanceOf(Error);
    } finally {
      client.release();
    }
    try {
      expect(await until(() => watch.removed.includes(client))).toBe(true);
      expect(client.listenerCount('error')).toBe(1);
    } finally {
      watch.stop();
    }
  });
});
