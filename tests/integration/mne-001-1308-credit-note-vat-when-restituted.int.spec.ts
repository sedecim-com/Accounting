import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import {
  applyCreditNote, createCreditNote, getCreditNote, issueCreditNote, listCreditNotes, voidCreditNote,
} from '../../src/services/ar/credit-note-service.js';
import { refundCreditNote } from '../../src/services/ar/credit-note-refund.js';
import { unapplyCreditNote } from '../../src/services/ar/credit-note-unapply.js';
import { getCustomerById } from '../../src/services/ar/customer-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordCustomerPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { textIn } from '../../src/utils/errors.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1308 (#1782) · THE VAT OF A CREDIT NOTE ON A COLLECTED SALE LEAVES
// THE MONTH IT IS GIVEN BACK
//
// RLIVA art. 24: the deduction of LIVA art. 7o. waits «hasta que la
// contraprestación, anticipo o depósito correspondiente, se haya restituido
// efectivamente al adquirente ... o bien, cuando la obligación de hacerlo se
// extinga», and a discount goes when it is «efectivamente» applied.
//
// By hand, every sale 1,000.00 + 160.00 PUE of June and every note 200.00 +
// 32.00 of July. Collected in June, the note owes the customer 232.00: July
// subtracts nothing, and the month of the refund, or of the application to
// another invoice, subtracts 200.00 / 32.00. On a sale still owed, July does.
// Synthetic data only.
// ============================================================

let main: Fixture;
const customers = new Map<string, string>();
const PENDING = 'IVA-WP-CREDIT-NOTE-PENDING-RESTITUTION';
const FILED = 'IVA-WP-CREDIT-NOTE-FILED-MONTH';
const GAP = 'IVA-WP-CHARGED-VS-LEDGER';

async function entity(name: string): Promise<Fixture> {
  const f = await crearEntidadHermana(main, `MNE-001-1308 ${name}`);
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by) VALUES ($1, $2, $3, 'Cliente Sintetico SA', 'MXN', $4)`,
    [id, f.entityId, `C-${id.slice(0, 8)}`, f.userId]
  );
  customers.set(f.entityId, id);
  return f;
}

async function sale(f: Fixture, date: string, terms: 'PUE' | 'PPD' = 'PUE'): Promise<string> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customers.get(f.entityId)!, invoice_date: date, due_date: date, currency_code: 'MXN', cfdi_metodo_pago: terms, created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: '1000', tax_rate: '16' }],
  });
  return (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice.id;
}

const collect = (f: Fixture, invoiceId: string, amount: string, date: string) => recordCustomerPayment({
  entityId: f.entityId, counterpartyId: customers.get(f.entityId)!, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei',
  applications: [{ documentId: invoiceId, amountApplied: amount }],
}, f.userId);

/** An issued note of 200.00 + 32.00 of 10 July. */
async function note(f: Fixture, invoiceId: string, type = 'devolucion'): Promise<{ id: string; number: string }> {
  const cn = await createCreditNote(
    { entity_id: f.entityId, invoice_id: invoiceId, type, credit_date: '2026-07-10', subtotal: '200.00' }, f.userId
  );
  await issueCreditNote(f.entityId, cn.id, f.userId);
  return { id: cn.id, number: cn.credit_note_number };
}

const refund = (f: Fixture, noteId: string, date: string, amount?: string, dryRun = false) =>
  refundCreditNote(f.entityId, noteId, { date, amount }, f.userId, { dryRun });

const paper = (f: Fixture, month: number): Promise<IvaWorkpaper> =>
  buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
const box = (wp: IvaWorkpaper) => [Number(wp.figures.charged.tasa16.base).toFixed(2), Number(wp.figures.charged.tasa16.iva).toFixed(2)];
const said = (wp: IvaWorkpaper, code: string, lang: 'en' | 'es' = 'en'): string | undefined => {
  const h = wp.findings.find((x) => x.codigo === code);
  return h && textIn(h.mensaje, lang);
};

beforeAll(async () => {
  main = await crearInquilino('MNE-001-1308');
  await seedPolicies({ tenantId: main.tenantId });
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a note on a sale already collected', () => {
  it('refunded in September: July subtracts nothing and names 32.00 to restitute, September subtracts it', async () => {
    const f = await entity('refund');
    const s = await sale(f, '2026-06-05');
    await collect(f, s, '1160.00', '2026-06-20');
    const n = await note(f, s);
    await refund(f, n.id, '2026-09-15');
    await sale(f, '2026-09-01');

    const july = await paper(f, 7);
    expect(box(july)).toEqual(['0.00', '0.00']);
    expect(said(july, PENDING)).toContain('32.00');
    expect(said(july, PENDING)).toContain(n.number);
    expect(said(july, PENDING, 'es')).toMatch(/IVA por restituir.*RLIVA art\. 24.*efectivamente se apliquen/s);
    // The entry moved 2120 in July all the same: the tie-out names the note, its amount and why.
    expect(said(july, GAP, 'es')).toContain(`explican 32.0000: la nota de crédito ${n.number}`);

    expect(box(await paper(f, 8))).toEqual(['0.00', '0.00']);
    const september = await paper(f, 9);
    expect(box(september)).toEqual(['800.00', '128.00']);
    expect(said(september, PENDING)).toBeUndefined();
    expect(said(september, GAP, 'es')).toContain(`explican -32.0000: la nota de crédito ${n.number}`);
    expect(september.contributions.charged.find((c) => c.documentId === n.id))
      .toMatchObject({ documentKind: 'credit_note', breakdown: { tasa16: { base: '-200.0000', iva: '-32.0000' } } });
  });

  it('collected on the spot, with no receipt of its own, it waits for the refund too', async () => {
    const f = await entity('on the spot');
    const s = await sale(f, '2026-06-05');
    // How an issued CFDI approved against the bank is born (MNE-001-648): paid, with no allocation.
    await query(`UPDATE invoices SET status = 'paid', amount_paid = total_amount, amount_due = 0 WHERE id = $1 AND entity_id = $2`, [s, f.entityId]);
    const n = await note(f, s);
    await refund(f, n.id, '2026-09-15');
    await sale(f, '2026-07-01');
    await sale(f, '2026-09-01');
    const july = await paper(f, 7);
    expect(box(july)).toEqual(['1000.00', '160.00']);
    expect(said(july, PENDING)).toContain('32.00');
    expect(box(await paper(f, 9))).toEqual(['800.00', '128.00']);
  });

  it('applied in August to another invoice: August subtracts it, and undone in October it comes back there', async () => {
    const f = await entity('applied elsewhere');
    const s = await sale(f, '2026-06-05');
    await collect(f, s, '1160.00', '2026-06-20');
    const n = await note(f, s);
    const other = await sale(f, '2026-08-03');
    await applyCreditNote(f.entityId, n.id, [{ invoiceId: other, amount: '232.00' }], f.userId, { date: '2026-08-12' });

    expect(box(await paper(f, 7))).toEqual(['0.00', '0.00']);
    const august = await paper(f, 8);
    expect(box(august)).toEqual(['800.00', '128.00']);
    expect(said(august, PENDING)).toBeUndefined();

    await unapplyCreditNote(f.entityId, n.id, { invoiceId: other, reason: 'Contrato 1308', date: '2026-10-02' }, f.userId);
    expect(box(await paper(f, 8))).toEqual(['800.00', '128.00']);
    const october = await paper(f, 10);
    expect(box(october)).toEqual(['200.00', '32.00']);
    expect(said(october, PENDING)).toContain('32.00');
  });

  it('on a PPD sale collected whole it waits too', async () => {
    const f = await entity('ppd');
    const s = await sale(f, '2026-06-05', 'PPD');
    await collect(f, s, '1160.00', '2026-06-20');
    const n = await note(f, s, 'descuento');
    await refund(f, n.id, '2026-09-15');
    await sale(f, '2026-09-01');
    expect(box(await paper(f, 7))).toEqual(['0.00', '0.00']);
    expect(box(await paper(f, 9))).toEqual(['800.00', '128.00']);
  });
});

describe('a note on a sale still owed', () => {
  it('is subtracted in its own month, as before, and never again', async () => {
    const f = await entity('open');
    const s = await sale(f, '2026-06-05');
    const n = await note(f, s, 'descuento');
    await sale(f, '2026-07-01');
    const july = await paper(f, 7);
    expect(box(july)).toEqual(['800.00', '128.00']);
    expect([said(july, PENDING), said(july, GAP)]).toEqual([undefined, undefined]);
    await applyCreditNote(f.entityId, n.id, [{ invoiceId: s, amount: '232.00' }], f.userId, { date: '2026-08-12' });
    expect(box(await paper(f, 7))).toEqual(['800.00', '128.00']);
    expect(box(await paper(f, 8))).toEqual(['0.00', '0.00']);
  });

  it('collected in part, July takes the share it still owed and the refund the rest', async () => {
    const f = await entity('part');
    const s = await sale(f, '2026-06-05');
    await collect(f, s, '1044.00', '2026-06-20'); // It owes 116.00, half of the note.
    const n = await note(f, s);
    await applyCreditNote(f.entityId, n.id, [{ invoiceId: s, amount: '116.00' }], f.userId, { date: '2026-07-11' });
    await sale(f, '2026-07-01');
    const july = await paper(f, 7);
    expect(box(july)).toEqual(['900.00', '144.00']);
    expect(said(july, PENDING)).toContain('16.00');
    await refund(f, n.id, '2026-09-15');
    await sale(f, '2026-09-01');
    expect(box(await paper(f, 9))).toEqual(['900.00', '144.00']);
  });
});

describe('a month already filed', () => {
  it('keeps the note it subtracted, names it, and the refund does not subtract it twice', async () => {
    const f = await entity('filed');
    const s = await sale(f, '2026-06-05');
    await collect(f, s, '1160.00', '2026-06-20');
    const n = await note(f, s);
    await refund(f, n.id, '2026-09-15');
    await recordFiledReturn(entityScope(f.tenantId, f.entityId), {
      obligation: 'iva_monthly', period: '2026-07', filedOn: '2026-08-17', acknowledgementNumber: 'OP-SYN-1308',
      amountPayable: '0.00', balanceInFavor: '32.00',
    });
    const july = await paper(f, 7);
    expect(box(july)).toEqual(['-200.00', '-32.00']);
    expect(said(july, FILED)).toContain(n.number);
    const september = await paper(f, 9);
    expect(box(september)).toEqual(['0.00', '0.00']);
    expect(said(september, FILED)).toContain(n.number);

    // Left without effect (MNE-001-748), the month is not filed: the note waits for its refund like any other.
    await recordFiledReturn(entityScope(f.tenantId, f.entityId), {
      obligation: 'iva_monthly', period: '2026-07', filedOn: '2026-08-20', acknowledgementNumber: 'OP-SYN-1309',
      replacesAcknowledgement: 'OP-SYN-1308', withoutEffect: true,
    });
    expect(box(await paper(f, 7))).toEqual(['0.00', '0.00']);
    await sale(f, '2026-09-01');
    expect(box(await paper(f, 9))).toEqual(['800.00', '128.00']);
  });
});

describe('credit-note refund record', () => {
  it('pays the customer back, lowers what the note has left on every reading, and its reversal undoes it', async () => {
    const f = await entity('door');
    const s = await sale(f, '2026-06-05');
    await collect(f, s, '1160.00', '2026-06-20');
    const n = await note(f, s);
    const key = (p: Promise<unknown>) => p.then(() => undefined, (e: { messageKey?: { key: string } }) => e.messageKey?.key);
    const left = async (asOf?: string) => {
      const { unapplied_credit_notes: open, balanced } = await arReconcile(f.entityId, { asOf });
      const card = await getCustomerById(customers.get(f.entityId)!, entityScope(f.tenantId, f.entityId), { withBalance: true, asOf });
      return [open, Number(card!.open_balance).toFixed(2), balanced];
    };

    expect(await key(refund(f, n.id, '2026-09-15', '232.01'))).toBe('credit_note.refund.exceeds_available');
    expect(await key(refund(f, n.id, '2026-07-09'))).toBe('credit_note.refund.date');
    expect(await key(refund(f, n.id, '2999-01-01'))).toBe('credit_note.refund.date');
    expect(await refund(f, n.id, '2026-09-15', undefined, true)).toMatchObject({ amount: '232.00', availableAfter: '0.00', dryRun: true });
    expect(await left()).toEqual(['232.00', '-232.00', true]);

    const done = await refund(f, n.id, '2026-09-15');
    expect(await left()).toEqual(['0.00', '0.00', true]);
    expect(await left('2026-09-14')).toEqual(['232.00', '-232.00', true]);
    expect((await getCreditNote(f.entityId, n.id))).toMatchObject({ amount_available: '0.00', refunds: [{ entry_number: done.entryNumber, amount: '232.00' }] });
    expect((await listCreditNotes(f.entityId, { open: true })).total).toBe(0);
    const other = await sale(f, '2026-08-03');
    expect(await key(applyCreditNote(f.entityId, n.id, [{ invoiceId: other, amount: '232.00' }], f.userId))).toBe('credit_note.apply.exceeds_available');
    expect(await key(voidCreditNote(f.entityId, n.id, { reason: 'x' }, f.userId))).toBe('credit_note.void.refunded');
    expect(await key(refund(f, n.id, '2026-09-15'))).toBe('credit_note.refund.nothing_left');

    // MNE-001-1251: a mirror of a day to come would free the note today.
    expect(await key(reverseJournalEntry(done.entryId, f.userId, { reason: 'x', reversalDate: '2999-01-01' }))).toBe('error.VALIDATION_ERROR.refund_undone_in_the_future');
    expect((await getCreditNote(f.entityId, n.id)).amount_available).toBe('0.00');
    await reverseJournalEntry(done.entryId, f.userId, { reason: 'The transfer bounced', reversalDate: '2026-10-05' });
    expect((await getCreditNote(f.entityId, n.id)).amount_available).toBe('232.00');
    expect(await key(applyCreditNote(f.entityId, n.id, [{ invoiceId: other, amount: '232.00' }], f.userId, { date: '2026-10-04' })))
      .toBe('credit_note.apply.date_before_undo');
    expect((await left('2026-10-04'))[0]).toBe('0.00');
    expect((await left('2026-10-05'))[0]).toBe('232.00');
    // MNE-001-1251: reversed, that mirror would put the refund back while the note is free already.
    const [mirror] = (await query<{ id: string }>(
      `SELECT reversed_by_entry_id AS id FROM journal_entries WHERE id = $1 AND entity_id = $2`, [done.entryId, f.entityId])).rows;
    await expect(reverseJournalEntry(mirror.id, f.userId, { reason: 'x', reversalDate: '2026-10-06' })).rejects.toMatchObject({
      code: 'REFUND_MIRROR_NOT_REVERSIBLE',
      messageKey: { key: 'error.REFUND_MIRROR_NOT_REVERSIBLE', params: { refund: done.entryNumber, document: done.creditNoteNumber, command: 'credit-note refund record', amount: '232.00', bank: 'none' } },
    });
    await sale(f, '2026-09-01'); // September has acts to subtract the refund from (MNE-001-1309).
    expect(box(await paper(f, 10))).toEqual(['200.00', '32.00']);
  });
});
