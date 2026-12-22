import Decimal from 'decimal.js';
import { ValidationError, type KeyedText } from '../../../utils/errors.js';

// ============================================================
// MX · A NET BELOW ZERO IS REFUSED, NAMING THE DEDUCTIONS (MNE-001-1221, #1330)
//
// A paycheck pays money or pays nothing. A negative net would reach the run's
// entry and the total of the payroll CFDI, from a deduction nobody checked
// against the wages. The paycheck stops here, and with it the whole run, which
// is one transaction, whatever took the net there: the ISR and the IMSS quota,
// the INFONAVIT credit, a typed line, or a negative perception with none.
//
// EVERY DEDUCTION IS NAMED, THE LARGEST FIRST, AND NONE IS TRIMMED OR BLAMED
// ALONE. Which discount yields to which, and the caps of LFT arts. 97 and 110,
// are MNE-001-940's; to say «this one does not fit» would already be an order.
//
// It is asked before the maintenance orders, which refuse on their own what
// does not fit in the rest (maintenance-orders.ts): a worker with an order and
// a loan above the wages is told about the loan, not about the order.
// ============================================================

/** One thing the paycheck takes from the worker; `type` is `isr`, `imss_employee`, `infonavit_credit` or a line's own code. */
export interface TakenFromPay {
  type: string;
  amount: Decimal.Value;
}

/** Refuses the paycheck when `income` less everything `taken` is below zero, to the cent `net_pay` stores. */
export function refuseNegativeNet(p: { employee: string; income: Decimal.Value; taken: readonly TakenFromPay[] }): void {
  const withheld = Decimal.sum(0, ...p.taken.map((t) => t.amount));
  const net = new Decimal(p.income).minus(withheld).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (!net.lessThan(0)) return;
  const named = p.taken
    .map((t) => ({ type: t.type, amount: new Decimal(t.amount) }))
    .filter((t) => t.amount.greaterThan(0))
    .sort((a, b) => b.amount.comparedTo(a.amount));
  throw new ValidationError(
    {
      key: 'error.VALIDATION_ERROR.payroll.negative_net',
      params: {
        employee: p.employee,
        income: new Decimal(p.income).toFixed(2),
        withheld: withheld.toFixed(2),
        net: net.toFixed(2),
        count: named.length,
      },
      lists: {
        deductions: {
          join: ', ',
          items: named.map((t): KeyedText => ({
            key: 'error.VALIDATION_ERROR.payroll.negative_net.item',
            params: { type: t.type, amount: t.amount.toFixed(2) },
          })),
        },
      },
    },
    'employee_inputs',
    { employee: p.employee, net: net.toFixed(2), deductions: named.map((t) => ({ type: t.type, amount: t.amount.toFixed(2) })) }
  );
}
