import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../database/connection.js';
import { AccountingError, type KeyedText } from '../../utils/errors.js';
import type { Queryable } from '../../utils/sequence.js';
import { JournalEntryStatus, type JournalEntry } from '../../types/index.js';
import { inLedgerFrame } from '../banking/statement-sign.js';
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
  /** Null when nothing says which one: a seal with no match group. */
  bank_account: string | null;
  /** The code of the sealed line's ledger account, told when there is no bank account to name. */
  ledger_account?: string;
  /** The money of this entry's lines under the seal, debit-positive, in the account's currency (the books', with no account). */
  amount: string;
  /**
   * What its own matches take of the bank movements, on the same side as `amount`. Not always
   * equal to it: with a fee adjusted in the group, 100.00 of the books meet a deposit of 98.00.
   */
  matched_amount: string;
  /** This entry's own matches; none when only the seal is left. */
  matches: string[];
  /** What the group ties together, for this entry and any other: each bank movement once, however many matches split it. */
  group: { id: string; matches: string[]; movements: string[] };
}

interface SealedLine {
  entry: string;
  account: string | null;
  account_type: string | null;
  currency: string | null;
  /** The code of the line's ledger account, where the mirror's line stays whatever its bank account reads today. */
  ledger: string;
  /** The bank account of the group reads another ledger account today: the mirror would not be a book item of it. */
  moved: boolean;
  /** The bank account that reads the line's ledger account today, whichever it was when it was sealed. */
  reader: string | null;
  seal: string;
  line: string;
  line_amount: string;
  /** One match of the group: how much of one movement one book item takes, with no sign. */
  match: string | null;
  match_amount: string | null;
  movement: string | null;
  item: string | null;
  /** The book item of the match is this entry's: one of its lines, or the document that posted it. */
  own: boolean | null;
  day: string | null;
  amount: string | null;
  session: string | null;
  session_status: string | null;
  posted_by_session: boolean;
}

/**
 * One seal on one entry. A match is an allocation, not a movement: a deposit
 * that pays two entries is ONE movement with two matches, so what is the
 * entry's and what is its group's are kept apart.
 */
interface Seal extends SealedLine {
  lines: Map<string, string>;
  own_matches: string[];
  group_matches: string[];
  /** Each movement of the group once, by its id: two of one day and one amount are two. */
  movements: Set<string>;
  /** Those the entry's own matches reach. */
  own_movements: Map<string, { day: string; amount: Decimal }>;
  /** What the entry's own matches take of them, each match once, with the sign of the statement. */
  taken: Decimal;
  /** The book items of the group that are not this entry's. */
  others: Set<string>;
}

/** The entry of the closing revaluation (fx-revaluation.ts, which imports posting.ts and so this module). */
const REVALUATION_SOURCE = 'fx_revaluation';

/**
 * The seals on the bank lines of the entries. The group names the bank
 * account, and only it does: a bank account can be moved to another ledger
 * account and another one take its place, so the one that reads the line's
 * ledger account today is not evidence of who sealed it. A seal with no group
 * (nothing forbids one: the column has no foreign key) is told with no bank
 * account, and still asks. Only a line that counts in the account's currency
 * is a book item, so a seal on a revaluation line blocks nothing (#1501); with
 * no bank account to say the currency, the entry says that it is one. A seal may have no live match left: the reopening of
 * a reconciliation seals an entry with its mirror. The entries are of this
 * tenant and entity, whatever ids the caller holds.
 */
