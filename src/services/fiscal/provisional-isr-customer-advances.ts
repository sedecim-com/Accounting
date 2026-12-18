import Decimal from 'decimal.js';
import type pg from 'pg';
import { AccountingError } from '../../utils/errors.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { queryTreatedAdvanceNetByEntry } from '../reporting/report-service.js';

// ============================================================
// THE CUSTOMER ADVANCES COLLECTED, IN THE PROVISIONAL ISR (#308, MNE-001-914)
//
// LISR art. 17 fr. I c): income from a sale or a service is obtained when
// the price is collected or due, in whole or in part, even when it comes
// from advances, if that comes before its CFDI or its delivery. The text
// as read is quoted in the agent's manual of the D series.
// Art. 14 takes the accumulable income as the nominal income, so an advance
// collected is income of the payment of its month.
//
// The panel's `provisional_isr_customer_advances` decides what the paper
// does with it. Under `add` (the default) the nominal income takes the net
// credit of the year to the customer-advance role of the receipts recorded with
// their IVA treatment (customer_payments.advance_factor_type, MNE-001-458
// and MNE-001-462): their base, without IVA. Only the receipt's own entries
// that move that base count, and the mirrors that reverse them:
//
//   · the receipt's own entry credits its base, or the whole cash when it
//     is held until the bank clears it;
//   · the entry of that clearing takes its tax out;
//   · an application to the invoice debits the base while the invoice
//     credits revenue, so the sale counts once;
//   · an unapplication puts the base back.
//
// Their source types are TREATED_RECEIPT_SOURCES below.
//
// A transfer between customers (MNE-001-498) has its own source and moves
// nothing it could add. Cash on account recorded with no treatment carries
// its IVA, and an advance CFDI was credited at its subtotal by a document:
// neither is a treated receipt, so the paper keeps warning about them with
// their amount (ISR-WP-ADVANCES). Under `warn_only` nothing is added and the
// warning lists every advance collected, as before this key.
// ============================================================

export const CUSTOMER_ADVANCES_POLICY = 'provisional_isr_customer_advances';

export type CustomerAdvancesTreatment = 'add' | 'warn_only';

const KNOWN: readonly CustomerAdvancesTreatment[] = ['add', 'warn_only'];

/** Closed on declaring, as the sales returns' reader: a value this reader does not know is named. */
export async function readCustomerAdvancesTreatment(
  ctx: PolicyContext,
  client?: pg.PoolClient
): Promise<{ value: CustomerAdvancesTreatment; defined: boolean }> {
  const policy = await getPolicy(ctx, CUSTOMER_ADVANCES_POLICY, client);
  const value = KNOWN.find((t) => t === policy.value);
  if (!value) {
    throw new AccountingError('CUSTOMER_ADVANCES_TREATMENT_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.fiscal_reader',
      params: { policy: CUSTOMER_ADVANCES_POLICY, value: String(policy.value), known: KNOWN.join(', ') },
    });
  }
  return { value, defined: policy.defined };
}

const TREATED_RECEIPT_SOURCES = ['customer_payment', 'customer_cheque_cashing', 'receipt_application', 'receipt_unapplication'];

export interface TreatedAdvances {
  /** Per account that moved, its net credit of the range and its credits alone. */
  byAccount: Map<string, { net: Decimal; credit: Decimal; entryIds: string[] }>;
}

/**
 * The lines on `accountIds` of the treated receipts' own entries between two
 * dates, and of the mirrors that reverse them, closing entries excluded as
 * the balance excludes them. The sum is the report layer's (MNE-001-622),
 * read on the builder's client.
 */
export async function treatedAdvancesInRange(
  client: pg.PoolClient,
  entityId: string,
  accountIds: readonly string[],
  from: string,
  through: string
): Promise<TreatedAdvances> {
  const byAccount: TreatedAdvances['byAccount'] = new Map();
  if (accountIds.length === 0) return { byAccount };
  const rows = await queryTreatedAdvanceNetByEntry(entityId, accountIds, TREATED_RECEIPT_SOURCES, from, through, client);
  for (const r of rows) {
    const a = byAccount.get(r.account_id) ?? { net: new Decimal(0), credit: new Decimal(0), entryIds: [] };
    byAccount.set(r.account_id, { net: a.net.plus(r.net), credit: a.credit.plus(r.credit), entryIds: [...a.entryIds, r.entry_id] });
  }
  return { byAccount };
}
