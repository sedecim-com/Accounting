import type pg from 'pg';
import { query } from '../../database/connection.js';
import { AccountingError, type KeyedText } from '../../utils/errors.js';
import type { Queryable } from '../../utils/sequence.js';
import { JournalEntryStatus, type JournalEntry } from '../../types/index.js';
import { bankLineInAccountCurrencySql } from '../reporting/report-service.js';

// ============================================================
// MNE-001-1047 (#1320) · AN ENTRY WITH A RECONCILED BANK LINE IS NOT UNDONE
// UNTIL ITS MATCH IS UNDONE, OR THE PERSON SAYS THE MATCH STANDS.
//
// RCFF art. 33 A-IV and B-XIV: the reconciliation of deposits and withdrawals
// against the entries is part of the accounting. A reversal said nothing about
// it: the original line stayed sealed, so the movement stayed matched to an
// entry that no longer stands, and the mirror's line was a loose book item.
//
// Undoing such an entry means one of two things, and only a person knows
// which. The entry was wrong: then so is its match, and it is undone first.
// Or the bank gave the money back in ANOTHER movement (a transfer that
// bounced, a sale undone): then the match is right, and the mirror waits for
// that other movement. `keepMatch` says the second.
//
// Asked at the doors a person uses (`entry reverse`, `entry void`, `batch
// reverse`, `asset restore` and the two REST routes), not in the core: the
// documents' own commands, and the reopening of a reconciliation, mirror
// sealed entries on purpose.
// CONTRACT: 422 ENTRY_LINE_RECONCILED at those doors.
// ============================================================

/** Which act asks: each one names its own way out. */
export type UndoDoor = 'reverse' | 'void' | 'batch' | 'restore';

type EntryToUndo = Pick<
  JournalEntry,
  'id' | 'entity_id' | 'entry_number' | 'status' | 'reversed_by_entry_id' | 'source_type' | 'source_id'
>;

/** A match that stays although the entry of its book line is undone; kept in the audit row of the act. */
export interface KeptMatch {
  entry: string;
  bank_account: string;
  /** The group that sealed the line, and its live matches: none when only the seal is left. */
  group: string;
  matches: string[];
}

interface SealedLine {
  entry: string;
  account: string;
  currency: string;
  seal: string;
  match: string | null;
  day: string | null;
  amount: string | null;
  session: string | null;
  session_status: string | null;
  posted_by_session: boolean;
}

/** One seal on one entry, with every bank movement of its group. */
interface Seal extends SealedLine {
  matches: string[];
  movements: string[];
}

/** The entries of the act, of this tenant and entity, whatever ids the caller holds. */
const ENTRIES_OF_THE_ACT = `JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.entity_id = $1
       JOIN legal_entities le ON le.id = je.entity_id AND le.tenant_id = $2`;

/**
 * Holds the lines of the entries and says whether any is sealed. A match seals
 * the LINE and never locks its entry, so the lock the doors take on the entry
 * does not stop it: this one waits for a match in flight, and reads each line
 * as that match left it.
 */
async function lockLines(client: pg.PoolClient, params: [string, string, string[]]): Promise<boolean> {
  const { rows } = await client.query<{ is_reconciled: boolean }>(
    `SELECT jel.is_reconciled
       FROM journal_entry_lines jel
       ${ENTRIES_OF_THE_ACT}
      WHERE je.id = ANY($3::uuid[])
      ORDER BY jel.id
        FOR UPDATE OF jel`,
    params
  );
  return rows.some((l) => l.is_reconciled);
}

/**
 * The seals on the bank lines of the entries. The group names the bank
 * account; a seal with no group (nothing forbids one: the column has no
 * foreign key) reads it from the ledger account. Only a line that counts in
 * the account's currency is a book item, so a seal on a revaluation line
 * blocks nothing (#1501). A seal may have no live match left: the reopening of
 * a reconciliation seals an entry with its mirror.
 */
