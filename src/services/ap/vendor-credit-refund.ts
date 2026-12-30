import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, NotFoundError, ValidationError, type ErrorMessageKey } from '../../utils/errors.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { attestEntryAsync } from '../accounting/posting.js';
import { postVendorCreditRefundEntry } from '../accounting/ar-ap-posting.js';
import { resolverCuentaBancaria } from '../banking/bank-statement-service.js';
import { resolveOwnAccount } from '../payments/own-bank-account.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { withKeyInTransaction, type KeyOfTheAct } from '../idempotency/idempotency-store.js';
import { todayFor } from '../policy/today.js';
import { VENDOR_CREDIT_METHOD, vendorCreditLeftFrom, vendorCreditUse } from './vendor-credit-balance.js';

// ============================================================
// A VENDOR GIVES BACK IN MONEY WHAT ITS CREDIT NOTE LEFT (MNE-001-1251, #1529)
//
// A received note on a bill already paid leaves a balance in the entity's
// favour (vendor-credit-balance.ts). Applying it to another bill was the only
// way out: a deposit from the vendor had to be typed as an entry that named no
// balance, so the aging went on listing it and `payment apply` could spend it
// a second time.
//
// The twin of `credit-note-refund.ts`, with the money coming in: DR the bank,
// CR the advances to vendors, on the day of the deposit. THE ENTRY IS THE
// RECORD: no second figure is stored, every reader subtracts the standing
// refund entries (`creditLeftSql`), and `entry reverse` on the entry is the
// undo, from the day of its mirror; the mirror itself is not reversed, the
// refund is recorded again (refund-mirror.ts).
//
// No VAT moves. LIVA art. 7o., third paragraph: whoever returns goods or
// receives a discount lowers the creditable VAT in the month of the return or
// the discount, and the note's entry already did. For an advance or a deposit
// given back the paragraph names the month it is received; this module does
// not tell those apart, and the note decided the month when it was posted.
// ============================================================

export interface VendorCreditRefundResult {
  creditNumber: string;
  /** The UUID of the note the balance came from. */
  note: string;
  currency: string;
  amount: string;
  date: string;
  entryId: string;
  entryNumber: string;
  leftBefore: string;
  leftAfter: string;
  /** Our account the money reached; null when the entry moved the bank role's. */
  bankAccount: { id: string; name: string } | null;
  /** The two accounts of the entry, the one debited first: what the confirmation covers, by id. */
  accounts: { id: string; code: string }[];
  warnings: ErrorMessageKey[];
  dryRun: boolean;
  /** True when the key of the act had already recorded this refund, and nothing was posted now. */
  repeated: boolean;
}

/** Carries the rehearsal's result out of the transaction it undoes. */
class RefundDryRunRollback extends Error {
  constructor(public readonly payload: VendorCreditRefundResult) {
    super('dry-run');
  }
}

/**
 * Records the money the vendor gave back of the balance `ref` (its VCR number
 * or its id), in one transaction with its entry and its audit row. Without
 * `amount`, all it has left; without `date`, today in the entity's zone.
 * Refused, writing nothing: what is not such a balance; one reversed or with
 * nothing left; more than it has left, today or on any day from `date` on; and
 * a day before the note or in the future.
 * A closed month refuses the entry, and the year-end adjustment period does not
 * take it instead. `bank` is an account's id or a piece of its name; without it,
 * the entity's only bank account, or a refusal naming them (`resolveOwnAccount`).
 * `key` is recorded in this same transaction, so two requests with it post once;
 * a rehearsal records none, and answers what the key already recorded. The
 * key comes before anything is resolved, `bank` too: another account may have
 * come to match its text since the same request was recorded.
 * With `confirmed`, the accounts of the rehearsal, an entry that would move
 * others is refused: with no bank account named the bank role takes the money,
 * and one registered, or linked elsewhere, since then would take it instead.
 */
