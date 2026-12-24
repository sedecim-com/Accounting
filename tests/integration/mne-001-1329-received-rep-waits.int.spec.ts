import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, saldoDe, type Fixture } from './helpers/tenant-fixture.js';
import { repXml, type PaidDocument } from './helpers/rep-xml.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { runApChecks } from '../../src/services/ap/ap-checks.js';
import { digitoVerificadorClabe } from '../../src/services/banking/bank-account-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { reprocesarREPsAparcados } from '../../src/services/xml-ingestion/rep-pendientes.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-1329 (#1529) · A RECEIVED REP CREATES A PAYMENT ONLY WITH ITS DATE,
// AN ACCOUNT OF OURS AND A LIVE BILL. Otherwise it waits for a person and says
// why: no payment, no entry, and the VAT of the bill stays in 1135.
//
// LIVA art. 5 fr. III: the VAT is credited in the month it is effectively
// paid, and RMF 2026 rule 2.7.1.32 lets the REP be issued up to the fifth day
// of the next one, so the date of the CFDI is not the date of the payment.
//
// Hand figures: each bill is 1,000.00 + 160.00 = 1,160.00. Every party, RFC
// and CLABE is synthetic.
// ============================================================

const VENDOR = 'CCC030303CC3';
const clabe = (first17: string) => `${first17}${digitoVerificadorClabe(first17)}`;
const OURS = clabe('01218000111122223');
const NOBODYS = clabe('01418000555566667');

let f: Fixture;
let vendorId: string;
let customerId: string;
let bankId: string;
const service = new PreRegistrationService();

type Bill = PaidDocument & { id: string; number: string };

/** An approved July bill of 1,160.00 with 160.00 of VAT in 1135, on the CFDI `cfdiUuid`. */
async function bill(cfdiUuid = uuidv4()): Promise<Bill> {
  const id = uuidv4();
  const number = `BILL-${id.slice(0, 8)}`;
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$5,1000.00,160.00,1160.00,1160.00,0,'MXN','2026-07-10','2026-07-10','draft',$6,$7)`,
    [id, f.entityId, number, vendorId, `F-${id.slice(0, 8)}`, f.userId, cfdiUuid]);
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,1000.00,1000.00,160.00,1160.00)`, [uuidv4(), id, f.cuentas['6100']]);
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, number, cfdiUuid, total: '1160.00', iva: 160 };
}

/** The SAT reports the CFDI of `b` cancelled, as the bridge of MNE-001-431 marks it. */
const cancelledAtSat = (b: Bill) =>
  query(`UPDATE bills SET cfdi_cancellation_noted_at = NOW() WHERE id = $1 AND entity_id = $2`, [b.id, f.entityId]);
const voided = (b: Bill) => query(`UPDATE bills SET status = 'void' WHERE id = $1 AND entity_id = $2`, [b.id, f.entityId]);

/** The REP of `d` through the inbox, issued on 3 August: why it waits (null when it did not), and the payment it left. */
async function process(d: PaidDocument, o: Parameters<typeof repXml>[2] = {}) {
  const rep = uuidv4();
  const xml = repXml(d, rep, { date: new Date('2026-08-03T12:00:00Z'), paidOn: '2026-07-31T12:00:00', issuerRfc: VENDOR, ...o });
  const { preRegistration } = await service.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  await service.processToAccounting(preRegistration, f.userId).catch(() => undefined);
  return { ...(await state(preRegistration.id as string)), rep, preRegistrationId: preRegistration.id as string };
}
async function state(preRegistrationId: string) {
  const r = (await query<{ status: string; reason: string | null; warnings: string | null; uuid: string }>(
    `SELECT CASE WHEN p.status = 'draft' THEN p.validation_status ELSE p.status END AS status, p.error_message AS reason, p.validation_warnings::text AS warnings, x.cfdi_uuid AS uuid
       FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id
      WHERE p.id = $1 AND p.entity_id = $2`, [preRegistrationId, f.entityId])).rows[0];
  const paid = await query<{ paid_on: string; amount: string; bank: string | null }>(
    `SELECT payment_date::text AS paid_on, payment_amount::numeric(19,2)::text AS amount, bank_account_id AS bank
       FROM vendor_payments WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)
      UNION ALL
     SELECT payment_date::text, payment_amount::numeric(19,2)::text, bank_account_id
       FROM customer_payments WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`, [f.entityId, r.uuid]);
  return { status: r.status, reason: r.reason ?? '', warnings: r.warnings ?? '', payments: paid.rows };
}

