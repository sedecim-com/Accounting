import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { recordVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { draftIvaSettlement } from '../../src/services/fiscal/iva-settlement.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';

// ============================================================
// MNE-001-909 AND MNE-001-915 · THE MONTH'S DETERMINATION EMPTIES THE ACCOUNT
// OF THE PARKED VAT, AGAINST POSTGRES. Synthetic; every figure by hand.
//
// Fees of 10,000.00 + 1,600.00 with 1,066.67 of VAT withheld leave 533.33 in
// 1130 and 1,066.67 in 1137 when paid. The paper credits the 1,066.67 in the
// month after, inside its rate lines, so the determination must take it out of
// 1137; what a payment before migration 408 left whole in 1130 leaves 1130.
// After each month's entry 1130 holds only what a later month credits.
// ============================================================

let f: Fixture;
let customerId: string;
let vendorId: string;
let email: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });
const paper = (month: number) => buildIvaWorkpaper({ ...scope(), year: 2026, month });
const tieOut = async (month: number) => (await paper(month)).findings.filter((h) => h.codigo === 'IVA-WP-CREDITABLE-VS-LEDGER');

async function sale(date: string, price: string): Promise<void> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, currency_code: 'MXN', cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Service', quantity: '1', unit_price: price, tax_rate: '16' }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}

async function paid(date: string, amount: string, bill: { subtotal: string; vat: string; withheld?: { isr: string; vat: string } }) {
  const b = await seedBill(f, { vendorId, method: 'PPD', vatCode: '1135', date, ...bill });
  const p = await recordVendorPayment({
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei',
    applications: [{ documentId: b.id, amountApplied: amount }],
  }, f.userId);
  return { bill: b.id, payment: p.paymentId };
}
const fees = (date: string) => paid(date, '9533.33', { subtotal: '10000.00', vat: '1600.00', withheld: { isr: '1000.00', vat: '1066.67' } });
const unapply = (p: { bill: string; payment: string }, date: string) =>
  unapplyVendorPayment(f.entityId, p.payment, { billId: p.bill, reason: 'Synthetic: wrong bill', date }, f.userId);

/** The withholdings return of a month, in whole units and paid in full: its ISR and its VAT. */
async function remitted(period: string, filedOn: string, isr: number, vat: number): Promise<void> {
  await recordFiledReturn(entityScope(f.tenantId, f.entityId), {
    obligation: 'withholdings', period, filedOn, acknowledgementNumber: `OP-SYN-909-${period}`,
    amountPayable: `${isr + vat}.00`, withheldVatPayable: `${vat}.00`, paidOn: filedOn, amountPaid: `${isr + vat}.00`, recordedBy: f.userId,
  });
}

/** Drafts and posts the month's determination: its lines, `code net`, debit positive. */
async function settle(period: string): Promise<string[]> {
  const { draftId, plan } = await draftIvaSettlement(scope(), period);
  await approveDraft(await resolveEntity(f.entityId), draftId, await resolveReviewer(f.tenantId, email), 'Synthetic determination');
  return plan.lines.map((l) => `${l.accountCode} ${(Number(l.debit) - Number(l.credit)).toFixed(2)}`);
}

/** What 1130 and 1137 hold at the end of a day. */
async function held(until: string): Promise<string> {
  const { rows } = await query<{ v: string }>(
    `SELECT string_agg(a.code || ' ' || x.b, ', ' ORDER BY a.code) AS v FROM accounts a
       CROSS JOIN LATERAL (SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS b
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE l.account_id = a.id AND je.status = 'posted' AND je.entry_date <= $2::date) x
      WHERE a.entity_id = $1 AND a.code IN ('1130', '1137')`,
    [f.entityId, until]
  );
  return rows[0].v;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-909 settles the parked VAT');
  await seedPolicies({ tenantId: f.tenantId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  [customerId, vendorId] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-909', 'Synthetic Customer', 'MXN', $3)`, [customerId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-909', 'Synthetic Fees', 'PSI010101AA1', 'rfc', 'MXN', $3)`, [vendorId, f.entityId, f.userId]
  );
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the determination of the month after credits 1137 for what the payment parked, and 1130 for what it did not', () => {
  it('January credits only what was paid to the vendors: 533.33 and 53.33 out of 1130', async () => {
    await sale('2026-01-05', '20000');
    await fees('2026-01-20');
    // Paid with no account for the role, as before migration 408: the whole 160.00 stays in 1130.
    const role = await query<{ tenant_id: string; account_id: string }>(
      `DELETE FROM account_roles WHERE entity_id = $1 AND role = 'iva_retenido_por_acreditar' RETURNING tenant_id, account_id`, [f.entityId]);
    await paid('2026-01-21', '953.33', { subtotal: '1000.00', vat: '160.00', withheld: { isr: '100.00', vat: '106.67' } });
    await query(`INSERT INTO account_roles (tenant_id, entity_id, role, account_id) VALUES ($1, $2, 'iva_retenido_por_acreditar', $3)`,
      [role.rows[0].tenant_id, f.entityId, role.rows[0].account_id]);
    expect(await settle('2026-01')).toEqual(['2120 3200.00', '1130 -586.66', '2122 -2613.34']);
    expect(await held('2026-01-31')).toBe('1130 106.67, 1137 1066.67');
  });

  it('February credits the 1,173.34 remitted: 1,066.67 out of 1137 and 106.67 out of 1130, and both are empty', async () => {
    await remitted('2026-01', '2026-02-17', 1100, 1173);
    await sale('2026-02-05', '10000');
    const before = await tieOut(2);
    expect(await settle('2026-02')).toEqual(['2120 1600.00', '1130 -106.67', '1137 -1066.67', '2122 -426.66']);
    expect(await held('2026-02-28')).toBe('1130 0.00, 1137 0.00');
    // Posted, the determination changes nothing the paper says.
    expect(await tieOut(2)).toEqual(before);
  });
});

describe('a payment undone gives back each part to the account it left', () => {
  it('April debits 1130 for a plain bill undone while it credits 1137, and the paper still reads its own entry out', async () => {
    const [f2, plain] = [await fees('2026-03-10'), await paid('2026-03-11', '1160.00', { subtotal: '1000.00', vat: '160.00' })];
    expect(await settle('2026-03')).toEqual(['1130 -693.33', '1131 693.33']);
    await remitted('2026-03', '2026-04-17', 1000, 1067);
    await unapply(plain, '2026-04-20');
    expect(await tieOut(4)).toEqual([]);
    expect(await settle('2026-04')).toEqual(['1130 160.00', '1137 -1066.67', '1131 906.67']);
    expect([await held('2026-04-30'), await tieOut(4)]).toEqual(['1130 0.00, 1137 0.00', []]);
    // Undone after it was credited: both parts come back out of the month that undid it.
    await unapply(f2, '2026-05-06');
    expect(await settle('2026-05')).toEqual(['1130 533.33', '1137 1066.67', '2122 -1600.00']);
    expect(await held('2026-05-31')).toBe('1130 0.00, 1137 0.00');
  });

  it('undone in the very month that credits it, 1137 is already empty and 1130 alone is settled', async () => {
    const f3 = await fees('2026-06-10');
    expect(await settle('2026-06')).toEqual(['1130 -533.33', '1131 533.33']);
    await remitted('2026-06', '2026-07-17', 1000, 1067);
    await unapply(f3, '2026-07-20');
    expect(await settle('2026-07')).toEqual(['1130 533.33', '2122 -533.33']);
    expect(await held('2026-07-31')).toBe('1130 0.00, 1137 0.00');
  });
});