async function sealsOf(db: Queryable, params: [string, string, string[]]): Promise<Seal[]> {
  const { counts, amount } = bankLineInAccountCurrencySql('jel', 'ba', '$1');
  const { rows } = await db.query<SealedLine & pg.QueryResultRow>(
    `SELECT je.entry_number AS entry, ba.account_name AS account, ba.account_type, ba.currency_code AS currency,
            a.code AS ledger, ba.id IS NOT NULL AND ba.gl_account_id IS DISTINCT FROM jel.account_id AS moved,
            (SELECT now_on.account_name FROM bank_accounts now_on
              WHERE now_on.entity_id = je.entity_id AND now_on.gl_account_id = jel.account_id
              ORDER BY now_on.id LIMIT 1) AS reader,
            jel.reconciliation_id AS seal, jel.id AS line,
            (CASE WHEN ba.id IS NULL THEN COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)
                  ELSE ${amount} END)::numeric(19,4)::text AS line_amount,
            m.id AS match, m.match_amount, m.movement, m.item, m.own, m.day, m.amount,
            s.id AS session, s.status AS session_status,
            EXISTS (SELECT 1 FROM reconciliation_adjustments ra
                     WHERE ra.entity_id = je.entity_id AND ra.reconciliation_session_id = s.id
                       AND ra.journal_entry_id = je.id AND s.status = 'posted') AS posted_by_session
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.entity_id = $1
       JOIN legal_entities le ON le.id = je.entity_id AND le.tenant_id = $2
       JOIN accounts a ON a.id = jel.account_id
       LEFT JOIN reconciliation_match_groups g ON g.id = jel.reconciliation_id AND g.entity_id = je.entity_id
       LEFT JOIN bank_accounts ba ON ba.id = g.bank_account_id AND ba.entity_id = je.entity_id
       LEFT JOIN LATERAL (
              SELECT rm.id, rm.matched_amount::numeric(19,4)::text AS match_amount, rm.reconciliation_session_id, bt.id AS movement, rm.matched_entity_id AS item,
                     (rm.matched_entity_id = je.source_id
                      OR EXISTS (SELECT 1 FROM journal_entry_lines mine
                                  WHERE mine.id = rm.matched_entity_id AND mine.journal_entry_id = je.id)) IS TRUE AS own,
                     bt.transaction_date::text AS day, bt.amount::numeric(19,4)::text AS amount
                FROM reconciliation_matches rm
                JOIN bank_transactions bt ON bt.id = rm.bank_transaction_id AND bt.bank_account_id = ba.id
               WHERE rm.group_id = g.id AND rm.unapplied_at IS NULL) m ON true
       LEFT JOIN reconciliation_sessions s ON s.id = COALESCE(m.reconciliation_session_id, g.reconciliation_session_id)
                                          AND s.entity_id = je.entity_id
      WHERE je.id = ANY($3::uuid[]) AND jel.is_reconciled
        AND CASE WHEN ba.id IS NOT NULL THEN ${counts}
                 ELSE je.source_type IS DISTINCT FROM '${REVALUATION_SOURCE}' AND NOT EXISTS (
                        SELECT 1 FROM journal_entries mirrored
                         WHERE mirrored.id = je.reverses_entry_id AND mirrored.entity_id = je.entity_id
                           AND mirrored.source_type = '${REVALUATION_SOURCE}') END
      ORDER BY je.entry_number COLLATE "C", ba.account_name COLLATE "C", a.code COLLATE "C", jel.reconciliation_id, m.day, m.id`,
    params
  );
  const seals = new Map<string, Seal>();
  for (const row of rows) {
    const of = [row.entry, row.account ?? row.ledger, row.seal].join('|');
    const seal: Seal = seals.get(of)
      ?? {
        ...row, lines: new Map(), own_matches: [], group_matches: [],
        movements: new Set(), own_movements: new Map(), taken: new Decimal(0), others: new Set(),
      };
    seal.lines.set(row.line, row.line_amount);
    // Posted before and after its bank account moved: the line left behind is the one that says so.
    if (row.moved && !seal.moved) Object.assign(seal, { moved: true, ledger: row.ledger, reader: row.reader });
    // Two lines of one entry in the same group bring each match twice.
    if (row.match && row.movement && row.item && !seal.group_matches.includes(row.match)) {
      seal.group_matches.push(row.match);
      seal.movements.add(row.movement);
      if (row.own) {
        const amount = new Decimal(row.amount ?? 0);
        seal.own_matches.push(row.match);
        seal.own_movements.set(row.movement, { day: String(row.day), amount });
        seal.taken = seal.taken.plus(new Decimal(row.match_amount ?? 0).times(amount.isNegative() ? -1 : 1));
      } else seal.others.add(row.item);
    }
    seals.set(of, seal);
  }
  return [...seals.values()];
}