/** The balance of `code` at the end of July and of August. */
const balances = async (code: string) =>
  [(await saldoDe(f.cuentas[code], f.periodos[7])).toFixed(2), (await saldoDe(f.cuentas[code], f.periodos[8])).toFixed(2)];
const books = async () => ({ bank: await balances('1111'), credited: await balances('1130'), parked: await balances('1135') });

/** What `run` left: the REP waits, no payment was born and no account moved. */
async function waits(run: () => ReturnType<typeof process>) {
  const before = await books();
  const r = await run();
  expect(r.status).toBe('needs_review');
  expect(r.payments).toEqual([]);
  expect(await books()).toEqual(before);
  return r.reason;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1329 received REP');
  await seedPolicies({ tenantId: f.tenantId });
  [vendorId, customerId, bankId] = [uuidv4(), uuidv4(), uuidv4()];
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1329','Proveedor 1329',$3,'rfc','MXN',$4)`, [vendorId, f.entityId, VENDOR, f.userId]);
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-1329','Cliente 1329','DDD040404DD4','rfc','MXN',$3)`, [customerId, f.entityId, f.userId]);
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, clabe_encrypted, clabe_last4, is_active)
     VALUES ($1,$2,'Operativa','Banco de prueba',$3,'MXN',$4,$5,true)`,
    [bankId, f.entityId, f.cuentas['1111'], encrypt(OURS), OURS.slice(-4)]);
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('1529.1 · a payment node with no FechaPago that can be read', () => {
  it('in a REP of 3 August it waits and names FechaPago, and releases no VAT in August', async () => {
    const b = await bill();
    expect(await waits(() => process(b, { paidOn: null }))).toContain('FechaPago');
  }, 60_000);

  it.each(['2026-02-30T12:00:00', '31/07/2026'])('a FechaPago «%s» is no date: it waits and shows it', async (paidOn) => {
    const b = await bill();
    const reason = await waits(() => process(b, { paidOn }));
    expect(reason).toContain('FechaPago');
    expect(reason).toContain(paidOn);
  }, 60_000);

  it('an issued REP waits the same way', async () => {
    const [id, cfdiUuid] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
         amount_paid, currency_code, invoice_date, due_date, status, cfdi_uuid, created_by)
       VALUES ($1,$2,'INV-1329',$3,1000.00,160.00,1160.00,1160.00,0,'MXN','2026-07-10','2026-07-10','sent',$4,$5)`,
      [id, f.entityId, customerId, cfdiUuid, f.userId]);
    const reason = await waits(() => process(
      { cfdiUuid, total: '1160.00', iva: 160 }, { paidOn: null, issuerRfc: 'XAXX010101000', receiverRfc: 'DDD040404DD4' }));
    expect(reason).toContain('FechaPago');
  }, 60_000);

  it('with its FechaPago of 31 July the VAT is credited in July, not in the month of the REP', async () => {
    const b = await bill();
    const before = await balances('1130');
    const r = await process(b);
    expect(r.payments).toEqual([{ paid_on: '2026-07-31', amount: '1160.00', bank: bankId }]);
    expect(await balances('1130')).toEqual([(Number(before[0]) + 160).toFixed(2), before[1]]);
  }, 60_000);
});

