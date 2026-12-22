import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { insertLegacyPostedEntry } from './helpers/legacy-entry.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { cli, rowsOf } from './helpers/reconciling-item-audit.js';

// ============================================================
// MNE-001-289 (#103) · THE ENTRY'S EXTRACT IN THE AUDIT LOG KEEPS THE
// LEDGER'S FOUR DECIMALS.
//
// The `create` row of a journal entry carries an extract with its totals.
// It footed the lines with Number and printed toFixed(2) over a
// DECIMAL(19,4) ledger, so `audit show` of an entry of 1234.5678 read
// 1234.57. The ledger and its trail must say the same figure.
//
// Since MNE-001-862 a new hand line finer than the cent is refused, so the
// four-decimal entry that still reaches the trail today is the mirror of
// one posted before that task: `reverseWithinTransaction` cancels it at
// four decimals, through `createJournalEntry`, which writes the extract.
// The earlier entry is seeded as it was stored, then posted.
// ============================================================

let f: Fixture;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-289 extract');
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

interface Change { field: string; before: unknown; after: unknown }

describe('MNE-001-289 · audit show of an entry of 1234.5678 shows 1234.5678', () => {
  it('the create row of the mirror stores and shows the totals at the ledger scale', async () => {
    // As develop posted it before MNE-001-862, written as it was stored (`insertLegacyPostedEntry`).
    const { id: original } = await insertLegacyPostedEntry({
      entityId: f.entityId, date: '2026-08-15', entryType: JournalEntryType.STANDARD, userId: f.userId,
      description: 'Posted before MNE-001-862',
      lines: [
        { account_id: f.roles.banco, debit_amount: '1000.1234', credit_amount: null, description: 'Posted before MNE-001-862' },
        { account_id: f.roles.banco, debit_amount: '234.4444', credit_amount: null, description: 'Posted before MNE-001-862' },
        { account_id: f.roles.cxc, debit_amount: null, credit_amount: '1234.5678', description: 'Posted before MNE-001-862' },
      ],
    });
    const entry = await reverseJournalEntry(original, f.userId, { reason: 'test', reversalDate: '2026-08-15' });

    const row = await query<{ id: string }>(
      `SELECT id FROM audit_log WHERE entity_type = 'journal_entries' AND entity_id = $1 AND action = 'create'`,
      [entry.id]
    );
    expect(row.rows).toHaveLength(1);
    const auditId = row.rows[0].id;

    const json = await cli(f, ['audit', 'show', auditId, '--json']);
    expect(json.code, json.err).toBe(0);
    const changes = rowsOf<{ changes: Change[] }>(json.out)[0].changes;
    const after = Object.fromEntries(changes.map((c) => [c.field, c.after]));
    expect(after).toMatchObject({ total_debit: '1234.5678', total_credit: '1234.5678' });

    const table = await cli(f, ['audit', 'show', auditId]);
    expect(table.code, table.err).toBe(0);
    expect(table.out).toMatch(/total_debit\s.*1234\.5678/);
    expect(table.out).not.toMatch(/1234\.57(?!\d)/);
  });
});
