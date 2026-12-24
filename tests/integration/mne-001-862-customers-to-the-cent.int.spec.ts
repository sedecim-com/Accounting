import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { createCreditNote } from '../../src/services/ar/credit-note-service.js';
import {
  recordCustomerPayment,
  applyCustomerPayment,
  unapplyCustomerPayment,
  transferCustomerCredit,
} from '../../src/services/payments/payment-service.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-862 part 2e (#1066) · THE CUSTOMER SIDE POSTS CENTS, AGAINST POSTGRES.
//
// A PPD invoice of 1,000.00 + 160.00 collected in 386.67, 386.67 and 386.66
// released 53.3338, 53.3338 and 53.3324 of IVA: three lines the Anexo 24
// declares as 53.33 each, one cent short of the 160.00 parked. Figures by
// hand: the cumulative targets are 160 × 386.67 / 1,160 = 53.3338 → 53.33 and
// 160 × 773.34 / 1,160 = 106.6676 → 106.67, so the parts are 53.33, 53.34 and
// 53.33. Every party is synthetic.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.customer_amount_minor_unit';

let f: Fixture;
let customerA: string;
let customerB: string;

async function customer(number: string, name: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, $3, $4, 'MXN', $5)`,
    [id, f.entityId, number, name, f.userId]
  );
  return id;
}

async function ppdInvoice(date: string): Promise<{ id: string; number: string }> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerA, invoice_date: date, due_date: date, currency_code: 'MXN', cfdi_metodo_pago: 'PPD',
    lines: [{ revenue_account_id: f.roles.ingreso, description: 'Synthetic service', quantity: '1', unit_price: '1000.00', tax_rate: '16.0000' }],
    created_by: f.userId,
  });
  const issued = (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice;
  return { id: issued.id, number: issued.invoice_number };
}

const collect = (invoiceId: string, amount: string, date: string) =>
  recordCustomerPayment(
    {
      entityId: f.entityId, counterpartyId: customerA, paymentAmount: amount, paymentDate: date,
      paymentMethod: 'spei', applications: [{ documentId: invoiceId, amountApplied: amount }],
    },
    f.userId
  );

/** The lines of one entry by account code, as [debit, credit] texts. */
async function linesOf(entryId: string): Promise<Record<string, [string, string]>> {
  const r = await query<{ code: string; d: string; c: string }>(
    `SELECT a.code, COALESCE(SUM(l.debit_amount), 0)::text AS d, COALESCE(SUM(l.credit_amount), 0)::text AS c
       FROM journal_entry_lines l
       JOIN accounts a ON a.id = l.account_id
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.entity_id = $2
      WHERE l.journal_entry_id = $1 GROUP BY a.code`,
    [entryId, f.entityId]
  );
  return Object.fromEntries(r.rows.map((x) => [x.code, [x.d, x.c]]));
}

const storedRelease = async (paymentId: string): Promise<string | null> =>
  (await query<{ iva: string | null }>(
    `SELECT pa.iva_reclass_amount::text AS iva FROM payment_allocations pa
       JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $2
      WHERE pa.payment_id = $1`,
    [paymentId, f.entityId]
  )).rows[0]?.iva ?? null;

async function refusal(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-862 customers to the cent');
  customerA = await customer('C-862E-A', 'Cliente Sintetico Uno SA');
  customerB = await customer('C-862E-B', 'Cliente Sintetico Dos SA');
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a PPD invoice of 1,160.00 collected in 386.67, 386.67 and 386.66', () => {
  let receipts: { paymentId: string; entryId: string }[];
  let invoice: { id: string; number: string };

  beforeAll(async () => {
    invoice = await ppdInvoice('2026-03-02');
    receipts = [];
    for (const [amount, day] of [['386.67', '2026-03-10'], ['386.67', '2026-03-11'], ['386.66', '2026-03-12']]) {
      const r = await collect(invoice.id, amount, day);
      receipts.push({ paymentId: r.paymentId, entryId: r.journalEntry?.id ?? '' });
    }
  }, 240_000);

  it('releases 53.33, 53.34 and 53.33 of its 160.00, and each row stores the cents it released', async () => {
    const released = [];
    for (const r of receipts) released.push((await linesOf(r.entryId))['2125']);
    expect(released).toEqual([['53.3300', '0'], ['53.3400', '0'], ['53.3300', '0']]);
    const stored = [];
    for (const r of receipts) stored.push(await storedRelease(r.paymentId));
    expect(stored).toEqual(['53.3300', '53.3400', '53.3300']);
  }, 120_000);

  it('unapplied, the middle receipt keeps its 53.34 caused: 2150 gets 386.67 − 53.34 = 333.33', async () => {
    const undone = await unapplyCustomerPayment(
      f.entityId, receipts[1].paymentId, { invoiceId: invoice.id, reason: 'applied to the wrong invoice', date: '2026-03-20' }, f.userId
    );
    expect(await linesOf(undone.journalEntry.id)).toEqual({
      '1120': ['386.6700', '0'], '2150': ['0', '333.3300'], '2125': ['0', '53.3400'],
    });
  }, 120_000);

  it('a row that stored 53.3338 before is unapplied at the cent: 2125 gets 53.33 and 2150 386.67 − 53.33 = 333.34', async () => {
    // What an application posted before MNE-001-862 stored on its row. The fraction it posted stays for MNE-001-863.
    await query(
      `UPDATE payment_allocations pa SET iva_reclass_amount = 53.3338
         FROM customer_payments cp
        WHERE cp.id = pa.payment_id AND cp.entity_id = $2 AND pa.payment_id = $1 AND pa.unapplied_at IS NULL`,
      [receipts[0].paymentId, f.entityId]
    );
    const undone = await unapplyCustomerPayment(
      f.entityId, receipts[0].paymentId, { invoiceId: invoice.id, reason: 'applied to the wrong invoice', date: '2026-03-21' }, f.userId
    );
    expect(await linesOf(undone.journalEntry.id)).toEqual({
      '1120': ['386.6700', '0'], '2150': ['0', '333.3400'], '2125': ['0', '53.3300'],
    });
  }, 120_000);
});

describe('an amount finer than a cent is refused at the doors, by key, and nothing is written', () => {
  it('receipt record, receipt apply, receipt transfer and a credit note name the amount and the currency', async () => {
    const invoice = await ppdInvoice('2026-04-01');
    const recorded = await refusal(collect(invoice.id, '100.005', '2026-04-10'));
    expect(recorded.messageKey).toMatchObject({ key: KEY, params: { amount: '100.005', currency: 'MXN', decimals: 2 } });

    const onAccount = await recordCustomerPayment(
      {
        entityId: f.entityId, counterpartyId: customerA, paymentAmount: '100.00', paymentDate: '2026-04-10',
        paymentMethod: 'spei', applications: [], onAccount: true, advanceTreatment: '16',
      },
      f.userId
    );
    const applied = await refusal(applyCustomerPayment(
      f.entityId, onAccount.paymentId, [{ documentId: invoice.id, amountApplied: '0.505' }], f.userId, { date: '2026-04-11' }
    ));
    expect(applied.messageKey).toMatchObject({ key: KEY, params: { amount: '0.505' } });
    const withheld = await refusal(applyCustomerPayment(
      f.entityId, onAccount.paymentId,
      [{ documentId: invoice.id, amountApplied: '50.00', withholdingIva: '5.3333' }], f.userId, { date: '2026-04-11' }
    ));
    expect(withheld.messageKey).toMatchObject({ key: KEY, params: { amount: '5.3333' } });
    const transferred = await refusal(transferCustomerCredit(
      f.entityId, onAccount.paymentId, { customerId: customerB, amount: '0.505', date: '2026-04-12', reason: 'Convenio sintetico' }, f.userId
    ));
    expect(transferred.messageKey).toMatchObject({ key: KEY, params: { amount: '0.505' } });

    const noted = await refusal(createCreditNote(
      { entity_id: f.entityId, invoice_id: invoice.id, type: 'devolucion', subtotal: '10.00', tax_amount: '1.6016' }, f.userId
    ));
    expect(noted.messageKey).toMatchObject({ key: KEY, params: { amount: '1.6016' } });

    const left = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM payment_allocations pa
         JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $2
        WHERE pa.payment_id = $1`,
      [onAccount.paymentId, f.entityId]
    );
    expect(left.rows[0].n).toBe('0');
  }, 180_000);
});

describe('the ledger of the whole spec', () => {
  it('holds no line finer than a cent, and every entry foots', async () => {
    const r = await query<{ finer: string; unbalanced: string }>(
      `SELECT (SELECT COUNT(*) FROM journal_entry_lines l
                 JOIN journal_entries je ON je.id = l.journal_entry_id
                WHERE je.entity_id = $1
                  AND COALESCE(l.debit_amount, l.credit_amount) <> ROUND(COALESCE(l.debit_amount, l.credit_amount), 2))::text AS finer,
              (SELECT COUNT(*) FROM (
                 SELECT je.id FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
                  WHERE je.entity_id = $1
                  GROUP BY je.id
                 HAVING SUM(COALESCE(l.debit_amount, 0)) <> SUM(COALESCE(l.credit_amount, 0))) x)::text AS unbalanced`,
      [f.entityId]
    );
    expect(r.rows[0]).toEqual({ finer: '0', unbalanced: '0' });
  }, 60_000);
});