describe('1529.3 · one bank account, and the account the REP says it was paid from', () => {
  it('CtaOrdenante is not ours: it waits and shows its last four digits only', async () => {
    const b = await bill();
    const reason = await waits(() => process(b, { payerAccount: NOBODYS }));
    expect(reason).toContain(`••••${NOBODYS.slice(-4)}`);
    expect(reason).not.toContain(NOBODYS);
    expect(reason).toContain('27');
  }, 60_000);

  it('CtaOrdenante is ours, or is not stated: the payment is created', async () => {
    for (const payerAccount of [OURS, undefined]) {
      const r = await process(await bill(), { payerAccount });
      expect(r.payments, String(payerAccount)).toEqual([{ paid_on: '2026-07-31', amount: '1160.00', bank: bankId }]);
    }
  }, 60_000);

  // c_FormaPago, «Patrón para cuenta ordenante»: 28 admits 16 digits alone; 03 admits 10, 16 or 18.
  it.each([['28', '4152313412345678'], ['03', '4152313412345678'], ['03', '5512345678']])(
    'form %s with %s states a card or a mobile phone, no account: the payment is created, names no account and says why', async (form, number) => {
      const r = await process(await bill(), { form, payerAccount: number });
      expect(r.payments).toEqual([{ paid_on: '2026-07-31', amount: '1160.00', bank: null }]);
      expect(r.warnings).toContain(`••••${number.slice(-4)}`);
      expect(r.warnings).not.toContain(number);
    }, 60_000);

  it('a check whose number has 16 digits is compared like any account: it waits', async () => {
    const b = await bill();
    await waits(() => process(b, { form: '02', payerAccount: '4152313412345678' }));
  }, 60_000);

  it('recorded by hand on its account, `rep reconcile` links it and posts nothing more', async () => {
    const b = await bill();
    const waiting = await process(b, { payerAccount: NOBODYS });
    expect(waiting.status).toBe('needs_review');
    await recordVendorPayment({
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1160.00', paymentDate: '2026-07-31',
      paymentMethod: 'spei', bankAccountId: bankId, applications: [{ documentId: b.id, amountApplied: '1160.00' }],
    }, f.userId);
    const before = await books();
    await reprocesarREPsAparcados(f.entityId, f.userId);
    expect(await state(waiting.preRegistrationId)).toMatchObject({ status: 'completed', payments: [{ amount: '1160.00' }] });
    expect(await books()).toEqual(before);
  }, 90_000);
});

describe('1529.4 · the bill the REP pays', () => {
  it('its CFDI is cancelled at the SAT: its 160.00 is not released, and the reason names the bill', async () => {
    const b = await bill();
    await cancelledAtSat(b);
    expect(await waits(() => process(b))).toContain(b.number);
  }, 60_000);

  it('only the SAT census says so, for a bill captured by hand with its UUID: it waits too', async () => {
    const b = await bill();
    const load = uuidv4();
    await query(
      `INSERT INTO sat_census_loads (id, entity_id, source, file_name, file_sha256, issued_count, received_count, foreign_count, invalid_count)
       VALUES ($1,$2,'metadata','synthetic.txt',$3,0,1,0,0)`, [load, f.entityId, (uuidv4() + uuidv4()).replace(/-/g, '')]);
    await query(
      `INSERT INTO sat_cfdi_census (entity_id, cfdi_uuid, direction, cfdi_type, issuer_rfc, receiver_rfc, issued_at, amount, sat_status, source, last_load_id)
       VALUES ($1,$2,'received','I',$3,'XAXX010101000','2026-07-10 10:00:00',1160,'cancelled','metadata',$4)`,
      [f.entityId, b.cfdiUuid, VENDOR, load]);
    expect(await waits(() => process(b))).toContain(b.number);
  }, 60_000);

  it('the bill is void: the reason names it', async () => {
    const b = await bill();
    await voided(b);
    expect(await waits(() => process(b))).toContain(b.number);
  }, 60_000);

  it('two live bills carry its UUID: the reason names both', async () => {
    const first = await bill();
    const second = await bill(first.cfdiUuid.toUpperCase());
    const reason = await waits(() => process(first));
    expect(reason).toContain(first.number);
    expect(reason).toContain(second.number);
  }, 60_000);

  it('one void and one live carry it: the live one is paid', async () => {
    const first = await bill();
    await voided(first);
    const second = await bill(first.cfdiUuid);
    const r = await process(second);
    expect(r.payments).toHaveLength(1);
    const due = await query<{ id: string; due: string }>(
      `SELECT id, amount_due::numeric(19,2)::text AS due FROM bills WHERE id = ANY($1::uuid[]) ORDER BY due`, [[first.id, second.id]]);
    expect(due.rows).toEqual([{ id: second.id, due: '0.00' }, { id: first.id, due: '1160.00' }]);
  }, 60_000);

  it('the node also pays a live bill: it all waits, and with post_live_documents only the live one is paid, with a warning', async () => {
    const [live, gone] = [await bill(), await bill()];
    await cancelledAtSat(gone);
    expect(await waits(() => process(live, { alsoPays: gone }))).toContain(gone.number);
    await query(
      `UPDATE policy_decisions SET status = 'resolved', resolved_value = 'post_live_documents'
        WHERE tenant_id = $1 AND key = 'rep_voided_document'`, [f.tenantId]);
    const r = await process(live, { alsoPays: gone });
    expect(r.payments).toEqual([{ paid_on: '2026-07-31', amount: '1160.00', bank: bankId }]);
    expect(r.warnings).toContain(gone.number);
  }, 90_000);
});

