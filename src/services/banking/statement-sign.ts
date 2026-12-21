import Decimal from 'decimal.js';

/**
 * A statement amount in the ledger's frame, debit positive: as it moves the
 * bank account's GL line (MNE-001-1177).
 *
 * An asset's statement already reads so: a deposit is positive and a DEBIT on
 * the bank's GL account. A credit card's is stored as the issuer prints it,
 * the debt positive (MNE-001-1154), and its GL account is a liability: a
 * purchase raises the debt, a CREDIT on the card. So a card amount is
 * negated, and every other account comes back as it is.
 *
 * The one rule for the sign of a statement. The reconciliation's balance
 * (`enMarcoDelMayor`), the matcher's direction (`matching.ts`) and the CLI's
 * match gates and group sums (`match-service.ts`) all read it here, so the
 * three cannot drift apart. It has no imports from the banking services on
 * purpose: `matching.ts` and `reconciliation-service.ts` sit on either side of
 * `match-service.ts`, and a helper in either would close an import cycle.
 */
export function inLedgerFrame(accountType: string | null | undefined, amount: Decimal.Value): Decimal {
  const d = new Decimal(amount);
  return accountType === 'credit-card' ? d.negated() : d;
}
