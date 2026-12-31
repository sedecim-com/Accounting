import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { NotFoundError } from '../../utils/errors.js';
import { APPLIED_ON, UNDONE_ON } from '../sat/diot/hechos.js';
import { VENDOR_CREDIT_REFUND_SOURCE } from '../ap/vendor-credit-balance.js';
import type { AccountRole } from '../xml-ingestion/cfdi-taxonomy.js';

// ============================================================
// ONE VENDOR PAYMENT, AS IT WAS POSTED (MNE-001-744, #1408)
//
// What `payment show` prints. One statement for the payment and none per
// application. The day of an application is the DIOT's own definition
// (`APPLIED_ON`, MNE-001-679), so a row written before migration 344 reads its
// payment's date here as it does there.
//
// THE WITHHOLDINGS ARE THE BILL'S. The ledger credits what the entity withheld
// with the bill's entry, whole, and never with a payment, so no row says how
// much of it one payment carries. They are shown per bill as that entry
// credits them, and never prorated. What the payment itself posted is the VAT
// it parked until its remittance (`withheld_vat_parked`, MNE-001-909), and
// that one goes on its application.
// ============================================================

const WITHHOLDING_ROLES = ['isr_retenido_por_pagar', 'iva_retenido_por_pagar'] satisfies AccountRole[];

export interface VendorPaymentApplication {
  bill_number: string;
  /** The day the cash was applied; for a row written before migration 344, the payment's date. */
  applied_on: string;
  amount_applied: string;
  discount_amount: string;
  /** In the functional currency; null when its row stored none (before migration 410, or no account for the role). */
  vat_withheld_parked: string | null;
  live: boolean;
  unapplied_on: string | null;
  unapply_reason: string | null;
}

/** One credit of a bill's posted entry on a withholding account, in the functional currency. */
export interface BillWithholding {
  bill_number: string;
  account_code: string;
  account_name: string;
  amount: string;
  currency_code: string;
}

export interface VendorPaymentDetail {
  id: string;
  payment_number: string;
  vendor_name: string | null;
  status: string;
  payment_date: string;
  payment_amount: string;
  currency_code: string;
  payment_method: string;
  reference_number: string | null;
  check_number: string | null;
  bank_account: string | null;
  /** When the bank cashed the check, and its bank transaction; null before that. */
  check_cleared_date: string | null;
  check_cleared_tx_id: string | null;
  journal_entry_number: string | null;
  reversed_on: string | null;
  /** Live and undone, in the order of their days. */
  applications: VendorPaymentApplication[];
  withholdings: BillWithholding[];
  /**
   * The money the vendor gave back of a balance its credit note left (`vendor-credit refund record`, MNE-001-1251),
   * the undone refunds too: `reversed_on` is the day of the mirror. Empty on a payment.
   */
  refunds: { entry_number: string; date: string; amount: string; reversed_on: string | null }[];
  /**
   * Bills whose CFDI withheld tax and whose entry credits no account that has a
   * withholding role today (`account role sync` moves the role, not the past).
   */
  withholdings_not_located: string[];
}

