import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { NotFoundError, ValidationError } from '../../../utils/errors.js';
import type { Queryable } from '../../../utils/sequence.js';
import { assertSatTaxpayer } from '../../jurisdiction/jurisdiction.js';
import { factorOfSaleLine } from '../../fiscal/vat-regime.js';
import { methodToStamp } from '../../ar/invoice-stamp.js';
import type { MetodoPago } from '../../accounting/iva-cash-basis.js';
import { buildValidatedIncomeCfdi, type IncomeCfdiInput } from './income-cfdi.js';

// ============================================================
// Reads what the CFDI needs and hands it to the builder (#105 · MNE-001-295).
// Every read is bound to the entity: the invoice, its lines, the issuer and the
// customer all come through `entity_id`, so an id from a sibling company finds
// nothing (TEN-10). A caller that holds the invoice's row in a transaction
// hands its client, so the reads ride on that connection (MNE-001-763).
// ============================================================

interface InvoiceRow {
  invoice_number: string;
  currency_code: string;
  entry_rate: string | null;
  cfdi_metodo_pago: MetodoPago | null;
  amount_due: string;
  subtotal: string;
  total_amount: string;
  e_rfc: string | null;
  e_name: string;
  e_regime: string | null;
  e_postal: string | null;
  e_id_type: string;
  e_country: string;
  c_rfc: string | null;
  c_id_type: string | null;
  c_name: string | null;
  c_regime: string | null;
  c_postal: string | null;
  c_uso: string | null;
}

/** To define: the c_FormaPago of every PPD (Anexo 20, guide of the CFDI 4.0, FormaPago). */
const TO_DEFINE = '99';

/** The c_FormaPago of the receipts whose method says it; `other`, `stripe`, `paypal` and a transferred credit do not. */
const FORM_OF_RECEIPT: Readonly<Record<string, string>> = {
  cash: '01', check: '02', spei: '03', wire: '03', ach: '03', credit_card: '04', debit_card: '28',
};

/**
 * The form a PUE states. RMF 2026 rule 2.7.1.39 asks it to be the one the
 * payment is received with, never 99, and the guide of the Anexo 20 takes the
 * one of the largest amount when there are several. The receipts say it, so a
 * PUE is stamped once it is collected; before that nothing recorded says it.
 */
async function formReceived(db: Queryable, invoiceId: string, entityId: string, r: InvoiceRow): Promise<string> {
  const { rows } = await db.query<{ method: string }>(
    `SELECT cp.payment_method AS method
       FROM payment_allocations pa
       JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $2 AND cp.status = 'completed'
      WHERE pa.invoice_id = $1 AND pa.unapplied_at IS NULL
      GROUP BY cp.payment_method
      ORDER BY SUM(pa.amount_applied) DESC, cp.payment_method`,
    [invoiceId, entityId]
  );
  const due = new Decimal(r.amount_due);
  if (due.greaterThan(0) || rows.length === 0) {
    throw new ValidationError({
      key: 'ar.invoice.cfdi.pue_not_collected', params: { number: r.invoice_number, due: due.toFixed(2), currency: r.currency_code },
    });
  }
  const form = FORM_OF_RECEIPT[rows[0].method];
  if (!form) {
    throw new ValidationError({
      key: 'ar.invoice.cfdi.pue_form_unknown', params: { number: r.invoice_number, method: rows[0].method },
    });
  }
  return form;
}

