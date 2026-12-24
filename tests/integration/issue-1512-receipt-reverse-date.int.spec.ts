import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import {
  recordCustomerPayment, unapplyCustomerPayment, reverseCustomerPayment, transferCustomerCredit,
} from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { todayFor } from '../../src/services/policy/today.js';
import type { AppError } from '../../src/utils/errors.js';

/**
 * Decision review #1512 · `receipt reverse` IS DATED ON THE DAY THE CHEQUE
 * BOUNCED OR THE MONEY WAS GIVEN BACK, AND SO ARE ITS IVA CORRECTIONS
 * (MNE-001-1195).
 *
 * RCFF art. 33 apartado B fr. I: an entry belongs to the month of the
 * operation; LIVA art. 7o., third paragraph: a restitution reduces the tax in
 * the month it happens. `receipt reverse` took no date: its mirrors took the
 * day it ran, `reversed_at` and the closed allocations the instant, and its
 * two IVA corrections (MNE-001-581 and 593) `new Date()`, the process clock.
 * A cheque the bank returned on November 30th, reversed on December 2nd, left
 * November with the cash in the bank and December with its negative.
 *
 * Every document goes through the real services; the figures are by hand.
 */

const EVENING_IN_MEXICO_CITY = new Date('2026-02-01T00:30:00Z'); // Jan 31, 18:30 CDMX

let f: Fixture;
let customerId: string;
const originalTz = process.env.TZ;