async function sealsOf(db: Queryable, params: [string, string, string[]]): Promise<Seal[]> {
  const { counts } = bankLineInAccountCurrencySql('jel', 'ba', '$1');
  const { rows } = await db.query<SealedLine & pg.QueryResultRow>(
    `SELECT je.entry_number AS entry, ba.account_name AS account, ba.currency_code AS currency,
            jel.reconciliation_id AS seal, m.id AS match, m.day, m.amount,
            s.id AS session, s.status AS session_status,
            EXISTS (SELECT 1 FROM reconciliation_adjustments ra
                     WHERE ra.entity_id = je.entity_id AND ra.reconciliation_session_id = s.id
                       AND ra.journal_entry_id = je.id AND s.status = 'posted') AS posted_by_session
       FROM journal_entry_lines jel
       ${ENTRIES_OF_THE_ACT}
       LEFT JOIN reconciliation_match_groups g ON g.id = jel.reconciliation_id AND g.entity_id = je.entity_id
       JOIN bank_accounts ba ON ba.entity_id = je.entity_id
                            AND (ba.id = g.bank_account_id OR (g.id IS NULL AND ba.gl_account_id = jel.account_id))
       LEFT JOIN LATERAL (
              SELECT rm.id, rm.reconciliation_session_id, bt.transaction_date::text AS day, bt.amount::numeric(19,2)::text AS amount
                FROM reconciliation_matches rm
                JOIN bank_transactions bt ON bt.id = rm.bank_transaction_id AND bt.bank_account_id = ba.id
               WHERE rm.group_id = g.id AND rm.unapplied_at IS NULL) m ON true
       LEFT JOIN reconciliation_sessions s ON s.id = COALESCE(m.reconciliation_session_id, g.reconciliation_session_id)
                                          AND s.entity_id = je.entity_id
      WHERE je.id = ANY($3::uuid[]) AND jel.is_reconciled AND ${counts}
      ORDER BY je.entry_number COLLATE "C", ba.account_name COLLATE "C", jel.reconciliation_id, m.day, m.id`,
    params
  );
  const seals = new Map<string, Seal>();
  for (const row of rows) {
    const of = [row.entry, row.account, row.seal].join('|');
    const seal = seals.get(of) ?? { ...row, matches: [], movements: [] };
    // Two lines of one entry in the same group bring each match twice.
    if (row.match && !seal.matches.includes(row.match)) {
      seal.matches.push(row.match);
      seal.movements.push(`${row.day} ${row.amount} ${row.currency}`);
    }
    seals.set(of, seal);
  }
  return [...seals.values()];
}

/** What is reconciled: the entry, the account, the movement, and the session or, without one, the match. */
function described(s: Seal): KeyedText {
  const params = { entry: s.entry, account: s.account, session: s.session ?? 'none', status: s.session_status ?? '' };
  if (s.matches.length === 0) return { key: 'accounting.reconciled_entry.seal', params };
  return {
    key: 'accounting.reconciled_entry.movement',
    params: { ...params, count: s.movements.length, movements: s.movements.join(', '), match: s.matches[0] },
  };
}

/** How its match is undone. Undoing one match undoes its whole group, so one command is enough. */
function undoing(s: Seal): KeyedText {
  const params = { entry: s.entry, session: s.session ?? '', match: s.matches[0] ?? '' };
  if (s.posted_by_session) return { key: 'accounting.reconciled_entry.undo_session_entry', params };
  if (s.matches.length === 0) return { key: 'accounting.reconciled_entry.undo_nothing', params };
  const signed = s.session_status === 'approved' || s.session_status === 'posted';
  return { key: signed ? 'accounting.reconciled_entry.undo_signed' : 'accounting.reconciled_entry.undo_match', params };
}

const REFUSAL = {
  reverse: 'error.ENTRY_LINE_RECONCILED',
  void: 'error.ENTRY_LINE_RECONCILED.void',
  batch: 'error.ENTRY_LINE_RECONCILED.batch',
  restore: 'error.ENTRY_LINE_RECONCILED.restore',
} as const;

function refusalOf(seals: readonly Seal[], door: UndoDoor): AccountingError {
  // One command per match, though a group holds the lines of several entries of a batch.
  const undo = new Map(seals.map((s) => [s.posted_by_session ? s.entry : (s.matches[0] ?? s.entry), undoing(s)]));
  return new AccountingError('ENTRY_LINE_RECONCILED', {
    key: REFUSAL[door],
    params: { entry: seals[0].entry },
    lists: {
      seals: { join: '; ', items: seals.map(described) },
      undo: { join: ' ', items: [...undo.values()] },
    },
  });
}

/**
 * Refuses to undo entries with a reconciled bank line, all of them named, or
 * with `keepMatch` answers which matches stay. An entry that is not posted, or
 * is already reversed, is left to the core, which says so; and so is the entry
 * of an asset still disposed of, whose door is `asset restore`.
 *
 * On a transaction's client it runs under the lock of the entries and takes
 * that of their lines; with a null client (the terminal's preview) it reads
 * through the pool and holds nothing.
 */
export async function requireUnreconciledLines(
  client: pg.PoolClient | null,
  scope: { tenantId: string; entityId: string },
  entries: readonly EntryToUndo[],
  door: UndoDoor,
  keepMatch = false
): Promise<KeptMatch[]> {
  const standing = entries.filter((e) => e.status === JournalEntryStatus.POSTED && !e.reversed_by_entry_id);
  if (standing.length === 0) return [];
  const params: [string, string, string[]] = [scope.entityId, scope.tenantId, standing.map((e) => e.id)];
  if (client && !(await lockLines(client, params))) return [];
  const db: Queryable = client ?? { query };
  const seals = await sealsOf(db, params);
  if (seals.length === 0) return [];
  if (keepMatch) {
    return seals.map((s) => ({ entry: s.entry, bank_account: s.account, group: s.seal, matches: s.matches }));
  }
  if (door === 'reverse' || door === 'void') {
    // Loaded on demand, as in the core: assets/ imports the module that imports this one.
    const { disposedAssetOfEntry } = await import('../assets/asset-disposal-link.js');
    if (await disposedAssetOfEntry(db, standing[0])) return [];
  }
  throw refusalOf(seals, door);
}
