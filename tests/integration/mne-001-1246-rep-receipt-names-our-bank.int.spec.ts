import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { repXml } from './helpers/rep-xml.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { digitoVerificadorClabe } from '../../src/services/banking/bank-account-service.js';
import { generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-1246 (#1394) · A PAYMENT A REP CREATES NAMES OUR BANK ACCOUNT WHEN
// THE ENTITY HAS ONE, against Postgres and the SAT's official XSD.
//
// With one active bank account the receipt was born naming none, so its
// voucher lacked our bank and asked for `receipt trace record --bank` on every
// one. The entry never moves: 1111 is the ledger account of the `banco` role
// and it is debited (credited, for a payment) before and after.
//
// Hand figures: 3,000.00 + 480.00 = 3,480.00. Every party, RFC and CLABE is
// synthetic.
// ============================================================

const US = 'EPR010101AB1';
const CUSTOMER = 'CPU010101AB1';
const VENDOR = 'PPU010101AB1';
const REQUEST = { tipo: 'AF' as const, numOrden: 'ABC1234567/26' };
const clabe = (first17: string) => `${first17}${digitoVerificadorClabe(first17)}`;
const OURS = clabe('01218000111122223');
const THEIRS = clabe('00218000987654321');
const NOBODYS = clabe('01418000555566667');

let f: Fixture;
let customerId: string;
let vendorId: string;
let bankId: string;
const service = new PreRegistrationService();
const iso = fechaEnPeriodo().toISOString().slice(0, 10);

/** A sent invoice of 3,480.00, whole and unpaid, with its CFDI UUID. */
async function invoice() {
  const [id, cfdiUuid] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
       amount_paid, currency_code, invoice_date, due_date, status, cfdi_uuid, created_by)
     VALUES ($1,$2,$3,$4,3000.00,480.00,3480.00,3480.00,0,'MXN',$5,$5,'sent',$6,$7)`,
    [id, f.entityId, `INV-${id.slice(0, 8)}`, customerId, iso, cfdiUuid, f.userId]);
  return { id, cfdiUuid, total: '3480.00', iva: 480 };
}

/** An approved bill of 3,480.00 with its CFDI UUID. */
async function bill() {
  const [id, cfdiUuid] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$5,3000.00,480.00,3480.00,3480.00,0,'MXN',$6,$6,'draft',$7,$8)`,
    [id, f.entityId, `BILL-${id.slice(0, 8)}`, vendorId, `F-${id.slice(0, 8)}`, iso, f.userId, cfdiUuid]);
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,3000.00,3000.00,480.00,3480.00)`, [uuidv4(), id, f.cuentas['6100']]);
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, cfdiUuid, total: '3480.00', iva: 480 };
}

/** What a REP created by the inbox door: our account on it, what its entry moved, its saved warnings. */
async function born(side: 'issued' | 'received', o: Parameters<typeof repXml>[2] = {}) {
  const parties = side === 'issued'
    ? { issuerRfc: US, issuerName: 'Entidad de Prueba SA', receiverRfc: CUSTOMER }
    : { issuerRfc: VENDOR, issuerName: 'Proveedor Puntual SA', receiverRfc: US };
  const xml = repXml(side === 'issued' ? await invoice() : await bill(), uuidv4(), { ...parties, form: '03', ...o });
  const { preRegistration } = await service.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  const { paymentId } = await service.processToAccounting(preRegistration, f.userId);
  const table = side === 'issued' ? 'customer_payments' : 'vendor_payments';
  const p = (await query<{ ours: string | null; entry: string; entry_id: string }>(
    `SELECT p.bank_account_id AS ours, je.entry_number AS entry, je.id AS entry_id
       FROM ${table} p JOIN journal_entries je ON je.id = p.journal_entry_id WHERE p.id = $1 AND p.entity_id = $2`,
    [paymentId, f.entityId])).rows[0];
  const money = (await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(NULLIF(l.debit_amount, 0), -l.credit_amount)::numeric(19,2)::text AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 AND a.code LIKE '11%' AND a.code < '1120'`, [p.entry_id])).rows.map((r) => r.line);
  const saved = (await query<{ saved: string | null }>(
    `SELECT validation_warnings::text AS saved FROM pre_registrations WHERE id = $1 AND entity_id = $2`,
    [preRegistration.id, f.entityId])).rows[0].saved ?? '';
  return { ours: p.ours, entry: p.entry, money, saved };
}

