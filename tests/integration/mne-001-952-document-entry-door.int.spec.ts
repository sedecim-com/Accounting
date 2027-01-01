import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import journalEntriesRouter from '../../src/api/rest/routes/journal-entries.js';
import {
  createJournalEntry, drainAttestations, reverseJournalEntry, voidJournalEntry,
} from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice, voidInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill, createBill, voidBill } from '../../src/services/ap/bill-service.js';
import {
  recordCustomerPayment, recordVendorPayment, reverseCustomerPayment, reverseVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-952 (#1079) · A DOCUMENT'S ENTRY IS REVERSED BY ITS DOCUMENT.
//
// NIF B-1 (cited in migration 041): a posted fact is corrected by reversal,
// and the reversal of a document's entry is the document's. The issue's case:
// a bill of 10,000.00 + 1,600.00 = 11,600.00, paid in full. `entry reverse` on
// the payment's entry used to post its mirror and leave the payment
// `completed` and the bill `paid`. Now the two unitary doors and both REST
// routes refuse by key, naming the document's command, and write nothing; a
// manual entry is reversed as before; and the documents' own doors, which
// reverse through the InTx cores, still work. Every party is synthetic.
// ============================================================

type Row = Record<string, unknown>;
const REASON = 'Captured on the wrong document';
let f: Fixture;
let customerId: string;
let vendorId: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;
const entries = async () => Number((await rows<{ n: string }>(
  `SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId]))[0].n);
const entryOf = async (id: string) => (await rows<{ entry_number: string; source_type: string; reversed_by_entry_id: string | null; status: string }>(
  `SELECT entry_number, source_type, reversed_by_entry_id, status FROM journal_entries WHERE id = $1 AND entity_id = $2`,
  [id, f.entityId]
))[0];
const stateOf = async (table: string, id: string) => (await rows<{ status: string }>(
  `SELECT status FROM ${table} WHERE id = $1 AND entity_id = $2`, [id, f.entityId]
))[0].status;

/** An invoice of 10,000.00 + 1,600.00, issued and posted on 2026-08-15. */
async function sale(): Promise<{ id: string; entryId: string }> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-08-15', due_date: '2026-08-15', currency_code: 'MXN',
    cfdi_metodo_pago: 'PPD', created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Synthetic sale', quantity: '1', unit_price: '10000.00', tax_rate: '16.0000' }],
  });
  const issued = await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return { id: issued.invoice.id, entryId: issued.invoice.journal_entry_id! };
}

/** The approved bill of 10,000.00 + 1,600.00 dated 2026-08-15. */
async function bill(): Promise<{ id: string; entryId: string }> {
  const draft = await createBill({
    entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: '2026-08-15', due_date: '2026-08-15',
    currency_code: 'MXN', vendor_invoice_number: `F-${uuidv4().slice(0, 8)}`,
    lines: [{ account_id: f.cuentas['6100'], unit_price: '10000.00', tax_amount: '1600.00' }],
  });
  const { entry } = await approveBill(draft.id, f.userId, { entityId: f.entityId });
  return { id: draft.id, entryId: entry!.id };
}

const collect = (invoiceId: string) => recordCustomerPayment(
  { entityId: f.entityId, counterpartyId: customerId, paymentAmount: '11600.00', paymentDate: '2026-08-20',
    paymentMethod: 'spei', applications: [{ documentId: invoiceId, amountApplied: '11600.00' }] },
  f.userId
);
const pay = (billId: string) => recordVendorPayment(
  { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '11600.00', paymentDate: '2026-08-20',
    paymentMethod: 'spei', applications: [{ documentId: billId, amountApplied: '11600.00' }] },
  f.userId
);

/** A manual entry of 500.00: bank debit, receivable credit. */
const manual = () => createJournalEntry(
  f.entityId, '2026-08-15', JournalEntryType.STANDARD, 'MNE-001-952 manual entry',
  [
    { account_id: f.roles.banco, debit_amount: '500.00', credit_amount: null, description: 'cargo' },
    { account_id: f.roles.cxc, debit_amount: null, credit_amount: '500.00', description: 'abono' },
  ],
  f.userId, { autoPost: true }
);

const refusedNaming = (entry: string, source: string, command: string) => ({
  code: 'DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
  messageKey: { key: 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR', params: { entry, source, command } },
});

beforeAll(async () => {
  f = await crearInquilino('MNE-001-952 document entry door', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-952', 'Cliente Sintetico Puerta SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-952', 'Servicios Sinteticos SA', 'SIN060101AB1', 'rfc', 'MXN', $3, $4)`,
    [vendorId, f.entityId, f.userId, f.cuentas['6100']]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe("the two unitary doors refuse a document's entry and name the document's command", () => {
  it("the payment of 11,600.00: reverse and void are refused naming `payment reverse`; the payment stays completed, the bill paid, nothing written", async () => {
    const b = await bill();
    const paid = await pay(b.id);
    const entryId = paid.journalEntry!.id;
    const { entry_number } = await entryOf(entryId);
    const before = await entries();

    await expect(reverseJournalEntry(entryId, f.userId, { reason: REASON }))
      .rejects.toMatchObject(refusedNaming(entry_number, 'vendor_payment', 'payment reverse'));
    await expect(voidJournalEntry(entryId, f.userId, REASON))
      .rejects.toMatchObject(refusedNaming(entry_number, 'vendor_payment', 'payment reverse'));

    expect(await entries()).toBe(before);
    expect(await entryOf(entryId)).toMatchObject({ status: 'posted', reversed_by_entry_id: null });
    expect(await stateOf('vendor_payments', paid.paymentId)).toBe('completed');
    expect(await stateOf('bills', b.id)).toBe('paid');
  });

  it('the invoice, the bill and the receipt are refused naming `invoice void`, `bill void` and `receipt reverse`', async () => {
    const inv = await sale();
    const b = await bill();
    const receipt = await collect((await sale()).id);
    const cases: Array<[string, string, string]> = [
      [inv.entryId, 'invoice', 'invoice void'],
      [b.entryId, 'bill', 'bill void'],
      [receipt.journalEntry!.id, 'customer_payment', 'receipt reverse'],
    ];
    const before = await entries();
    for (const [id, source, command] of cases) {
      const { entry_number } = await entryOf(id);
      await expect(reverseJournalEntry(id, f.userId), source).rejects.toMatchObject(refusedNaming(entry_number, source, command));
      await expect(voidJournalEntry(id, f.userId, REASON), source).rejects.toMatchObject(refusedNaming(entry_number, source, command));
      expect(await entryOf(id)).toMatchObject({ status: 'posted', reversed_by_entry_id: null });
    }
    expect(await entries()).toBe(before);
  });

  it('the refusal reads in Spanish under es-MX, naming the command', async () => {
    const b = await bill();
    const err = (await reverseJournalEntry(b.entryId, f.userId).catch((e: unknown) => e)) as { localized: (l: 'es' | 'en') => string };
    expect(err.localized('es')).toMatch(/es de un documento \(bill\).*mnemosine bill void/);
    expect(err.localized('en')).toMatch(/belongs to a document \(bill\).*mnemosine bill void/);
  });

  it('a manual entry is reversed and voided as today', async () => {
    const one = await manual();
    const mirror = await reverseJournalEntry(one.id, f.userId, { reason: REASON });
    expect((await entryOf(one.id)).reversed_by_entry_id).toBe(mirror.id);
    const two = await manual();
    await voidJournalEntry(two.id, f.userId, REASON);
    expect((await entryOf(two.id)).reversed_by_entry_id).not.toBeNull();
  });
});

describe('both REST routes refuse the same way', () => {
  it('POST /:id/reverse and /:id/void answer 422 DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR naming `payment reverse`; a manual entry still answers 201 and 200', async () => {
    const b = await bill();
    const paid = await pay(b.id);
    const entryId = paid.journalEntry!.id;
    const one = await manual();
    const two = await manual();
    const before = await entries();
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(f));
    try {
      for (const [path, body] of [['reverse', {}], ['void', { reason: REASON }]] as const) {
        const r = await pedir(s, 'POST', `/v1/journal-entries/${entryId}/${path}`, body);
        expect(r.status, path).toBe(422);
        const [error] = r.body.errors as Array<{ code: string; message: string }>;
        expect(error.code).toBe('DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR');
        expect(error.message).toContain('mnemosine payment reverse');
      }
      expect(await entries()).toBe(before);
      expect((await pedir(s, 'POST', `/v1/journal-entries/${one.id}/reverse`, {})).status).toBe(201);
      expect((await pedir(s, 'POST', `/v1/journal-entries/${two.id}/void`, { reason: REASON })).status).toBe(200);
    } finally {
      await s.cerrar();
    }
    expect(await entryOf(entryId)).toMatchObject({ status: 'posted', reversed_by_entry_id: null });
  });
});

describe("the documents' own doors still reverse their entries", () => {
  it('invoice void, bill void, receipt reverse and payment reverse each mirror their entry', async () => {
    const inv = await sale();
    await voidInvoice(inv.id, f.userId, { entityId: f.entityId, reason: REASON });
    expect((await entryOf(inv.entryId)).reversed_by_entry_id).not.toBeNull();

    const b = await bill();
    await voidBill(b.id, f.userId, { entityId: f.entityId, reason: REASON });
    expect((await entryOf(b.entryId)).reversed_by_entry_id).not.toBeNull();

    const receipt = await collect((await sale()).id);
    await reverseCustomerPayment(f.entityId, receipt.paymentId, { reason: REASON }, f.userId);
    expect((await entryOf(receipt.journalEntry!.id)).reversed_by_entry_id).not.toBeNull();

    const paid = await pay((await bill()).id);
    await reverseVendorPayment(f.entityId, paid.paymentId, { reason: REASON }, f.userId);
    expect((await entryOf(paid.journalEntry!.id)).reversed_by_entry_id).not.toBeNull();
  });
});
