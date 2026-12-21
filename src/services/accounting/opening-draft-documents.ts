import type pg from 'pg';
import { ConflictError } from '../../utils/errors.js';
import { keyed, writeOpeningInvoices, type OpeningInvoicesPlan } from '../ar/opening-invoices.js';
import { writeOpeningBills, type OpeningBillsPlan } from '../ap/opening-bills.js';
import type { OpeningFinding } from './opening-balance.js';
import { sealYearOfOpening } from './opening-prior-year.js';

// ============================================================
// THE DOCUMENTS OF A DRAFT OPENING WAIT FOR `entry post` (decision review #1510)
//
// When the load-mode key of the opening asks for a draft, the load leaves one,
// and an invoice or a bill hanging from a draft would be collectable, or
// payable, before its balance is in the ledger. So the load writes none:
// it plans them exactly as a posted load does (the same refusals stop it),
// keeps the plan on the draft (`journal_entries.opening_documents`,
// migration 384), and `postJournalEntry` writes them in the transaction that
// posts the draft. Before this, posting the draft wrote nothing, and the IVA
// the opening parks as not yet collected (LIVA art. 1o.-B) or not yet paid
// (art. 5o. fr. III) had no document whose collection or payment releases it.
//
// The plan is what the load validated, not a new reading of the file: the
// writers' own guards (a takeover only of an untouched invoice or bill of a
// reversed opening, the unique number of an invoice) refuse anything that
// changed since, and the post then rolls back whole, the draft still a draft.
// ============================================================

/** What a draft opening keeps for `entry post`: the documents its load planned, without its findings. */
export interface DraftOpeningDocuments {
  ar: Omit<OpeningInvoicesPlan, 'findings'>;
  ap: Omit<OpeningBillsPlan, 'findings'>;
}

const withoutFindings = <P extends { findings: OpeningFinding[] }>(plan: P): Omit<P, 'findings'> => {
  const { findings: _findings, ...rest } = plan;
  return rest;
};

/** true when no list of the plan holds anything: no document to write and none to void. */
const isEmpty = (plan: object): boolean =>
  Object.values(plan).every((v) => !Array.isArray(v) || v.length === 0);

/**
 * The plan as the load writes it now in draft mode: every list emptied but
 * its findings, so the load's writers write nothing. Generic over the list
 * names, so a list a plan gains later is deferred with the rest.
 */
export function nothingWrittenAtLoad<P extends { findings: OpeningFinding[] }>(plan: P): P {
  return Object.fromEntries(
    Object.entries(plan).map(([k, v]) => [k, k === 'findings' || !Array.isArray(v) ? v : []])
  ) as P;
}

/** The notice of a draft load: how many documents of each side `entry post` will write. */
export function documentsOnPostNotices(
  ar: Pick<OpeningInvoicesPlan, 'drafts'>,
  ap: Pick<OpeningBillsPlan, 'drafts'>
): OpeningFinding[] {
  return [
    ...(ar.drafts.length === 0
      ? []
      : [keyed('APE-CXC-BORRADOR', 'aviso', ar.drafts[0].accountCode, 'migration.opening.receivables_on_post', {
          count: ar.drafts.length,
        })]),
    ...(ap.drafts.length === 0
      ? []
      : [keyed('APE-CXP-BORRADOR', 'aviso', ap.drafts[0].accountCode, 'migration.opening.payables_on_post', {
          count: ap.drafts.length,
        })]),
  ];
}

/**
 * Keeps the plan on the draft the load just created, in the load's
 * transaction. Writes nothing when there is no document. Guarded: only a
 * draft opening of this entity takes it.
 */
export async function keepDraftOpeningDocuments(
  client: pg.PoolClient,
  entityId: string,
  entryId: string,
  plans: { ar: OpeningInvoicesPlan; ap: OpeningBillsPlan }
): Promise<void> {
  const kept: DraftOpeningDocuments = { ar: withoutFindings(plans.ar), ap: withoutFindings(plans.ap) };
  if (isEmpty(kept.ar) && isEmpty(kept.ap)) return;
  const r = await client.query(
    `UPDATE journal_entries SET opening_documents = $3::jsonb
      WHERE id = $1 AND entity_id = $2 AND status = 'draft' AND source_type = 'opening_balance'`,
    [entryId, entityId, JSON.stringify(kept)]
  );
  if (r.rowCount !== 1) {
    throw new ConflictError({ key: 'migration.opening.draft_documents_not_kept' });
  }
}

/**
 * Called by `postJournalEntry` inside the transaction that posts a draft:
 * when it is an opening that kept documents, writes its invoices and bills,
 * hanging from it, as a load that posts writes them. Any other
 * entry, or an opening with nothing kept, returns 0 having read at most its
 * own row. An opening dated on its year's last day also seals that year
 * here, as a load that posts does (MNE-001-1216).
 */
export async function writeDraftOpeningDocuments(
  client: pg.PoolClient,
  entry: { id: string; entity_id: string; source_type?: string | null },
  userId: string
): Promise<number> {
  if (entry.source_type !== 'opening_balance') return 0;
  await sealYearOfOpening(client, entry.entity_id, entry.id, userId);
  const r = await client.query<{ opening_documents: DraftOpeningDocuments | null }>(
    `SELECT opening_documents FROM journal_entries WHERE id = $1 AND entity_id = $2`,
    [entry.id, entry.entity_id]
  );
  const kept = r.rows[0]?.opening_documents ?? null;
  if (kept === null) return 0;
  const invoices = await writeOpeningInvoices(client, entry.entity_id, userId, entry.id, kept.ar);
  const bills = await writeOpeningBills(client, entry.entity_id, userId, entry.id, kept.ap);
  return invoices + bills;
}
