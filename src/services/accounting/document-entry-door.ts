import type pg from 'pg';
import { query } from '../../database/connection.js';
import { AccountingError } from '../../utils/errors.js';
import type { Queryable } from '../../utils/sequence.js';

// ============================================================
// MNE-001-952 (#1079) · A DOCUMENT'S ENTRY IS REVERSED BY ITS DOCUMENT.
//
// NIF B-1 (cited in migration 041): a posted fact is corrected by reversal,
// and the reversal of a document's entry is the document's. `entry reverse`,
// `entry void` and their two REST routes reversed the entry of an invoice, a
// bill, a receipt or a payment as if it were a manual one: the ledger went
// back, the document stayed `paid` or `completed`, the DIOT and the IVA paper
// kept counting it, and only the close noticed (`ap-subledger-delta`).
//
// The two unitary doors (reverseJournalEntry, voidJournalEntry) and the CLI
// leaves ask this map first and refuse by key, naming the document's own
// command. The engines reverse through the InTx cores (voidJournalEntryInTx,
// reverseWithinTransaction), which never ask it.
//
// The sources are the AR engine's (ENGINE_SOURCE_TYPES in ar-controls.ts)
// and the AP subledger's (the AP origins list in ap-controls.ts); a spec
// keeps the three lists together.
//
// MNE-001-1220: `credit_note` was left out while an issued note had no undo of
// its own. `credit-note void` is that undo: the mirror, the correction of a
// check whose cashing netted the note (`followNoteReversal`, MNE-001-612),
// the units it returned, and the note at `void`, which `ar reconcile` reads.
//
// MNE-001-1208: `invoice_cost` is the invoice's second entry, and its void
// reverses both; `credit_note_cost`, the cost of the units a note returned, is
// the note's. Either one reversed alone would leave the inventory account and
// the item subledger apart.
//
// MNE-001-1047: `iva_reclass` is NOT in the map, because it is two things. The
// one a PPD stamp posts (invoice-stamp-vat.ts) is its invoice's; the one of a
// purchase (iva-ppd-reclass.ts) is corrected by reversing it alone. The entry
// each one points to tells them apart: `refuseStampedVatReclass`.
// ============================================================

/** The command that corrects each document's entry, by `source_type`. */
export const DOCUMENT_ENTRY_COMMANDS: Readonly<Record<string, string>> = {
  invoice: 'invoice void',
  invoice_cost: 'invoice void',
  customer_payment: 'receipt reverse',
  receipt_application: 'receipt unapply',
  receipt_unapplication: 'receipt apply',
  receipt_reversal_iva: 'receipt reverse',
  bill: 'bill void',
  vendor_payment: 'payment reverse',
  vendor_application: 'payment unapply',
  vendor_unapplication: 'payment apply',
  vendor_credit_note: 'vendor-credit unapply',
  credit_note: 'credit-note void',
  credit_note_cost: 'credit-note void',
};

/** The document command that owns an entry of this source, or null when the entry may be reversed alone. */
export function documentCommandOf(sourceType: string | null | undefined): string | null {
  if (!sourceType) return null;
  return Object.hasOwn(DOCUMENT_ENTRY_COMMANDS, sourceType) ? DOCUMENT_ENTRY_COMMANDS[sourceType] : null;
}

function refusalNaming(command: string, entry: { entry_number: string; source_type: string | null }): AccountingError {
  return new AccountingError('DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR', {
    key: 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
    params: { entry: entry.entry_number, source: String(entry.source_type), command },
  });
}

/** The keyed refusal both doors throw; the CLI shows the same key before it asks or rehearses. */
export function documentEntryRefusal(entry: { entry_number: string; source_type: string | null }): AccountingError | null {
  const command = documentCommandOf(entry.source_type);
  return command ? refusalNaming(command, entry) : null;
}

/**
 * MNE-001-1047 · Refuses to undo alone the entry that moved an invoice's VAT to
 * pending when its CFDI was stamped PPD (MNE-001-501), naming `invoice void`,
 * which reverses it with the invoice. LIVA art. 1o.-B: that VAT is owed when it
 * is collected. Reversed alone it goes back to the charged account while the
 * CFDI still says PPD, and the collection then releases nothing: the VAT is
 * declared in no month.
 *
 * The reclass of a purchase, and one whose source entry is missing or of
 * another type, are undone as before. Both doors ask on their transaction's
 * client, under the lock of the entry; the terminal's preview, with a null one,
 * through the pool.
 */
export async function refuseStampedVatReclass(
  client: pg.PoolClient | null,
  scope: { tenantId: string; entityId: string },
  entry: { id: string; entry_number: string; source_type: string | null; reversed_by_entry_id: string | null }
): Promise<void> {
  // One already reversed is the core's to refuse.
  if (entry.source_type !== 'iva_reclass' || entry.reversed_by_entry_id) return;
  const db: Queryable = client ?? { query };
  const { rows } = await db.query(
    `SELECT 1
       FROM journal_entries reclass
       JOIN journal_entries source ON source.id = reclass.source_id AND source.entity_id = reclass.entity_id
       JOIN legal_entities le ON le.id = reclass.entity_id AND le.tenant_id = $3
      WHERE reclass.id = $1 AND reclass.entity_id = $2 AND source.source_type = 'invoice'`,
    [entry.id, scope.entityId, scope.tenantId]
  );
  if (rows.length > 0) throw refusalNaming('invoice void', entry);
}
