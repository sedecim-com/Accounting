/**
 * MNE-001-948 (#1079) · A payment receipt (REP) creates a payment only when
 * its form moved money, and on the entity's own account that it names.
 *
 * LIVA arts. 1-B and 5 fr. III (corpus): the VAT follows the effective payment.
 * Until this task a REP with no payment on file created one against the
 * `banco` role whatever its FormaDePagoP. The case: a received REP of form 17
 * (compensación) for 11,600.00 debited 2110, credited the bank 11,600.00 and
 * released 1,600.00 of VAT, with no bank movement.
 *
 * Figures by hand. Every document is subtotal + 16 %: 10,000.00 + 1,600.00 =
 * 11,600.00; 1,000.00 + 160.00 = 1,160.00; 5,000.00 + 800.00 = 5,800.00;
 * 3,000.00 + 480.00 = 3,480.00. The `banco` role of the fixture is 1111.
 * Synthetic RFCs, CLABEs and account numbers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, saldoDe, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, sesionDe } from './helpers/servidor.js';
import { repXml, type PaidDocument } from './helpers/rep-xml.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { digitoVerificadorClabe } from '../../src/services/banking/bank-account-service.js';
import { ligarPagoREP, type ResultadoREP } from '../../src/services/xml-ingestion/rep-linkage.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { reprocesarREPsAparcados } from '../../src/services/xml-ingestion/rep-pendientes.js';
import type { PagoREP } from '../../src/services/xml-ingestion/cfdi-facts.js';
import xmlIngestionRouter from '../../src/api/rest/routes/xml-ingestion.js';
import { encrypt } from '../../src/utils/encryption.js';

let f: Fixture;
let A: string;
const svc = new PreRegistrationService();
const clabe = (first17: string) => `${first17}${digitoVerificadorClabe(first17)}`;
const CLABE_A = clabe('01218000111122223');
const CLABE_B = clabe('07218000999988887');
const NOBODYS = clabe('01418000555566667');
const NUMBER_A = '00111122223';

type Doc = PaidDocument & { id: string };

/** An approved bill (or a sent invoice) of `subtotal` + 16 %, which carries its own CFDI UUID. */
async function document(side: 'bill' | 'invoice', subtotal: string, iva: string): Promise<Doc> {
  const [id, counterparty, cfdiUuid, tag] = [uuidv4(), uuidv4(), uuidv4(), uuidv4().slice(0, 8)];
  const total = (Number(subtotal) + Number(iva)).toFixed(2);
  const day = fechaEnPeriodo();
  if (side === 'invoice') {
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
       VALUES ($1,$2,$3,'Cliente 948','DDD040404DD4','rfc','MXN',$4)`, [counterparty, f.entityId, `C-${tag}`, f.userId]);
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
         amount_paid, currency_code, invoice_date, due_date, status, cfdi_uuid, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,0,'MXN',$8,$8,'sent',$9,$10)`,
      [id, f.entityId, `INV-${tag}`, counterparty, subtotal, iva, total, day, cfdiUuid, f.userId]);
    return { id, cfdiUuid, total, iva: Number(iva) };
  }
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Proveedor 948','CCC030303CC3','rfc','MXN',$4)`, [counterparty, f.entityId, `V-${tag}`, f.userId]);
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,0,'MXN',$9,$9,'draft',$10,$11)`,
    [id, f.entityId, `BILL-${tag}`, counterparty, `F-${tag}`, subtotal, iva, total, day, f.userId, cfdiUuid]);
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,$4,$4,$5,$6)`, [uuidv4(), id, f.cuentas['6100'], subtotal, iva, total]);
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, cfdiUuid, total, iva: Number(iva) };
}

