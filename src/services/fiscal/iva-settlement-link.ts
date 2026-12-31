import Decimal from 'decimal.js';
import type pg from 'pg';
import { ConflictError } from '../../utils/errors.js';
import { entryStands } from '../accruals/prepaid-service.js';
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

/**
 * Who writes the close draft of the proportion (`ai_drafts.ai_model`, persisted); see `iva-proration-close.ts`.
 * Here because the approval reads it, and what reads the VAT of each document cannot load before `draft-service`.
 */
export const IVA_PRORATION_CLOSE_PRODUCER = 'mnemosine/iva-proration-close';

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
 * CONTRACT (MNE-001-1433): the approval of a VAT draft of a month, its
 * determination or the close of its proportion, asks again what the proposal
 * asked: whether an earlier one of the same month stands. Its reversal may have
 * been reversed since, and the two would settle the month twice.
 */
export async function refuseMonthInLedger(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  draft: { id: string; ai_model: string; payload: { reference?: string } }
): Promise<void> {
  const key = draft.ai_model === IVA_SETTLEMENT_PRODUCER ? 'fiscal.iva_settlement.already_posted'
    : draft.ai_model === IVA_PRORATION_CLOSE_PRODUCER ? 'fiscal.iva_proration_close.already_posted' : null;
  if (!key || !draft.payload.reference) return;
  const { rows } = await client.query<{ entry: string }>(
    `SELECT je.entry_number AS entry
       FROM ai_drafts d JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
      WHERE d.tenant_id = $1 AND d.entity_id = $2 AND d.ai_model = $3 AND d.payload->>'reference' = $4
        AND d.status = 'approved' AND d.id <> $5 AND ${entryStands('je')}
      ORDER BY d.created_at LIMIT 1`,
    [scope.tenantId, scope.entityId, draft.ai_model, draft.payload.reference, draft.id]
  );
  if (rows[0]) throw new ConflictError({ key, params: { entry: rows[0].entry, month: draft.payload.reference.slice(-7) } });
}

/**
 * What the IVA determinations, and the reversals of any (and of those), dated
 * in the range left on one account, debits and credits apart: the IVA workpaper takes it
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
    `WITH RECURSIVE own AS (
       SELECT id, reversed_by_entry_id, status, entry_date FROM journal_entries WHERE entity_id = $1 AND source_type = $4
       UNION ALL
       SELECT m.id, m.reversed_by_entry_id, m.status, m.entry_date
         FROM own JOIN journal_entries m ON m.id = own.reversed_by_entry_id AND m.entity_id = $1
     ) SELECT id FROM own WHERE status = 'posted' AND entry_date BETWEEN $2::date AND $3::date`,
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
