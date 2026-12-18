import Decimal from 'decimal.js';
import type pg from 'pg';
import { AccountingError } from '../../utils/errors.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { predicadoSinCierre } from '../reporting/criterio-cierre.js';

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
 * the balance excludes them. Entity-scoped in the SQL, the receipt included.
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
  const { rows } = await client.query<{ account_id: string; entry_id: string; net: string; credit: string }>(
    `SELECT l.account_id, je.id AS entry_id,
            SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0))::text AS net,
            SUM(COALESCE(l.credit_amount, 0))::text AS credit
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       LEFT JOIN journal_entries o ON o.id = je.reverses_entry_id AND o.entity_id = $1
       JOIN customer_payments cp ON cp.id = COALESCE(o.source_id, je.source_id) AND cp.entity_id = $1
                                AND cp.advance_factor_type IS NOT NULL
      WHERE je.entity_id = $1 AND je.status = 'posted'
        AND je.entry_date >= $2::date AND je.entry_date <= $3::date
        AND COALESCE(o.source_type, je.source_type) = ANY($5::text[])
        AND l.account_id = ANY($4::uuid[]) ${predicadoSinCierre()}
      GROUP BY l.account_id, je.id
      ORDER BY je.id`,
    [entityId, from, through, [...accountIds], TREATED_RECEIPT_SOURCES]
  );
  for (const r of rows) {
    const a = byAccount.get(r.account_id) ?? { net: new Decimal(0), credit: new Decimal(0), entryIds: [] };
    byAccount.set(r.account_id, { net: a.net.plus(r.net), credit: a.credit.plus(r.credit), entryIds: [...a.entryIds, r.entry_id] });
  }
  return { byAccount };
}
