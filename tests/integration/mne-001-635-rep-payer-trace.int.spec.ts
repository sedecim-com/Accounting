import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { repXml } from './helpers/rep-xml.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { digitoVerificadorClabe } from '../../src/services/banking/bank-account-service.js';
import { completePaymentTrace } from '../../src/services/payments/payment-trace-service.js';
import { recordCustomerPayment } from '../../src/services/payments/payment-service.js';
import { generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-635 (#1394) · A RECEIPT BORN FROM AN ISSUED REP TAKES ITS PAYER'S
// TRACE FROM THE REP, against Postgres and the SAT's official XSD.
//
// The REP goes in as a file, by the inbox door. Two of our bank accounts are
// active and the REP names ours in CtaBeneficiario (MNE-001-948), so the only
// thing its voucher can lack is the customer's bank. Hand figures: every
// invoice is 3,000.00 + 480.00 = 3,480.00. Every party, RFC and CLABE is
// synthetic.
// ============================================================

const ISSUER = 'EPR010101AB1';
const CUSTOMER = 'CPU010101AB1';
const REQUEST = { tipo: 'AF' as const, numOrden: 'ABC1234567/26' };
const clabe = (first17: string) => `${first17}${digitoVerificadorClabe(first17)}`;
const OURS = clabe('01218000111122223');
const PAYER = clabe('00218000987654321');

let f: Fixture;
let customerId: string;
let oursId: string;
const service = new PreRegistrationService();
const day = fechaEnPeriodo();
const iso = day.toISOString().slice(0, 10);
const period = iso.slice(0, 7);

/** A sent invoice of 3,480.00, whole and unpaid, with its CFDI UUID. */
async function invoice(): Promise<{ id: string; cfdiUuid: string; total: string; iva: number }> {
  const [id, cfdiUuid] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
       amount_paid, currency_code, invoice_date, due_date, status, cfdi_uuid, created_by)
     VALUES ($1,$2,$3,$4,3000.00,480.00,3480.00,3480.00,0,'MXN',$5,$5,'sent',$6,$7)`,
    [id, f.entityId, `INV-${id.slice(0, 8)}`, customerId, iso, cfdiUuid, f.userId]);
  return { id, cfdiUuid, total: '3480.00', iva: 480 };
}

/** The receipt an issued REP created by the inbox door, with the payer's columns and its entry number. */
async function born(o: Parameters<typeof repXml>[2]) {
  const xml = repXml(await invoice(), uuidv4(), {
    issuerRfc: ISSUER, issuerName: 'Entidad de Prueba SA', receiverRfc: CUSTOMER, beneficiaryAccount: OURS, ...o,
  });
  const { preRegistration } = await service.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  const { paymentId } = await service.processToAccounting(preRegistration, f.userId);
  return receipt(paymentId as string);
}

async function receipt(id: string) {
  return (await query<{
    id: string; number: string; entry: string; bank: string | null; foreign: string | null; account: string | null; ours: string | null;
  }>(
    `SELECT cp.id, cp.payment_number AS number, je.entry_number AS entry, cp.banco_origen_sat AS bank,
            cp.banco_origen_extranjero AS foreign, cp.cuenta_origen AS account, cp.bank_account_id AS ours
       FROM customer_payments cp JOIN journal_entries je ON je.id = cp.journal_entry_id
      WHERE cp.id = $1 AND cp.entity_id = $2`, [id, f.entityId])).rows[0];
}

/** The month's vouchers file: the voucher of `entry`, its trace findings, and the file's own validity. */
async function voucher(entry: string) {
  const r = await generarPolizas(f.entityId, { periodo: period, solicitud: REQUEST });
  return {
    xml: r.xml.split('<PLZ:Poliza ').find((block) => block.includes(`NumUnIdenPol="${entry}"`)) ?? '',
    findings: r.hallazgos.filter((h) => h.referencia === entry && h.check === 'poliza-con-dinero-sin-rastro').map((h) => h.detalle),
    validity: validateAgainstOfficialXsd(r.xml, 'journal'),
  };
}
const VALID = { valid: true, errors: [] };

beforeAll(async () => {
  f = await crearInquilino('MNE-001-635 REP payer trace');
  await query(`UPDATE legal_entities SET name = 'Entidad de Prueba SA', tax_id = $2 WHERE id = $1`, [f.entityId, ISSUER]);
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-635','Cliente Puntual SA',$3,'rfc','MXN',$4)`, [customerId, f.entityId, CUSTOMER, f.userId]);
  oursId = uuidv4();
  const other = clabe('07218000999988887');
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code,
       sat_bank_code, clabe_encrypted, clabe_last4, is_active)
     VALUES ($1,$2,'Operativa','BBVA México',$3,'MXN','012',$4,$5,true), ($6,$2,'Segunda','Banorte',$7,'MXN','072',$8,$9,true)`,
    [oursId, f.entityId, f.cuentas['1111'], encrypt(OURS), OURS.slice(-4), uuidv4(), f.cuentas['1112'], encrypt(other), other.slice(-4)]);
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a REP whose CtaOrdenante is a CLABE of a c_Banco bank', () => {
  it('stores the bank and the account, and the Transferencia goes out whole and valid', async () => {
    const r = await born({ form: '03', payerBankRfc: 'BBB010101BB1', payerAccount: PAYER });
    expect(r).toMatchObject({ bank: '002', account: PAYER, foreign: null, ours: oursId });
    const v = await voucher(r.entry);
    expect(v.xml).toContain(
      `<PLZ:Transferencia CtaOri="${PAYER}" BancoOriNal="002" CtaDest="${OURS}" BancoDestNal="012" ` +
      `Fecha="${iso}" Benef="Cliente Puntual SA" RFC="${CUSTOMER}" Monto="3480.00" Moneda="MXN"/>`);
    expect(v.findings).toEqual([]);
    expect(v.validity).toEqual(VALID);
  }, 90_000);

  it('a cheque keeps both; its number is still a person\'s to give, and then its Cheque goes out', async () => {
    const r = await born({ form: '02', payerAccount: PAYER });
    expect(r).toMatchObject({ bank: '002', account: PAYER });
    expect((await voucher(r.entry)).findings[0]).toContain(`receipt trace record ${r.number} --check-number`);
    await completePaymentTrace(f.entityId, 'customer', r.id, { checkNumber: '4501' }, 'Ficha de depósito', f.userId);
    const v = await voucher(r.entry);
    expect(v.xml).toContain(`<PLZ:Cheque Num="4501" BanEmisNal="002" CtaOri="${PAYER}" `);
    expect(v.validity).toEqual(VALID);
  }, 90_000);
});

describe('a REP paid from a foreign bank (RfcEmisorCtaOrd XEXX010101000)', () => {
  it('stores the name NomBancoOrdExt gives, declared as 999 with BancoOriExt', async () => {
    const r = await born({ form: '03', payerBankRfc: 'XEXX010101000', payerBankName: 'Bank of Nowhere', payerAccount: 'GB00123456' });
    expect(r).toMatchObject({ bank: null, foreign: 'Bank of Nowhere', account: 'GB00123456' });
    const v = await voucher(r.entry);
    expect(v.xml).toContain('<PLZ:Transferencia CtaOri="GB00123456" BancoOriNal="999" BancoOriExt="Bank of Nowhere" ');
    expect(v.findings).toEqual([]);
    expect(v.validity).toEqual(VALID);
  }, 90_000);
});

describe('a REP that names the bank only by its RFC', () => {
  it.each([['no account', undefined], ['an account that is not a CLABE', '12345678901']])(
    'with %s: the receipt is created, stores no guess, and its voucher names `receipt trace record`', async (_case, payerAccount) => {
      const r = await born({ form: '03', payerBankRfc: 'BBB010101BB1', payerAccount });
      expect(r).toMatchObject({ bank: null, foreign: null, account: null, ours: oursId });
      const before = await voucher(r.entry);
      expect(before.findings).toHaveLength(1);
      expect(before.findings[0]).toContain(`receipt trace record ${r.number} --payer-bank <clave> --reason <motivo>`);

      await completePaymentTrace(f.entityId, 'customer', r.id, { payerBank: '002', payerAccount: PAYER }, 'CEP del cobro', f.userId);
      const after = await voucher(r.entry);
      expect(after.xml).toContain(`<PLZ:Transferencia CtaOri="${PAYER}" BancoOriNal="002" `);
      expect(after.findings).toEqual([]);
    }, 90_000);

  it('a datum the receipt cannot keep never stops the REP: a name over 150 characters is left out', async () => {
    const r = await born({ form: '03', payerBankRfc: 'XEXX010101000', payerBankName: 'B'.repeat(200) });
    expect(r).toMatchObject({ bank: null, foreign: null, account: null });
  }, 90_000);
});

describe('a receipt already registered by hand', () => {
  it('is linked to the REP and keeps the trace the person gave', async () => {
    const inv = await invoice();
    const byHand = await recordCustomerPayment({
      entityId: f.entityId, paymentAmount: inv.total, paymentDate: day, paymentMethod: 'spei', bankAccountId: oursId,
      payerBankCode: '072', applications: [{ documentId: inv.id, amountApplied: inv.total }],
    }, f.userId);
    const { preRegistration } = await service.processXMLUpload(f.entityId, repXml(inv, uuidv4(), {
      issuerRfc: ISSUER, receiverRfc: CUSTOMER, beneficiaryAccount: OURS, form: '03', payerAccount: PAYER,
    }), 'manual_upload', f.userId);
    expect((await service.processToAccounting(preRegistration, f.userId)).paymentId).toBe(byHand.paymentId);
    expect(await receipt(byHand.paymentId)).toMatchObject({ bank: '072', account: null });
  }, 90_000);
});
