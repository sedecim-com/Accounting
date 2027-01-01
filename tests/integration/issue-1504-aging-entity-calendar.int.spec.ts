import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice, listInvoices } from '../../src/services/ar/invoice-service.js';
import { createCreditNote, issueCreditNote, applyCreditNote } from '../../src/services/ar/credit-note-service.js';
import { amountDueAsOfSql, getCustomerById } from '../../src/services/ar/customer-service.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import {
  recordCustomerPayment, reverseCustomerPayment, recordVendorPayment, unapplyVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { getAgedPayables, getAgedReceivables } from '../../src/services/reporting/report-service.js';
import type { Invoice } from '../../src/types/index.js';

/**
 * Decision review #1504 · THE AGING AS OF A DATE READS REVERSALS, UNAPPLICATIONS
 * AND CREDIT-NOTE APPLICATIONS ON THE ENTITY'S CALENDAR.
 *
 * Código de Comercio art. 33 B asks the books to follow the trail from each
 * operation to its total, and the `zona_horaria` answer says every day the
 * system fills in is the calendar day in that zone. The database session here
 * is in UTC (the server's default; nothing under src/ sets it), the entity
 * answers America/Mexico_City (UTC−6), and every document is 10,000.00 + 16 %
 * VAT = 11,600.00, dated 15 January 2026, due the same day.
 *
 *   document   what happened                                         owed 31 Jan
 *   credited   a credit note of 11,600.00 applied at 19:30 on        0.00 (absent)
 *              31 Jan in Mexico City = 01:30 UTC on 1 Feb            (develop: 11,600.00)
 *   bounced    collected 20 Jan, the receipt reversed at 19:30 on    11,600.00
 *              31 Jan in Mexico City = 01:30 UTC on 1 Feb            (develop: absent)
 *   unapplied  a bill paid 20 Jan and unapplied on 31 Jan, the day    11,600.00, and
 *              the entity's calendar gives at 19:30 in Mexico City   absent on 30 Jan
 *
 * The first two are instants (`NOW()` of the application and of the
 * reversal): they are cut to a day in the entity's zone. The vendor
 * unapplication stores the DAY it was dated with (migrations 105 and 118):
 * it is already a day, and cutting it in Mexico City from a UTC session would
 * move it to 30 January. The payables case pins that it stays where it is.
 */

const DOC = '2026-01-15';
const CUTOFF = '2026-01-31';
/** 19:30 on 31 Jan in Mexico City (UTC−6 all year since 2022). */
const EVENING_IN_MEXICO = '2026-02-01T01:30:00Z';

let f: Fixture;
let customerId: string;
let vendorId: string;
let email: string;
let credited: Invoice;
let bounced: Invoice;
let receipt: string;
let unappliedBill: { id: string; number: string };

async function issued(): Promise<Invoice> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: DOC, due_date: DOC, currency_code: 'MXN',
    cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Service', quantity: '1', unit_price: '10000.00', tax_rate: '16' }],
    created_by: f.userId,
  });
  return (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice;
}

async function approvedBill(): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `BILL-1504-${id.slice(0, 8)}`;
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                        amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, terms)
     VALUES ($1,$2,$3,$4,$3,10000,1600,11600,11600,0,'MXN',1.0,$5,$5,'draft',$6,'PPD')`,
    [id, f.entityId, number, vendorId, DOC, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Synthetic service',1,10000,10000,1600,11600)`,
    [uuidv4(), id, f.cuentas['6100']]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, number };
}

/** The entity's answer to `zona_horaria`, changed in place (a resolved decision is not asked again). */
async function answerZone(zone: string): Promise<void> {
  const r = await query(
    `UPDATE policy_decisions SET resolved_value = $3
      WHERE tenant_id = $1 AND entity_id = $2 AND key = 'zona_horaria' AND status = 'resolved'`,
    [f.tenantId, f.entityId, zone]
  );
  expect(r.rowCount).toBe(1);
}

