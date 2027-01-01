import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill, voidBill } from '../../src/services/ap/bill-service.js';
import {
  recordVendorPayment, applyVendorPayment, unapplyVendorPayment, reverseVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { getAgedPayables } from '../../src/services/reporting/report-service.js';
import reportsRouter from '../../src/api/rest/routes/reports.js';
import { buildReportTools } from '../../src/ai/tools/report-tools.js';
import type { AgentContext } from '../../src/ai/context.js';

/**
 * MNE-001-649 (#596) · THE AGED PAYABLES AS OF A DATE SHOW WHAT WAS OWED THAT
 * DAY.
 *
 * An entity in pesos. Every bill is 1 000.00 + 160.00 = 1 160.00, dated
 * 10 Aug and due 25 Aug unless it says otherwise; the cutoff is 31 Aug (6 days
 * overdue); «today» is the day the spec runs, after every event.
 *
 *   bill          total        what happened                          owed 31 Aug   owed today
 *   paidAfter     1 160        paid on 5 Sep                          1 160         —
 *   partly        2 320        1 000 on 20 Aug, 1 320 on 10 Sep        1 320         —
 *   reversed      1 160        paid 20 Aug, payment reversed 5 Sep    —             1 160
 *   unapplied     1 160        paid 15 Aug, unapplied 25 Aug          1 160         1 160
 *   discounted    1 160        1 100 + 60 of discount on 5 Sep        1 160         —
 *   shortPaid     1 160        1 000 applied 25 Aug, closed short     —             —
 *   credited      9 280        inbox CFDI of 20 Aug; note of 2 320
 *                              dated 10 Sep                           9 280         6 960
 *   bornPaid      3 000        paid on the spot: never a payable      —             —
 *   voided        1 160        voided today                           1 160         —
 *   later         1 160        dated 3 Sep                            —             1 160
 *   dollars       USD 1 000    at 17.50, nothing happened             USD 1 000     USD 1 000
 *
 * 31 Aug: MXN 1 160 + 1 320 + 1 160 + 1 160 + 9 280 + 1 160 = 15 240 in six
 * bills; USD 1 000 × 17.50 = 17 500; book value 32 740.
 * Today: MXN 1 160 + 1 160 + 6 960 + 1 160 = 10 440 in four; book 27 940.
 *
 * Before this task the listing «as of 31 Aug» printed today's balances with
 * August's ageing: paidAfter was not in it, and reversed was.
 */

const DOC = '2026-08-10';
const DUE = '2026-08-25';
const CUTOFF = '2026-08-31';
const VENDOR_RFC = 'SIN060101AB1';

const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const BILL_XML = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml');
const NOTE_XML = cfdi('golden', 'cfdi', 'nota-credito-ppd.xml');
const inbox = new PreRegistrationService();

let f: Fixture;
let ctx: AgentContext;
let vendorId: string;
let today: string;
const bill: Record<string, { id: string; number: string }> = {};

/** A bill through `bill approve`: drafted, then approved, which posts it. */
async function approved(subtotal = '1000.00', vat = '160.00', date = DOC): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `BILL-649-${id.slice(0, 8)}`;
  const total = (Number(subtotal) + Number(vat)).toFixed(2);
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                        amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, terms)
     VALUES ($1,$2,$3,$4,$3,$5,$6,$7,$7,0,'MXN',1.0,$8,$9,'draft',$10,'PPD')`,
    [id, f.entityId, number, vendorId, subtotal, vat, total, date, date === DOC ? DUE : date, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Synthetic service',1,$4,$4,$5,$6)`,
    [uuidv4(), id, f.cuentas['6100'], subtotal, vat, total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, number };
}

/** `payment create` of `amount` applied to the bill on `date`; the payment id. */
async function pay(billId: string, amount: string, date: string, discount?: string): Promise<string> {
  const r = await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei',
      applications: [{ documentId: billId, amountApplied: amount, ...(discount ? { discountAmount: discount } : {}) }],
    },
    f.userId
  );
  return r.paymentId;
}

