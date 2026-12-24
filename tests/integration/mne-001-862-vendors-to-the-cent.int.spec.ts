import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  recordVendorPayment,
  applyVendorPayment,
  unapplyVendorPayment,
} from '../../src/services/payments/payment-service.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-862 part 2d (#1066) · THE VENDOR SIDE POSTS CENTS, AGAINST POSTGRES.
//
// A PPD bill of 1,000.00 + 160.00 paid in 500.00, 500.00 and 160.00 released
// 68.9655, 68.9655 and 22.0690 of IVA: lines the Anexo 24 declares as 68.97,
// 68.97 and 22.07, a cent above the 160.00 parked. By hand, the cumulative
// targets are 160 × 500 / 1,160 = 68.9655 → 68.97 and 160 × 1,000 / 1,160 =
// 137.9310 → 137.93, so the parts are 68.97, 68.96 and 22.07. Every party is
// synthetic.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.vendor_amount_minor_unit';
const DAY = '2026-08-15';

let f: Fixture;
let vendorId: string;

async function ppdBill(): Promise<string> {
  const billId = uuidv4();
  const tag = uuidv4().slice(0, 8);
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                        amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text), $1,$2,$3,$4,$5,1000.00,160.00,1160.00,1160.00,0,'MXN',1.0,$6,$6,'draft',$7,'PPD')`,
    [billId, f.entityId, `BILL-${tag}`, vendorId, `CFDI-${tag}`, DAY, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio sintetico a credito',1,1000.00,1000.00,160.00,1160.00)`,
    [uuidv4(), billId, f.cuentas['6100']]
  );
  await approveBill(billId, f.userId, { entityId: f.entityId });
  return billId;
}

const pay = (billId: string, amount: string, discount?: string) =>
  recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: DAY, paymentMethod: 'spei',
      applications: [{ documentId: billId, amountApplied: amount, ...(discount ? { discountAmount: discount } : {}) }],
    },
    f.userId
  );