async function receivables(asOf: string): Promise<Record<string, string>> {
  const r = await getAgedReceivables(f.entityId, { asOfDate: asOf, reconstruct: true });
  return Object.fromEntries(r.rows.map((row) => [row.invoice_number, row.amount_due]));
}

async function payables(asOf: string): Promise<Record<string, string>> {
  const r = await getAgedPayables(f.entityId, { asOfDate: asOf, reconstruct: true });
  return Object.fromEntries(r.rows.map((row) => [row.bill_number, row.amount_due]));
}

beforeAll(async () => {
  f = await crearInquilino('issue 1504 aging on the entity calendar', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email;
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'zona_horaria', 'America/Mexico_City', email);

  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1504', 'Synthetic Customer SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-1504', 'Synthetic Vendor SA', 'SIN060101AB1', 'rfc', 'MXN', $3, $4)`,
    [vendorId, f.entityId, f.userId, f.cuentas['6100']]
  );

  credited = await issued();
  const note = await createCreditNote(
    { entity_id: f.entityId, invoice_id: credited.id, type: 'devolucion', subtotal: '10000.00', tax_amount: '1600.00' },
    f.userId
  );
  await issueCreditNote(f.entityId, note.id, f.userId);
  await applyCreditNote(f.entityId, note.id, [{ invoiceId: credited.id, amount: '11600.00' }], f.userId);
  // An application written before `applied_on`, which states no day: the clock `NOW()` would have written that evening.
  await query(`UPDATE credit_note_applications SET applied_on = NULL, created_at = $1 WHERE invoice_id = $2`, [EVENING_IN_MEXICO, credited.id]);

  bounced = await issued();
  receipt = (await recordCustomerPayment(
    {
      entityId: f.entityId, counterpartyId: customerId, paymentAmount: '11600.00', paymentDate: '2026-01-20',
      paymentMethod: 'spei', applications: [{ documentId: bounced.id, amountApplied: '11600.00' }],
    },
    f.userId
  )).paymentId;
  await reverseCustomerPayment(f.entityId, receipt, { reason: 'NSF' }, f.userId);
  // The reversal marks the receipt and closes its allocations with one NOW().
  await query(`UPDATE customer_payments SET reversed_at = $1 WHERE id = $2`, [EVENING_IN_MEXICO, receipt]);
  await query(`UPDATE payment_allocations SET unapplied_at = $1 WHERE payment_id = $2`, [EVENING_IN_MEXICO, receipt]);

  unappliedBill = await approvedBill();
  const paid = (await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '11600.00', paymentDate: '2026-01-20', paymentMethod: 'spei',
      applications: [{ documentId: unappliedBill.id, amountApplied: '11600.00' }],
    },
    f.userId
  )).paymentId;
  // At 19:30 in Mexico City the entity's calendar says 31 January (MNE-001-678).
  await unapplyVendorPayment(
    f.entityId, paid, { billId: unappliedBill.id, reason: 'Synthetic: applied to the wrong bill', date: CUTOFF }, f.userId
  );
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the receivables aging as of a date reads the evening on the entity calendar (#1504)', () => {
  it('the session is in UTC, as the acceptance states', async () => {
    expect((await query<{ tz: string }>(`SELECT current_setting('TimeZone') AS tz`)).rows[0].tz).toMatch(/^(Etc\/)?UTC$/);
  });

  it('an invoice settled by a credit note applied at 19:30 on 31 Jan in Mexico City is absent at 31 Jan', async () => {
    const rows = await receivables(CUTOFF);
    expect(rows[credited.invoice_number]).toBeUndefined();
    expect((await receivables('2026-01-30'))[credited.invoice_number]).toBe('11600.0000');
  });

  it('a receipt reversed at 19:30 on 31 Jan in Mexico City no longer settles the invoice at 31 Jan', async () => {
    expect((await receivables(CUTOFF))[bounced.invoice_number]).toBe('11600.0000');
    expect((await receivables('2026-01-30'))[bounced.invoice_number]).toBeUndefined();
  });

  it('customer show --as-of and invoice list --as-of read the same day as the aging', async () => {
    const card = await getCustomerById(customerId, entityScope(f.tenantId, f.entityId), {
      withBalance: true, includeDocuments: true, asOf: CUTOFF,
    });
    const open = card!.open_invoices as Array<{ invoice_number: string; amount_due: string }>;
    expect(open.map((d) => [d.invoice_number, d.amount_due])).toEqual([[bounced.invoice_number, '11600.0000']]);
    expect(Number(card!.open_balance)).toBe(11600);

    const listed = await listInvoices(f.entityId, { asOf: CUTOFF, withAging: true });
    const asOf = Object.fromEntries(
      (listed.rows as Array<Invoice & { amount_due_as_of: string }>).map((r) => [r.invoice_number, r.amount_due_as_of])
    );
    expect(asOf[credited.invoice_number]).toBe('0.0000');
    expect(asOf[bounced.invoice_number]).toBe('11600.0000');
  });

  it("the day follows the entity's own zona_horaria answer, not a fixed zone", async () => {
    // 23:30 on 31 Jan in Mexico City is 00:30 on 1 Feb in Cancún (UTC−5).
    await query(`UPDATE credit_note_applications SET applied_on = NULL, created_at = '2026-02-01T05:30:00Z' WHERE invoice_id = $1`, [credited.id]);
    try {
      expect((await receivables(CUTOFF))[credited.invoice_number]).toBeUndefined();
      await answerZone('America/Cancun');
      expect((await receivables(CUTOFF))[credited.invoice_number]).toBe('11600.0000');
      expect((await receivables('2026-02-01'))[credited.invoice_number]).toBeUndefined();
    } finally {
      await answerZone('America/Mexico_City');
      await query(`UPDATE credit_note_applications SET applied_on = NULL, created_at = $1 WHERE invoice_id = $2`, [EVENING_IN_MEXICO, credited.id]);
    }
  });

  it("the day does not depend on the database session's zone", async () => {
    // 00:30 on 1 Feb in Mexico City is 22:30 on 31 Jan in Los Angeles: a
    // session there must not close the reversed receipt's allocation a day early.
    const late = '2026-02-01T06:30:00Z';
    await query(`UPDATE customer_payments SET reversed_at = $1 WHERE id = $2`, [late, receipt]);
    await query(`UPDATE payment_allocations SET unapplied_at = $1 WHERE payment_id = $2`, [late, receipt]);
    try {
      const due = await withTransaction(async (client) => {
        await client.query(`SET LOCAL TimeZone = 'America/Los_Angeles'`);
        const r = await client.query<{ due: string }>(
          `SELECT ${amountDueAsOfSql('$2', '$3')} AS due FROM invoices i WHERE i.id = $1 AND i.entity_id = $4`,
          [bounced.id, CUTOFF, 'America/Mexico_City', f.entityId]
        );
        return r.rows[0].due;
      });
      expect(due).toBe('0.0000');
    } finally {
      await query(`UPDATE customer_payments SET reversed_at = $1 WHERE id = $2`, [EVENING_IN_MEXICO, receipt]);
      await query(`UPDATE payment_allocations SET unapplied_at = $1 WHERE payment_id = $2`, [EVENING_IN_MEXICO, receipt]);
    }
  });
});

describe('the payables aging keeps the day a vendor unapplication was dated with (#1504)', () => {
  it('a bill unapplied on 31 Jan is owed at 31 Jan and was settled at 30 Jan', async () => {
    expect((await payables(CUTOFF))[unappliedBill.number]).toBe('11600.0000');
    expect((await payables('2026-01-30'))[unappliedBill.number]).toBeUndefined();
  });
});
