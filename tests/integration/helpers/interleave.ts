import type { PoolClient } from 'pg';
import { query, withTransaction } from '../../../src/database/connection.js';

/** Runs `other` until it ends or until the database says a session waits for a lock. */
export async function untilItWaits<T>(other: () => Promise<T>): Promise<{ waited: boolean; ended: Promise<PromiseSettledResult<T>> }> {
  let done = false;
  const ended = Promise.allSettled([other()]).then(([outcome]) => {
    done = true;
    return outcome;
  });
  for (let i = 0; i < 400 && !done; i++) {
    const { rows } = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
    );
    if (rows[0].n > 0) return { waited: true, ended };
    await new Promise((r) => setTimeout(r, 25));
  }
  return { waited: false, ended };
}

/**
 * Two real sessions: `first` writes in a transaction that commits only once
 * `second`, in another session, has ended or waits for a lock.
 */
export async function whileUncommitted<T>(
  first: (client: PoolClient) => Promise<unknown>, second: () => Promise<T>
): Promise<{ waited: boolean; outcome: PromiseSettledResult<T> }> {
  const { waited, ended } = await withTransaction(async (client) => {
    await first(client);
    return untilItWaits(second);
  });
  return { waited, outcome: await ended };
}
