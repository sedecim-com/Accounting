import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query } from '../../src/database/connection.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';
import { createInvoice, issueInvoice, updateDraftInvoice, type InvoiceLineInput } from '../../src/services/ar/invoice-service.js';
import { setSaleLineVat } from '../../src/services/ar/sale-line-vat.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordCustomerPayment, type EntradaPago } from '../../src/services/payments/payment-service.js';
import { textIn, ValidationError } from '../../src/utils/errors.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// ============================================================
// MNE-001-1380 (#1534) · A DRAFT OLDER THAN THE VAT OF ITS LINES IS ASKED FOR IT
//
// Measured on the parent: a draft whose line never said its VAT was issued with
// none, one at 15 % was posted with 150.00 of tax, and the cash collected above
// an old sale that never said its regime was stored as an advance at 0 %, the
// treatment that credits the most (LIVA art. 5o. fr. V inc. c), and stayed at
// 0 % after the sale was said to be exempt.
//
// Synthetic data only.
// ============================================================

let mx: Fixture;
let us: Fixture;
let srv: Servidor;
const customers = new Map<string, string>();

async function customerOf(f: Fixture, currency: string): Promise<void> {
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by) VALUES ($1, $2, $3, 'Cliente 1380', $4, $5)`,
    [id, f.entityId, `C-1380-${id.slice(0, 8)}`, currency, f.userId]
  );
  customers.set(f.entityId, id);
}

const lineOf = (f: Fixture, vat: Partial<InvoiceLineInput>): InvoiceLineInput =>
  ({ revenue_account_id: f.cuentas['4100'], unit_price: '1000.00', description: 'Servicio', ...vat });
const create = (f: Fixture, vats: Array<Partial<InvoiceLineInput>>, date = '2026-07-15') => createInvoice({
  entity_id: f.entityId, customer_id: customers.get(f.entityId)!, invoice_date: date, due_date: date,
  currency_code: f === mx ? 'MXN' : 'USD', cfdi_metodo_pago: f === mx ? 'PUE' : null, created_by: f.userId, lines: vats.map((v) => lineOf(f, v)),
});
/** Leaves a line as one written before migration 425. */
const older = (invoiceId: string, line: number, rate: string | null = null, tax = '0', code: string | null = null) => query(
  `UPDATE invoice_lines SET tipo_factor = NULL, tax_rate = $3, tax_amount = $4, tax_code = $5 WHERE invoice_id = $1 AND line_number = $2`,
  [invoiceId, line, rate, tax, code]
);
const issue = (f: Fixture, id: string, dryRun = false) => issueInvoice(id, f.userId, { entityId: f.entityId, dryRun });
const refusal = async (p: Promise<unknown>): Promise<ValidationError> => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
};
const stateOf = async (id: string) =>
  (await query<{ s: string }>(`SELECT concat_ws(' ', status, COALESCE(journal_entry_id::text, 'no entry')) AS s FROM invoices WHERE id = $1`, [id])).rows[0].s;

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-1380 books in pesos');
  await customerOf(mx, 'MXN');
  us = await crearInquilino('MNE-001-1380 books in dollars', { pais: 'US' });
  await customerOf(us, 'USD');
  srv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(mx));
}, 180_000);

afterAll(async () => {
  await srv?.cerrar();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('issuing a draft captured before each line said its VAT', () => {
  it('is refused, naming the lines and the command, and writes nothing; stated, it is issued', async () => {
    const draft = await create(mx, [{ tax_rate: '16' }, { vat_regime: '0' }, { vat_regime: 'exento' }]);
    await older(draft.id, 2);
    await older(draft.id, 3, '0');
    for (const dryRun of [true, false]) {
      const err = await refusal(issue(mx, draft.id, dryRun));
      expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.invoice.issue_line_vat');
      for (const lang of ['en', 'es'] as const) {
        const text = textIn(err.messageKey!, lang);
        expect(text).toContain(draft.invoice_number);
        expect(text).toContain('2, 3');
        expect(text).toContain(`mnemosine invoice edit ${draft.invoice_number} --line`);
        expect(text).toContain('vat=exento');
      }
    }
    expect(await stateOf(draft.id)).toBe('draft no entry');

    await updateDraftInvoice(draft.id, { entityId: mx.entityId, lines: ['16', '0', 'exento'].map((v) => lineOf(mx, { vat_regime: v })) }, mx.userId);
    expect((await issue(mx, draft.id)).entry).not.toBeNull();
  });

  it('at a rate that is not in force it is refused with the rate; at 16 %, or with the exempt code, it said it', async () => {
    const draft = await create(mx, [{ tax_rate: '16' }]);
    await older(draft.id, 1, '15', '150');
    const err = await refusal(issue(mx, draft.id));
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.invoice.issue_line_vat');
    expect(textIn(err.messageKey!, 'en')).toContain('1 (15 %)');
    expect(await stateOf(draft.id)).toBe('draft no entry');

    const said = await create(mx, [{ tax_rate: '16' }, { vat_regime: 'exento' }]);
    await older(said.id, 1, '16', '160');
    await older(said.id, 2, null, '0', 'exento');
    expect((await issue(mx, said.id)).entry).not.toBeNull();
  });

  it('the API answers 422, and an invoice already posted is still marked as sent', async () => {
    const draft = await create(mx, [{ vat_regime: '0' }]);
    await older(draft.id, 1);
    const send = () => pedir(srv, 'POST', `/v1/invoices/${draft.id}/send`, { to: 'cliente@example.com' });
    expect((await send()).status).toBe(422);
    expect(await stateOf(draft.id)).toBe('draft no entry');

    const posted = await create(mx, [{ vat_regime: '0' }]);
    await issue(mx, posted.id);
    await older(posted.id, 1);
    expect((await pedir(srv, 'POST', `/v1/invoices/${posted.id}/send`, { to: 'cliente@example.com' })).status).toBe(200);
  });

  it('an entity kept in dollars does not change', async () => {
    const draft = await create(us, [{}]);
    expect((await issue(us, draft.id)).entry).not.toBeNull();
  });
});

describe('the cash collected above an old sale that never said its regime', () => {
  const issued = async (vat: Partial<InvoiceLineInput>, date = '2026-07-15') => {
    const inv = await create(mx, [vat], date);
    await issue(mx, inv.id);
    return inv;
  };
  /** 1,500.00 for a sale of 1,000.00: 500.00 stay on account. */
  const collect = (invoiceId: string, extra: Partial<EntradaPago> = {}, date = '2026-07-20') => recordCustomerPayment({
    entityId: mx.entityId, counterpartyId: customers.get(mx.entityId)!, paymentAmount: '1500.00', paymentDate: date, paymentMethod: 'spei',
    applications: [{ documentId: invoiceId, amountApplied: '1000.00' }], onAccount: true, advanceTreatmentFromInvoice: true, ...extra,
  }, mx.userId);
  const treatmentOf = async (paymentId: string) =>
    (await query<{ t: string }>(
      `SELECT concat_ws(' ', advance_factor_type, advance_tax_rate, advance_base_amount::numeric(19,2), advance_iva_amount::numeric(19,2)) AS t
         FROM customer_payments WHERE id = $1`, [paymentId]
    )).rows[0].t;
  const say = (invoiceId: string, regime: string) =>
    setSaleLineVat({ entityId: mx.entityId, userId: mx.userId }, invoiceId, 1, regime, 'Contrato 1380: honorarios médicos');

  it('takes no rate from it: the collection is refused with both ways out, and nothing is written', async () => {
    const inv = await issued({ vat_regime: '0' });
    await older(inv.id, 1);
    const err = await refusal(collect(inv.id));
    expect(err.messageKey?.key).toBe('receipt.advance.sale_regime_unstated');
    for (const lang of ['en', 'es'] as const) {
      const text = textIn(err.messageKey!, lang);
      expect(text).toContain(`${inv.invoice_number} (1)`);
      expect(text).toContain('mnemosine invoice line set');
      expect(text).toContain('--tax-rate');
    }
    expect((await query('SELECT 1 FROM payment_allocations WHERE invoice_id = $1', [inv.id])).rowCount).toBe(0);

    // Stated on the receipt, or on the sale, it goes through.
    expect((await collect(inv.id, { advanceTreatment: 'exempt' })).advance).toMatchObject({ treatment: 'exempt', base: '500.00' });
    const other = await issued({ vat_regime: '0' });
    await older(other.id, 1);
    await say(other.id, 'no_objeto');
    expect((await collect(other.id)).advance).toMatchObject({ treatment: 'not-subject', base: '500.00' });
  });

  it('a sale that also has a taxed line keeps the highest rate, which no answer lowers', async () => {
    const inv = await create(mx, [{ tax_rate: '16', unit_price: '500.00' }, { vat_regime: '0', unit_price: '420.00' }]);
    await issue(mx, inv.id);
    await older(inv.id, 2);
    expect((await collect(inv.id)).advance).toMatchObject({ treatment: '16', from: { assumed: 'highest' } });
  });

  it('already recorded at 0 %, it follows the sale when its line is said; one whose rate was stated does not', async () => {
    const inv = await issued({ vat_regime: '0' }, '2026-03-10');
    const taken = await collect(inv.id, {}, '2026-03-12');
    const second = await issued({ vat_regime: '0' }, '2026-03-10');
    const stated = await collect(second.id, { advanceTreatment: '0' }, '2026-03-12');
    await older(inv.id, 1);
    await older(second.id, 1);
    expect([await treatmentOf(taken.paymentId), await treatmentOf(stated.paymentId)]).toEqual(['tasa 0.00 500.00 0.00', 'tasa 0.00 500.00 0.00']);
    const paper = async () => (await buildIvaWorkpaper({ tenantId: mx.tenantId, entityId: mx.entityId, year: 2026, month: 3 })).figures.charged.exento.base;
    expect(await paper()).toBe('0.0000');

    await say(inv.id, 'exento');
    await say(second.id, 'exento');
    expect([await treatmentOf(taken.paymentId), await treatmentOf(stated.paymentId)]).toEqual(['exento 500.00 0.00', 'tasa 0.00 500.00 0.00']);
    // Two sales of 1,000.00 and the excess of the first.
    expect(await paper()).toBe('2500.0000');
    const { rows } = await query<{ after: string; reason: string }>(
      `SELECT new_values->>'advance_factor_type' AS after, reason FROM audit_log WHERE entity_type = 'customer_payments' AND entity_id = $1 AND action = 'update'`,
      [taken.paymentId]
    );
    expect(rows).toEqual([{ after: 'exento', reason: 'Contrato 1380: honorarios médicos' }]);
    // The same entry: only what it is called moved.
    await say(inv.id, '0');
    expect(await treatmentOf(taken.paymentId)).toBe('tasa 0.00 500.00 0.00');
  });
});
