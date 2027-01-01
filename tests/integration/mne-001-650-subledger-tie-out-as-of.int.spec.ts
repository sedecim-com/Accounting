import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, bankAccountIn, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice, voidInvoice } from '../../src/services/ar/invoice-service.js';
import { createCreditNote, issueCreditNote, applyCreditNote } from '../../src/services/ar/credit-note-service.js';
import { approveBill, voidBill } from '../../src/services/ap/bill-service.js';
import {
  recordCustomerPayment, reverseCustomerPayment, recordVendorPayment, reverseVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { getAgedReceivables, getAgedPayables } from '../../src/services/reporting/report-service.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { getPeriodCloseStatus, readSubledgerSide } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { JournalEntryType, type Invoice } from '../../src/types/index.js';

/**
 * MNE-001-650 (#596) · THE SUBLEDGER IS RECONCILED AGAINST ITS CONTROL WITH
 * BOTH SIDES READ AS OF THE SAME DATE.
 *
 * An entity in pesos, USD at 17.50. Documents dated 10 Aug unless they say
 * otherwise; the period is August (end 31 Aug); «today» is the run day.
 *
 *   receivable   total        what happened                      owed 31 Aug   owed 30 Sep
 *   paidAfter    MXN 10 000   collected 5 Sep                    10 000        —
 *   partly       MXN  8 000   3 000 on 20 Aug, 5 000 on 10 Sep    5 000        —
 *   dollars      USD  1 000   USD 400 on 5 Sep                   17 500        10 500
 *   bounced      MXN  6 000   collected 20 Aug, reversed today   —             —
 *   credited     MXN  4 000   note dated today, applied today     4 000        4 000
 *   noted        MXN  3 000   note of 1 000 dated 20 Aug,
 *                             applied today                       3 000        3 000
 *   voided       MXN  2 500   voided today                        2 500        2 500
 *   later        MXN  1 200   dated 3 Sep                        —             1 200
 *
 * 31 Aug: open 42 000, the note of 20 Aug unapplied 1 000, net 41 000. The
 * control: 51 000 issued − 9 000 collected − 1 000 noted = 41 000.
 * 30 Sep: open 21 200, note 1 000, net 20 200; the control 20 200, and a
 * hand entry of 500 on it dated 15 Sep makes it 20 700.
 *
 *   payable      total        what happened                      owed 31 Aug   owed 30 Sep
 *   billPaid     1 160        paid 5 Sep                         1 160         —
 *   billPartly   2 320        1 000 on 20 Aug, 1 320 on 10 Sep   1 320         —
 *   billBounced  1 160        paid 20 Aug, reversed 5 Sep        —             1 160
 *   billVoided   1 160        voided today                       1 160         1 160
 *
 * 31 Aug: 3 640 on both sides. 30 Sep: 2 320; a hand entry of 700 dated
 * 15 Sep makes the control 3 020.
 *
 * Before this task `ar reconcile` had no date, `ap reconcile --as-of 31 Aug`
 * paired the ledger of 31 Aug with today's balances (1 160 against 3 640), and
 * the close of August read both sides as of today: the September hand entries
 * blocked August.
 */

const DOC = '2026-08-10';
const DUE = '2026-08-25';
const AUG_END = '2026-08-31';
const SEP_END = '2026-09-30';

let f: Fixture;
let customerId: string;
let vendorId: string;
const inv: Record<string, Invoice> = {};

apartarCatalogos('exchange_rates');

async function issued(amount: string, currency = 'MXN', date = DOC): Promise<Invoice> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date === DOC ? DUE : date,
    currency_code: currency,
    cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Service', quantity: '1', unit_price: amount, tax_rate: '0' }],
    created_by: f.userId,
  });
  return (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice;
}

async function collect(invoice: Invoice, amount: string, date: string, currency = 'MXN'): Promise<string> {
  const r = await recordCustomerPayment(
    {
      entityId: f.entityId, counterpartyId: customerId, paymentAmount: amount, paymentDate: date,
      paymentMethod: 'spei', applications: [{ documentId: invoice.id, amountApplied: amount }],
      ...(currency === 'MXN' ? { bankLeftUnnamed: true } : { currencyCode: currency, exchangeRate: '17.5000', bankAccountId: await bankAccountIn(f, currency) }),
    },
    f.userId
  );
  return r.paymentId;
}

