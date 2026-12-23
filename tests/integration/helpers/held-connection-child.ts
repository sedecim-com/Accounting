import { closeDatabase, getPool, query, withTransaction } from '../../../src/database/connection.js';

// ============================================================
// A PROCESS WHOSE HELD CONNECTION IS CUT (MNE-001-764)
//
// Run as a child by mne-001-764-held-connection-lost.int.spec.ts, so that a
// crash ends this process and not the test runner. It opens a transaction
// with withTransaction, has Postgres terminate that transaction's backend
// while it sits idle, then goes on: the next statement must fail, the
// transaction must reject, and the process must still answer a query
// afterwards — the server that keeps serving. It prints one JSON line.
// ============================================================

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  let failure: { message: string; code?: string } | undefined;
  try {
    await withTransaction(async (tx) => {
      const pid = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await getPool().query('SELECT pg_terminate_backend($1)', [pid]);
      // Long enough for the server's FATAL and the socket's end to arrive.
      await pause(200);
      await tx.query('SELECT 1');
    });
  } catch (error) {
    const e = error as { message?: string; code?: string };
    failure = { message: String(e.message), ...(e.code ? { code: e.code } : {}) };
  }
  await pause(100);
  const after = (await query<{ n: number }>('SELECT 1 AS n')).rows[0].n;
  process.stdout.write(JSON.stringify({ failure, after }) + '\n');
  await closeDatabase();
}

void main();
