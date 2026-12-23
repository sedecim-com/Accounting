import Decimal from 'decimal.js';
import type pg from 'pg';
import { queryEntryMovementsOnAccount } from '../reporting/report-service.js';
import type { RangoDelMes } from '../sat/diot/index.js';

// ============================================================
// THE MONTH'S IVA DETERMINATION DRAFT, AND HOW ITS ENTRY IS KNOWN
// (MNE-001-915, #308 and #1321, part 1)
//
// `filing post --form iva` proposes the entry that settles the month's IVA
// charged against the IVA creditable (iva-settlement.ts), and a person posts
// it from `mnemosine review`. What the proposal and `draft-service` must
// agree on lives here, so the approval does not import the service that
// imports it (as income-tax-provision-link.ts does for the year's ISR).
//
// The approved entry carries IVA_SETTLEMENT_SOURCE as its `source_type`, read
// from the STORED draft, so a correction before approval cannot drop it. The
// IVA workpaper reads the month's IVA role accounts without the entries of
// that source and their reversals: the settlement empties 2120 and 1130 into
// the payable or the balance in favour, and counted, it would make every tie-
// out of the month warn about the very entry the paper proposed.
// ============================================================

/** What `ai_drafts.ai_model` says produced the draft. The agent cannot set it. */
export const IVA_SETTLEMENT_PRODUCER = 'mnemosine/iva-settlement';

/** CONTRACT: the `journal_entries.source_type` of an approved IVA determination. Persisted: never rename it. */
export const IVA_SETTLEMENT_SOURCE = 'iva_settlement';

/** The reference that ties the draft, and its entry, to the month. Persisted: never rename it. */
export const ivaSettlementReference = (month: string): string => `iva-settlement:${month}`;

const REFERENCE_RE = /^iva-settlement:\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Whether a draft is this engine's IVA determination. Both the producer and
 * the reference must say so: a reference alone is free text any draft can carry.
 */
export function isIvaSettlementDraft(draft: { ai_model: string; payload: { reference?: string } }): boolean {
  return draft.ai_model === IVA_SETTLEMENT_PRODUCER && REFERENCE_RE.test(draft.payload.reference ?? '');
}

/**
 * What the IVA determinations dated in the range, and the reversals of any,
 * left on one account, debits and credits apart: the IVA workpaper takes it
 * out of the month's movement of its role accounts. Entity-scoped in the SQL;
 * the movement is read from report-service, the one layer that sums ledger
 * lines (E4.2).
 */
export async function settlementMovementOnAccounts(
  client: pg.PoolClient,
  entityId: string,
  accountIds: readonly string[],
  range: RangoDelMes
): Promise<Map<string, { debit: Decimal; credit: Decimal }>> {
  const out = new Map<string, { debit: Decimal; credit: Decimal }>();
  if (accountIds.length === 0) return out;
  const { rows } = await client.query<{ id: string }>(
    `SELECT je.id FROM journal_entries je
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.entry_date BETWEEN $2::date AND $3::date
        AND (je.source_type = $4
             OR EXISTS (SELECT 1 FROM journal_entries o
                         WHERE o.id = je.reverses_entry_id AND o.entity_id = je.entity_id AND o.source_type = $4))`,
    [entityId, range.desde, range.hasta, IVA_SETTLEMENT_SOURCE]
  );
  if (rows.length === 0) return out;
  const entryIds = rows.map((r) => r.id);
  for (const accountId of new Set(accountIds)) {
    const moved = { debit: new Decimal(0), credit: new Decimal(0) };
    // One row per entry, debit-positive: an entry's line on a role account is one-sided.
    for (const m of await queryEntryMovementsOnAccount(entityId, accountId, { entryIds, client })) {
      const amount = new Decimal(m.amount);
      if (amount.isPositive()) moved.debit = moved.debit.plus(amount);
      else moved.credit = moved.credit.minus(amount);
    }
    out.set(accountId, moved);
  }
  return out;
}