/**
 * An amount as it is stored, with two decimals at least. The ledger and the
 * bank keep four: rounded line by line, the parts of a deposit do not add up to it.
 */
const shown = (amount: Decimal.Value | null): string => {
  const d = new Decimal(amount ?? 0);
  return d.toFixed(Math.max(2, d.decimalPlaces()));
};

const sum = (amounts: Iterable<Decimal.Value>): Decimal => [...amounts].reduce((s: Decimal, a) => s.plus(a), new Decimal(0));

/** The money of the entry under the seal, as the ledger keeps it. */
const booksOf = (s: Seal): Decimal => sum(s.lines.values());

/** The match a person is told to undo: the entry's own or, when it has none, any of the group that seals it, which comes undone whole. */
const matchOf = (s: Seal): string | undefined => s.own_matches[0] ?? s.group_matches[0];

/**
 * What is reconciled: the entry, the account, the movements its own matches
 * reach and what they take of them, and the session or, without one, the match.
 * What the books say is told apart when it is another amount: the difference
 * is an adjustment or a residual of the group. The matches of its group that
 * are other entries' are not told as this one's: an entry with none of its own
 * (an adjustment of a signed reconciliation that no movement explains) is
 * sealed, not matched.
 */
function described(s: Seal): KeyedText {
  if (s.account === null) return { key: 'accounting.reconciled_entry.seal_of_no_group', params: { entry: s.entry, ledger: s.ledger } };
  const params = { entry: s.entry, account: s.account, session: s.session ?? 'none', status: s.session_status ?? '' };
  if (s.own_matches.length === 0) return { key: 'accounting.reconciled_entry.seal', params };
  const movements = [...s.own_movements.values()];
  // The statement of a credit card reads the other way round: both amounts are said as the statement reads.
  const books = inLedgerFrame(s.account_type, booksOf(s));
  return {
    key: 'accounting.reconciled_entry.movement',
    params: {
      ...params,
      match: s.own_matches[0],
      count: movements.length,
      movements: movements.map((m) => `${m.day} ${shown(m.amount)} ${String(s.currency)}`).join(', '),
      part: s.taken.equals(sum(movements.map((m) => m.amount))) ? 'none' : shown(s.taken),
      books: s.taken.equals(books) ? 'none' : shown(books),
      others: s.others.size,
      currency: String(s.currency),
    },
  };
}

/**
 * How its seal is undone. Undoing one match undoes its whole group, so one command is enough.
 * With its reconciliation already told to be reopened, only the match is left to undo.
 */
function undoing(s: Seal, reopened: boolean): KeyedText {
  const match = matchOf(s);
  const params = {
    entry: s.entry, session: s.session ?? '', status: s.session_status ?? '', match: match ?? '', others: s.others.size,
    own: s.own_matches.length > 0 ? 'yes' : 'none',
  };
  if (s.posted_by_session) return { key: 'accounting.reconciled_entry.undo_session_entry', params };
  if (!match) return waitsNowhere(s) ? { key: 'accounting.reconciled_entry.undo_on_the_ledger', params: onTheLedger(s) } : { key: 'accounting.reconciled_entry.undo_nothing', params };
  const signed = !reopened && isSigned(s);
  return { key: signed ? 'accounting.reconciled_entry.undo_signed' : 'accounting.reconciled_entry.undo_match', params };
}

/** What was matched cannot meet the mirror: its bank account no longer reads the ledger account where the mirror's line stays. */
const cannotKeep = (s: Seal): boolean => s.moved && (matchOf(s) !== undefined || s.posted_by_session);

