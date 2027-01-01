import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import {
  createJournalEntry, drainAttestations, postJournalEntry, reverseJournalEntry,
} from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearInquilino, ensureOpenYear, type Fixture } from './helpers/tenant-fixture.js';

// The turn of the year, both ways, with every date written down: the result does
// not depend on the day this file runs.

let f: Fixture;

beforeAll(async () => {
  f = await crearInquilino('Year rollover 2026-2027');
  await ensureOpenYear(f.entityId, 2027);
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

const draft = (date: string) =>
  createJournalEntry(
    f.entityId, new Date(`${date}T00:00:00Z`), JournalEntryType.STANDARD, 'Synthetic year-rollover entry',
    [
      { account_id: f.roles.banco, debit_amount: '100.00', credit_amount: null, description: 'debit' },
      { account_id: f.roles.cxc, debit_amount: null, credit_amount: '100.00', description: 'credit' },
    ],
    f.userId
  );

const posted = async (date: string) => postJournalEntry((await draft(date)).id, f.userId);

/** Year of the fiscal period an entry landed in. */
const yearOfPeriod = async (periodId: string): Promise<number> =>
  (await query<{ year: number }>(
    `SELECT fy.year_number AS year FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.id = $1`,
    [periodId]
  )).rows[0].year;

const closeMonthOf = (date: string, status: 'hard_close' | 'open') =>
  query(
    'UPDATE fiscal_periods SET status = $3 WHERE entity_id = $1 AND $2::date BETWEEN start_date AND end_date',
    [f.entityId, date, status]
  );

const entries = async (): Promise<number> =>
  (await query<{ n: string }>('SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1', [f.entityId]))
    .rows.map((r) => Number(r.n))[0];

describe('folios across the new year', () => {
  it('each year has its own series, whatever the order the entries arrive in', async () => {
    const made = [];
    for (const date of ['2026-12-31', '2027-01-01', '2026-12-31', '2027-01-01']) made.push(await posted(date));

    expect(made.map((e) => e.entry_number)).toEqual([
      'JE-2026-00001', 'JE-2027-00001', 'JE-2026-00002', 'JE-2027-00002',
    ]);
    expect(await Promise.all(made.map((e) => yearOfPeriod(e.fiscal_period_id)))).toEqual([2026, 2027, 2026, 2027]);
  });
});

describe.each([
  { from: '2026-12-31', to: '2027-01-01' },
  { from: '2027-01-01', to: '2026-12-31' },
])('an entry of $from mirrored on $to', ({ from, to }) => {
  it('is refused while the target month is closed, and lands in it once open', async () => {
    const original = await posted(from);
    await closeMonthOf(to, 'hard_close');
    try {
      const before = await entries();
      await expect(
        reverseJournalEntry(original.id, f.userId, { reversalDate: to })
      ).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      expect(await entries()).toBe(before);
    } finally {
      await closeMonthOf(to, 'open');
    }

    const mirror = await reverseJournalEntry(original.id, f.userId, { reversalDate: to });
    expect(mirror.entry_number.startsWith(`JE-${to.slice(0, 4)}-`)).toBe(true);
    expect(await yearOfPeriod(mirror.fiscal_period_id)).toBe(Number(to.slice(0, 4)));
  });
});

describe.each(['2026-12-31', '2027-01-01'])('a month closed on %s', (date) => {
  it('takes no new entry, and no folio is spent on the refusal', async () => {
    const pending = await draft(date);
    const before = await posted(date);
    await closeMonthOf(date, 'hard_close');
    try {
      const refusal = await postJournalEntry(pending.id, f.userId).then(() => null, (e: unknown) => e);
      expect(refusal).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(JSON.stringify(refusal)).toContain('accounting.entry.invalid.period_closed');
      const status = await query<{ status: string }>('SELECT status FROM journal_entries WHERE id = $1', [pending.id]);
      expect(status.rows[0].status).toBe('draft');
    } finally {
      await closeMonthOf(date, 'open');
    }

    const after = await posted(date);
    const sequenceOf = (entryNumber: string): number => Number(entryNumber.split('-')[2]);
    expect(sequenceOf(after.entry_number)).toBe(sequenceOf(before.entry_number) + 1);
  });
});