export async function refundVendorCredit(
  entityId: string,
  ref: string,
  args: { amount?: string; date?: string; bank?: string | null },
  userId: string,
  opts: { dryRun?: boolean; key?: KeyOfTheAct; confirmed?: VendorCreditRefundResult['accounts'] } = {}
): Promise<VendorCreditRefundResult> {
  let tenantId = '';
  const record = async (client: pg.PoolClient): Promise<VendorCreditRefundResult> => {
    const { rows: [credit] } = await client.query<{
      id: string; tenant_id: string; number: string; status: string; day: string; note: string; currency: string; functional: string;
    }>(
      `SELECT vp.id, le.tenant_id, vp.payment_number AS number, vp.status, vp.payment_date::text AS day, vp.credit_note_uuid AS note,
              TRIM(vp.currency_code) AS currency, TRIM(le.functional_currency) AS functional
         FROM vendor_payments vp JOIN legal_entities le ON le.id = vp.entity_id
        WHERE vp.entity_id = $1 AND vp.payment_method = $2 AND (vp.payment_number = $3 OR vp.id::text = lower($3))
          FOR UPDATE OF vp`,
      [entityId, VENDOR_CREDIT_METHOD, ref.trim()]
    );
    if (!credit) throw new NotFoundError({ key: 'vendor_credit.refund.not_a_credit', params: { ref } });
    tenantId = credit.tenant_id;
    const named = { credit: credit.number };
    // A second statement, after the lock: two refunds at once, or a refund and an application, read one after the other.
    const use = await vendorCreditUse(client, entityId, credit.id);
    const left = new Decimal(use.left);
    if (credit.status !== 'completed' || !left.greaterThan(0)) {
      throw new ConflictError({ key: 'vendor_credit.refund.nothing_left', params: { ...named, status: credit.status } });
    }
    // The figure as typed, before it is a number: Decimal reads `0x10` and `1e1`, and throws on `abc`.
    const typed = (args.amount ?? left.toFixed(2)).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(typed) || !new Decimal(typed).greaterThan(0)) {
      throw new ValidationError({ key: 'vendor_credit.refund.amount_invalid', params: { ...named, amount: args.amount ?? typed } }, 'amount');
    }
    const amount = new Decimal(typed);
    if (amount.greaterThan(left)) {
      throw new ValidationError({
        key: 'vendor_credit.refund.exceeds_left', params: { ...named, left: left.toFixed(2), amount: amount.toFixed(2) },
      }, 'amount');
    }
    const today = await todayFor({ tenantId, entityId }, { client });
    const date = args.date === undefined ? today : toCalendarDate(args.date);
    if (date < credit.day || date > today) {
      throw new ValidationError({ key: 'vendor_credit.refund.date', params: { ...named, date, from: credit.day, to: today } }, 'date');
    }
    // The last of these days has what is left today, which covers the amount, so a day after the last short one exists.
    const days = await vendorCreditLeftFrom(client, entityId, credit.id, date);
    const lastShort = days.map((d) => amount.greaterThan(d.left)).lastIndexOf(true);
    if (lastShort >= 0) {
      const free = Decimal.min(...days.map((d) => d.left)).toFixed(2);
      throw new ValidationError({
        key: 'vendor_credit.refund.not_free_on_date',
        params: { ...named, date, free, amount: amount.toFixed(2), since: days[lastShort + 1].day },
      }, 'date');
    }

    const bankId = args.bank ? (await resolverCuentaBancaria(entityId, args.bank, client)).id : null;
    const own = await resolveOwnAccount(client, {
      entityId, direction: 'in', method: null, currency: credit.currency, functional: credit.functional, named: bankId,
    });
    const entry = await postVendorCreditRefundEntry(client, {
      id: credit.id, entity_id: entityId, number: credit.number, note: credit.note, currency: credit.currency,
      amount: amount.toFixed(2), date, bank_account_id: own.account?.id ?? null,
    }, userId);
    const { rows: accounts } = await client.query<{ id: string; code: string }>(
      `SELECT a.id, a.code FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = $1 AND a.entity_id = $2 ORDER BY l.line_number`,
      [entry.id, entityId]
    );
    const said = (of: VendorCreditRefundResult['accounts']) => of.map((a) => a.code).join(' / ');
    if (opts.confirmed && opts.confirmed.map((a) => a.id).join() !== accounts.map((a) => a.id).join()) {
      throw new ConflictError({
        key: 'vendor_credit.refund.accounts_changed', params: { ...named, before: said(opts.confirmed), now: said(accounts) },
      });
    }
    const out: VendorCreditRefundResult = {
      creditNumber: credit.number, note: credit.note, currency: credit.currency, amount: amount.toFixed(2), date,
      entryId: entry.id, entryNumber: entry.entry_number, leftBefore: left.toFixed(2), leftAfter: left.minus(amount).toFixed(2),
      bankAccount: own.account, accounts, warnings: own.warning ? [own.warning] : [], dryRun: opts.dryRun === true,
      repeated: false,
    };
    await registrarAuditoria(client, {
      tenantId, legalEntityId: entityId, userId, action: 'update', entityType: 'vendor_payments', entityId: credit.id,
      oldValues: { left: out.leftBefore },
      newValues: { evento: 'refund', payment_number: credit.number, amount: out.amount, date, entry: out.entryNumber, left: out.leftAfter, bank_account: own.account?.name ?? null, bank_account_id: own.account?.id ?? null },
    });
    if (opts.dryRun) throw new RefundDryRunRollback(out);
    return out;
  };
  const run = async (client: pg.PoolClient): Promise<VendorCreditRefundResult> => {
    if (!opts.key?.clave) return record(client);
    const { rows: [entity] } = await client.query<{ tenant_id: string }>('SELECT tenant_id FROM legal_entities WHERE id = $1', [entityId]);
    if (!entity) throw new NotFoundError({ key: 'vendor_credit.refund.not_a_credit', params: { ref } });
    const act = await withKeyInTransaction(client, { tenantId: entity.tenant_id, entityId }, opts.key, () => record(client));
    return { ...act.resultado, repeated: act.repetido };
  };
  try {
    const done = await withTransaction(run);
    if (!done.repeated) attestEntryAsync(tenantId, entityId, done.entryId);
    return done;
  } catch (err) {
    if (err instanceof RefundDryRunRollback) return err.payload;
    throw err;
  }
}
