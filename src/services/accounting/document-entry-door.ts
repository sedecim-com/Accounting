import { AccountingError } from '../../utils/errors.js';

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
// NOTE: `credit_note` is left out on purpose. An issued credit note has no
// undo of its own (`credit-note` creates, issues and applies), and
// `entry reverse` of its entry is the door MNE-001-612 built on: with the
// mirror it posts the correction of a check whose cashing netted the note
// (`followNoteReversal`). Refusing it would leave a cancelled note with no
// correction at all.
//
// MNE-001-1208: `invoice_cost` is the invoice's second entry, and its void
// reverses both. `credit_note_cost` is the cost of the units a note returned:
// the note's entry reverses it, so its refusal names that entry, not a
// document's command. Either one reversed alone would leave the inventory
// account and the item subledger apart.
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
  credit_note_cost: 'entry reverse',
};

/** The document command that owns an entry of this source, or null when the entry may be reversed alone. */
export function documentCommandOf(sourceType: string | null | undefined): string | null {
  if (!sourceType) return null;
  return Object.hasOwn(DOCUMENT_ENTRY_COMMANDS, sourceType) ? DOCUMENT_ENTRY_COMMANDS[sourceType] : null;
}

/** The keyed refusal both doors throw; the CLI shows the same key before it asks or rehearses. */
export function documentEntryRefusal(entry: { entry_number: string; source_type: string | null }): AccountingError | null {
  const command = documentCommandOf(entry.source_type);
  if (!command) return null;
  return new AccountingError('DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR', {
    key: entry.source_type === 'credit_note_cost'
      ? 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR.credit_note_cost'
      : 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
    params: { entry: entry.entry_number, source: String(entry.source_type), command },
  });
}