type Row = Omit<VendorPaymentDetail, 'withholdings_not_located' | 'applications'> & {
  applications: (VendorPaymentApplication & { cfdi_withheld: boolean })[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const money = (value: string): string => new Decimal(value).toFixed(2);

/** The payment by number or id, within the entity; another entity's is not found. */
export async function getVendorPayment(entityId: string, ref: string): Promise<VendorPaymentDetail> {
  const wanted = ref.trim();
  if (!wanted) throw new NotFoundError('Vendor payment');
  const { rows } = await query<Row>(
    `SELECT vp.id, vp.payment_number, v.company_name AS vendor_name, vp.status,
            to_char(vp.payment_date, 'YYYY-MM-DD') AS payment_date, vp.payment_amount::text, vp.currency_code,
            vp.payment_method, vp.reference_number, vp.check_number, ba.account_name AS bank_account,
            to_char(vp.check_cleared_date, 'YYYY-MM-DD') AS check_cleared_date, vp.check_cleared_tx_id,
            je.entry_number AS journal_entry_number, to_char(vp.reversed_at, 'YYYY-MM-DD') AS reversed_on,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'bill_number', b.bill_number,
                       'applied_on', to_char(${APPLIED_ON}, 'YYYY-MM-DD'),
                       'amount_applied', pa.amount_applied::text,
                       'discount_amount', COALESCE(pa.discount_amount, 0)::text,
                       'vat_withheld_parked', pa.withheld_vat_parked::text,
                       'live', pa.unapplied_at IS NULL,
                       'unapplied_on', to_char(${UNDONE_ON}, 'YYYY-MM-DD'),
                       'unapply_reason', pa.unapply_reason,
                       'cfdi_withheld', EXISTS (
                         SELECT 1 FROM xml_documents x
                          WHERE lower(x.cfdi_uuid) = lower(b.cfdi_uuid) AND x.entity_id = b.entity_id
                            AND COALESCE(x.total_isr_retenido, 0) + COALESCE(x.total_iva_retenido, 0) > 0)
                     ) ORDER BY ${APPLIED_ON}, pa.created_at, pa.id)
                FROM payment_applications pa
                JOIN bills b ON b.id = pa.bill_id AND b.entity_id = vp.entity_id
               WHERE pa.payment_id = vp.id), '[]') AS applications,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'bill_number', b.bill_number, 'account_code', a.code, 'account_name', a.name,
                       'amount', l.credit_amount::text, 'currency_code', le.functional_currency
                     ) ORDER BY b.bill_number COLLATE "C", l.line_number)
                FROM bills b
                JOIN journal_entries e ON e.id = b.journal_entry_id AND e.entity_id = b.entity_id
                                      AND e.status = 'posted' AND e.reversed_by_entry_id IS NULL
                JOIN journal_entry_lines l ON l.journal_entry_id = e.id AND l.credit_amount > 0
                JOIN accounts a ON a.id = l.account_id AND a.entity_id = b.entity_id
               WHERE b.entity_id = vp.entity_id
                 AND b.id IN (SELECT pa.bill_id FROM payment_applications pa WHERE pa.payment_id = vp.id)
                 AND EXISTS (SELECT 1 FROM account_roles ar
                              WHERE ar.entity_id = b.entity_id AND ar.account_id = l.account_id
                                AND ar.role IN (${WITHHOLDING_ROLES.map((r) => `'${r}'`).join(', ')}))), '[]') AS withholdings,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'entry_number', e.entry_number, 'date', to_char(e.entry_date, 'YYYY-MM-DD'),
                       'amount', e.total_debits::text, 'reversed_on', to_char(m.entry_date, 'YYYY-MM-DD')
                     ) ORDER BY e.entry_date, e.entry_number COLLATE "C")
                FROM journal_entries e
                LEFT JOIN journal_entries m ON m.id = e.reversed_by_entry_id AND m.status = 'posted'
               WHERE e.entity_id = vp.entity_id AND e.source_type = '${VENDOR_CREDIT_REFUND_SOURCE}'
                 AND e.source_id = vp.id AND e.status = 'posted'), '[]') AS refunds
       FROM vendor_payments vp
       JOIN legal_entities le ON le.id = vp.entity_id
       LEFT JOIN vendors v ON v.id = vp.vendor_id AND v.entity_id = vp.entity_id
       LEFT JOIN bank_accounts ba ON ba.id = vp.bank_account_id AND ba.entity_id = vp.entity_id
       LEFT JOIN journal_entries je ON je.id = vp.journal_entry_id AND je.entity_id = vp.entity_id
      WHERE vp.entity_id = $1 AND vp.${UUID_RE.test(wanted) ? 'id' : 'payment_number'} = $2`,
    [entityId, wanted]
  );
  if (rows.length === 0) throw new NotFoundError('Vendor payment', wanted);
  const { applications, withholdings, refunds, ...payment } = rows[0];
  const located = new Set(withholdings.map((w) => w.bill_number));
  const missing = applications.filter((a) => a.cfdi_withheld && !located.has(a.bill_number)).map((a) => a.bill_number);
  return {
    ...payment,
    payment_amount: money(payment.payment_amount),
    applications: applications.map(({ cfdi_withheld: _, ...a }) => ({
      ...a,
      amount_applied: money(a.amount_applied),
      discount_amount: money(a.discount_amount),
      vat_withheld_parked: a.vat_withheld_parked === null ? null : money(a.vat_withheld_parked),
    })),
    withholdings: withholdings.map((w) => ({ ...w, amount: money(w.amount) })),
    refunds: refunds.map((r) => ({ ...r, amount: money(r.amount) })),
    withholdings_not_located: [...new Set(missing)],
  };
}
