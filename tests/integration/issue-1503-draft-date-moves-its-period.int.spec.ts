import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, saldoDe, type Fixture } from './helpers/tenant-fixture.js';
import { createDraftEntry, updateDraftEntry } from '../../src/services/accounting/journal-entry-service.js';
import { postJournalEntry } from '../../src/services/accounting/posting.js';

// ============================================================
// #1503 · EDITING A DRAFT'S DATE MOVES IT TO THE PERIOD OF THE NEW DATE
//
// RCFF art. 33 apartado B fr. I: an entry is made «en el mes en que se
// realicen las operaciones»; CCom art. 35: the ledger carries each account's
// movements per period. `entry edit --date` wrote `entry_date` and left
// `fiscal_period_id` on the period of the old date, and posting locks and
// accumulates by `fiscal_period_id`: a draft moved from January to February
// posted into January, and one moved into a hard-closed month still posted,
// into the old open one.
// ============================================================

let fx: Fixture;

async function draftOf5000(date: string, label: string) {
  return createDraftEntry({
    entityId: fx.entityId,
    createdBy: fx.userId,
    date,
    description: label,
    lines: [
      { account: '5100', debit: '5000.00', description: 'gasto' },
      { account: fx.roles.bank ?? fx.cuentas['1110'], credit: '5000.00', description: 'salida de banco' },
    ],
  });
}

async function periodOf(entryId: string): Promise<{ fiscal_period_id: string; entry_date: string }> {
  const { rows } = await query<{ fiscal_period_id: string; entry_date: string }>(
    'SELECT fiscal_period_id, entry_date::text AS entry_date FROM journal_entries WHERE id = $1',
    [entryId]
  );
  return rows[0];
}

beforeAll(async () => {
  fx = await crearInquilino('issue-1503-draft-date');
});

afterAll(async () => {
  await closeDatabase();
});

describe('a draft moved to another month books into that month', () => {
  it('5,000.00 dated 2026-01-20, edited to 2026-02-03 and posted, moves February and not January', async () => {
    const draft = await draftOf5000('2026-01-20', '#1503 enero a febrero');
    expect((await periodOf(draft.id)).fiscal_period_id).toBe(fx.periodos[1]);

    await updateDraftEntry(fx.entityId, draft.id, { date: '2026-02-03' }, fx.userId);
    expect(await periodOf(draft.id)).toEqual({ fiscal_period_id: fx.periodos[2], entry_date: '2026-02-03' });

    await postJournalEntry(draft.id, fx.userId);

    expect(await saldoDe(fx.cuentas['5100'], fx.periodos[2])).toBe(5000);
    expect(await saldoDe(fx.cuentas['5100'], fx.periodos[1])).toBe(0);
  });

  it('the audit row of the edit records the period it left and the one it took', async () => {
    const draft = await draftOf5000('2026-03-10', '#1503 rastro');
    await updateDraftEntry(fx.entityId, draft.id, { date: '2026-04-02' }, fx.userId);

    const { rows } = await query<{ old_values: Record<string, unknown>; new_values: Record<string, unknown> }>(
      `SELECT old_values, new_values FROM audit_log
        WHERE entity_type = 'journal_entries' AND entity_id = $1 AND action = 'update'`,
      [draft.id]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].old_values).toMatchObject({ entry_date: '2026-03-10', fiscal_period_id: fx.periodos[3] });
    expect(rows[0].new_values).toMatchObject({ entry_date: '2026-04-02', fiscal_period_id: fx.periodos[4] });
  });

  it('editing it to a date in a hard-closed period is refused, and nothing moves', async () => {
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [fx.periodos[6]]);
    const draft = await draftOf5000('2026-05-20', '#1503 a un mes cerrado');

    await expect(
      updateDraftEntry(fx.entityId, draft.id, { date: '2026-06-03' }, fx.userId)
    ).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    expect(await periodOf(draft.id)).toEqual({ fiscal_period_id: fx.periodos[5], entry_date: '2026-05-20' });
  });

  it('an entry whose date lies outside its period is refused at post, whatever wrote it', async () => {
    const draft = await draftOf5000('2026-07-20', '#1503 desincronizado');
    // Any other door that writes the date without the period: simulated here.
    await query(`UPDATE journal_entries SET entry_date = '2026-08-03' WHERE id = $1`, [draft.id]);

    await expect(postJournalEntry(draft.id, fx.userId)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await saldoDe(fx.cuentas['5100'], fx.periodos[7])).toBe(0);
  });
});
