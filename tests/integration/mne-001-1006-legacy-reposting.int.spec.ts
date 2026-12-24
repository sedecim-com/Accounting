import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { insertLegacyPostedEntry } from './helpers/legacy-entry.js';
import { drainAttestations, postJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { updateDraftEntry } from '../../src/services/accounting/journal-entry-service.js';
import type { AccountingError } from '../../src/utils/errors.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  recordCustomerPayment,
  unapplyCustomerPayment,
  recordVendorPayment,
  unapplyVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-1006 (#1296) · THE ENGINES THAT RE-POST A STORED FIGURE, AGAINST A
// FIGURE STORED BEFORE THE CENT RULE.
//
// Since MNE-001-862 part 2g the engine refuses a line finer than the minor
// unit. Rows written before part 1 (#1095) can still hold four decimals: a
// receipt of 386.665 applied to an invoice stored 386.6650 on its allocation,
// and the invoice moved by exactly that. Each door that takes such a figure
// back decides what it does with it; this spec reproduces each with its
// figures. Every party is synthetic.
//
// - An unapply (customer or vendor) MIRRORS the cash, discount and
//   withholdings its rows stored, because the document reopens by exactly
//   them: rounding would leave the invoice owing 386.665 against a ledger
//   that reopened 386.67. Its IVA share stays at the cent (parts 2d and 2e).
// - A reversal of an old entry mirrors it as it was posted (part 2g).
// - `entry post` of a draft written before part 2g is refused by key, naming
//   the draft and its way out (`entry edit`): it is not on the ledger yet, so
//   nothing has to be undone, and its author states the cents.
// ============================================================

let f: Fixture;
let customerId: string;
let vendorId: string;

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

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1006 legacy re-posting');
  await seedPolicies({ tenantId: f.tenantId });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1006', 'Cliente Sintetico SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1006', 'Proveedor Sintetico SA', 'PSI010101AB1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('payment unapply · a receipt of 386.665 applied before the cent rule', () => {
  let invoiceId: string;
  let paymentId: string;

  beforeAll(async () => {
    const draft = await createInvoice({
      entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-03-02', due_date: '2026-03-02', currency_code: 'MXN',
      cfdi_metodo_pago: 'PPD', created_by: f.userId,
      lines: [{ revenue_account_id: f.roles.ingreso, description: 'Synthetic service', quantity: '1', unit_price: '1000.00', tax_rate: '16.0000' }],
    });
    invoiceId = (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice.id;
    paymentId = (await recordCustomerPayment(
      {
        entityId: f.entityId, counterpartyId: customerId, paymentAmount: '386.67', paymentDate: '2026-03-10',
        paymentMethod: 'spei', applications: [{ documentId: invoiceId, amountApplied: '386.67' }],
      },
      f.userId
    )).paymentId;
    // The rows as a receipt of 386.665 left them before MNE-001-862 part 1: the
    // allocation, the receipt and the invoice moved by four decimals. Its IVA
    // release (53.33) is the cents parts 2d and 2e already read.
    await query(
      `UPDATE payment_allocations pa SET amount_applied = 386.6650
         FROM customer_payments cp WHERE cp.id = pa.payment_id AND cp.entity_id = $2 AND pa.payment_id = $1`,
      [paymentId, f.entityId]
    );
    await query(`UPDATE customer_payments SET payment_amount = 386.6650 WHERE id = $1 AND entity_id = $2`, [paymentId, f.entityId]);
    await query(
      `UPDATE invoices SET amount_paid = 386.6650, amount_due = 773.3350 WHERE id = $1 AND entity_id = $2`,
      [invoiceId, f.entityId]
    );
  }, 240_000);

  it('mirrors the 386.6650 it stored into receivables, so the invoice and the ledger reopen by the same figure', async () => {
    const undone = await unapplyCustomerPayment(
      f.entityId, paymentId, { invoiceId, reason: 'applied to the wrong invoice', date: '2026-03-20' }, f.userId
    );
    // 1120 takes back the stored cash; 2125 its release at the cent; 2150 the rest, 386.665 − 53.33 = 333.335.
    expect(await linesOf(undone.journalEntry.id)).toEqual({
      '1120': ['386.6650', '0'], '2150': ['0', '333.3350'], '2125': ['0', '53.3300'],
    });
    const inv = await query<{ due: string; paid: string }>(
      'SELECT amount_due::text AS due, amount_paid::text AS paid FROM invoices WHERE id = $1 AND entity_id = $2',
      [invoiceId, f.entityId]
    );
    expect(inv.rows[0]).toEqual({ due: '1160.0000', paid: '0.0000' });
  }, 120_000);
});

describe('payment unapply · a vendor payment of 500.005 applied before the cent rule', () => {
  let billId: string;
  let paymentId: string;

  beforeAll(async () => {
    billId = uuidv4();
    await query(
      `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                          amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, terms)
       VALUES (upper(gen_random_uuid()::text), $1,$2,'BILL-1006',$3,'CFDI-1006',1000.00,160.00,1160.00,1160.00,0,'MXN',1.0,'2026-08-15','2026-08-15','draft',$4,'PPD')`,
      [billId, f.entityId, vendorId, f.userId]
    );
    await query(
      `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
       VALUES ($1,$2,1,$3,'Servicio sintetico a credito',1,1000.00,1000.00,160.00,1160.00)`,
      [uuidv4(), billId, f.cuentas['6100']]
    );
    await approveBill(billId, f.userId, { entityId: f.entityId });
    paymentId = (await recordVendorPayment(
      {
        entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '500.00', paymentDate: '2026-08-15', paymentMethod: 'spei',
        applications: [{ documentId: billId, amountApplied: '500.00' }],
      },
      f.userId
    )).paymentId;
    // As a payment of 500.005 left its rows before part 1.
    await query(
      `UPDATE payment_applications pa SET amount_applied = 500.0050
         FROM vendor_payments vp WHERE vp.id = pa.payment_id AND vp.entity_id = $2 AND pa.payment_id = $1`,
      [paymentId, f.entityId]
    );
    await query(`UPDATE vendor_payments SET payment_amount = 500.0050 WHERE id = $1 AND entity_id = $2`, [paymentId, f.entityId]);
    await query(
      `UPDATE bills SET amount_paid = 500.0050, amount_due = 659.9950 WHERE id = $1 AND entity_id = $2`,
      [billId, f.entityId]
    );
  }, 240_000);

  it('mirrors the 500.0050 it stored: back on account and into payables, its IVA 68.97 back to 1135 at the cent', async () => {
    const undone = await unapplyVendorPayment(
      f.entityId, paymentId, { billId, reason: 'applied to the wrong bill', date: '2026-08-20' }, f.userId
    );
    expect(await linesOf(undone.journalEntry.id)).toEqual({
      '1150': ['500.0050', '0'], '2110': ['0', '500.0050'], '1135': ['68.9700', '0'], '1130': ['0', '68.9700'],
    });
    const bill = await query<{ due: string }>('SELECT amount_due::text AS due FROM bills WHERE id = $1 AND entity_id = $2', [billId, f.entityId]);
    expect(bill.rows[0].due).toBe('1160.0000');
  }, 120_000);
});

describe('entry reverse · an entry posted at four decimals before the rule', () => {
  it('is mirrored exactly as it was posted: 570.7552 cancels 570.7552', async () => {
    const old = await insertLegacyPostedEntry({
      entityId: f.entityId, date: '2026-01-31', entryType: JournalEntryType.STANDARD, userId: f.userId,
      description: 'Synthetic conversion posted at four decimals',
      lines: [
        { account_id: f.cuentas['1120'], debit_amount: '570.7552', credit_amount: null, description: 'receivable' },
        { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '570.7552', description: 'revenue' },
      ],
    });
    const mirror = await reverseJournalEntry(old.id, f.userId, { reason: 'posted twice', reversalDate: '2026-02-05' });
    expect(await linesOf(mirror.id)).toEqual({ '1120': ['0', '570.7552'], '4100': ['570.7552', '0'] });
  }, 120_000);
});

describe('entry post · a draft written at four decimals before part 2g', () => {
  it('is refused by key, naming the draft and entry edit, posts nothing, and posts once edited to the cent', async () => {
    const draft = await insertLegacyPostedEntry({
      entityId: f.entityId, date: '2026-02-10', entryType: JournalEntryType.STANDARD, userId: f.userId, posted: false,
      description: 'Synthetic accrual drafted at four decimals',
      lines: [
        { account_id: f.cuentas['6100'], debit_amount: '100.0058', credit_amount: null, description: 'expense' },
        { account_id: f.cuentas['2110'], debit_amount: null, credit_amount: '100.0058', description: 'payable' },
      ],
    });
    const e = await postJournalEntry(draft.id, f.userId).then(() => null, (x: unknown) => x as AccountingError);
    expect(e?.messageKey).toEqual({
      key: 'error.LINE_FINER_THAN_MINOR_UNIT.draft',
      params: {
        line: 1, amount: '100.0058', currency: 'MXN', decimals: 2,
        description: 'Synthetic accrual drafted at four decimals', entry: draft.entry_number,
      },
    });
    expect(e?.localized('es')).toContain(`(entry edit ${draft.entry_number})`);
    const still = await query<{ status: string }>('SELECT status FROM journal_entries WHERE id = $1 AND entity_id = $2', [draft.id, f.entityId]);
    expect(still.rows[0].status).toBe('draft');

    await updateDraftEntry(f.entityId, draft.entry_number, {
      lines: [
        { account: '6100', debit: '100.01', description: 'expense' },
        { account: '2110', credit: '100.01', description: 'payable' },
      ],
    }, f.userId);
    expect((await postJournalEntry(draft.id, f.userId)).status).toBe('posted');
    expect(await linesOf(draft.id)).toEqual({ '6100': ['100.0100', '0'], '2110': ['0', '100.0100'] });
  }, 120_000);
});

describe('the ledger of the whole spec', () => {
  it('every entry foots, and the only lines finer than a cent are the legacy figures and what undid them', async () => {
    const r = await query<{ source: string | null; n: string }>(
      `SELECT je.source_type AS source, COUNT(*)::text AS n
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1
          AND COALESCE(l.debit_amount, l.credit_amount) <> ROUND(COALESCE(l.debit_amount, l.credit_amount), 2)
        GROUP BY je.source_type, je.is_reversal ORDER BY je.source_type COLLATE "C" NULLS LAST, COUNT(*)`,
      [f.entityId]
    );
    expect(r.rows).toEqual([
      { source: 'receipt_unapplication', n: '2' },
      { source: 'vendor_unapplication', n: '2' },
      { source: null, n: '2' },
      { source: null, n: '2' },
    ]);
    const unbalanced = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM (
         SELECT je.id FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
          WHERE je.entity_id = $1 GROUP BY je.id
         HAVING SUM(COALESCE(l.debit_amount, 0)) <> SUM(COALESCE(l.credit_amount, 0))) x`,
      [f.entityId]
    );
    expect(unbalanced.rows[0].n).toBe('0');
  }, 60_000);
});
