/**
 * MNE-001-1433 (#329) · What the previews, the errors and the boxes tell a
 * person to reverse is something the ledger's door takes, and doing it, again
 * and again, ends with the month charged once or owed.
 *
 * Every state of one, two or three entries of a month, each reversed up to four
 * times inside the month or after it, with a row that records it or without:
 * what an earlier version could leave, and more. The ledger here is a list of
 * dates; the rule and the door are the ones the services use.
 */
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';

const [IN, OUT, AFTER] = ['2025-12-31', '2026-01-15', '2026-01-01'];
interface Chain { id: string; recorded: boolean; dates: string[] }
const month = vi.hoisted(() => ({ chains: [] as Array<{ id: string; recorded: boolean; dates: string[] }> }));

const rootOf = (c: Chain): Root => ({
  subject: 's', id: c.id, of_month: true, recorded: c.recorded, stands: c.dates.length % 2 === 1,
  net: c.dates.reduce((sum, date, i) => sum + (date <= IN ? (i % 2 === 0 ? 1 : -1) : 0), 0),
  month_end: IN, day_after: AFTER, entry: c.id, entry_date: c.dates[c.dates.length - 1],
});
vi.mock('../../../src/services/accruals/instalment-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/accruals/instalment-state.js')>()),
  entriesOfMonth: vi.fn(async () => month.chains.map(rootOf)),
}));

import { refuseReturnOfReplacedInstalment } from '../../../src/services/accruals/instalment-return.js';
import { instalmentOf, type Root } from '../../../src/services/accruals/instalment-state.js';
import type { JournalEntry } from '../../../src/types/index.js';

/** The door, over that ledger: it walks to the first entry of the chain, locks, and asks what the month holds. */
const door = (c: Chain): Promise<void> => refuseReturnOfReplacedInstalment(
  { query: async (sql: string) => ({
    rows: sql.includes('WITH RECURSIVE chain')
      ? [{ id: c.id, entry_number: c.id, source_type: 'depreciation', source_id: 's', fiscal_period_id: 'p', mirrors: c.dates.length - 1 }]
      : [],
  }) } as unknown as pg.PoolClient,
  { id: `${c.id}-last`, entity_id: 'e', entry_number: `${c.id}-last` } as JournalEntry
);

/** One chain of each kind the rule can tell apart. */
const kinds = (): Array<Omit<Chain, 'id'>> => {
  const seen = new Map<string, Omit<Chain, 'id'>>();
  for (let mirrors = 0; mirrors <= 4; mirrors++) {
    for (let bits = 0; bits < 2 ** mirrors; bits++) {
      const dates = [IN, ...Array.from({ length: mirrors }, (_, i) => ((bits >> i) & 1 ? OUT : IN))];
      for (const recorded of [true, false]) {
        const { stands, net, entry_date } = rootOf({ id: '', recorded, dates });
        const key = JSON.stringify([recorded, stands, net, entry_date]);
        if (!seen.has(key)) seen.set(key, { recorded, dates });
      }
    }
  }
  return [...seen.values()];
};

/** Does what the rule says until the month is right or owed. */
async function followed(start: Array<Omit<Chain, 'id'>>): Promise<void> {
  month.chains = start.map((c, i) => ({ id: 'ABC'[i], recorded: c.recorded, dates: [...c.dates] }));
  const say = JSON.stringify(month.chains);
  let most = 0;
  for (let done = 0; ; done++) {
    const roots = month.chains.map(rootOf);
    const [stand, held] = [roots.filter((r) => r.stands).length, roots.reduce((sum, r) => sum + r.net, 0)];
    const said = instalmentOf(roots);
    // Posted only when no entry stands and the month holds none; nothing named only then, or when it is right.
    expect(said === null, say).toBe(stand === 0 && held === 0);
    if (!said?.settled) {
      // Two charges with a row each, December and period 13, are not told here: the manual finds them.
      if (said) expect(roots.filter((r) => r.stands).every((r) => r.recorded) && held >= 1 && held <= stand, say).toBe(true);
      return;
    }
    // At most two reversals for each charge the month holds or lacks, and one for each that stands.
    if (done === 0) most = 2 * Math.abs(held) + stand + 1;
    expect(done, `${say} ${JSON.stringify([stand, held])}`).toBeLessThan(most);
    const named = month.chains.find((c) => c.id === said.settled?.entry) as Chain;
    await door(named).catch((e: Error) => { throw new Error(`${say} after ${done}: ${e.message}`); });
    named.dates.push(said.settled.reverse_on as string);
  }
}

describe('what a month that is not right names', () => {
  it('is taken by the door, and leads to a month charged once or owed', async () => {
    const all = kinds();
    let states = 0;
    for (const a of all) {
      for (const b of [null, ...all]) {
        for (const c of b ? [null, ...all] : [null]) {
          await followed([a, b, c].filter((x) => x !== null));
          states++;
        }
      }
    }
    expect(states).toBeGreaterThan(5_000);
  }, 120_000);
});
