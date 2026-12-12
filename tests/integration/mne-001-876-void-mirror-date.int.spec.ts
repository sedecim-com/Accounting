import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, saldoDe, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import journalEntriesRouter from '../../src/api/rest/routes/journal-entries.js';
import {
  createJournalEntry,
  reverseJournalEntry,
  voidJournalEntry,
  drainAttestations,
} from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * MNE-001-876 (#1068, P18) · THE MIRROR OF A VOID TAKES THE ENTITY'S DAY.
 *
 * NIF A-1 ch. 20, accrual: an effect is recognised in the period it belongs
 * to. `voidJournalEntryInTx` dated its mirror with `new Date()`, which
 * `toCalendarDate` reads with the PROCESS clock, and `reverseJournalEntry`
 * fell back to the same when given no date. With the server in UTC, a void
 * typed at 18:30 on January 31st in Mexico City (00:30 on February 1st UTC)
 * booked the mirror on February 1st: January kept its 5,000.00 and February
 * opened with −5,000.00.
 *
 * Now both take the entity's day (`zona_horaria`, #242) when no date is
 * given, and the void takes a date like `entry reverse` does, over the
 * service and over `POST /v1/journal-entries/:id/void`. A date in a sealed
 * period is refused as before, and the refusal names the date.
 *
 * The process runs in UTC, as the server does. Only `Date` is faked: pg's
 * timers keep running.
 */

const EVENING_IN_MEXICO_CITY = new Date('2026-02-01T00:30:00Z'); // Jan 31, 18:30 CDMX

let f: Fixture;
const originalTz = process.env.TZ;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-876 void mirror date');
});

afterEach(() => {
  vi.useRealTimers();
  process.env.TZ = originalTz;
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

function atEveningInMexicoCity(): void {
  process.env.TZ = 'UTC';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EVENING_IN_MEXICO_CITY);
}

/** A January entry of 5,000.00: bank debit, receivable credit. */
async function januaryEntry(day = '2026-01-20') {
  return createJournalEntry(
    f.entityId, day, JournalEntryType.STANDARD, 'MNE-001-876 sale collected',
    [
      { account_id: f.roles.banco, debit_amount: '5000.00', credit_amount: null, description: 'cargo' },
      { account_id: f.roles.cxc, debit_amount: null, credit_amount: '5000.00', description: 'abono' },
    ],
    f.userId, { autoPost: true }
  );
}

/** The mirror of an entry: its day and its period. */
async function mirrorOf(entryId: string): Promise<{ day: string; period: string } | undefined> {
  const r = await query<{ day: string; period: string }>(
    `SELECT to_char(entry_date, 'YYYY-MM-DD') AS day, fiscal_period_id AS period
       FROM journal_entries WHERE reverses_entry_id = $1 AND entity_id = $2`,
    [entryId, f.entityId]
  );
  return r.rows[0];
}

/** January and February of the bank account, debit minus credit. */
async function bankByMonth(): Promise<{ january: number; february: number }> {
  return { january: await saldoDe(f.roles.banco, f.periodos[1]), february: await saldoDe(f.roles.banco, f.periodos[2]) };
}

describe('MNE-001-876 · at 18:30 on January 31st in Mexico City, the mirror stays in January', () => {
  it('entry void with no date dates the mirror 2026-01-31: January nets to 0.00 and February stays at 0.00', async () => {
    const entry = await januaryEntry();
    atEveningInMexicoCity();
    await voidJournalEntry(entry.id, f.userId, 'Captured twice');
    expect(await bankByMonth()).toEqual({ january: 0, february: 0 });
    expect(await mirrorOf(entry.id)).toEqual({ day: '2026-01-31', period: f.periodos[1] });
  });

  it('entry void with a date dates the mirror that day: 2026-01-15', async () => {
    const entry = await januaryEntry('2026-01-10');
    atEveningInMexicoCity();
    await voidJournalEntry(entry.id, f.userId, 'Captured twice', { mirrorDate: '2026-01-15' });
    expect(await mirrorOf(entry.id)).toEqual({ day: '2026-01-15', period: f.periodos[1] });
    expect(await bankByMonth()).toEqual({ january: 0, february: 0 });
  });

  it('entry reverse with no date takes the same day: 2026-01-31', async () => {
    const entry = await januaryEntry();
    atEveningInMexicoCity();
    await reverseJournalEntry(entry.id, f.userId, { reason: 'Wrong account' });
    expect(await mirrorOf(entry.id)).toEqual({ day: '2026-01-31', period: f.periodos[1] });
    expect(await bankByMonth()).toEqual({ january: 0, february: 0 });
  });

  it('POST /v1/journal-entries/:id/void: no date gives 2026-01-31, reversal_date 2026-01-15 gives that day', async () => {
    const plain = await januaryEntry();
    const dated = await januaryEntry();
    atEveningInMexicoCity();
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(f));
    try {
      const a = await pedir(s, 'POST', `/v1/journal-entries/${plain.id}/void`, { reason: 'Captured twice' });
      expect(a.status).toBe(200);
      const b = await pedir(s, 'POST', `/v1/journal-entries/${dated.id}/void`, {
        reason: 'Captured twice',
        reversal_date: '2026-01-15',
      });
      expect(b.status).toBe(200);
    } finally {
      await s.cerrar();
    }
    expect(await mirrorOf(plain.id)).toEqual({ day: '2026-01-31', period: f.periodos[1] });
    expect(await mirrorOf(dated.id)).toEqual({ day: '2026-01-15', period: f.periodos[1] });
    expect(await bankByMonth()).toEqual({ january: 0, february: 0 });
  });

  // Last: it leaves January sealed and one entry in it.
  it('with January sealed, the void is refused naming the date it would use, and nothing is written', async () => {
    const entry = await januaryEntry();
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [f.periodos[1], f.entityId]);
    atEveningInMexicoCity();

    await expect(voidJournalEntry(entry.id, f.userId, 'Captured twice')).rejects.toMatchObject({
      code: 'PERIOD_CLOSED',
      messageKey: { key: 'error.PERIOD_CLOSED.mirror', params: { entry: entry.entry_number, date: '2026-01-31' } },
    });
    await expect(
      voidJournalEntry(entry.id, f.userId, 'Captured twice', { mirrorDate: '2026-01-15' })
    ).rejects.toMatchObject({
      code: 'PERIOD_CLOSED',
      messageKey: { key: 'error.PERIOD_CLOSED.mirror', params: { entry: entry.entry_number, date: '2026-01-15' } },
    });

    expect(await mirrorOf(entry.id)).toBeUndefined();
    const row = await query<{ status: string; reversed_by_entry_id: string | null; notes: string | null }>(
      'SELECT status, reversed_by_entry_id, notes FROM journal_entries WHERE id = $1 AND entity_id = $2',
      [entry.id, f.entityId]
    );
    expect(row.rows[0]).toMatchObject({ status: 'posted', reversed_by_entry_id: null });
    expect(row.rows[0].notes ?? '').not.toContain('Voided');
    expect(await bankByMonth()).toEqual({ january: 5000, february: 0 });
  });
});
