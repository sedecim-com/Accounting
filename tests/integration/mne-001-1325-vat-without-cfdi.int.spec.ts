import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query } from '../../src/database/connection.js';
import { checkVatWithoutDocument } from '../../src/ai/doctor-service.js';
import { createDraftEntry } from '../../src/services/accounting/journal-entry-service.js';
import { drainAttestations, postJournalEntry } from '../../src/services/accounting/posting.js';
import { supportBill, type BillSupportOptions } from '../../src/services/ap/bill-support.js';
import { approveBill, createBill } from '../../src/services/ap/bill-service.js';
import { conciliarCheque } from '../../src/services/banking/treasury-posting.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import {
  applyVendorPayment, recordVendorPayment, reverseVendorPayment, unapplyVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { construirDiot } from '../../src/services/sat/diot/diot-service.js';
import { textIn } from '../../src/utils/errors.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1325 (#1776) · THE VAT OF A BILL WITH NO DOCUMENT IS NOT CREDITED.
//
// Hand figures, the task's case: a bill captured by hand of 1,000.00 +
// 160.00 = 1,160.00 with no CFDI, dated 2026-07-10 and paid by transfer on
// 2026-07-20. The 1,000.00 is an expense that was paid; the 160.00 stays in
// 1135 until the bill has its CFDI or its customs document (LIVA art. 5o.
// fr. II), and then it is credited in July, when it was paid (fr. III). The
// receipt of a resident abroad counts as one of them (RMF 2026 rule 2.7.1.14).
// Each case has its own entity. Every party and document is synthetic.
// ============================================================

const VENDOR_RFC = 'SIN060101AB1';
const KEY = 'late_invoice_vat_credit';
const BILLED = '2026-07-10';
const PAID = '2026-07-20';
const FINDING = 'DIOT-VAT-WITHOUT-DOCUMENT';

let root: Fixture;

