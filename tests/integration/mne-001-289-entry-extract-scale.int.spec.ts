import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations, postJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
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
    const original = uuidv4();
    await query(
      `INSERT INTO journal_entries (id, entry_number, entry_type, entity_id, fiscal_period_id, entry_date,
         status, description, created_by)
       VALUES ($1, $2, 'standard', $3, $4, '2026-08-15', 'draft', 'Posted before MNE-001-862', $5)`,
      [original, `OLD-${original.slice(0, 8)}`, f.entityId, f.periodos[8], f.userId]
    );
    await query(
      `INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_amount, credit_amount)
       VALUES ($1, 1, $2, 1000.1234, NULL), ($1, 2, $2, 234.4444, NULL), ($1, 3, $3, NULL, 1234.5678)`,
      [original, f.roles.banco, f.roles.cxc]
    );
    await postJournalEntry(original, f.userId);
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
