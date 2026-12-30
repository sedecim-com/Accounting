import { query } from '../../../src/database/connection.js';

/** The ways Postgres reads one id: it is the same uuid in all of them, and another text. */
export const TYPED: Record<string, (id: string) => string> = {
  'in capitals': (id) => id.toUpperCase(),
  'in braces': (id) => `{${id}}`,
  'with no hyphens': (id) => id.replaceAll('-', ''),
};

/**
 * Until `act` ends or waits for a lock some other session of this database
 * holds, and which of the two. The tests of an order between two sessions go
 * on from there: with the lock in place it waits, and without it it is done.
 */
export async function whileBlocked(act: Promise<unknown>): Promise<'waits' | 'done'> {
  let done = false;
  act.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 400; i++) {
    const { rows } = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (done) return 'done';
    if (rows[0].n > 0) return 'waits';
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('it neither ended nor waited for a lock');
}
