import Decimal from 'decimal.js';
import type { Hallazgo } from '../sat/diot/index.js';
import type { ProvisionalPaymentFiled } from './filed-returns.js';

// ============================================================
// THE PROVISIONAL PAYMENTS ALREADY MADE, FROM WHAT WAS FILED (#308 · MNE-001-912)
//
// LISR art. 14 fr. III credits against the month's payment the provisional
// payments of the same fiscal year made before it. The record
// of filed returns (provisionalPaymentsBefore) gives, for each earlier month
// of the year, its provisional ISR return in force. This module says what
// the paper subtracts from them. Pure arithmetic: no query.
//
//   · THE PAYMENT EACH RETURN DETERMINED, its amount payable: the payment is
//     cumulative from January, so each month's tax already holds the earlier
//     months' and subtracts the payments they determined. An amended return
//     states the whole month again (CFF art. 32), so the one in force gives
//     it. What is unpaid is still owed apart, with its surcharges (CFF art.
//     21); subtracting only the cash would make the month pay it twice. A
//     month whose returns record less paid than determined is named by a
//     warning, never dropped.
//   · A PERSON'S FIGURE WINS, with its reason, as the IVA's prior balance
//     does (MNE-001-386): both or neither, and the paper says what the record
//     would have given.
// ============================================================

/** Where the paper's provisional payments already made come from, amounts in two decimals but `value`. */
export interface PriorProvisionalPayments {
  origin: 'filed_returns' | 'override';
  reason: string | null;
  /** What the chain subtracts: four decimals, as every figure of the paper. */
  value: string;
  /** What the record gives, whichever wins. */
  proposed: string;
  /** Each earlier return in force the record gives, with the payment it determined. */
  returns: Array<{ acknowledgementNumber: string; period: string; amount: string }>;
  findings: Hallazgo[];
}

/** What the month subtracts as provisional payments already made, from the record or from a person. */
export function priorProvisionalFrom(
  filed: readonly ProvisionalPaymentFiled[],
  year: number,
  override: { value: string; reason: string } | null
): PriorProvisionalPayments {
  const returns = filed
    .filter((x) => new Decimal(x.amountPayable).greaterThan(0))
    .map((x) => ({ acknowledgementNumber: x.acknowledgementNumber, period: x.period, amount: x.amountPayable }));
  const proposed = returns.reduce((acc, x) => acc.plus(x.amount), new Decimal(0));
  if (override) {
    return {
      origin: 'override', reason: override.reason, value: new Decimal(override.value).toFixed(4),
      proposed: proposed.toFixed(2), returns,
      findings: [{
        codigo: 'ISR-WP-PRIOR-PROVISIONAL-OVERRIDE', severidad: 'aviso',
        mensaje: { key: 'filing.workpaper.isr.finding_prior_provisional_override', params: {
          year, value: new Decimal(override.value).toFixed(2), reason: override.reason, proposed: proposed.toFixed(2),
          returns: returns.map((x) => x.acknowledgementNumber).join(', ') || '—',
        } },
      }],
    };
  }
  const findings: Hallazgo[] = filed
    .filter((x) => new Decimal(x.amountPaid).lessThan(x.amountPayable))
    .map((x) => ({
      codigo: 'ISR-WP-PRIOR-PROVISIONAL-UNPAID', severidad: 'aviso',
      mensaje: { key: 'filing.workpaper.isr.finding_prior_provisional_unpaid', params: {
        acuse: x.acknowledgementNumber, period: x.period, payable: x.amountPayable, paid: x.amountPaid,
      } },
    }));
  return { origin: 'filed_returns', reason: null, value: proposed.toFixed(4), proposed: proposed.toFixed(2), returns, findings };
}