async function note(invoice: Invoice, amount: string, date?: string): Promise<string> {
  const n = await createCreditNote(
    {
      entity_id: f.entityId, invoice_id: invoice.id, type: 'devolucion', subtotal: amount, tax_amount: '0.00',
      ...(date ? { credit_date: date } : {}),
    },
    f.userId
  );
  await issueCreditNote(f.entityId, n.id, f.userId);
  return n.id;
}

/** A bill through `bill approve`: drafted, then approved, which posts it. */
async function approved(subtotal = '1000.00', vat = '160.00'): Promise<string> {
  const id = uuidv4();
  const number = `BILL-650-${id.slice(0, 8)}`;
  const total = (Number(subtotal) + Number(vat)).toFixed(2);
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                        amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, terms)
     VALUES ($1,$2,$3,$4,$3,$5,$6,$7,$7,0,'MXN',1.0,$8,$9,'draft',$10,'PPD')`,
    [id, f.entityId, number, vendorId, subtotal, vat, total, DOC, DUE, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Synthetic service',1,$4,$4,$5,$6)`,
    [uuidv4(), id, f.cuentas['6100'], subtotal, vat, total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return id;
}

async function pay(billId: string, amount: string, date: string): Promise<string> {
  const r = await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei', bankLeftUnnamed: true,
      applications: [{ documentId: billId, amountApplied: amount }],
    },
    f.userId
  );
  return r.paymentId;
}

/** A posted hand entry dated 15 Sep: `debit` gets the charge, `credit` the credit. */
async function handEntry(amount: string, debit: string, credit: string): Promise<void> {
  await createJournalEntry(
    f.entityId, new Date(Date.UTC(2026, 8, 15)), JournalEntryType.STANDARD, 'hand entry on the control',
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description: 'manual' },
      { account_id: credit, debit_amount: null, credit_amount: amount, description: 'manual' },
    ],
    f.userId, { autoPost: true }
  );
}

