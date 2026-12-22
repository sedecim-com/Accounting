import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import { withTransaction } from '../../../src/database/connection.js';
import { nextEntityNumber } from '../../../src/utils/sequence.js';
import { registrarAuditoria } from '../../../src/services/audit/audit-log.js';
import { mirrorDay, reverseWithinTransaction } from '../../../src/services/accounting/posting.js';
import type { JournalEntry, JournalEntryType } from '../../../src/types/index.js';

export interface LegacyLine {
  account_id: string;
  debit_amount: string | null;
  credit_amount: string | null;
  description: string;
  /** A line in another currency carries its origin, the four together. */
  currency_code?: string;
  foreign_debit?: string | null;
  foreign_credit?: string | null;
  exchange_rate?: string;
  /** MNE-001-1006: a line's tags, as the engine that posted it left them (a note's restitution, for one). */
  tags?: Record<string, unknown>;
}

export interface LegacyEntry {
  entityId: string;
  date: string;
  entryType: JournalEntryType;
  description: string;
  lines: LegacyLine[];
  userId: string;
  sourceType?: string;
  sourceId?: string;
  reference?: string;
  /** Write on the caller's transaction; otherwise on one of its own. */
  client?: pg.PoolClient;
  /** MNE-001-1006: false leaves it a draft, as a draft written before part 2g waits to be posted. */
  posted?: boolean;
}

/**
 * MNE-001-862 part 2g · An entry posted BEFORE the engine refused a line finer
 * than the minor unit, written as that data exists from then: the header, its
 * lines, the balances and the audit rows, by the statements the engine ran,
 * never through `createJournalEntry`, which refuses such a line now. For the
 * specs that need a legacy fraction on the ledger: the census and adjustment
 * of MNE-001-863, and the engines that read back what was posted.
 */
export async function insertLegacyPostedEntry(e: LegacyEntry): Promise<JournalEntry> {
  const run = async (client: pg.PoolClient): Promise<JournalEntry> => {
    const period = await client.query<{ id: string }>(
      `SELECT id FROM fiscal_periods
        WHERE entity_id = $1 AND start_date <= $2::date AND end_date >= $2::date
          AND status NOT IN ('hard_close', 'locked')
        ORDER BY period_number LIMIT 1`,
      [e.entityId, e.date]
    );
    if (!period.rows[0]) throw new Error(`no open period holds ${e.date}`);
    const id = uuidv4();
    const number = await nextEntityNumber(client, e.entityId, 'journal_entry', 'JE', e.date);
    await client.query(
      `INSERT INTO journal_entries (id, entry_number, entry_type, entity_id, fiscal_period_id, source_type, source_id,
                                    reference, entry_date, status, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'draft', $10, $11)`,
      [id, number, e.entryType, e.entityId, period.rows[0].id, e.sourceType ?? null, e.sourceId ?? null,
        e.reference ?? null, e.date, e.description, e.userId]
    );
    for (const [i, l] of e.lines.entries()) {
      await client.query(
        `INSERT INTO journal_entry_lines (id, journal_entry_id, line_number, account_id, debit_amount, credit_amount, description,
                                          currency_code, foreign_debit, foreign_credit, exchange_rate, tags)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, COALESCE($12::jsonb, '{}'::jsonb))`,
        [uuidv4(), id, i + 1, l.account_id, l.debit_amount, l.credit_amount, l.description,
          l.currency_code ?? null, l.foreign_debit ?? null, l.foreign_credit ?? null, l.exchange_rate ?? null,
          l.tags ? JSON.stringify(l.tags) : null]
      );
    }
    const tenant = await client.query<{ tenant_id: string }>('SELECT tenant_id FROM legal_entities WHERE id = $1', [e.entityId]);
    const audit = (action: 'create' | 'post') => registrarAuditoria(client, {
      tenantId: tenant.rows[0].tenant_id, legalEntityId: e.entityId, userId: e.userId,
      action, entityType: 'journal_entries', entityId: id, reason: 'written before MNE-001-862 part 2g',
    });
    await audit('create');
    if (e.posted === false) {
      return (await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1', [id])).rows[0];
    }
    await client.query(
      `UPDATE journal_entries SET status = 'posted', posted_date = NOW(), posted_by = $2 WHERE id = $1`,
      [id, e.userId]
    );
    for (const l of e.lines) {
      await client.query(
        `INSERT INTO account_balances (account_id, fiscal_period_id, entity_id, debit_total, credit_total, ending_balance)
         VALUES ($1, $2, $3, COALESCE($4::NUMERIC, 0), COALESCE($5::NUMERIC, 0), COALESCE($4::NUMERIC, 0) - COALESCE($5::NUMERIC, 0))
         ON CONFLICT (account_id, fiscal_period_id) DO UPDATE SET
           debit_total = account_balances.debit_total + COALESCE($4::NUMERIC, 0),
           credit_total = account_balances.credit_total + COALESCE($5::NUMERIC, 0),
           ending_balance = account_balances.ending_balance + COALESCE($4::NUMERIC, 0) - COALESCE($5::NUMERIC, 0),
           updated_at = NOW()`,
        [l.account_id, period.rows[0].id, e.entityId, l.debit_amount, l.credit_amount]
      );
    }
    await audit('post');
    const entry = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1', [id]);
    return entry.rows[0];
  };
  return e.client ? run(e.client) : withTransaction(run);
}

/**
 * MNE-001-952 · A document's entry reversed alone, as `entry reverse` did
 * before it refused one: the shared reversal core on a transaction of its own,
 * with the description that door wrote. The data it leaves (a bill, a note or
 * an invoice whose entry has a mirror while the document stays as it was)
 * exists from then, and the engines that read it back still have to name it.
 */
export async function reverseAloneAsBefore952(
  entryId: string,
  userId: string,
  options: { reason?: string; reversalDate?: string } = {}
): Promise<JournalEntry> {
  return withTransaction(async (client) => {
    const found = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [entryId]);
    const entry = found.rows[0];
    if (!entry) throw new Error(`no entry ${entryId}`);
    const description = options.reason
      ? `Reversal of ${entry.entry_number}: ${options.reason}`
      : `Reversal of ${entry.entry_number}`;
    return reverseWithinTransaction(
      client, entry, userId, description, options.reversalDate ?? (await mirrorDay(client, entry.entity_id))
    );
  });
}