/** bill number → [currency, amount due, book value, days overdue]. */
function byNumber(rows: Array<{ bill_number: string; currency_code: string; amount_due: string; book_amount_due: string; days_overdue: number }>) {
  return Object.fromEntries(rows.map((r) => [r.bill_number, [r.currency_code, r.amount_due, r.book_amount_due, r.days_overdue]]));
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-649 aged payables as of', { runningYearOpen: true });
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-649', tenantId: f.tenantId,
    currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const email = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email;
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'lineas_factura_desde', 'conceptos_cfdi', email);
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-649', 'Synthetic Vendor SA', $3, 'rfc', 'MXN', $4, $5)`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100']]
  );
  today = (await query<{ d: string }>(`SELECT CURRENT_DATE::text AS d`)).rows[0].d;

  bill.paidAfter = await approved();
  await pay(bill.paidAfter.id, '1160.00', '2026-09-05');

  bill.partly = await approved('2000.00', '320.00');
  await pay(bill.partly.id, '1000.00', '2026-08-20');
  await pay(bill.partly.id, '1320.00', '2026-09-10');

  bill.reversed = await approved();
  await reverseVendorPayment(
    f.entityId, await pay(bill.reversed.id, '1160.00', '2026-08-20'),
    { reason: 'Synthetic: the transfer came back', date: '2026-09-05' }, f.userId
  );

  bill.unapplied = await approved();
  await unapplyVendorPayment(
    f.entityId, await pay(bill.unapplied.id, '1160.00', '2026-08-15'),
    { billId: bill.unapplied.id, reason: 'Synthetic: applied to the wrong bill', date: '2026-08-25' }, f.userId
  );

  bill.discounted = await approved();
  await pay(bill.discounted.id, '1100.00', '2026-09-05', '60.00');

  bill.shortPaid = await approved();
  const onAccount = (await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1000.00', paymentDate: '2026-08-15', paymentMethod: 'spei', applications: [], onAccount: true },
    f.userId
  )).paymentId;
  await applyVendorPayment(
    f.entityId, onAccount, [{ documentId: bill.shortPaid.id, amountApplied: '1000.00' }], f.userId,
    { modo: 'residual', shortPayReason: 'Synthetic agreed deduction', date: '2026-08-25' }
  );

  // The inbox: a PPD CFDI of 9 280 dated 20 Aug, and a note of 2 320 that names it, dated 10 Sep.
  const billUuid = uuidv4().toUpperCase();
  const up = await inbox.processXMLUpload(
    f.entityId,
    BILL_XML.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', billUuid).replace('Folio="2001"', `Folio="${billUuid.slice(0, 8)}"`),
    'manual_upload', f.userId
  );
  const credited = (await inbox.processToAccounting(up.preRegistration, f.userId)).bill as { id: string; bill_number: string };
  bill.credited = { id: credited.id, number: credited.bill_number };
  const noteUuid = uuidv4().toUpperCase();
  const note = await inbox.processXMLUpload(
    f.entityId,
    NOTE_XML.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', noteUuid).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', billUuid)
      .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${noteUuid.slice(0, 8)}"`).replaceAll('2026-08-20', '2026-09-10'),
    'manual_upload', f.userId
  );
  await inbox.processToAccounting(note.preRegistration, f.userId);

  // As the inbox writes a CFDI approved with its debit to the bank: paid at
  // birth, with no application row and an entry that never touched payables.
  const bornPaid = uuidv4();
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, subtotal, tax_amount, total_amount, amount_due, amount_paid,
                        currency_code, exchange_rate, bill_date, due_date, status, created_by)
     VALUES ($1,$2,'BILL-649-SPOT',$3,3000,0,3000,0,3000,'MXN',1,$4,$4,'paid',$5)`,
    [bornPaid, f.entityId, vendorId, DOC, f.userId]
  );
  bill.bornPaid = { id: bornPaid, number: 'BILL-649-SPOT' };

  bill.voided = await approved();
  await voidBill(bill.voided.id, f.userId, { entityId: f.entityId, reason: 'Synthetic: entered twice' });

  bill.later = await approved('1000.00', '160.00', '2026-09-03');

  const dollars = uuidv4();
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, subtotal, tax_amount, total_amount, amount_due, amount_paid,
                        currency_code, exchange_rate, bill_date, due_date, status, created_by)
     VALUES ($1,$2,'BILL-649-USD',$3,1000,0,1000,1000,0,'USD',17.5,$4,$5,'posted',$6)`,
    [dollars, f.entityId, vendorId, DOC, DUE, f.userId]
  );
  bill.dollars = { id: dollars, number: 'BILL-649-USD' };
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

/** Days the credited bill is overdue at `date`: its due date is the inbox's, not ours. */
async function creditedOverdue(date: string): Promise<number> {
  return (await query<{ d: number }>(
    `SELECT ($1::date - due_date) AS d FROM bills WHERE id = $2 AND entity_id = $3`, [date, bill.credited.id, f.entityId]
  )).rows[0].d;
}