async function subledgerBox(periodId: string, code: 'ar-subledger-delta' | 'ap-subledger-delta') {
  const status = await getPeriodCloseStatus(periodId, f.entityId);
  const box = status.checklist.find((c) => c.codigo === code);
  if (!box) throw new Error(`the checklist must carry ${code}`);
  return box;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-650 tie-out as of', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DOC, tasa: '17.5000', fuente: 'dof', creadoPor: f.userId });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-650-001', 'Synthetic Customer SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-650', 'Synthetic Vendor SA', 'SIN060101AB1', 'rfc', 'MXN', $3, $4)`,
    [vendorId, f.entityId, f.userId, f.cuentas['6100']]
  );

  inv.paidAfter = await issued('10000.00');
  await collect(inv.paidAfter, '10000.00', '2026-09-05');
  inv.partly = await issued('8000.00');
  await collect(inv.partly, '3000.00', '2026-08-20');
  await collect(inv.partly, '5000.00', '2026-09-10');
  inv.dollars = await issued('1000.00', 'USD');
  await collect(inv.dollars, '400.00', '2026-09-05', 'USD');
  inv.bounced = await issued('6000.00');
  await reverseCustomerPayment(f.entityId, await collect(inv.bounced, '6000.00', '2026-08-20'), { reason: 'NSF' }, f.userId);
  inv.credited = await issued('4000.00');
  await applyCreditNote(f.entityId, await note(inv.credited, '4000.00'), [{ invoiceId: inv.credited.id, amount: '4000.00' }], f.userId);
  inv.noted = await issued('3000.00');
  await applyCreditNote(f.entityId, await note(inv.noted, '1000.00', '2026-08-20'), [{ invoiceId: inv.noted.id, amount: '1000.00' }], f.userId);
  inv.voided = await issued('2500.00');
  await voidInvoice(inv.voided.id, f.userId, { entityId: f.entityId, reason: 'synthetic' });
  inv.later = await issued('1200.00', 'MXN', '2026-09-03');

  await pay(await approved(), '1160.00', '2026-09-05');
  const partly = await approved('2000.00', '320.00');
  await pay(partly, '1000.00', '2026-08-20');
  await pay(partly, '1320.00', '2026-09-10');
  await reverseVendorPayment(
    f.entityId, await pay(await approved(), '1160.00', '2026-08-20'),
    { reason: 'Synthetic: the transfer came back', date: '2026-09-05' }, f.userId
  );
  await voidBill(await approved(), f.userId, { entityId: f.entityId, reason: 'Synthetic: entered twice' });
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-650 · ar reconcile and ap reconcile read both sides as of the date', () => {
  it('ar reconcile as of 31 Aug: the control of 31 Aug against what was owed that day, less the note unapplied that day', async () => {
    const r = await arReconcile(f.entityId, { asOf: AUG_END });
    expect(r).toMatchObject({
      as_of: AUG_END,
      balance_basis: 'as_of_date',
      control_balance: '41000.00',
      open_invoices: '42000.00',
      unapplied_credit_notes: '1000.00',
      subledger_net: '41000.00',
      delta: '0.00',
      balanced: true,
    });
    expect(r.foreign_open).toEqual([{ currency: 'USD', foreign: '1000.00', book: '17500.00' }]);
    // The subledger is the aging of the same day: Σ its book values.
    const aging = await getAgedReceivables(f.entityId, { asOfDate: AUG_END, reconstruct: true });
    expect(Number(aging.total_book_amount_due).toFixed(2)).toBe(r.open_invoices);
  });

  it('ar reconcile without a date is today, as before', async () => {
    const r = await arReconcile(f.entityId);
    expect(r).toMatchObject({ as_of: null, balance_basis: 'current', balanced: true });
  });

  it('ap reconcile as of 31 Aug: a bill paid after the date is still owed that day, and nothing is left unexplained', async () => {
    const r = await apReconcile(f.entityId, { asOf: AUG_END });
    expect(r).toMatchObject({
      asOf: AUG_END,
      balance_basis: 'as_of_date',
      subdiario: '3640.00',
      mayor: '3640.00',
      diferencia: '0.00',
      cuadra: true,
      sinExplicar: '0.00',
    });
    expect(r.partidas).toEqual([]);
    const aging = await getAgedPayables(f.entityId, { asOfDate: AUG_END, reconstruct: true });
    expect(Number(aging.total_book_amount_due).toFixed(2)).toBe(r.subdiario);
  });
});

describe('MNE-001-650 · the close checklist reads both sides at the end of its period', () => {
  it('documents settled after 31 Aug leave August balanced; a September hand entry blocks September and not August', async () => {
    expect(await readSubledgerSide(f.entityId, 'ar-subledger-delta', AUG_END)).toEqual({
      control: '41000.00', subledger: '41000.00', delta: '0.00', balanced: true,
    });
    expect(await readSubledgerSide(f.entityId, 'ap-subledger-delta', AUG_END)).toEqual({
      control: '3640.00', subledger: '3640.00', delta: '0.00', balanced: true,
    });

    await handEntry('500.00', f.roles.cxc, f.cuentas['4100']);
    await handEntry('700.00', f.cuentas['6100'], f.roles.cxp);

    for (const code of ['ar-subledger-delta', 'ap-subledger-delta'] as const) {
      const august = await subledgerBox(f.periodos[8], code);
      expect(august.is_complete, `${code} of August reads 31 Aug`).toBe(true);
      expect((await explainCloseCheck(f.entityId, f.periodos[8], code)).total).toBe(0);
    }

    const ar = await subledgerBox(f.periodos[9], 'ar-subledger-delta');
    expect(ar).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(ar.details).toContain('control 20700.00 vs subledger 20200.00 · delta 500.00');
    const ap = await subledgerBox(f.periodos[9], 'ap-subledger-delta');
    expect(ap).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(ap.details).toContain('control 3020.00 vs subledger 2320.00 · delta 700.00');
    const explained = await explainCloseCheck(f.entityId, f.periodos[9], 'ap-subledger-delta');
    expect(explained.renglones).toEqual([{ control_balance: '3020.00', subledger_balance: '2320.00', delta: '700.00' }]);

    // `ap reconcile --as-of 30 Sep` names the hand entry, and nothing else.
    const sep = await apReconcile(f.entityId, { asOf: SEP_END });
    expect(sep.partidas.map((p) => [p.tipo, p.importe])).toEqual([['asiento-manual', '-700.00']]);
  }, 240_000);
});
