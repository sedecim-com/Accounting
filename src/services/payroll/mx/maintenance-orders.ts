import Decimal from 'decimal.js';
import { ValidationError } from '../../../utils/errors.js';
import type { DeductionLine } from '../common/paycheck-service.js';

// ============================================================
// MX · THE MAINTENANCE ORDER ON THE PAYCHECK (MNE-001-307, #1330)
//
// A Mexican wage can be garnished for one thing only: a maintenance order
// (pension alimenticia) decreed by a competent authority, LFT art. 112, which
// also frees the employer from any other garnishment order; art. 110 fr. V
// admits the discount. The texts, quoted with their source, are in
// src/ai/docs/payroll.md. So `garnishment record` files `pension_alimenticia`
// for a Mexican worker and no other type (garnishment-service.ts).
//
// THE LAW SETS NO CEILING ON IT, so this file reads none. Art. 110 caps
// fractions I, II, IV and VII and states no cap in fraction V, and art. 97
// fr. I lets the order reach even the minimum wage. The ceiling is the
// judge's figure. The caps of the other fractions and the order among
// discounts are MNE-001-940's, in a dated table; a row there for this order
// would be a figure the law does not state.
//
// THE BASE IS THE ORDER'S, written by the judge and filed per order with no
// default (garnishment-service.ts `resolveAmount`): exactly one of
//   · `fixed`: the amount per pay period, withheld in the regular run only, so
//     a bonus run in the same period does not take it a second time;
//   · `percent_gross`: a percentage of the paycheck's perceptions, all of them
//     but the wages a disability leave discounts (006): LFT art. 42 fr. II
//     suspends them, so the worker did not earn them (MNE-001-1273);
//   · `percent_disposable`: a percentage of the perceptions less the taxes
//     withheld by law (the ISR after the subsidy and the worker's IMSS quota,
//     the paycheck's `employeeTaxes`). The INFONAVIT credit is not one: the
//     paycheck keeps it apart from the taxes on purpose (paycheck-service.ts).
//
// It is withheld after the taxes and before the net, and declared on the
// payroll CFDI as TipoDeduccion 007 (SAT catalogue c_TipoDeduccion, version
// 4.0, read 2026-12-18; quoted in payroll.md). The amount goes to
// `paychecks.garnishments` and `post_tax_deductions`, which the run's entry
// credits to the `garnishment_payable` bucket (2165 in the Mexican seed).
//
// MORE THAN THE PAYCHECK HAS IS REFUSED, NOT TRIMMED. Withholding less than the
// judge ordered is a reduction no court made, and withholding more is money
// that is not there; the paycheck stops and names the order. Which discount
// yields to which is MNE-001-940's.
// ============================================================

/** The type `garnishments` stores for the Mexican order. Persisted: never rename it. */
export const MAINTENANCE_ORDER_TYPE = 'pension_alimenticia';
/** CONTRACT: c_TipoDeduccion 007, the catalogue's maintenance-order key, on the payroll CFDI (catalog-info.yaml). */
export const MAINTENANCE_DEDUCTION_SAT_KEY = '007';
/** The node's concept is the catalogue's own description, as for 001, 002 and 010. A SAT artifact: never translate it. */
const MAINTENANCE_CONCEPT = 'Pensión alimenticia';
/** The paycheck's `calculation_details` key with each order, its base and what it took. */
export const MAINTENANCE_ORDERS_DETAIL = 'maintenance_orders';

export interface MaintenanceOrder {
  id: string;
  amount_type: string;
  amount_value: string;
  case_number: string | null;
}

export interface MaintenanceWithholding {
  order_id: string;
  case_number: string | null;
  amount_type: string;
  amount_value: string;
  /** What the percentage was applied to; null for a fixed amount. */
  base: string | null;
  amount: string;
}

/**
 * The worker's live orders, in the sequence they were ranked when filed, as a
 * column of the paycheck's own read of `employees`: a read of their own would
 * cost every Mexican paycheck four more round trips, orders or not, and the
 * run's statement counts are pinned (mne-001-633, mne-001-739).
 */
export const LIVE_MAINTENANCE_ORDERS_COLUMN = `(SELECT COALESCE(json_agg(json_build_object(
              'id', g.id, 'amount_type', g.amount_type, 'amount_value', g.amount_value::text, 'case_number', g.case_number
            ) ORDER BY g.priority, g.start_date, g.id), '[]'::json)
       FROM garnishments g
      WHERE g.employee_id = employees.id AND g.tenant_id = employees.tenant_id
        AND g.is_active = true AND g.garnishment_type = '${MAINTENANCE_ORDER_TYPE}') AS maintenance_orders`;

/**
 * What each order takes from one paycheck, and its deduction lines.
 *
 * `available` is what the paycheck would pay before the orders: the net with
 * every other deduction already off. Past it the paycheck is refused.
 */
export function withholdMaintenance(
  orders: readonly MaintenanceOrder[],
  p: {
    employee: string;
    runType: string;
    gross: Decimal.Value;
    taxesWithheld: Decimal.Value;
    available: Decimal.Value;
  }
): { total: Decimal; perOrder: MaintenanceWithholding[]; lines: DeductionLine[] } {
  const gross = new Decimal(p.gross);
  const disposable = gross.minus(p.taxesWithheld);
  const perOrder: MaintenanceWithholding[] = [];
  for (const o of orders) {
    const base =
      o.amount_type === 'percent_gross' ? gross
        : o.amount_type === 'percent_disposable' ? disposable
          : o.amount_type === 'fixed' ? null
            : undefined;
    if (base === undefined) {
      throw new ValidationError(`Maintenance order ${o.id} has amount_type "${o.amount_type}", which no basis computes.`);
    }
    if (base === null && p.runType !== 'regular') continue;
    const amount = base === null
      ? new Decimal(o.amount_value)
      : Decimal.max(0, base).times(o.amount_value).dividedBy(100);
    perOrder.push({
      order_id: o.id,
      case_number: o.case_number,
      amount_type: o.amount_type,
      amount_value: new Decimal(o.amount_value).toFixed(4),
      base: base === null ? null : base.toFixed(2),
      amount: amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    });
  }
  const total = Decimal.sum(0, ...perOrder.map((o) => o.amount));
  if (total.greaterThan(p.available)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.payroll.maintenance_above_net',
      params: {
        employee: p.employee,
        earned: gross.greaterThan(0) ? 'yes' : 'no',
        withheld: total.toFixed(2),
        available: new Decimal(p.available).toFixed(2),
        orders: perOrder.map((o) => (o.case_number ? `${o.order_id} (${o.case_number})` : o.order_id)).join(', '),
      },
    });
  }
  const lines: DeductionLine[] = perOrder
    .filter((o) => new Decimal(o.amount).greaterThan(0))
    .map((o) => ({
      deduction_type: MAINTENANCE_ORDER_TYPE,
      is_pre_tax: false,
      amount: Number(o.amount),
      garnishment_id: o.order_id,
      cfdi_clave_sat: MAINTENANCE_DEDUCTION_SAT_KEY,
      description: MAINTENANCE_CONCEPT,
    }));
  return { total, perOrder, lines };
}
