import Decimal from 'decimal.js';
import { textIn } from '../../../utils/errors.js';

// ============================================================
// MNE-001-1285 (#1532) · WHICH ENTRIES TAKE A TRACE OF THEIR OWN
//
// `entry trace record` gives a trace to an entry that moved the bank with no
// payment registered behind it, and the journal file names that command when
// such an entry has none. Both read the entry through the two functions below,
// so the file never proposes a command that would refuse the entry.
// ============================================================

/**
 * The sources that move a bank account and register no payment: the bank's own
 * charges and credits found when reconciling, and the refund of a credit note,
 * given to a customer or received from a vendor.
 * An entry typed by a person has no source at all. Any other source keeps its
 * trace on its own record, or moves the money of many people at once (a pay
 * run), which one node cannot tell.
 */
const SOURCES_WITHOUT_A_PAYMENT: readonly string[] = ['bank_fee', 'bank_interest', 'bank_reconciliation', 'credit_note_refund', 'vendor_credit_refund'];

/** Whether an entry of this source can take a trace of its own. A reversal's mirror never does. */
export function takesOwnTrace(sourceType: string | null, isReversal: boolean): boolean {
  return !isReversal && (sourceType === null || SOURCES_WITHOUT_A_PAYMENT.includes(sourceType));
}

/** The columns of an entry's line that tell what money it moved, and in which currency. */
export interface MoneyLine {
  account_id: string;
  code: string;
  debit_amount: string | null;
  credit_amount: string | null;
  currency_code: string | null;
  foreign_debit: string | null;
  foreign_credit: string | null;
  exchange_rate: string | null;
}

/** The refunds of a credit note, and the side of their entry the money is on: in from a vendor, out to a customer. */
const REFUND_MONEY_SIDE: Readonly<Record<string, 'debit_amount' | 'credit_amount'>> = {
  vendor_credit_refund: 'debit_amount', credit_note_refund: 'credit_amount',
};

/**
 * The money accounts of one entry. A refund's own line tells it (MNE-001-1251): its bank account may be linked to
 * another ledger account since, and the one the money moved be of no bank now, or of another. Any other entry is read
 * by `today`: the ledger accounts of the bank accounts and of the bank role. `undoes` is the source of the entry a
 * mirror reverses, whose sides are the other way round.
 */
export function moneyAccountsOf(
  entry: { source_type: string | null; undoes?: string | null },
  lines: readonly Pick<MoneyLine, 'account_id' | 'debit_amount' | 'credit_amount'>[],
  today: ReadonlySet<string>
): ReadonlySet<string> {
  const own = REFUND_MONEY_SIDE[entry.source_type ?? ''];
  const mirrored = REFUND_MONEY_SIDE[entry.undoes ?? ''];
  const side = own ?? (mirrored === undefined ? undefined : mirrored === 'debit_amount' ? 'credit_amount' : 'debit_amount');
  if (side === undefined) return today;
  return new Set(lines.filter((l) => new Decimal(l[side] ?? '0').greaterThan(0)).map((l) => l.account_id));
}

/** What one entry moved on one money account: positive when the money went out. */
export interface MoneyLeg {
  accountId: string;
  code: string;
  netOut: Decimal;
  /** The amount in another currency, when every line of the account keeps one and it is the same currency. */
  foreign: { currency: string; amount: Decimal; rate: Decimal } | null;
}

/** The money accounts of an entry, one leg each, in the order of its lines. */
export function moneyLegsOf(lines: readonly MoneyLine[], moneyAccounts: ReadonlySet<string>): MoneyLeg[] {
  const byAccount = new Map<string, MoneyLine[]>();
  for (const l of lines) {
    if (moneyAccounts.has(l.account_id)) byAccount.set(l.account_id, [...(byAccount.get(l.account_id) ?? []), l]);
  }
  return [...byAccount].map(([accountId, own]) => {
    const sum = (of: (l: MoneyLine) => string | null): Decimal => own.reduce((s, l) => s.plus(of(l) ?? '0'), new Decimal(0));
    const netOut = sum((l) => l.credit_amount).minus(sum((l) => l.debit_amount));
    const amount = sum((l) => l.foreign_credit).minus(sum((l) => l.foreign_debit)).abs();
    const currency = own[0].currency_code ?? 'MXN';
    const kept = currency !== 'MXN' && !amount.isZero()
      && own.every((l) => l.currency_code === currency && (l.foreign_debit ?? l.foreign_credit) !== null);
    const rates = new Set(own.map((l) => l.exchange_rate));
    const [only] = rates;
    const rate = rates.size === 1 && only !== null ? new Decimal(only) : amount.isZero() ? amount : netOut.abs().div(amount).toDecimalPlaces(10);
    return { accountId, code: own[0].code, netOut, foreign: kept ? { currency, amount, rate } : null };
  });
}

export type MoneyMovement =
  | { direction: 'out' | 'in'; leg: MoneyLeg }
  | { direction: 'own'; from: MoneyLeg; to: MoneyLeg }
  /** no_bank: it moves no money account. no_net: what it moves nets to zero. two_banks: no single node tells it. */
  | { direction: null; why: 'no_bank' | 'no_net' | 'two_banks' };

/** How an entry moved the money, by its money accounts: out, in, or between two own accounts. */
export function movementOf(legs: readonly MoneyLeg[]): MoneyMovement {
  if (legs.length === 0) return { direction: null, why: 'no_bank' };
  const moved = legs.filter((l) => !l.netOut.isZero());
  if (moved.length === 0) return { direction: null, why: 'no_net' };
  if (moved.length === 1) return { direction: moved[0].netOut.isPositive() ? 'out' : 'in', leg: moved[0] };
  const from = moved.find((l) => l.netOut.isPositive());
  const to = moved.find((l) => l.netOut.isNegative());
  if (moved.length > 2 || from === undefined || to === undefined) return { direction: null, why: 'two_banks' };
  return { direction: 'own', from, to };
}

/**
 * The side of a transfer between own accounts whose amount the node declares.
 * In one currency it is the smaller: the difference is a charge the bank kept,
 * not money transferred. Between two currencies it is what left the first
 * account, in that account's currency.
 */
export function transferredLeg(from: MoneyLeg, to: MoneyLeg, sameCurrency: boolean): MoneyLeg {
  return sameCurrency && to.netOut.abs().lessThan(from.netOut) ? to : from;
}

/**
 * The command that gives this entry its trace, for the finding that names it,
 * or undefined when the command would refuse the entry: a source that keeps
 * its own trace, a movement one node cannot tell, or a money account that is
 * no registered bank account. `bankAccounts` holds the ledger accounts of the
 * registered ones. A refund that `namesItsBank` takes that account, whatever
 * ledger account it has now.
 */
export function traceCommandFor(
  entry: { entry_number: string; source_type: string | null; is_reversal: boolean },
  legs: readonly MoneyLeg[],
  bankAccounts: ReadonlySet<string>,
  namesItsBank = false
): string | undefined {
  if (!takesOwnTrace(entry.source_type, entry.is_reversal)) return undefined;
  const m = movementOf(legs);
  if (m.direction === null) return undefined;
  const moved = m.direction === 'own' ? [m.from, m.to] : [m.leg];
  if (!namesItsBank && !moved.every((l) => bankAccounts.has(l.accountId))) return undefined;
  // NOTE: the finding it joins is Spanish prose, so its placeholders are rendered in Spanish too.
  return textIn({ key: `anexo24.voucher.trace_command.${m.direction}`, params: { number: entry.entry_number } }, 'es');
}