/** An own account of `type` on ledger account `gl` (created when the chart lacks it), born inactive, with its sealed identifiers. */
async function ownAccount(name: string, gl: string, type: string, ids: { clabe?: string; number?: string } = {}): Promise<string> {
  const id = uuidv4();
  if (!f.cuentas[gl]) {
    f.cuentas[gl] = uuidv4();
    await query(
      `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [f.cuentas[gl], gl, name, ...(type === 'credit-card' ? ['liability', 'current_liabilities'] : ['asset', 'current_assets']),
       f.entityId, type === 'credit-card' ? 'credit' : 'debit', f.userId]);
  }
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type,
       clabe_encrypted, clabe_last4, account_number_encrypted, account_number_last4, is_active)
     VALUES ($1,$2,$3,'Banco de prueba',$4,'MXN',$5,$6,$7,$8,$9,false)`,
    [id, f.entityId, name, f.cuentas[gl], type, ids.clabe ? encrypt(ids.clabe) : null, ids.clabe?.slice(-4) ?? null,
     ids.number ? encrypt(ids.number) : null, ids.number?.slice(-4) ?? null]);
  return id;
}
/** The entity's active accounts are exactly these. */
const onlyActive = (...ids: string[]) =>
  query(`UPDATE bank_accounts SET is_active = (id = ANY($2::uuid[])) WHERE entity_id = $1`, [f.entityId, ids]);

/** The payment node of a REP that pays `d` in full under `form`, straight to the linkage; `named` are the accounts it states. */
const link = (
  d: Doc, form: string | undefined, direction: 'recibido' | 'emitido' = 'recibido', named: Partial<PagoREP> = {}
): Promise<ResultadoREP> =>
  ligarPagoREP({
    tenantId: f.tenantId, entityId: f.entityId, userId: f.userId, cfdiUuid: uuidv4(), direction, indice: 0,
    fechaCfdi: fechaEnPeriodo(), monedaFuncional: 'MXN',
    pago: {
      fechaPago: fechaEnPeriodo().toISOString(), formaDePagoP: form, monedaP: 'MXN', monto: Number(d.total),
      docsRelacionados: [{ uuid: d.cfdiUuid, impSaldoAnt: Number(d.total), impPagado: Number(d.total), impSaldoInsoluto: 0, monedaDR: 'MXN' }],
      ...named,
    },
  });
/** The REP of `d` as a file: uploaded, to be processed by the door under test. */
async function upload(d: Doc, o: Parameters<typeof repXml>[2]): Promise<{ preReg: Record<string, unknown>; rep: string }> {
  const rep = uuidv4().toUpperCase();
  return { preReg: (await svc.processXMLUpload(f.entityId, repXml(d, rep, o), 'manual_upload', f.userId)).preRegistration, rep };
}
const parked = async (preReg: Record<string, unknown>) => (await query<{ status: string; validation_status: string; error_message: string }>(
  `SELECT status, validation_status, error_message FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [preReg.id, f.entityId])).rows[0];

const balances = async () => Object.fromEntries(await Promise.all(
  ['1111', '1130', '1135', '2110'].map(async (code) => [code, (await saldoDe(f.cuentas[code], f.periodos[8])).toFixed(2)] as const)));
const written = async () => (await query<{ payments: string; receipts: string; entries: string }>(
  `SELECT (SELECT count(*) FROM vendor_payments WHERE entity_id = $1)::text AS payments,
          (SELECT count(*) FROM customer_payments WHERE entity_id = $1)::text AS receipts,
          (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::text AS entries`, [f.entityId])).rows[0];
/** The payment a REP node created: its method, its own account and its entry, one `code debit credit` per line. */
async function created(paymentId: string | undefined, table: 'vendor_payments' | 'customer_payments' = 'vendor_payments') {
  const p = (await query<{ payment_method: string; bank_account_id: string | null; journal_entry_id: string }>(
    `SELECT payment_method, bank_account_id, journal_entry_id FROM ${table} WHERE id = $1 AND entity_id = $2`, [paymentId, f.entityId])).rows[0];
  const lines = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(NULLIF(l.debit_amount, 0)::numeric(19,2)::text, '-') || ' ' ||
            COALESCE(NULLIF(l.credit_amount, 0)::numeric(19,2)::text, '-') AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY a.code COLLATE "C", l.line_number`, [p.journal_entry_id]);
  return { method: p.payment_method, account: p.bank_account_id, lines: lines.rows.map((r) => r.line) };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-948 REP payment form');
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('form 17 (compensación), 11,600.00, no payment on file', () => {
  let bill: Doc;
  let preReg: Record<string, unknown>;
  const UNTOUCHED = { '1111': '0.00', '1130': '0.00', '1135': '1600.00', '2110': '-11600.00' };

  it('the received REP waits in needs_review naming the form: no payment, no entry, the bank and the parked VAT as they were', async () => {
    bill = await document('bill', '10000.00', '1600.00');
    const before = await written();
    ({ preReg } = await upload(bill, { form: '17' }));
    await expect(svc.processToAccounting(preReg, f.userId)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });

    const row = await parked(preReg);
    expect(row).toMatchObject({ status: 'draft', validation_status: 'needs_review' });
    expect(row.error_message).toContain('17 (Compensación)');
    expect(await written()).toEqual(before);
    expect(await balances()).toEqual(UNTOUCHED);
    expect((await query<{ due: string }>(`SELECT amount_due::numeric(19,2)::text AS due FROM bills WHERE id = $1`, [bill.id])).rows[0].due).toBe('11600.00');
  }, 90_000);

  it('`rep reconcile` and the REST route leave it parked and write nothing', async () => {
    const before = await written();
    expect(await reprocesarREPsAparcados(f.entityId, f.userId, { service: svc })).toMatchObject({ reprocesados: 1, ligados: 0, siguen_aparcados: 1, errores: 0 });
    const server = await levantar([['/v1', xmlIngestionRouter]], sesionDe(f));
    try {
      const r = await fetch(`${server.url}/v1/pre-registrations/${String(preReg.id)}/process`, { method: 'POST' });
      expect(r.status).toBe(422);
      expect(((await r.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe('CFDI_REQUIERE_DECISION');
    } finally {
      await server.cerrar();
    }
    expect(await written()).toEqual(before);
    expect(await balances()).toEqual(UNTOUCHED);
    expect((await parked(preReg)).validation_status).toBe('needs_review');
  }, 90_000);

  it('any form off the list, or none stated, waits on both sides; the issued REP creates no receipt', async () => {
    const invoice = await document('invoice', '3000.00', '480.00');
    const before = await written();
    for (const form of ['12', '15', '99', undefined]) {
      const r = await link(bill, form);
      expect(r.accion, r.motivo).toBe('revision');
      expect(r.motivo).toContain(form ?? 'no trae FormaDePagoP');
    }
    const issued = await link(invoice, '17', 'emitido');
    expect(issued).toMatchObject({ accion: 'revision' });
    expect(issued.motivo).toContain('17 (Compensación)');
    expect(await written()).toEqual(before);
  }, 90_000);
});

describe('form 01 (efectivo) moves the cash box, when the entity has exactly one', () => {
  let box: string;

  it('with none it waits; with two it waits and names `payment create --bank`, and that payment by hand is then linked', async () => {
    const bill = await document('bill', '1000.00', '160.00');
    const none = await link(bill, '01');
    expect(none.accion, none.motivo).toBe('revision');
    expect(none.motivo).toContain('bank account create --type petty-cash');

    box = await ownAccount('Caja chica', '1105', 'petty-cash');
    await onlyActive(box, await ownAccount('Caja de la sucursal', '1106', 'petty-cash'));
    const before = await written();
    const { preReg, rep } = await upload(bill, { form: '01' });
    await expect(svc.processToAccounting(preReg, f.userId)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    const reason = (await parked(preReg)).error_message;
    expect(reason).toContain('2 cuentas de caja');
    expect(reason).toContain('payment create --bank');
    expect(await written()).toEqual(before);

    const byHand = await recordVendorPayment({
      entityId: f.entityId, paymentAmount: bill.total, paymentDate: fechaEnPeriodo(), paymentMethod: 'cash', bankAccountId: box,
      applications: [{ documentId: bill.id, amountApplied: bill.total }],
    }, f.userId);
    const after = await written();
    // The form-17 receipt of the first case is still parked; this one is linked and nothing more is posted.
    expect(await reprocesarREPsAparcados(f.entityId, f.userId, { service: svc })).toMatchObject({ ligados: 1, siguen_aparcados: 1 });
    expect((await query<{ id: string }>(`SELECT id FROM vendor_payments WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, rep])).rows)
      .toEqual([{ id: byHand.paymentId }]);
    expect(await written()).toEqual(after);
  }, 90_000);

  it('with one, the entry credits its ledger account (1105) and not the bank, received and issued', async () => {
    A = await ownAccount('Operativa A', '1111', 'checking', { clabe: CLABE_A, number: NUMBER_A });
    await onlyActive(box, A);
    const bill = await document('bill', '1000.00', '160.00');
    const one = await link(bill, '01');
    expect(one.accion, one.motivo).toBe('creado');
    expect(await created(one.paymentId)).toEqual({
      method: 'cash', account: box, lines: ['1105 - 1160.00', '1130 160.00 -', '1135 - 160.00', '2110 1160.00 -'],
    });

    const invoice = await document('invoice', '3000.00', '480.00');
    const issued = await link(invoice, '01', 'emitido');
    expect(issued.accion, issued.motivo).toBe('creado');
    expect((await query<{ method: string; account: string }>(
      `SELECT payment_method AS method, bank_account_id AS account FROM customer_payments WHERE id = $1 AND entity_id = $2`,
      [issued.paymentId, f.entityId])).rows).toEqual([{ method: 'cash', account: box }]);
  }, 90_000);
});

describe('a form that moves the bank (02, 03, 28), with one active bank account, creates the payment on it: the banco role moves as before, and since MNE-001-1246 the payment names the account', () => {
  it('form 03 by the inbox door: 5,800.00 out of 1111 and 800.00 of VAT released', async () => {
    const bill = await document('bill', '5000.00', '800.00');
    const { preReg } = await upload(bill, { form: '03' });
    const r = await svc.processToAccounting(preReg, f.userId);
    expect(await created(r.paymentId)).toEqual({
      method: 'spei', account: A, lines: ['1111 - 5800.00', '1130 800.00 -', '1135 - 800.00', '2110 5800.00 -'],
    });
  }, 90_000);

  // A received form 04 moves the entity's credit card, not the bank: the #1512 block below.
  // MNE-001-959: form 28 (tarjeta de débito) is kept as debit_card, no longer as other.
  it.each([['02', 'check'], ['28', 'debit_card']])('form %s creates the payment as %s', async (form, method) => {
    const bill = await document('bill', '5000.00', '800.00');
    const r = await link(bill, form);
    expect(r.accion, r.motivo).toBe('creado');
    expect(await created(r.paymentId)).toMatchObject({ method, account: A });
  }, 90_000);

  it('a REP with a node of form 03 and one of form 17 creates the first and waits for the second, saying so', async () => {
    const [paid, offset] = [await document('bill', '5000.00', '800.00'), await document('bill', '10000.00', '1600.00')];
    const { preReg, rep } = await upload(paid, { form: '03', secondNode: { doc: offset, form: '17' } });
    await expect(svc.processToAccounting(preReg, f.userId)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    const reason = (await parked(preReg)).error_message;
    expect(reason).toMatch(/^OJO: 1 de 2 nodos de pago YA quedaron resueltos/);
    expect(reason).toContain('17 (Compensación)');
    const payments = await query<{ amount: string; node: number }>(
      `SELECT payment_amount::numeric(19,2)::text AS amount, cfdi_pago_indice AS node FROM vendor_payments WHERE entity_id = $1 AND cfdi_uuid = $2`,
      [f.entityId, rep]);
    expect(payments.rows).toEqual([{ amount: '5800.00', node: 0 }]);
  }, 90_000);
});

describe('with several active bank accounts, the payment takes the own account the REP names', () => {
  const ON_A = ['1111 - 5800.00', '1130 800.00 -', '1135 - 800.00', '2110 5800.00 -'];
  let B: string;
  let box: string;

  it('a credit card is not a bank account for a REP: with one account and a card, the payment takes the account', async () => {
    box = (await query<{ id: string }>(`SELECT id FROM bank_accounts WHERE entity_id = $1 AND is_active AND account_type = 'petty-cash'`, [f.entityId])).rows[0].id;
    B = await ownAccount('Operativa B', '1113', 'checking', { clabe: CLABE_B });
    await onlyActive(A, box, await ownAccount('Tarjeta corporativa', '2190', 'credit-card', { number: '4000123412341234' }));
    const bill = await document('bill', '5000.00', '800.00');
    const r = await link(bill, '03');
    expect(r.accion, r.motivo).toBe('creado');
    expect(await created(r.paymentId)).toEqual({ method: 'spei', account: A, lines: ON_A });
  }, 90_000);

  it('CtaOrdenante names B by its CLABE: 5,800.00 out of 1113; names A by its number, separators aside: out of 1111', async () => {
    await onlyActive(A, B, box);
    const bill = await document('bill', '5000.00', '800.00');
    const { preReg } = await upload(bill, { form: '03', payerAccount: CLABE_B });
    const r = await svc.processToAccounting(preReg, f.userId);
    expect(await created(r.paymentId)).toEqual({
      method: 'spei', account: B, lines: ['1113 - 5800.00', '1130 800.00 -', '1135 - 800.00', '2110 5800.00 -'],
    });

    const second = await document('bill', '5000.00', '800.00');
    const byNumber = await link(second, '03', 'recibido', { payerAccount: ' 0011-1122223 ' });
    expect(await created(byNumber.paymentId)).toEqual({ method: 'spei', account: A, lines: ON_A });
  }, 90_000);

  it('with no own account named, or one of nobody, it waits and names `payment create --bank`; that payment by hand is then linked', async () => {
    const bill = await document('bill', '5000.00', '800.00');
    const before = await written();
    const { preReg, rep } = await upload(bill, { form: '03', payerAccount: NOBODYS });
    await expect(svc.processToAccounting(preReg, f.userId)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    const reason = (await parked(preReg)).error_message;
    expect(reason).toContain('2 cuentas bancarias activas');
    expect(reason).toContain('payment create --bank');
    expect(reason).toContain(`••••${NOBODYS.slice(-4)}`);
    expect(reason).not.toContain(NOBODYS);
    const unnamed = await link(bill, '03');
    expect(unnamed.accion, unnamed.motivo).toBe('revision');
    expect(unnamed.motivo).toContain('no nombra ninguna en CtaOrdenante');
    expect(await written()).toEqual(before);

    const byHand = await recordVendorPayment({
      entityId: f.entityId, paymentAmount: bill.total, paymentDate: fechaEnPeriodo(), paymentMethod: 'spei', bankAccountId: B,
      applications: [{ documentId: bill.id, amountApplied: bill.total }],
    }, f.userId);
    const after = await written();
    // Two receipts with a form-17 node stay parked; this one is linked and nothing more is posted.
    expect(await reprocesarREPsAparcados(f.entityId, f.userId, { service: svc })).toMatchObject({ ligados: 1, siguen_aparcados: 2 });
    expect((await query<{ id: string }>(`SELECT id FROM vendor_payments WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, rep])).rows)
      .toEqual([{ id: byHand.paymentId }]);
    expect(await written()).toEqual(after);
  }, 90_000);

  it('an issued REP moves the own account of CtaBeneficiario (3,480.00 into 1113), and without it names `receipt record --bank`', async () => {
    const invoice = await document('invoice', '3000.00', '480.00');
    const unnamed = await link(invoice, '03', 'emitido', { payerAccount: CLABE_B });
    expect(unnamed.accion, unnamed.motivo).toBe('revision');
    expect(unnamed.motivo).toContain('receipt record --bank');

    const r = await link(invoice, '03', 'emitido', { payeeAccount: CLABE_B, payerAccount: CLABE_A });
    expect(r.accion, r.motivo).toBe('creado');
    const receipt = await created(r.paymentId, 'customer_payments');
    expect(receipt).toMatchObject({ method: 'spei', account: B });
    expect(receipt.lines).toContain('1113 3480.00 -');
    expect(receipt.lines.some((l) => l.startsWith('1111 '))).toBe(false);
  }, 90_000);
});

/**
 * Decision review #1512 · A received REP paid with the entity's credit card
 * (FormaDePagoP 04) credits the card, not the bank. LIVA art. 1o.-B, fourth
 * paragraph: a payment by card is paid on the date the card is accepted; LISR
 * art. 27 fr. III lists the credit card among the banked means of payment.
 * The card is a liability (2190 in this fixture): paying a vendor with it moves
 * the debt from the vendor to the card issuer, and no peso leaves the bank.
 */
describe('#1512 · a received REP of form 04 (tarjeta de crédito) moves the entity\'s credit card, not the bank', () => {
  const CARD_2 = '4000987698769876';
  let card: string;
  let second: string;
  const bank = async () => (await saldoDe(f.cuentas['1111'], f.periodos[8])).toFixed(2);

  it('one bank account and one card: 11,600.00 by the inbox door posts DR 2110 / CR the card 2190, releases 1,600.00, and 1111 does not move', async () => {
    card = (await query<{ id: string }>(
      `SELECT id FROM bank_accounts WHERE entity_id = $1 AND account_type = 'credit-card'`, [f.entityId])).rows[0].id;
    await onlyActive(A, card);
    const bill = await document('bill', '10000.00', '1600.00');
    const before = await bank();
    const { preReg } = await upload(bill, { form: '04' });
    const r = await svc.processToAccounting(preReg, f.userId);
    expect(await created(r.paymentId)).toEqual({
      method: 'credit_card', account: card, lines: ['1130 1600.00 -', '1135 - 1600.00', '2110 11600.00 -', '2190 - 11600.00'],
    });
    expect(await bank()).toBe(before);
  }, 90_000);

  it('an issued REP of form 04 still moves the bank: the customer paid with its card and the money reached the bank', async () => {
    const invoice = await document('invoice', '3000.00', '480.00');
    const r = await link(invoice, '04', 'emitido');
    expect(r.accion, r.motivo).toBe('creado');
    expect(await created(r.paymentId, 'customer_payments')).toMatchObject({ method: 'credit_card', account: A });
  }, 90_000);

  it('two cards: the one CtaOrdenante names; none named, or one of nobody, waits naming `payment create --bank`', async () => {
    second = await ownAccount('Tarjeta de viaje', '2191', 'credit-card', { number: CARD_2 });
    await onlyActive(A, card, second);
    const bill = await document('bill', '1000.00', '160.00');
    const r = await link(bill, '04', 'recibido', { payerAccount: CARD_2 });
    expect(r.accion, r.motivo).toBe('creado');
    expect(await created(r.paymentId)).toEqual({
      method: 'credit_card', account: second, lines: ['1130 160.00 -', '1135 - 160.00', '2110 1160.00 -', '2191 - 1160.00'],
    });

    const other = await document('bill', '1000.00', '160.00');
    const before = await written();
    for (const named of [{}, { payerAccount: '4000555566667777' }]) {
      const waits = await link(other, '04', 'recibido', named);
      expect(waits.accion, waits.motivo).toBe('revision');
      expect(waits.motivo).toContain('04');
      expect(waits.motivo).toContain('payment create --bank');
    }
    expect(await written()).toEqual(before);
  }, 90_000);

  it('no credit-card account: the node waits in review naming the form and the remedy, and no payment is created', async () => {
    await onlyActive(A);
    const bill = await document('bill', '10000.00', '1600.00');
    const [before, bankBefore] = [await written(), await bank()];
    const { preReg } = await upload(bill, { form: '04' });
    await expect(svc.processToAccounting(preReg, f.userId)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    const row = await parked(preReg);
    expect(row).toMatchObject({ status: 'draft', validation_status: 'needs_review' });
    expect(row.error_message).toContain('FormaDePagoP 04');
    expect(row.error_message).toContain('bank account create --type credit-card');
    expect(await written()).toEqual(before);
    expect(await bank()).toBe(bankBefore);
  }, 90_000);
});
