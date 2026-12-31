import { withTransaction } from '../../../src/database/connection.js';
import type { Fixture } from './tenant-fixture.js';

/** Runs `sql` with the triggers of the posted lines off, and leaves each one in the mode it had: the sealed ones are ENABLE ALWAYS. */
async function pastTheTriggers(sql: string, params: unknown[]): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ name: string; always: boolean }>(
      `SELECT quote_ident(tgname) AS name, tgenabled = 'A' AS always
         FROM pg_trigger WHERE tgrelid = 'journal_entry_lines'::regclass AND NOT tgisinternal AND tgenabled <> 'D'`
    );
    await client.query('ALTER TABLE journal_entry_lines DISABLE TRIGGER USER');
    await client.query(sql, params);
    for (const t of rows) await client.query(`ALTER TABLE journal_entry_lines ENABLE ${t.always ? 'ALWAYS ' : ''}TRIGGER ${t.name}`);
  });
}

/**
 * Runs `fn` while a posted entry carries a debit with no other side, which the
 * ledger's triggers refuse. The line goes away afterwards: the database is
 * shared, and other specs check its whole ledger and its seals.
 */
export async function withStrayDebit<T>(f: Fixture, entryId: string, accountId: string, amount: string, fn: () => Promise<T>): Promise<T> {
  await pastTheTriggers(
    `INSERT INTO journal_entry_lines (journal_entry_id, account_id, tenant_id, line_number, debit_amount, credit_amount, description)
     VALUES ($1, $2, $3, 99, $4, NULL, 'stray')`,
    [entryId, accountId, f.tenantId, amount]
  );
  try {
    return await fn();
  } finally {
    await pastTheTriggers('DELETE FROM journal_entry_lines WHERE journal_entry_id = $1 AND tenant_id = $2 AND line_number = 99', [entryId, f.tenantId]);
  }
}
