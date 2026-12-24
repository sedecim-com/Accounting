import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { applyCreditNote, createCreditNote, getCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { unapplyCreditNote } from '../../src/services/ar/credit-note-unapply.js';
import { getCustomerById, listCustomers, type CurrencyBalance } from '../../src/services/ar/customer-service.js';
import { createInvoice, issueInvoice, listInvoices } from '../../src/services/ar/invoice-service.js';
import { recordCustomerPayment } from '../../src/services/payments/payment-service.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1304 (#1782) · A CUSTOMER'S BALANCE COUNTS A CREDIT NOTE FROM THE
// DAY IT IS ISSUED, AND AN OVERDUE LIST AT A DATE READS THAT DATE
//
// By hand: an invoice of 1,000.00 + 160.00 of 10 July, due 15 August, and a
// note of 200.00 + 32.00 of 20 July on it. The note's entry credited the
// receivable on 20 July, so on the 31st the customer owes 928.00, the figure
// `ar reconcile` weighs. Collected on 10 September, the invoice was overdue on
// 31 August all the same.
// ============================================================

let f: Fixture;

async function customer(name: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by) VALUES ($1, $2, $3, $4, 'MXN', $5)`,
    [id, f.entityId, `C-1304-${name}`, `Cliente Sintetico ${name}`, f.userId]
  );
  return id;
}

async function sale(customerId: string, date: string, due: string) {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: due, currency_code: 'MXN', cfdi_metodo_pago: 'PUE', created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: '1000', tax_rate: '16' }],
  });
  return (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice;
}

async function note(invoiceId: string, date: string) {
  const cn = await createCreditNote(
    { entity_id: f.entityId, invoice_id: invoiceId, type: 'devolucion', credit_date: date, subtotal: '200.00' }, f.userId
  );
  await issueCreditNote(f.entityId, cn.id, f.userId);
  return cn;
}

async function balance(customerId: string, asOf?: string) {
  const card = (await getCustomerById(customerId, entityScope(f.tenantId, f.entityId), { includeDocuments: true, asOf }))!;
  const [own] = card.balances_by_currency as CurrencyBalance[];
  return {
    owes: Number(card.open_balance).toFixed(2), notes: Number(card.unapplied_credit_notes).toFixed(2),
    ownCurrency: own && Number(own.open_balance).toFixed(2),
    documents: (card.open_invoices as Array<{ amount_due: string }>).map((i) => Number(i.amount_due).toFixed(2)),
  };
}

const overdueAt = async (customerId: string, asOf: string): Promise<string[]> =>
  (await listInvoices(f.entityId, { customerId, asOf, overdueDays: 1, withAging: true })).rows
    .map((r) => Number((r as unknown as { amount_due_as_of: string }).amount_due_as_of).toFixed(2));

const keyOf = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(() => undefined, (e: { messageKey?: { key: string }; message: string }) => e.messageKey?.key ?? e.message);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1304');
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the balance of a customer with a credit note', () => {
  it('counts it from the day it is issued, on its own line, and agrees with ar reconcile that day', async () => {
    const id = await customer('A');
    const invoice = await sale(id, '2026-07-10', '2026-08-15');
    const cn = await note(invoice.id, '2026-07-20');

    expect(await balance(id, '2026-07-19')).toEqual({ owes: '1160.00', notes: '0.00', ownCurrency: '1160.00', documents: ['1160.00'] });
    // The note lowers the customer, and no invoice until it is applied.
    expect(await balance(id, '2026-07-31')).toEqual({ owes: '928.00', notes: '232.00', ownCurrency: '928.00', documents: ['1160.00'] });
    expect(await balance(id)).toEqual({ owes: '928.00', notes: '232.00', ownCurrency: '928.00', documents: ['1160.00'] });
    expect(await arReconcile(f.entityId, { asOf: '2026-07-31' }))
      .toMatchObject({ subledger_net: '928.00', unapplied_credit_notes: '232.00', balanced: true });
    const { rows } = await listCustomers(f.entityId, { withBalance: true, asOf: '2026-07-31' });
    expect(Number(rows.find((r) => r.id === id)!.open_balance)).toBe(928);

    // Applied on 5 August, the balance does not move and the invoice does, from that day.
    await applyCreditNote(f.entityId, cn.id, [{ invoiceId: invoice.id, amount: '232.00' }], f.userId, { date: '2026-08-05' });
    expect(await balance(id, '2026-08-04')).toEqual({ owes: '928.00', notes: '232.00', ownCurrency: '928.00', documents: ['1160.00'] });
    expect(await balance(id, '2026-08-05')).toEqual({ owes: '928.00', notes: '0.00', ownCurrency: '928.00', documents: ['928.00'] });
    for (const asOf of ['2026-08-04', '2026-08-05']) {
      expect(await arReconcile(f.entityId, { asOf })).toMatchObject({ subledger_net: '928.00', balanced: true });
    }
    expect((await getCreditNote(f.entityId, cn.id)).aplicaciones).toMatchObject([{ applied_on: '2026-08-05', unapplied_on: null }]);
    expect(await keyOf(unapplyCreditNote(f.entityId, cn.id, { invoiceId: invoice.id, reason: 'x', date: '2026-08-04' }, f.userId)))
      .toBe('credit_note.unapply.date_before_application');
  });

  it('a customer that only has the note is owed: its balance is negative and it has no open document', async () => {
    const id = await customer('B');
    const invoice = await sale(id, '2026-07-10', '2026-08-15');
    await recordCustomerPayment({
      entityId: f.entityId, counterpartyId: id, paymentAmount: '1160.00', paymentDate: '2026-07-15', paymentMethod: 'spei',
      applications: [{ documentId: invoice.id, amountApplied: '1160.00' }],
    }, f.userId);
    await note(invoice.id, '2026-07-20');
    expect(await balance(id, '2026-07-31')).toEqual({ owes: '-232.00', notes: '232.00', ownCurrency: '-232.00', documents: [] });
  });

  it('a row written before the column reads the day of its created_at in the zone of the entity', async () => {
    const id = await customer('C');
    const invoice = await sale(id, '2026-07-10', '2026-08-15');
    const cn = await note(invoice.id, '2026-07-20');
    await applyCreditNote(f.entityId, cn.id, [{ invoiceId: invoice.id, amount: '232.00' }], f.userId, { date: '2026-08-05' });
    // 03:00 UTC on 2 August is still 1 August in Mexico City.
    await query(
      `UPDATE credit_note_applications SET applied_on = NULL, created_at = '2026-08-02T03:00:00Z' WHERE credit_note_id = $1`, [cn.id]
    );
    expect((await balance(id, '2026-07-31')).documents).toEqual(['1160.00']);
    expect((await balance(id, '2026-08-01')).documents).toEqual(['928.00']);
  });

  it('the day of an application is refused before the note, in the future and in a closed month', async () => {
    const id = await customer('D');
    const invoice = await sale(id, '2026-07-10', '2026-08-15');
    const cn = await note(invoice.id, '2026-07-20');
    const apply = (date: string) =>
      keyOf(applyCreditNote(f.entityId, cn.id, [{ invoiceId: invoice.id, amount: '232.00' }], f.userId, { date }));
    expect(await apply('2026-07-19')).toBe('credit_note.apply.date_before_document');
    expect(await apply('2999-01-01')).toBe('credit_note.apply.date_future');
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE entity_id = $1 AND start_date = '2026-07-01'`, [f.entityId]);
    expect(await apply('2026-07-25')).toBe('credit_note.apply.period_closed');
    await query(`UPDATE fiscal_periods SET status = 'open' WHERE entity_id = $1 AND start_date = '2026-07-01'`, [f.entityId]);
    expect((await balance(id, '2026-07-31')).notes).toBe('232.00');
  });

  it('without a date, the write does what its rehearsal said, also where today has no open period', async () => {
    const id = await customer('F');
    const invoice = await sale(id, '2026-07-10', '2026-08-15');
    const cn = await note(invoice.id, '2026-07-20');
    const open = (await query<{ id: string }>(`SELECT id FROM fiscal_periods WHERE entity_id = $1 AND status = 'open'`, [f.entityId])).rows.map((r) => r.id);
    const apply = (opts: { dryRun?: boolean; rehearsedOn?: string }) =>
      applyCreditNote(f.entityId, cn.id, [{ invoiceId: invoice.id, amount: '232.00' }], f.userId, opts);
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = ANY($1)`, [open]);
    try {
      const rehearsal = await apply({ dryRun: true });
      expect(await apply({ rehearsedOn: rehearsal.date })).toEqual(rehearsal);
    } finally {
      await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = ANY($1)`, [open]);
    }
  });
});

describe('invoice list --overdue-days --as-of', () => {
  it('lists what was overdue that day, collected since, with what it owed', async () => {
    const id = await customer('E');
    const invoice = await sale(id, '2026-07-10', '2026-08-15');
    await recordCustomerPayment({
      entityId: f.entityId, counterpartyId: id, paymentAmount: '1160.00', paymentDate: '2026-09-10', paymentMethod: 'spei',
      applications: [{ documentId: invoice.id, amountApplied: '1160.00' }],
    }, f.userId);
    expect(await overdueAt(id, '2026-08-15')).toEqual([]);
    expect(await overdueAt(id, '2026-08-31')).toEqual(['1160.00']);
    expect(await overdueAt(id, '2026-09-10')).toEqual([]);
    expect((await listInvoices(f.entityId, { customerId: id, overdueDays: 1 })).total).toBe(0);
  });
});