/** An entity of its own, its vendor and its bank account. */
interface Case { fx: Fixture; vendorId: string; bank: string }
async function open(name: string, foreign = false): Promise<Case> {
  const fx = await crearEntidadHermana(root, `MNE-001-1325 ${name}`);
  const [vendorId, bank] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1325', 'Synthetic Vendor SA', $3, 'rfc', 'MXN', $4)`,
    [vendorId, fx.entityId, VENDOR_RFC, fx.userId]
  );
  // What `vendor create --diot-party-type 05` writes: a resident abroad has no RFC.
  if (foreign) {
    await query(
      `UPDATE vendors SET company_name = 'Synthetic Cloud Ltd', tax_id = NULL, tax_id_type = NULL, tipo_tercero = '05', tipo_operacion = '07',
              id_fiscal_extranjero = 'SYN-998877', pais_residencia = 'USA' WHERE id = $1 AND entity_id = $2`,
      [vendorId, fx.entityId]
    );
  }
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, 'Checking', 'Synthetic Bank', $3, 'MXN', 'checking')`,
    [bank, fx.entityId, fx.roles.banco]
  );
  return { fx, vendorId, bank };
}

/** A bill captured by hand and approved: no CFDI, its VAT parked in 1135. */
async function handBill(c: Case, base = '1000.00', vat = '160.00', usdRate?: string): Promise<{ id: string; number: string }> {
  const draft = await createBill({
    entity_id: c.fx.entityId, vendor_id: c.vendorId, created_by: c.fx.userId, bill_date: BILLED, due_date: BILLED,
    currency_code: usdRate ? 'USD' : 'MXN', vendor_invoice_number: `F-${uuidv4().slice(0, 8)}`,
    lines: [{ account_id: c.fx.cuentas['6100'], unit_price: base, tax_amount: vat }],
  });
  if (usdRate) await query(`UPDATE bills SET exchange_rate = $3 WHERE id = $1 AND entity_id = $2 AND status = 'draft'`, [draft.id, c.fx.entityId, usdRate]);
  await approveBill(draft.id, c.fx.userId, { entityId: c.fx.entityId });
  return { id: draft.id, number: draft.bill_number };
}

async function pay(
  c: Case, billId: string | null, amount = '1160.00', o: { date?: string; check?: boolean; discount?: string; usdRate?: string } = {}
): Promise<string> {
  const r = await recordVendorPayment(
    {
      entityId: c.fx.entityId, counterpartyId: c.vendorId, paymentAmount: amount, paymentDate: o.date ?? PAID,
      paymentMethod: o.check ? 'check' : 'spei', bankAccountId: c.bank,
      ...(o.check ? { checkNumber: uuidv4().slice(0, 6) } : {}),
      ...(o.usdRate ? { currencyCode: 'USD', exchangeRate: o.usdRate } : {}),
      ...(billId === null ? { onAccount: true } : {}),
      applications: billId === null ? []
        : [{ documentId: billId, amountApplied: amount, ...(o.discount ? { discountAmount: o.discount } : {}) }],
    },
    c.fx.userId
  );
  return r.paymentId;
}

/** A received CFDI on file, waiting in the inbox: 1,000.00 + 160.00 from the vendor unless told. */
async function cfdi(
  c: Case, issued: string, o: { vat?: string; total?: string; issuer?: string; status?: string } = {}
): Promise<{ uuid: string; preId: string }> {
  const [xmlId, preId, uuid] = [uuidv4(), uuidv4(), uuidv4().toUpperCase()];
  await query(
    `INSERT INTO xml_documents (id, entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc,
                                import_source, subtotal, total, total_impuestos_trasladados, total_iva_16, moneda, metodo_pago,
                                xml_content, xml_hash, processing_status, sat_validation_status)
     VALUES ($1, $2, 'cfdi_ingreso', $3, '4.0', $4::timestamptz, $5, 'XAXX010101000', 'manual_upload', 1000.00, $6, $7, $7,
             'MXN', 'PUE', '<xml/>', $8, 'pending', $9)`,
    [xmlId, c.fx.entityId, uuid, `${issued}T12:00:00-06:00`, o.issuer ?? VENDOR_RFC, o.total ?? '1160.00', o.vat ?? '160.00',
      uuidv4().replace(/-/g, ''), o.status ?? 'valid']
  );
  await query(
    `INSERT INTO pre_registrations (id, entity_id, xml_document_id, source_type, document_type, vendor_id, external_reference,
                                    document_date, subtotal, tax_amount, total_amount, lines, status, created_by)
     VALUES ($1, $2, $3, 'xml_cfdi', 'bill', $4, $5, $6, 1000.00, $7, $8, '[]'::jsonb, 'ready', $9)`,
    [preId, c.fx.entityId, xmlId, c.vendorId, uuid, issued, o.vat ?? '160.00', o.total ?? '1160.00', c.fx.userId]
  );
  return { uuid, preId };
}

const support = (c: Case, billId: string, o: Omit<BillSupportOptions, 'userId'> = {}) =>
  supportBill(c.fx.entityId, billId, { ...o, userId: c.fx.userId });

/** What the posted ledger holds on an account, debit less credit. */
const net = async (c: Case, code: string): Promise<string> => (await query<{ n: string }>(
  `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS n
     FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
    WHERE je.entity_id = $1 AND l.account_id = $2`,
  [c.fx.entityId, c.fx.cuentas[code]]
)).rows[0].n;
/** 1130 and 1135. */
const vat = async (c: Case) => ({ creditable: await net(c, '1130'), pending: await net(c, '1135') });

/** What the month's paper and DIOT credit for the bill, what they say is not creditable, and what they name. */
async function month(c: Case, billId: string, m = 7) {
  const scope = { tenantId: c.fx.tenantId, entityId: c.fx.entityId };
  const paper = await buildIvaWorkpaper({ ...scope, year: 2026, month: m });
  const diot = await construirDiot({ ...scope, anio: 2026, mes: m });
  const doc = diot.renglones.flatMap((r) => r.documentos).find((d) => d.billId === billId);
  const inPaper = paper.contributions.creditable.find((x) => x.documentId === billId);
  const says = (list: ReadonlyArray<IvaWorkpaper['findings'][number]>) =>
    list.filter((h) => h.codigo === FINDING && h.documentId === billId).map((h) => textIn(h.mensaje as never, 'en'));
  return {
    diot: doc ? `${doc.desglose.tasa16.base} / ${doc.desglose.tasa16.iva}` : null,
    notCreditable: doc?.nonCreditableVat ?? '0',
    paper: inPaper?.breakdown.tasa16.iva ?? '0.0000',
    named: { paper: says(paper.findings), diot: says(diot.hallazgos) },
    otherCap: diot.hallazgos.filter((h) => h.codigo === 'DIOT-TOPE-APARCADO').length,
    tieOut: paper.findings.filter((h) => h.codigo === 'IVA-WP-CREDITABLE-VS-LEDGER').length,
  };
}
const HELD = { diot: '1000.0000 / 0.0000', notCreditable: '160.0000', paper: '0.0000', otherCap: 0, tieOut: 0 };
const CREDITED = { diot: '1000.0000 / 160.0000', notCreditable: '0', paper: '160.0000', otherCap: 0, tieOut: 0, named: { paper: [], diot: [] } };
const refusedBy = (key: string): Record<string, unknown> => ({ messageKey: expect.objectContaining({ key }) as unknown });

/** The document of a bill that is not a CFDI, as its row holds it. */
const recorded = async (billId: string) => (await query(
  `SELECT vat_document_type AS t, vat_document_number AS n, vat_document_date::text AS d, vat_document_vat::text AS v FROM bills WHERE id = $1`, [billId]
)).rows[0];

const setPeriod = (c: Case, m: number, status: string) =>
  query(`UPDATE fiscal_periods SET status = $3 WHERE id = $1 AND entity_id = $2`, [c.fx.periodos[m], c.fx.entityId, status]);
const periodStatus = async (c: Case, m: number) =>
  (await query<{ s: string }>(`SELECT status AS s FROM fiscal_periods WHERE id = $1`, [c.fx.periodos[m]])).rows[0].s;

beforeAll(async () => {
  root = await crearInquilino('MNE-001-1325 VAT without a document');
  await seedPolicies({ tenantId: root.tenantId });
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a bill with no CFDI, customs document or foreign receipt', () => {
  it('H1 · paid in July: the payment posts, 160.00 stay in 1135, and the paper and the DIOT name the bill and credit nothing', async () => {
    const c = await open('H1');
    const b = await handBill(c);
    await pay(c, b.id);

    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '160.00' });
    expect([await net(c, '6100'), await net(c, '2110')], 'the bill is an expense, and it is paid').toEqual(['1000.00', '0.00']);
    const july = await month(c, b.id);
    expect(july).toMatchObject(HELD);
    for (const said of [july.named.paper, july.named.diot]) {
      expect(said).toHaveLength(1);
      for (const s of [b.number, '160.0000', 'LIVA art. 5o. fr. II', 'bill support add']) expect(said[0]).toContain(s);
    }
  }, 240_000);

  it('H2 · its CFDI of July linked in August, with July closed and declared: credited in July, and the complementary return is named', async () => {
    const c = await open('H2');
    const b = await handBill(c);
    await pay(c, b.id);
    await setPeriod(c, 7, 'hard_close');
    await query(
      `INSERT INTO filed_tax_returns (entity_id, obligation, period, return_type, filed_on, acknowledgement_number, amount_payable, recorded_by)
       VALUES ($1, 'iva_monthly', '2026-07-01', 'original', '2026-08-17', 'OP-SYN-1325', '0.00', $2)`,
      [c.fx.entityId, c.fx.userId]
    );
    const x = await cfdi(c, '2026-07-10');

    await expect(support(c, b.id, { cfdi: x.uuid })).rejects.toMatchObject(refusedBy('bill.support.period_closed'));
    expect(await vat(c), 'a refusal leaves nothing behind').toEqual({ creditable: '0.00', pending: '160.00' });

    const rehearsed = await support(c, b.id, { cfdi: x.uuid, reopen: true, dryRun: true });
    expect(rehearsed.credited.map((r) => [r.date, r.amount])).toEqual([[PAID, '160.0000']]);
    expect([await vat(c), await periodStatus(c, 7)]).toEqual([{ creditable: '0.00', pending: '160.00' }, 'hard_close']);

    const done = await support(c, b.id, { cfdi: x.uuid, reopen: true });
    expect(done.credited.map((r) => [r.date, r.amount])).toEqual([[PAID, '160.0000']]);
    expect(done.complementary).toEqual(['2026-07']);
    expect(await periodStatus(c, 7), 'July goes back to closed').toBe('hard_close');
    expect(await vat(c)).toEqual({ creditable: '160.00', pending: '0.00' });
    expect(await month(c, b.id)).toMatchObject(CREDITED);
    expect((await month(c, b.id, 8)).diot, 'August credits nothing').toBeNull();

    // The inbox does not bill the same CFDI a second time.
    const pre = await query<{ status: string; bill_id: string }>(`SELECT status, bill_id FROM pre_registrations WHERE id = $1`, [x.preId]);
    expect(pre.rows).toEqual([{ status: 'completed', bill_id: b.id }]);
    // Again: nothing is held, nothing is posted.
    expect((await support(c, b.id)).credited).toEqual([]);
    expect(await vat(c)).toEqual({ creditable: '160.00', pending: '0.00' });
  }, 240_000);

  it('H3 · its CFDI issued in August: not credited and still named, until the key answers payment_month', async () => {
    const c = await open('H3');
    const b = await handBill(c);
    await pay(c, b.id);
    const x = await cfdi(c, '2026-08-03');

    const linked = await support(c, b.id, { cfdi: x.uuid });
    expect([linked.credited, linked.held]).toEqual([[], '160.0000']);
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '160.00' });
    const july = await month(c, b.id);
    expect(july).toMatchObject(HELD);
    for (const s of [b.number, KEY, '2026-08-03']) expect(july.named.diot[0]).toContain(s);

    await resolvePolicy({ tenantId: c.fx.tenantId, entityId: c.fx.entityId }, KEY, 'payment_month', 'it@example.test');
    const again = await support(c, b.id);
    expect(again.credited.map((r) => [r.date, r.amount])).toEqual([[PAID, '160.0000']]);
    expect(await vat(c)).toEqual({ creditable: '160.00', pending: '0.00' });
    expect(await month(c, b.id)).toMatchObject(CREDITED);
  }, 240_000);

  it('H4 · its customs document is recorded with its number, date and VAT, and counts as the CFDI', async () => {
    const c = await open('H4');
    const b = await handBill(c);
    await pay(c, b.id);
    const customs = { type: 'customs' as const, number: '26  47  3987  6001234', date: '2026-07-08', vat: '160.00' };
    await expect(support(c, b.id, { document: { ...customs, number: '123' } })).rejects.toMatchObject(refusedBy('bill.support.customs_number'));
    await expect(support(c, b.id, { document: { ...customs, vat: '150.00' } })).rejects.toMatchObject(refusedBy('bill.support.vat_differs'));

    expect((await support(c, b.id, { document: customs })).credited.map((r) => r.amount)).toEqual(['160.0000']);
    expect(await recorded(b.id)).toEqual({ t: 'customs', n: '26 47 3987 6001234', d: '2026-07-08', v: '160.0000' });
    expect(await vat(c)).toEqual({ creditable: '160.00', pending: '0.00' });
    expect(await month(c, b.id)).toMatchObject(CREDITED);
  }, 240_000);
});

describe('the receipt of a resident abroad (RMF 2026 rules 2.7.1.14 and 12.1.4)', () => {
  const receipt = { type: 'foreign_receipt' as const, number: ' INV-0042 ', date: '2026-07-10', vat: '160.00' };

  it('E1 · recorded before the payment or after it, it credits 160.00 in the month of the payment', async () => {
    const before = await open('E1 before', true);
    const first = await handBill(before);
    expect((await support(before, first.id, { document: receipt })).credited).toEqual([]);
    await pay(before, first.id);

    const after = await open('E1 after', true);
    const second = await handBill(after);
    await pay(after, second.id);
    expect(await vat(after)).toEqual({ creditable: '0.00', pending: '160.00' });
    const waiting = await month(after, second.id);
    expect(waiting).toMatchObject(HELD);
    expect(waiting.named.diot[0]).toContain('foreign receipt');
    expect((await support(after, second.id, { document: receipt })).credited.map((r) => [r.date, r.amount])).toEqual([[PAID, '160.0000']]);

    for (const [c, b] of [[before, first], [after, second]] as const) {
      expect(await recorded(b.id)).toEqual({ t: 'foreign_receipt', n: 'INV-0042', d: '2026-07-10', v: '160.0000' });
      expect(await vat(c)).toEqual({ creditable: '160.00', pending: '0.00' });
      expect(await month(c, b.id)).toMatchObject(CREDITED);
    }
  }, 240_000);

  it('E2 · a vendor that is not a resident abroad is refused, whether its type is another or none', async () => {
    const c = await open('E2');
    const b = await handBill(c);
    await pay(c, b.id);
    for (const type of [null, '04']) {
      await query(`UPDATE vendors SET tipo_tercero = $2 WHERE id = $1`, [c.vendorId, type]);
      const said = await support(c, b.id, { document: receipt }).catch((e: unknown) => e as { messageKey: never });
      expect(said).toMatchObject(refusedBy('bill.support.vendor_not_foreign'));
      for (const s of ['2.7.1.14', 'vendor edit V-1325 --diot-party-type 05']) {
        expect(textIn((said as { messageKey: never }).messageKey, 'en')).toContain(s);
      }
    }
    expect(await recorded(b.id)).toEqual({ t: null, n: null, d: null, v: null });
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '160.00' });
  }, 240_000);

  it('E3 · one of a later month follows the key, and what does not match the bill is refused', async () => {
    const c = await open('E3', true);
    const b = await handBill(c);
    await pay(c, b.id);
    const wrong: [Partial<typeof receipt>, string][] = [
      [{ number: '  ' }, 'receipt_number'], [{ date: '2026-02-30' }, 'document_date'], [{ vat: '159.99' }, 'vat_differs'],
    ];
    for (const [over, key] of wrong) {
      await expect(support(c, b.id, { document: { ...receipt, ...over } }), key).rejects.toMatchObject(refusedBy(`bill.support.${key}`));
    }

    const late = { ...receipt, date: '2026-08-03' };
    const linked = await support(c, b.id, { document: late });
    expect([linked.credited, linked.held]).toEqual([[], '160.0000']);
    expect((await month(c, b.id)).named.diot[0]).toContain(KEY);
    await expect(support(c, b.id, { document: receipt }), 'another date is another document').rejects.toMatchObject(refusedBy('bill.support.has_document'));

    await resolvePolicy({ tenantId: c.fx.tenantId, entityId: c.fx.entityId }, KEY, 'payment_month', 'it@example.test');
    expect((await support(c, b.id, { document: late })).credited.map((r) => [r.date, r.amount])).toEqual([[PAID, '160.0000']]);
    expect(await month(c, b.id)).toMatchObject(CREDITED);
  }, 240_000);

  it('E4 · a bill in dollars takes the VAT in pesos at its own rate, and takes it before the payment', async () => {
    const c = await open('E4', true);
    const usdRate = '17.200000';
    await query(`UPDATE bank_accounts SET currency_code = 'USD' WHERE id = $1 AND entity_id = $2`, [c.bank, c.fx.entityId]);
    const b = await handBill(c, '100.00', '16.00', usdRate);
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '275.20' });
    await expect(support(c, b.id, { document: { ...receipt, vat: '16.00' } })).rejects.toMatchObject(refusedBy('bill.support.vat_differs'));
    await support(c, b.id, { document: { ...receipt, vat: '275.20' } });
    await pay(c, b.id, '116.00', { usdRate });
    expect(await vat(c)).toEqual({ creditable: '275.20', pending: '0.00' });

    // After the payment it is refused, as any document of a bill in another currency: the payment is reversed first.
    const paid = await handBill(c, '100.00', '16.00', usdRate);
    await pay(c, paid.id, '116.00', { usdRate });
    await expect(support(c, paid.id, { document: { ...receipt, vat: '275.20' } })).rejects.toMatchObject(refusedBy('bill.support.foreign_held'));
    expect(await vat(c)).toEqual({ creditable: '275.20', pending: '275.20' });
  }, 240_000);
});

describe('what does not change', () => {
  it('N1 · a bill with no VAT, and a bill whose CFDI came before its payment', async () => {
    const c = await open('N1');
    const plain = await handBill(c, '1000.00', '0.00');
    await pay(c, plain.id, '1000.00');
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '0.00' });
    expect((await month(c, plain.id)).named).toEqual({ paper: [], diot: [] });

    const b = await handBill(c);
    const x = await cfdi(c, '2026-07-10');
    expect((await support(c, b.id, { cfdi: x.uuid })).credited).toEqual([]);
    await pay(c, b.id);
    expect(await vat(c)).toEqual({ creditable: '160.00', pending: '0.00' });
    expect(await month(c, b.id)).toMatchObject(CREDITED);
  }, 240_000);

  it('N2 · a bill of the opening keeps its rule: its payment credits the VAT the opening said was pending', async () => {
    const c = await open('N2');
    const b = await handBill(c);
    // What the opening load writes on a bill it creates (migration 374).
    await query(`UPDATE bills SET opening_iva_pending = true WHERE id = $1 AND entity_id = $2`, [b.id, c.fx.entityId]);
    await pay(c, b.id);
    expect(await vat(c)).toEqual({ creditable: '160.00', pending: '0.00' });
  }, 240_000);

  it('N3 · VAT credited before this rule stays, and `doctor` names the bill next to the ones that wait', async () => {
    const c = await open('N3');
    const [old, waiting] = [await handBill(c), await handBill(c)];
    // As a payment before migration 422 left it: credited, with nothing held.
    await query(`UPDATE bills SET opening_iva_pending = true WHERE id = $1`, [old.id]);
    await pay(c, old.id);
    await query(`UPDATE bills SET opening_iva_pending = NULL WHERE id = $1`, [old.id]);
    await pay(c, waiting.id);

    const said = await checkVatWithoutDocument({ tenantId: root.tenantId, entityId: c.fx.entityId });
    expect(said.level).toBe('warn');
    for (const s of [old.number, waiting.number]) expect(said.detail).toContain(s);
    expect(await vat(c), 'reading moves nothing').toEqual({ creditable: '160.00', pending: '160.00' });
    expect(await month(c, old.id)).toMatchObject({ diot: '1000.0000 / 160.0000' });

    const clean = await open('N3 clean');
    expect((await checkVatWithoutDocument({ tenantId: root.tenantId, entityId: clean.fx.entityId })).level).toBe('ok');
  }, 240_000);

  it('N4 · the document never arrives: a person moves the VAT to expense with an entry by hand against 1135', async () => {
    const c = await open('N4');
    const b = await handBill(c);
    await pay(c, b.id);
    const draft = await createDraftEntry({
      entityId: c.fx.entityId, date: '2026-08-31', description: 'VAT with no document, to expense', createdBy: c.fx.userId,
      lines: [{ account: '6100', debit: '160.00' }, { account: '1135', credit: '160.00' }],
    });
    expect(await vat(c), 'a draft moves nothing').toEqual({ creditable: '0.00', pending: '160.00' });
    await postJournalEntry(draft.id, c.fx.userId);
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '0.00' });
    expect(await month(c, b.id), 'July keeps its figures').toMatchObject(HELD);
    // The entry names no bill, so `doctor` goes on naming this one.
    expect((await checkVatWithoutDocument({ tenantId: root.tenantId, entityId: c.fx.entityId })).detail).toContain(b.number);
    // Nor does `bill support add` see it: the manual says to reverse that entry first when the CFDI arrives after all.
    const x = await cfdi(c, '2026-07-10');
    expect((await support(c, b.id, { cfdi: x.uuid, dryRun: true })).credited.map((r) => r.amount)).toEqual(['160.0000']);
  }, 240_000);
});

describe('every door that pays a bill', () => {
  it('P1 · two halves and a discount: each half holds its own VAT, the discount takes only its own, and one link credits the rest', async () => {
    const c = await open('P1');
    const b = await handBill(c);
    await pay(c, b.id, '580.00');
    // The other 580.00 less 58.00 of discount: 72.00 of VAT paid, and 8.00 that will never be.
    await pay(c, b.id, '522.00', { discount: '58.00', date: '2026-07-25' });
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '152.00' });

    const x = await cfdi(c, '2026-07-10');
    expect((await support(c, b.id, { cfdi: x.uuid })).credited.map((r) => [r.date, r.amount]))
      .toEqual([[PAID, '80.0000'], ['2026-07-25', '72.0000']]);
    expect(await vat(c)).toEqual({ creditable: '152.00', pending: '0.00' });
  }, 240_000);

  it('P2 · cash on account applied later, and a cheque when the bank cashes it, hold it the same way', async () => {
    const c = await open('P2');
    const [advance, check] = [await handBill(c), await handBill(c)];
    await applyVendorPayment(c.fx.entityId, await pay(c, null), [{ documentId: advance.id, amountApplied: '1160.00' }], c.fx.userId, { date: '2026-07-22' });

    const checkId = await pay(c, check.id, '1160.00', { check: true });
    const tx = uuidv4();
    await query(
      `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
       VALUES ($1, $2, '2026-07-28', -1160, 'debit', 'cheque', false)`,
      [tx, c.bank]
    );
    const cashed = await conciliarCheque(c.fx.entityId, checkId, { transactionId: tx, userId: c.fx.userId });
    expect([cashed.reclasificado, cashed.nota?.key]).toEqual(['0.0000', 'bank.check.reconcile.note.without_document']);
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '320.00' });
    for (const b of [advance, check]) expect(await month(c, b.id)).toMatchObject(HELD);

    const [a, k] = [await cfdi(c, '2026-07-10'), await cfdi(c, '2026-07-10')];
    expect((await support(c, advance.id, { cfdi: a.uuid })).credited.map((r) => r.date)).toEqual(['2026-07-22']);
    expect((await support(c, check.id, { cfdi: k.uuid })).credited.map((r) => r.date)).toEqual(['2026-07-28']);
    expect(await vat(c)).toEqual({ creditable: '320.00', pending: '0.00' });
    expect(await month(c, check.id)).toMatchObject(CREDITED);
  }, 240_000);

  it('P3 · undone: an unapply of held VAT gives nothing back, and a reverse mirrors what the link credited', async () => {
    const c = await open('P3');
    const [held, credited] = [await handBill(c), await handBill(c)];
    await unapplyVendorPayment(c.fx.entityId, await pay(c, held.id), { billId: held.id, reason: 'Synthetic', date: '2026-07-21' }, c.fx.userId);
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '320.00' });

    const paymentId = await pay(c, credited.id);
    const x = await cfdi(c, '2026-07-10');
    await support(c, credited.id, { cfdi: x.uuid });
    expect(await vat(c)).toEqual({ creditable: '160.00', pending: '160.00' });
    await reverseVendorPayment(c.fx.entityId, paymentId, { reason: 'Synthetic', date: '2026-07-23' }, c.fx.userId);
    expect(await vat(c)).toEqual({ creditable: '0.00', pending: '320.00' });
    expect((await month(c, held.id)).tieOut).toBe(0);
  }, 240_000);
});

describe('which CFDI a bill takes', () => {
  it('R1 · refuses, with nothing written, a CFDI that is not that bill\'s', async () => {
    const c = await open('R1');
    const [b, other] = [await handBill(c), await handBill(c)];
    await pay(c, b.id);
    const taken = await cfdi(c, '2026-07-10');
    await support(c, other.id, { cfdi: taken.uuid });
    const cases: [string, string][] = [
      [uuidv4(), 'bill.support.cfdi_unknown'],
      [(await cfdi(c, '2026-07-10', { issuer: 'AAA010101AAA' })).uuid, 'bill.support.issuer_differs'],
      [(await cfdi(c, '2026-07-10', { vat: '80.00' })).uuid, 'bill.support.vat_differs'],
      [(await cfdi(c, '2026-07-10', { total: '1100.00' })).uuid, 'bill.support.total_differs'],
      [(await cfdi(c, '2026-07-10', { status: 'cancelled' })).uuid, 'bill.support.cfdi_cancelled'],
      [taken.uuid, 'bill.support.cfdi_taken'],
    ];
    for (const [uuid, key] of cases) await expect(support(c, b.id, { cfdi: uuid }), key).rejects.toMatchObject(refusedBy(key));
    const mine = await cfdi(c, '2026-07-10');
    await support(c, b.id, { cfdi: mine.uuid });
    await expect(support(c, b.id, { cfdi: (await cfdi(c, '2026-07-10')).uuid })).rejects.toMatchObject(refusedBy('bill.support.has_document'));
    expect(await vat(c)).toEqual({ creditable: '160.00', pending: '160.00' });
  }, 240_000);
});