describe('what was linked before is named by `ap check` and not touched', () => {
  it('names each payment and why, and writes nothing', async () => {
    const census = async () => (await runApChecks(f.entityId, { checks: ['rep-linked-in-doubt'] })).results[0];
    const clean = await census();
    expect(clean).toMatchObject({ level: 'clean', count: 0, bills: [] });

    /** A payment as the linkage before this task left it: created by a REP that would wait today. */
    const linked = async (b: Bill, o: Parameters<typeof repXml>[2]) => {
      const { rep, status } = await process(b, o);
      expect(status).toBe('needs_review');
      const { paymentId } = await recordVendorPayment({
        entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1160.00', paymentDate: '2026-08-03',
        paymentMethod: 'spei', memo: `REP ${rep}`, applications: [{ documentId: b.id, amountApplied: '1160.00' }],
        cfdiUuid: rep, cfdiPagoIndice: 0,
      }, f.userId);
      return (await query<{ n: string }>(`SELECT payment_number AS n FROM vendor_payments WHERE id = $1`, [paymentId])).rows[0].n;
    };
    const undated = await linked(await bill(), { paidOn: null });
    const stranger = await linked(await bill(), { payerAccount: NOBODYS });
    await linked(await bill(), { form: '28', payerAccount: '4152313412345678', paidOn: null }); // named for its date alone
    const good = await bill();
    const fine = await process(good);
    expect(fine.payments).toHaveLength(1);
    await cancelledAtSat(good);
    const twin = await bill();
    expect((await process(twin)).payments).toHaveLength(1);
    const repeated = await bill(twin.cfdiUuid);

    const before = await books();
    const found = await census();
    expect(found).toMatchObject({ level: 'warning', count: 5 });
    const text = JSON.stringify(found.bills);
    expect(found.bills).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_number: undated, why: 'no_date' }),
      expect.objectContaining({ payment_number: stranger, why: 'account', what: NOBODYS.slice(-4) }),
      expect.objectContaining({ why: 'annulled_bill', what: good.number }),
      expect.objectContaining({ why: 'two_bills', what: [twin.number, repeated.number].sort().join(', ') }),
    ]));
    expect(text).not.toContain(NOBODYS);
    expect(found.bills.filter((b) => 'why' in b && b.why === 'account')).toHaveLength(1);
    expect(await books()).toEqual(before);
  }, 120_000);
});
