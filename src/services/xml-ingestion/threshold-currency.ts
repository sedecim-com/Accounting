import Decimal from 'decimal.js';
import { tipoParaConversion } from '../fx/rate-service.js';

// ============================================================
// A PANEL AMOUNT, IN THE CURRENCY OF THE CFDI IT IS COMPARED WITH
// (MNE-001-325, #123; docs/jurisdicciones.md §3.3)
//
// The capitalization threshold of the panel is read in the legal currency of
// the entity's fiscal jurisdiction: 2,500 USD for a United States entity. A
// CFDI states its figures in its own currency, usually MXN, and the
// classifier compares the subtotal with the threshold. So a USD threshold
// becomes MXN at the rate of the entity's own exchange-rate source for the
// CFDI's date, through `tipoParaConversion`, the one door every conversion
// uses: exact day, no other source, no carry-forward.
//
// Without that rate nobody can say on which side of the line the bill falls,
// and the line is the firm's criterion: the threshold becomes 0, so the
// classifier asks the person instead of deciding, and `missingRate` lets the
// caller say why.
//
// MNE-001-1058: an MXN threshold too. A Mexican entity that keeps its books
// in dollars meets a USD CFDI with its 20,000 MXN line in dollars, at the same
// rate; it no longer compares 1,500 dollars with 20,000 as if both were MXN.
// A CFDI in XXX states no currency, so there is nothing to convert it to.
// ============================================================

/** The converted threshold, and the rate it took when it took one. */
export interface DocumentThreshold {
  amount: number;
  rate: { rate: string; source: string } | null;
  /** Set when the threshold needed a rate and its source has none for the day. */
  missingRate?: true;
}

/** The two refusals of `tipoParaConversion` that mean «no rate to use», not a failure. */
const NO_RATE = new Set(['FX_SIN_TIPO_DE_LA_FUENTE', 'FX_POLITICA_DESCONOCIDA']);

/**
 * `threshold` in the currency of a document of `document.date`. One policy
 * read and one or two rate reads, and only when the currencies differ.
 */
export async function thresholdInDocumentCurrency(
  ctx: { tenantId: string; entityId: string },
  threshold: { amount: number; currency: string },
  document: { currency: string; date: string }
): Promise<DocumentThreshold> {
  return (await thresholdsInDocumentCurrency(ctx, [threshold], document))[0];
}

/**
 * Several panel amounts against one document (MNE-001-325 part 2b): the rate
 * of each foreign currency is read once, so the capitalization and prepaid
 * thresholds of a United States entity cost one conversion between them.
 */
export async function thresholdsInDocumentCurrency(
  ctx: { tenantId: string; entityId: string },
  thresholds: ReadonlyArray<{ amount: number; currency: string }>,
  document: { currency: string; date: string }
): Promise<DocumentThreshold[]> {
  const rates = new Map<string, Promise<{ rate: string; source: string } | null>>();
  const rateOf = (currency: string) => {
    let r = rates.get(currency);
    if (!r) {
      r = tipoParaConversion(ctx.tenantId, ctx.entityId, document.date, { de: currency, a: document.currency }).then(
        (t) => ({ rate: t.tasa, source: t.fuente }),
        (e: unknown) => {
          if (NO_RATE.has((e as { code?: string }).code ?? '')) return null;
          throw e;
        }
      );
      rates.set(currency, r);
    }
    return r;
  };
  return Promise.all(
    thresholds.map(async (threshold): Promise<DocumentThreshold> => {
      // Zero is zero in any currency: no rate to read, nothing to report missing.
      if (threshold.currency === document.currency || document.currency === 'XXX' || threshold.amount === 0) {
        return { amount: threshold.amount, rate: null };
      }
      const rate = await rateOf(threshold.currency);
      if (!rate) return { amount: 0, rate: null, missingRate: true };
      return { amount: new Decimal(threshold.amount).times(rate.rate).toDecimalPlaces(2).toNumber(), rate };
    })
  );
}
