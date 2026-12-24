import Decimal from 'decimal.js';
import type { Hallazgo } from '../sat/diot/index.js';

// ============================================================
// MNE-001-1306 (#1534) · A SALE THAT NEVER SAID ITS REGIME
//
// LIVA art. 5o. fr. V inc. c credits the common VAT in the proportion of the
// acts taxed, 0 % included, over all of them, the exempt and the not subject
// (art. 4o.-A) too. An invoice line typed before migration 425 may carry no
// tax and not say which of the three it is; the paper counts it at 0 %, the
// answer that credits the most. So:
//
//   · in a month that prorates, the figure depends on the missing answer: the
//     paper stops and names the invoices, their lines and the command;
//   · in one that does not, it is a notice with what the credit would be if
//     those sales were exempt, because an exempt sale is what starts a
//     proportion.
//
// Nothing is guessed and no filed return is rewritten: once a person says the
// regime, the rebuilt paper differs from the return and the month's
// obligations name the difference (`amount_differs`, monthly-obligations.ts).
// ============================================================

/** One invoice's base counted at 0 % without its lines having said so, in the books' currency. */
export interface UnstatedSale {
  invoiceNumber: string;
  lines: readonly number[];
  base: Decimal;
}

export const UNSTATED_SALE_STOPS = 'IVA-WP-PRORATION-SALE-REGIME-UNSTATED';
export const UNSTATED_SALE_NOTICE = 'IVA-WP-ZERO-RATE-UNVERIFIED';

/** How many invoices the message names; it says how many it leaves out. */
const NAMED = 20;

/** One entry per invoice, less what its credit notes and undone collections took; an invoice that nets zero is out. */
export function netUnstated(all: readonly UnstatedSale[]): UnstatedSale[] {
  const byInvoice = new Map<string, UnstatedSale>();
  for (const u of all) {
    byInvoice.set(u.invoiceNumber, { ...u, base: u.base.plus(byInvoice.get(u.invoiceNumber)?.base ?? 0) });
  }
  return [...byInvoice.values()].filter((u) => !u.base.isZero());
}

/** `credited`: the VAT credited with those sales at 0 %, and if they were exempt or not subject. */
export function unstatedSaleFinding(
  unstated: readonly UnstatedSale[], prorates: boolean, credited?: { now: string; ifExempt: string }
): Hallazgo | null {
  if (unstated.length === 0) return null;
  const cents = (amount: Decimal.Value): string => new Decimal(amount).toFixed(2);
  const changes = credited !== undefined && cents(credited.now) !== cents(credited.ifExempt);
  return {
    codigo: prorates ? UNSTATED_SALE_STOPS : UNSTATED_SALE_NOTICE,
    severidad: prorates ? 'bloqueante' : 'aviso',
    mensaje: {
      key: 'filing.workpaper.iva.finding_sale_regime_unstated',
      params: {
        base: cents(unstated.reduce((s, u) => s.plus(u.base), new Decimal(0))),
        invoices: unstated.slice(0, NAMED).map((u) => `${u.invoiceNumber} (${u.lines.join(', ')})`).join('; '),
        more: Math.max(unstated.length - NAMED, 0),
        effect: prorates ? 'stops' : 'notice',
        changes: changes ? 'yes' : 'no',
        now: cents(credited?.now ?? 0),
        ifExempt: cents(credited?.ifExempt ?? 0),
      },
    },
  };
}