/** Nothing to undo, and no bank account of its own where its mirror would wait: kept, the seal says so. */
const waitsNowhere = (s: Seal): boolean => (s.moved || s.account === null) && !cannotKeep(s);

/** Where the mirror's line would stay, and who reads it today. */
const onTheLedger = (s: Seal): Record<string, string> => ({
  entry: s.entry, account: s.account ?? '', ledger: s.ledger, read: s.reader === null ? 'by_none' : 'by_another', reader: s.reader ?? '',
});

const isSigned = (s: Seal): boolean => s.session_status === 'approved' || s.session_status === 'posted';

const REFUSAL = {
  reverse: 'error.ENTRY_LINE_RECONCILED',
  void: 'error.ENTRY_LINE_RECONCILED.void',
  batch: 'error.ENTRY_LINE_RECONCILED.batch',
  restore: 'error.ENTRY_LINE_RECONCILED.restore',
} as const;

function refusalOf(seals: readonly Seal[], door: UndoDoor): AccountingError {
  // One command per group, though it holds the lines of several entries of the act, and one reopening
  // per reconciliation: the second would find it in progress. Reopening undoes all it posted, so it goes first.
  const undo = new Map<string, KeyedText>();
  const reopened = new Set<string>();
  for (const s of [...seals].sort((a, b) => Number(b.posted_by_session) - Number(a.posted_by_session))) {
    const already = s.session !== null && reopened.has(s.session);
    const target = !s.posted_by_session && matchOf(s) ? s.seal : s.entry;
    if (undo.has(target) || (s.posted_by_session && already)) continue;
    undo.set(target, undoing(s, already));
    if (s.session !== null && (s.posted_by_session || (matchOf(s) && isSigned(s)))) reopened.add(s.session);
  }
  for (const s of seals.filter(cannotKeep)) {
    undo.set(`${String(s.account)}|${s.ledger}`, { key: 'accounting.reconciled_entry.keep_after_move', params: onTheLedger(s) });
  }
  const matched = seals.filter((s) => s.own_matches.length > 0).length;
  return new AccountingError('ENTRY_LINE_RECONCILED', {
    key: REFUSAL[door],
    // With no match of its own among them, no movement is matched to what is undone: only a seal is left.
    params: { entry: seals[0].entry, matched, keep: seals.some(cannotKeep) ? 'refused' : matched === 0 && seals.some(waitsNowhere) ? 'on_the_ledger' : 'offered' },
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
 * of an asset still disposed of, whose door is `asset restore`. A match whose
 * bank account reads another ledger account today is not kept: the mirror is
 * posted where the entry is, so nothing of that bank would ever meet it. It is
 * undone, or the bank account goes back to its ledger account first.
 *
 * On a transaction's client it runs under the lock the caller holds on the
 * entries, and that one is enough: a match or its undoing writes the seal on
 * the line, whose trigger (`trg_update_je_totals`) writes the entry's row, so a
 * seal in flight is waited for there. The lines are not locked: that write
 * takes them BEFORE the entry, and taking them after it ends in a deadlock.
 * With a null client (the terminal's preview) it reads through the pool.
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
  const db: Queryable = client ?? { query };
  const seals = await sealsOf(db, params);
  if (seals.length === 0) return [];
  if (keepMatch && !seals.some(cannotKeep)) {
    return seals.map((s) => ({
      entry: s.entry, bank_account: s.account, ...(s.account === null ? { ledger_account: s.ledger } : {}), amount: shown(booksOf(s)),
      matched_amount: shown(inLedgerFrame(s.account_type, s.taken)), matches: s.own_matches,
      group: { id: s.seal, matches: s.group_matches, movements: [...s.movements] },
    }));
  }
  if (door === 'reverse' || door === 'void') {
    // Loaded on demand, as in the core: assets/ imports the module that imports this one.
    const { disposedAssetOfEntry } = await import('../assets/asset-disposal-link.js');
    if (await disposedAssetOfEntry(db, standing[0])) return [];
  }
  throw refusalOf(seals, door);
}
