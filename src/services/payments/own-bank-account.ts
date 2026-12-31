import type pg from 'pg';
import { ConflictError, NotFoundError, ValidationError, type ErrorMessageKey } from '../../utils/errors.js';

// ============================================================
// WHICH ACCOUNT OF OURS A RECEIPT, A PAYMENT OR A REFUND MOVED (MNE-001-1332)
//
// The commercial code (art. 33 A) asks the books to identify each operation and
// its characteristics. With no account named, the posting charged the ledger
// account of the bank role and told nobody, also with several banks or in cash.
//
// This is the only place that decides it, and it runs once, inside the
// transaction and before anything is written: `recordCustomerPayment`,
// `recordVendorPayment`, `refundCreditNote` and `refundVendorCredit` call it,
// so the terminal and the API cannot differ. The agent has no door that records
// money (E5.1). A batch of payments, the day there is one, comes through the
// same functions.
// ============================================================

/** What the money moves: a bank account, the cash box or our credit card. */
type Kind = 'bank' | 'cash' | 'card';

/**
 * The accounts of one kind. A credit card is a liability and a cash box is not
 * at the bank, so neither is a bank account. The REP reads the same rule.
 */
export function accountsOfKind<T extends { account_type: string }>(accounts: readonly T[], kind: Kind): T[] {
  if (kind === 'cash') return accounts.filter((a) => a.account_type === 'petty-cash');
  if (kind === 'card') return accounts.filter((a) => a.account_type === 'credit-card');
  return accounts.filter((a) => a.account_type !== 'petty-cash' && a.account_type !== 'credit-card');
}

export interface OwnAccountRequest {
  entityId: string;
  /** Money that left us, or that reached us: only our own card pays with a card. */
  direction: 'in' | 'out';
  /** The payment method; null for a refund, which states none. */
  method: string | null;
  /** The currency of the money, and the one the books are kept in. */
  currency: string;
  functional: string;
  /** The account the caller names. */
  named?: string | null;
  /** The caller has a reason to name none, and keeps it (`EntradaPago.bankLeftUnnamed`). */
  leftUnnamed?: boolean;
}

export interface OwnAccount {
  /** Null when the entry moves the ledger account of the bank role. */
  account: { id: string; name: string } | null;
  warning?: ErrorMessageKey;
}

interface AccountRow {
  id: string;
  account_name: string;
  account_type: string;
  currency: string;
  is_active: boolean;
  ledger_id: string | null;
  /** The one the caller names, in any spelling of its UUID PostgreSQL reads. */
  is_named: boolean | null;
}

/**
 * The named account, checked: this entity's, active and linked to a ledger
 * account of it. With none named, the only active one of its kind. Refused by
 * key, naming the accounts, when there are several, when cash or a card has
 * none, or when money in the currency of the books meets the only one and it is
 * kept in another: a guess would move the wrong account. With no bank account
 * registered the bank role stands, with a warning, and so it does for a
 * payment whose caller left it unnamed on purpose, whose warning it keeps.
 */
export async function resolveOwnAccount(client: pg.PoolClient, request: OwnAccountRequest): Promise<OwnAccount> {
  const named = request.named ?? null;
  if (named === null && request.leftUnnamed) return { account: null };
  const { rows } = await client.query<AccountRow>(
    `SELECT b.id, b.account_name, b.account_type, TRIM(b.currency_code) AS currency, b.is_active, a.id AS ledger_id, b.id = $2 AS is_named
       FROM bank_accounts b LEFT JOIN accounts a ON a.id = b.gl_account_id AND a.entity_id = b.entity_id
      WHERE b.entity_id = $1 AND (b.is_active OR b.id = $2)
      ORDER BY b.account_name COLLATE "C", b.id`,
    [request.entityId, named]
  );
  if (named !== null) {
    const account = rows.find((a) => a.is_named);
    // Zero rows means both "does not exist" and "not yours" (#327).
    if (!account) throw new NotFoundError('Bank Account', named);
    if (!account.is_active) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.payment.bank_account_inactive', params: { account: account.account_name } });
    }
    return linked(account);
  }

  const kind: Kind = request.method === 'cash' ? 'cash' : request.method === 'credit_card' && request.direction === 'out' ? 'card' : 'bank';
  const candidates = accountsOfKind(rows, kind);
  if (candidates.length === 0 && (kind === 'bank' || rows.length === 0)) {
    return { account: null, warning: { key: 'payment.bank_role_used' } };
  }
  if (candidates.length !== 1) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.payment.own_account_unstated',
      params: { kind, count: candidates.length, accounts: (candidates.length > 0 ? candidates : rows).map((a) => a.account_name).join(', ') },
    }, 'bank_account_id');
  }
  const [only] = candidates;
  // Money in another currency goes on: what an account kept in a third one took
  // is the panel's question (`declaredBankAmount`).
  if (request.currency === request.functional && only.currency !== request.currency) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.payment.only_account_other_currency',
      params: { account: only.account_name, kept: only.currency, currency: request.currency },
    }, 'bank_account_id');
  }
  return linked(only);
}

/** What the entry of a refund moves, and a confirmation covers: its accounts, the one debited first, and our bank account. */
export interface MovedAccounts {
  accounts: { id: string; code: string }[];
  /** Null when the entry moved the bank role's. */
  bankAccount: { id: string; name: string } | null;
}

/**
 * CONTRACT (MNE-001-1251): what `entryId` moved through `bankAccount`. With `confirmed`, what the rehearsal showed, anything else is refused: another
 * account of the ledger, or another bank account on the same one, where there was none too. The audit row, the trace and the
 * command that records the refund again all name the bank account, so none enters that nobody was shown.
 */
export async function movedAccounts(
  client: pg.PoolClient, entityId: string, entryId: string, document: string, bankAccount: MovedAccounts['bankAccount'], confirmed?: MovedAccounts
): Promise<MovedAccounts> {
  const { rows: accounts } = await client.query<{ id: string; code: string }>(
    `SELECT a.id, a.code FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 AND a.entity_id = $2 ORDER BY l.line_number`,
    [entryId, entityId]
  );
  const now: MovedAccounts = { accounts, bankAccount };
  const ids = (m: MovedAccounts): string => [...m.accounts.map((a) => a.id), m.bankAccount?.id ?? ''].join();
  const said = (m: MovedAccounts): string => m.accounts.map((a) => a.code).join(' / ') + (m.bankAccount ? ` («${m.bankAccount.name}»)` : '');
  if (confirmed && ids(confirmed) !== ids(now)) {
    throw new ConflictError({ key: 'refund.accounts_changed', params: { document, before: said(confirmed), now: said(now) } });
  }
  return now;
}

function linked(account: AccountRow): OwnAccount {
  if (account.ledger_id === null) throw unlinkedAccount(account.account_name);
  return { account: { id: account.id, name: account.account_name } };
}

/** An account with no ledger account of the entity: the entry has nowhere to go, and the role is no answer. */
export const unlinkedAccount = (account: string): ValidationError =>
  new ValidationError({ key: 'error.VALIDATION_ERROR.payment.own_account_without_ledger', params: { account } }, 'bank_account_id');