export async function loadIncomeCfdiInput(
  invoiceId: string,
  entityId: string,
  at: Date = new Date(),
  db: Queryable = { query }
): Promise<IncomeCfdiInput> {
  const { rows } = await db.query<InvoiceRow>(
    // The rate is the one its own entry was posted at, not the row's: an invoice issued before MNE-001-081 kept the
    // 1.0 of its capture there. TipoCambio is pesos per unit (Anexo 20), so an entry in other books says none.
    `SELECT i.invoice_number, i.currency_code, i.cfdi_metodo_pago, i.amount_due::text, i.subtotal::text, i.total_amount::text,
            (SELECT MAX(l.exchange_rate) FROM journal_entry_lines l
              WHERE l.journal_entry_id = i.journal_entry_id AND l.currency_code = i.currency_code
                AND e.functional_currency = 'MXN')::text AS entry_rate,
            e.tax_id AS e_rfc, e.name AS e_name, e.tax_regime AS e_regime, e.tax_postal_code AS e_postal,
            e.tax_id_type AS e_id_type, e.incorporation_country AS e_country,
            c.tax_id AS c_rfc, c.tax_id_type AS c_id_type,
            COALESCE(NULLIF(c.company_name, ''), NULLIF(TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')), '')) AS c_name,
            c.tax_regime AS c_regime, c.tax_postal_code AS c_postal, c.uso_cfdi AS c_uso
       FROM invoices i
       JOIN legal_entities e ON e.id = i.entity_id
       JOIN customers c ON c.id = i.customer_id AND c.entity_id = i.entity_id
      WHERE i.id = $1 AND i.entity_id = $2`,
    [invoiceId, entityId]
  );
  const r = rows[0];
  if (!r) throw new NotFoundError('Invoice', invoiceId);
  assertSatTaxpayer({ name: r.e_name, incorporation_country: r.e_country, tax_id_type: r.e_id_type }, 'cfdi');
  if (r.c_id_type !== null && r.c_id_type !== 'rfc') {
    throw new ValidationError('A CFDI for a customer without an RFC (foreign receiver) is not supported yet');
  }

  if (r.currency_code !== 'MXN' && r.entry_rate === null) {
    throw new ValidationError({
      key: 'ar.invoice.cfdi.no_rate', params: { number: r.invoice_number, currency: r.currency_code },
    });
  }

  const paymentMethod = methodToStamp(r);
  const paymentForm = paymentMethod === 'PPD' ? TO_DEFINE : await formReceived(db, invoiceId, entityId, r);

  const lines = await db.query<{
    line_number: number; description: string | null; quantity: string; unit_price: string;
    tipo_factor: string | null; tax_code: string | null; tax_rate: string | null; cfdi_product_code: string | null; cfdi_unit_code: string | null;
  }>(
    `SELECT il.line_number, il.description, il.quantity::text, il.unit_price::text, il.tipo_factor, il.tax_code,
            il.tax_rate::text, il.cfdi_product_code, il.cfdi_unit_code
       FROM invoice_lines il
      WHERE il.invoice_id = $1
      ORDER BY il.line_number`,
    [invoiceId]
  );

  return {
    issuedAt: at,
    invoice: {
      invoiceNumber: r.invoice_number,
      currencyCode: r.currency_code,
      exchangeRate: r.currency_code === 'MXN' ? null : r.entry_rate,
      paymentMethod,
      paymentForm,
      subtotal: r.subtotal,
      totalAmount: r.total_amount,
    },
    issuer: { rfc: r.e_rfc, name: r.e_name, taxRegime: r.e_regime, postalCode: r.e_postal },
    receiver: { rfc: r.c_rfc, name: r.c_name, taxRegime: r.c_regime, postalCode: r.c_postal, cfdiUse: r.c_uso },
    lines: lines.rows.map((l) => ({
      lineNumber: l.line_number,
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unit_price,
      // The regime the line states; one written before the column that typed a rate, 0 included, keeps it.
      factor: factorOfSaleLine(l) ?? (l.tax_rate === null ? null : 'tasa'),
      taxRate: l.tax_rate,
      productCode: l.cfdi_product_code,
      unitCode: l.cfdi_unit_code,
    })),
  };
}

/** The unsealed, XSD-valid CFDI 4.0 ingreso for an invoice of the entity, and the payment method it states. */
export async function buildInvoiceCfdi(
  invoiceId: string,
  entityId: string,
  at?: Date,
  db?: Queryable
): Promise<{ xml: string; paymentMethod: MetodoPago }> {
  const input = await loadIncomeCfdiInput(invoiceId, entityId, at, db);
  return { xml: buildValidatedIncomeCfdi(input), paymentMethod: input.invoice.paymentMethod };
}