/** The voucher of `entry` in the month's file, its trace findings and the file's validity. */
async function voucher(entry: string) {
  const r = await generarPolizas(f.entityId, { periodo: iso.slice(0, 7), solicitud: REQUEST });
  return {
    xml: r.xml.split('<PLZ:Poliza ').find((block) => block.includes(`NumUnIdenPol="${entry}"`)) ?? '',
    findings: r.hallazgos.filter((h) => h.referencia === entry && h.check === 'poliza-con-dinero-sin-rastro').map((h) => h.detalle),
    validity: validateAgainstOfficialXsd(r.xml, 'journal'),
  };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1246 one bank account');
  await query(`UPDATE legal_entities SET name = 'Entidad de Prueba SA', tax_id = $2 WHERE id = $1`, [f.entityId, US]);
  [customerId, vendorId, bankId] = [uuidv4(), uuidv4(), uuidv4()];
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-1246','Cliente Puntual SA',$3,'rfc','MXN',$4)`, [customerId, f.entityId, CUSTOMER, f.userId]);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1246','Proveedor Puntual SA',$3,'rfc','MXN',$4)`, [vendorId, f.entityId, VENDOR, f.userId]);
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code,
       sat_bank_code, clabe_encrypted, clabe_last4, is_active)
     VALUES ($1,$2,'Operativa','BBVA México',$3,'MXN','012',$4,$5,true)`,
    [bankId, f.entityId, f.cuentas['1111'], encrypt(OURS), OURS.slice(-4)]);
}, 180_000);

/** The one bank account, on ledger account `gl` and kept in `currency`. */
const bankOn = (gl: string, currency = 'MXN') =>
  query(`UPDATE bank_accounts SET gl_account_id = $2, currency_code = $3 WHERE id = $1`, [bankId, f.cuentas[gl], currency]);

beforeEach(() => bankOn('1111'));

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('one active bank account, on the ledger account of the bank role', () => {
  it('the receipt of an issued REP names it, and its Transferencia goes out whole and valid with nothing to complete', async () => {
    const r = await born('issued', { payerAccount: THEIRS });
    expect(r).toMatchObject({ ours: bankId, money: ['1111 3480.00'], saved: '' });
    const v = await voucher(r.entry);
    expect(v.xml).toContain(
      `<PLZ:Transferencia CtaOri="${THEIRS}" BancoOriNal="002" CtaDest="${OURS}" BancoDestNal="012" ` +
      `Fecha="${iso}" Benef="Cliente Puntual SA" RFC="${CUSTOMER}" Monto="3480.00" Moneda="MXN"/>`);
    expect(v.findings).toEqual([]);
    expect(v.validity).toEqual({ valid: true, errors: [] });
  }, 90_000);

  it('so does the payment of a received REP, whether the REP names the account or no account', async () => {
    for (const payerAccount of [undefined, OURS]) {
      const r = await born('received', { payerAccount });
      expect(r, String(payerAccount)).toMatchObject({ ours: bankId, money: ['1111 -3480.00'] });
    }
  }, 90_000);
});

describe('one active bank account the receipt cannot name: the entry stays as it was, and a saved warning says why', () => {
  it('the account posts to 1112 and the bank role to 1111: 1111 is debited, no account is named, the warning says both', async () => {
    await bankOn('1112');
    const r = await born('issued', { payerAccount: THEIRS });
    expect(r).toMatchObject({ ours: null, money: ['1111 3480.00'] });
    expect(r.saved).toContain('1112');
    expect(r.saved).toContain('1111');
    expect(r.saved).toContain('Operativa');
  }, 90_000);

  it('the account is kept in USD and the receipt is in MXN: no account is named', async () => {
    await bankOn('1111', 'USD');
    const r = await born('issued', { payerAccount: THEIRS });
    expect(r).toMatchObject({ ours: null, money: ['1111 3480.00'] });
    expect(r.saved).toContain('USD');
  }, 90_000);

  it('the REP states another CtaBeneficiario: no account is named, and only its last four digits are shown', async () => {
    const r = await born('issued', { payerAccount: THEIRS, beneficiaryAccount: NOBODYS });
    expect(r).toMatchObject({ ours: null, money: ['1111 3480.00'] });
    expect(r.saved).toContain(`••••${NOBODYS.slice(-4)}`);
    expect(r.saved).not.toContain(NOBODYS);
  }, 90_000);
});