const onAccount = async (amount: string): Promise<string> =>
  (await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: DAY, paymentMethod: 'spei', applications: [], onAccount: true },
    f.userId
  )).paymentId;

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
    `SELECT pa.iva_reclass_amount::text AS iva FROM payment_applications pa
       JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = $2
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
  f = await crearInquilino('MNE-001-862 vendors to the cent');
  await seedPolicies({ tenantId: f.tenantId });
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-862D','Proveedor Sintetico SA','PSI010101AB1','rfc','MXN',$3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a PPD bill of 1,160.00 paid in 500.00, 500.00 and 160.00', () => {
  let billId: string;
  let payments: { paymentId: string; entryId: string }[];

  beforeAll(async () => {
    billId = await ppdBill();
    payments = [];
    for (const amount of ['500.00', '500.00', '160.00']) {
      const r = await pay(billId, amount);
      payments.push({ paymentId: r.paymentId, entryId: r.journalEntry?.id ?? '' });
    }
  }, 240_000);

  it('releases 68.97, 68.96 and 22.07 of its 160.00, and each row stores the cents it released', async () => {
    const released = [];
    for (const p of payments) released.push((await linesOf(p.entryId))['1135']);
    expect(released).toEqual([['0', '68.9700'], ['0', '68.9600'], ['0', '22.0700']]);
    const stored = [];
    for (const p of payments) stored.push(await storedRelease(p.paymentId));
    expect(stored).toEqual(['68.9700', '68.9600', '22.0700']);
  }, 120_000);

  it('unapplied, the middle payment puts its 68.96 back in 1135 and its 500.00 on account', async () => {
    const undone = await unapplyVendorPayment(
      f.entityId, payments[1].paymentId, { billId, reason: 'applied to the wrong bill', date: DAY }, f.userId
    );
    expect(await linesOf(undone.journalEntry.id)).toEqual({
      '1150': ['500.0000', '0'], '2110': ['0', '500.0000'], '1135': ['68.9600', '0'], '1130': ['0', '68.9600'],
    });
  }, 120_000);

  it('a row that stored 68.9655 before is unapplied at the cent: 68.97 goes back to 1135', async () => {
    // What a payment posted before MNE-001-862 stored on its row. The fraction it posted stays for MNE-001-863.
    await query(
      `UPDATE payment_applications pa SET iva_reclass_amount = 68.9655
         FROM vendor_payments vp
        WHERE vp.id = pa.payment_id AND vp.entity_id = $2 AND pa.payment_id = $1 AND pa.unapplied_at IS NULL`,
      [payments[0].paymentId, f.entityId]
    );
    const undone = await unapplyVendorPayment(
      f.entityId, payments[0].paymentId, { billId, reason: 'applied to the wrong bill', date: DAY }, f.userId
    );
    expect(await linesOf(undone.journalEntry.id)).toEqual({
      '1150': ['500.0000', '0'], '2110': ['0', '500.0000'], '1135': ['68.9700', '0'], '1130': ['0', '68.9700'],
    });
  }, 120_000);
});

describe('a discount and a short pay leave 1135 in cents', () => {
  it('980.00 with 20.00 off: 135.17 credited, 2.76 of the discount leaves 1135, 5200 takes 17.24', async () => {
    const billId = await ppdBill();
    const r = await pay(billId, '980.00', '20.00');
    expect(await linesOf(r.journalEntry?.id ?? '')).toEqual({
      '2110': ['1000.0000', '0'], '1111': ['0', '980.0000'], '5200': ['0', '17.2400'],
      '1135': ['0', '137.9300'], '1130': ['135.1700', '0'],
    });
  }, 120_000);

  it('1,000.00 on account closing the bill short: 137.93 credited, 22.07 of IVA written off, 137.93 of cost to 5200', async () => {
    const billId = await ppdBill();
    const paymentId = await onAccount('1000.00');
    const r = await applyVendorPayment(
      f.entityId, paymentId, [{ documentId: billId, amountApplied: '1000.00' }], f.userId,
      { modo: 'residual', shortPayReason: 'Merma sintetica acordada', date: DAY }
    );
    expect(r.ivaNoAcreditable).toBe('22.07');
    expect(await linesOf(r.journalEntry?.id ?? '')).toEqual({
      '2110': ['1160.0000', '0'], '1150': ['0', '1000.0000'], '5200': ['0', '137.9300'],
      '1135': ['0', '160.0000'], '1130': ['137.9300', '0'],
    });
  }, 120_000);
});

describe('an amount finer than a cent is refused at the doors, by key, and nothing is written', () => {
  it('payment record (cash, discount, advance) and payment apply name the amount and the currency', async () => {
    const billId = await ppdBill();
    const recorded = await refusal(pay(billId, '100.005'));
    expect(recorded.messageKey).toMatchObject({ key: KEY, params: { amount: '100.005', currency: 'MXN', decimals: 2 } });
    const discounted = await refusal(pay(billId, '100.00', '0.505'));
    expect(discounted.messageKey).toMatchObject({ key: KEY, params: { amount: '0.505' } });
    const advance = await refusal(onAccount('0.125'));
    expect(advance.messageKey).toMatchObject({ key: KEY, params: { amount: '0.125' } });

    const paymentId = await onAccount('100.00');
    const applied = await refusal(applyVendorPayment(
      f.entityId, paymentId, [{ documentId: billId, amountApplied: '0.505' }], f.userId, { date: DAY }
    ));
    expect(applied.messageKey).toMatchObject({ key: KEY, params: { amount: '0.505' } });

    const left = await query<{ n: string; due: string }>(
      `SELECT (SELECT COUNT(*) FROM payment_applications WHERE bill_id = $1)::text AS n,
              (SELECT amount_due::text FROM bills WHERE id = $1 AND entity_id = $2) AS due`,
      [billId, f.entityId]
    );
    expect(left.rows[0]).toEqual({ n: '0', due: '1160.0000' });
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
