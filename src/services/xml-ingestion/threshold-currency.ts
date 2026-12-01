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
// An MXN threshold keeps comparing the figure the CFDI states, in any
// currency, as it always did: a Mexican entity's answers do not move here.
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
 * read and one or two rate reads, and only when the currencies differ and the
 * threshold is not in MXN.
 */
export async function thresholdInDocumentCurrency(
  ctx: { tenantId: string; entityId: string },
  threshold: { amount: number; currency: string },
  document: { currency: string; date: string }
): Promise<DocumentThreshold> {
  if (threshold.currency === 'MXN' || threshold.currency === document.currency) {
    return { amount: threshold.amount, rate: null };
  }
  try {
    const r = await tipoParaConversion(ctx.tenantId, ctx.entityId, document.date, {
      de: threshold.currency,
      a: document.currency,
    });
    return {
      amount: new Decimal(threshold.amount).times(r.tasa).toDecimalPlaces(2).toNumber(),
      rate: { rate: r.tasa, source: r.fuente },
    };
  } catch (e) {
    if (NO_RATE.has((e as { code?: string }).code ?? '')) return { amount: 0, rate: null, missingRate: true };
    throw e;
  }
}