describe('MNE-001-649 · aged payables as of the cutoff', () => {
  it('a bill paid after the cutoff is listed with what was owed that day; one whose payment was reversed after it is not', async () => {
    const aging = await getAgedPayables(f.entityId, { asOfDate: CUTOFF, order: 'overdue', reconstruct: true });
    const rows = byNumber(aging.rows);
    expect(rows[bill.paidAfter.number]).toEqual(['MXN', '1160.0000', '1160.0000', 6]);
    expect(rows[bill.reversed.number]).toBeUndefined();
    expect(aging.balance_basis).toBe('as_of_date');
  });

  it('every bill reads what it owed on 31 Aug, aged against 31 Aug, and nothing else is listed', async () => {
    const aging = await getAgedPayables(f.entityId, { asOfDate: CUTOFF, order: 'overdue', reconstruct: true });
    expect(byNumber(aging.rows)).toEqual({
      [bill.paidAfter.number]: ['MXN', '1160.0000', '1160.0000', 6],
      [bill.partly.number]: ['MXN', '1320.0000', '1320.0000', 6],
      [bill.unapplied.number]: ['MXN', '1160.0000', '1160.0000', 6],
      [bill.discounted.number]: ['MXN', '1160.0000', '1160.0000', 6],
      [bill.credited.number]: ['MXN', '9280.0000', '9280.0000', await creditedOverdue(CUTOFF)],
      [bill.voided.number]: ['MXN', '1160.0000', '1160.0000', 6],
      [bill.dollars.number]: ['USD', '1000.0000', '17500.0000', 6],
    });
    expect(aging.totals_by_currency).toEqual([
      { currency_code: 'MXN', documents: 6, amount_due: '15240.0000', book_amount_due: '15240.0000' },
      { currency_code: 'USD', documents: 1, amount_due: '1000.0000', book_amount_due: '17500.0000' },
    ]);
    expect(aging.total_book_amount_due).toBe('32740.0000');
  });

  it('as of today it is the maintained balances, document by document', async () => {
    const dated = await getAgedPayables(f.entityId, { asOfDate: today, order: 'overdue', reconstruct: true });
    const current = await getAgedPayables(f.entityId, { asOfDate: today, order: 'overdue' });
    expect(current.balance_basis).toBe('current');
    expect(byNumber(dated.rows)).toEqual(byNumber(current.rows));
    expect(Object.keys(byNumber(dated.rows)).sort()).toEqual(
      [bill.reversed.number, bill.unapplied.number, bill.credited.number, bill.later.number, bill.dollars.number].sort()
    );
    expect(byNumber(dated.rows)[bill.credited.number].slice(0, 3)).toEqual(['MXN', '6960.0000', '6960.0000']);
    expect(dated.total_book_amount_due).toBe('27940.0000');
  });
});

describe('MNE-001-649 · the same reading over REST and for the agent', () => {
  it('GET /v1/reports/aged-payables with as_of_date reads that day; without it, today', async () => {
    const s = await levantar([['/v1/reports', reportsRouter]], sesionDe(f));
    try {
      interface Published { balance_basis: string; total_book_amount_due: string; bills: Array<{ bill_number: string; amount_due: string }> }
      const dated = (await pedir(s, 'GET', `/v1/reports/aged-payables?entity_id=${f.entityId}&as_of_date=${CUTOFF}`)).body.data as Published;
      expect(dated.balance_basis).toBe('as_of_date');
      expect(dated.total_book_amount_due).toBe('32740.0000');
      expect(dated.bills.find((b) => b.bill_number === bill.paidAfter.number)?.amount_due).toBe('1160.0000');

      const current = (await pedir(s, 'GET', `/v1/reports/aged-payables?entity_id=${f.entityId}`)).body.data as Published;
      expect(current.balance_basis).toBe('current');
      expect(current.total_book_amount_due).toBe('27940.0000');
    } finally {
      await s.cerrar();
    }
  });

  it("the agent's get_aged_payables with as_of_date: 32 740 in the books that day, and it says which balances it read", async () => {
    const tool = buildReportTools(ctx).find((t) => t.name === 'get_aged_payables') as unknown as {
      run: (input: { as_of_date?: string }) => Promise<string>;
    };
    const dated = await tool.run({ as_of_date: CUTOFF });
    expect(dated).toContain('"total_due":"32740.00"');
    expect(dated).toContain(bill.paidAfter.number);
    expect(dated).toContain('"balance_basis":"as_of_date"');
    const current = await tool.run({});
    expect(current).toContain('"balance_basis":"current"');
    expect(current).toContain('"total_due":"27940.00"');
  });
});