beforeAll(async () => {
  f = await crearInquilino('Issue 1512 receipt reverse date');
  await seedPolicies({ tenantId: f.tenantId });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, $3, 'Cliente Sintetico Cheque Devuelto SA', 'MXN', $4)`,
    [customerId, f.entityId, `C-1512-${customerId.slice(0, 6)}`, f.userId]
  );
}, 120_000);

afterEach(() => {
  vi.useRealTimers();
  process.env.TZ = originalTz;
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

/** An invoice (PPD unless said) of `base` + 16 % IVA, issued and posted on `date`. */
async function sale(base: string, date: string, terms: 'PPD' | 'PUE' = 'PPD'): Promise<string> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, currency_code: 'MXN',
    cfdi_metodo_pago: terms, created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Synthetic sale', quantity: '1', unit_price: base, tax_rate: '16.0000' }],
  });
  return (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice.id;
}

const collect = (invoiceId: string, amount: string, date: string, method = 'check') =>
  recordCustomerPayment(
    { entityId: f.entityId, counterpartyId: customerId, paymentAmount: amount, paymentDate: date,
      paymentMethod: method, applications: [{ documentId: invoiceId, amountApplied: amount }] },
    f.userId
  );

/** An issued credit note of 200 + 32 on `invoiceId`, dated `date`: it restitutes its IVA (LIVA art. 7). */
async function note(invoiceId: string, date: string): Promise<void> {
  const cn = await createCreditNote({
    entity_id: f.entityId, customer_id: customerId, invoice_id: invoiceId, type: 'devolucion',
    credit_date: date, subtotal: '200.00', tax_amount: '32.00',
  }, f.userId);
  await issueCreditNote(f.entityId, cn.id, f.userId);
}

async function refusal(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected a refusal');
}

/** Every entry the receipt posted, and the day of its mirror. */
async function mirrorsOf(paymentId: string): Promise<{ source: string; on: string; mirror: string | null }[]> {
  return (await query<{ source: string; on: string; mirror: string | null }>(
    `SELECT je.source_type AS source, to_char(je.entry_date, 'YYYY-MM-DD') AS on, to_char(m.entry_date, 'YYYY-MM-DD') AS mirror
       FROM journal_entries je LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1
      WHERE je.entity_id = $1 AND je.source_id = $2 AND je.status = 'posted' AND NOT je.is_reversal
        AND je.source_type <> 'receipt_reversal_iva'
      ORDER BY je.created_at`,
    [f.entityId, paymentId]
  )).rows;
}

/** The days of the reversal's IVA corrections (MNE-001-581 and 593). */
async function correctionDays(paymentId: string): Promise<string[]> {
  return (await query<{ d: string }>(
    `SELECT to_char(entry_date, 'YYYY-MM-DD') AS d FROM journal_entries
      WHERE entity_id = $1 AND source_type = 'receipt_reversal_iva' AND source_id = $2 AND status = 'posted'
      ORDER BY created_at`,
    [f.entityId, paymentId]
  )).rows.map((r) => r.d);
}

/** What the receipt keeps of its reversal: its state, and the day of reversed_at and of each closed allocation. */
async function stored(paymentId: string): Promise<{ status: string; reversed: string | null; closed: (string | null)[] }> {
  const r = (await query<{ status: string; reversed: string | null }>(
    `SELECT status, to_char(reversed_at, 'YYYY-MM-DD') AS reversed FROM customer_payments WHERE id = $1 AND entity_id = $2`,
    [paymentId, f.entityId]
  )).rows[0];
  const a = await query<{ d: string | null }>(
    `SELECT to_char(unapplied_at, 'YYYY-MM-DD') AS d FROM payment_allocations WHERE payment_id = $1 ORDER BY created_at`, [paymentId]
  );
  return { ...r, closed: a.rows.map((x) => x.d) };
}

/**
 * Debit minus credit, by account, of the lines of every entry the receipt and
 * its invoice posted (their mirrors included) dated within [from, to].
 */
async function moved(paymentId: string, invoiceId: string, from: string, to: string): Promise<Record<string, string>> {
  const r = await query<{ code: string; net: string }>(
    `SELECT a.code, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS net
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.entity_id = $1 AND je.status = 'posted'
       JOIN accounts a ON a.id = l.account_id
       LEFT JOIN journal_entries o ON o.id = je.reverses_entry_id AND o.entity_id = $1
      WHERE (je.source_id IN ($2, $3) OR o.source_id IN ($2, $3)) AND je.entry_date BETWEEN $4::date AND $5::date
      GROUP BY a.code HAVING SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) <> 0
      ORDER BY a.code`,
    [f.entityId, paymentId, invoiceId, from, to]
  );
  return Object.fromEntries(r.rows.map((x) => [x.code, x.net]));
}

describe('receipt reverse --date: the cheque returned on November 30th is reversed in November', () => {
  it('A1 · 11,600.00 by cheque on 11-25, returned 11-30, reversed with --date 2026-11-30: every mirror on 11-30, November nets the bank to 0 and keeps the receivable, December sees nothing', async () => {
    const invoiceId = await sale('10000.00', '2026-11-10');
    const receipt = await collect(invoiceId, '11600.00', '2026-11-25');
    const debited = (await query<{ code: string }>(
      `SELECT DISTINCT a.code FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = $1 AND l.debit_amount > 0`, [receipt.journalEntry?.id]
    )).rows.map((r) => r.code);
    expect(debited.length).toBeGreaterThan(0);
    const receivable = (await query<{ code: string }>(
      `SELECT code FROM accounts WHERE id = $1`, [f.roles.cxc]
    )).rows[0].code;

    const args = { reason: 'cheque devuelto por el banco', cause: 'not_collected', date: '2026-11-30' };
    const dry = await reverseCustomerPayment(f.entityId, receipt.paymentId, args, f.userId, { dryRun: true });
    expect(dry.date).toBe('2026-11-30');
    expect((await stored(receipt.paymentId)).status).toBe('completed');

    const r = await reverseCustomerPayment(f.entityId, receipt.paymentId, args, f.userId);
    expect(r).toMatchObject({ date: '2026-11-30', cause: 'not_collected' });
    const entries = await mirrorsOf(receipt.paymentId);
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) expect(e.mirror, `${e.source} of ${e.on}`).toBe('2026-11-30');
    expect(await stored(receipt.paymentId)).toEqual({ status: 'reversed', reversed: '2026-11-30', closed: ['2026-11-30'] });

    // November: the invoice's 11,600.00 stays on the receivable, the cheque's account nets to 0.
    const november = await moved(receipt.paymentId, invoiceId, '2026-11-01', '2026-11-30');
    expect(november[receivable]).toBe('11600.00');
    for (const code of debited) expect(november[code], code).toBeUndefined();
    // December shows nothing of it.
    expect(await moved(receipt.paymentId, invoiceId, '2026-12-01', '2026-12-31')).toEqual({});
  }, 120_000);

  it('A2 · a date after today and a date before the receipt are refused by key, and nothing is written', async () => {
    const invoiceId = await sale('10000.00', '2026-11-10');
    const receipt = await collect(invoiceId, '11600.00', '2026-11-25');
    const today = await todayFor({ tenantId: f.tenantId, entityId: f.entityId });
    const after = new Date(`${today}T12:00:00Z`);
    after.setUTCDate(after.getUTCDate() + 1);
    const future = today < '2026-12-31' ? '2026-12-31' : after.toISOString().slice(0, 10);

    const ahead = await refusal(reverseCustomerPayment(
      f.entityId, receipt.paymentId, { reason: 'cheque devuelto', cause: 'not_collected', date: future }, f.userId
    ));
    expect(ahead.messageKey?.key).toBe('receipt.reverse.date_future');
    const before = await refusal(reverseCustomerPayment(
      f.entityId, receipt.paymentId, { reason: 'cheque devuelto', cause: 'not_collected', date: '2026-11-24' }, f.userId
    ));
    expect(before.messageKey?.key).toBe('receipt.reverse.date_before_last_event');
    expect(await stored(receipt.paymentId)).toEqual({ status: 'completed', reversed: null, closed: [null] });
  }, 120_000);
});

describe('MNE-001-1195 · the reversal\'s IVA corrections take its date, not the process clock', () => {
  it('C1 · after a note and an unapply (581\'s R2), the correction that keeps the restituted IVA out of 2125 is dated with the mirrors', async () => {
    const s = await sale('1000.00', '2026-10-03');
    const receipt = await collect(s, '1160.00', '2026-10-05', 'spei');
    await note(s, '2026-10-10');
    await unapplyCustomerPayment(f.entityId, receipt.paymentId, { invoiceId: s, reason: 'wrong invoice', date: '2026-10-15' }, f.userId);

    await reverseCustomerPayment(
      f.entityId, receipt.paymentId, { reason: 'taken back', cause: 'taken_back', date: '2026-10-20' }, f.userId
    );
    for (const e of await mirrorsOf(receipt.paymentId)) expect(e.mirror, `${e.source} of ${e.on}`).toBe('2026-10-20');
    expect(await correctionDays(receipt.paymentId)).toEqual(['2026-10-20']);
  }, 120_000);

  it('C2 · a note that restituted IVA from the cash kept on account (581\'s R2x): its correction is dated with the mirrors', async () => {
    const s = await sale('1000.00', '2026-10-03');
    const receipt = await collect(s, '1160.00', '2026-10-05', 'spei');
    await unapplyCustomerPayment(f.entityId, receipt.paymentId, { invoiceId: s, reason: 'wrong invoice', date: '2026-10-08' }, f.userId);
    await note(s, '2026-10-10');

    await reverseCustomerPayment(
      f.entityId, receipt.paymentId, { reason: 'taken back', cause: 'taken_back', date: '2026-10-20' }, f.userId
    );
    for (const e of await mirrorsOf(receipt.paymentId)) expect(e.mirror, `${e.source} of ${e.on}`).toBe('2026-10-20');
    expect(await correctionDays(receipt.paymentId)).toEqual(['2026-10-20']);
  }, 120_000);

  it('C3 · run at 18:30 on January 31st in Mexico City on a server in UTC, with no date: mirrors and correction on January 31st', async () => {
    const s = await sale('1000.00', '2026-01-03');
    const receipt = await collect(s, '1160.00', '2026-01-05', 'spei');
    await note(s, '2026-01-10');
    await unapplyCustomerPayment(f.entityId, receipt.paymentId, { invoiceId: s, reason: 'wrong invoice', date: '2026-01-15' }, f.userId);

    process.env.TZ = 'UTC';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(EVENING_IN_MEXICO_CITY);
    const r = await reverseCustomerPayment(f.entityId, receipt.paymentId, { reason: 'taken back', cause: 'taken_back' }, f.userId);
    vi.useRealTimers();

    // The mirrors already took the entity's day (MNE-001-876); the correction took the process clock's.
    for (const e of await mirrorsOf(receipt.paymentId)) expect(e.mirror, `${e.source} of ${e.on}`).toBe('2026-01-31');
    expect(await correctionDays(receipt.paymentId)).toEqual(['2026-01-31']);
    expect(r.date).toBe('2026-01-31');
    expect((await stored(receipt.paymentId)).reversed).toBe('2026-01-31');
  }, 120_000);
});

describe('the reversal of a transfer of customer credit takes the same --date', () => {
  it('T1 · a transfer of 06-15 reversed with --date 2026-06-18: its mirror and reversed_at on 06-18; before the transfer it is refused', async () => {
    const other = uuidv4();
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
       VALUES ($1, $2, $3, 'Cliente Sintetico Receptor SA', 'MXN', $4)`,
      [other, f.entityId, `C-1512-${other.slice(0, 6)}`, f.userId]
    );
    // 499's setup: a PUE sale's cash unapplied keeps no IVA, so it can be transferred.
    const s = await sale('1000.00', '2026-06-01', 'PUE');
    const source = await collect(s, '1160.00', '2026-06-05', 'spei');
    await unapplyCustomerPayment(f.entityId, source.paymentId, { invoiceId: s, reason: 'wrong customer', date: '2026-06-10' }, f.userId);
    const t = await transferCustomerCredit(
      f.entityId, source.paymentId, { customerId: other, amount: '1160.00', date: '2026-06-15', reason: 'convenio' }, f.userId
    );

    const early = await refusal(reverseCustomerPayment(f.entityId, t.transferId, { reason: 'convenio cancelado', date: '2026-06-14' }, f.userId));
    expect(early.messageKey?.key).toBe('receipt.reverse.date_before_last_event');

    const r = await reverseCustomerPayment(f.entityId, t.transferId, { reason: 'convenio cancelado', date: '2026-06-18' }, f.userId);
    expect(r.date).toBe('2026-06-18');
    const mirror = (await query<{ d: string }>(
      `SELECT to_char(m.entry_date, 'YYYY-MM-DD') AS d FROM journal_entries o JOIN journal_entries m ON m.id = o.reversed_by_entry_id
        WHERE o.id = $1`, [t.journalEntry.id]
    )).rows[0].d;
    expect(mirror).toBe('2026-06-18');
    expect((await stored(t.transferId)).reversed).toBe('2026-06-18');
  }, 120_000);
});
